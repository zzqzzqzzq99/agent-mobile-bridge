#requires -Version 5.1
param(
  [int]$Port = 0,
  [ValidateSet('auto', 'cloudflare', 'serveo')]
  [string]$Tunnel = 'auto'
)

$ErrorActionPreference = 'Stop'
chcp 65001 > $null
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

# Keep Windows awake while the bridge runs (restored automatically in finally block)
$SleepType = @"
using System;
using System.Runtime.InteropServices;
public static class BridgePower {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint esFlags);
    public const uint ES_CONTINUOUS = 0x80000000;
    public const uint ES_SYSTEM_REQUIRED = 0x00000001;
}
"@
try {
  Add-Type -TypeDefinition $SleepType -ErrorAction SilentlyContinue | Out-Null
  [BridgePower]::SetThreadExecutionState([BridgePower]::ES_CONTINUOUS -bor [BridgePower]::ES_SYSTEM_REQUIRED) | Out-Null
  Write-Host "[Power] 已开启防休眠保护（关闭本窗口后自动恢复）" -ForegroundColor DarkGray
} catch {
  Write-Host "[Power] 防休眠 API 调用跳过：$($_.Exception.Message)" -ForegroundColor DarkYellow
}

$serverProc = $null
$tunnelProc = $null
$cfErrLog = Join-Path $Root "logs\cloudflared-err.log"
$cfOutLog = Join-Path $Root "logs\cloudflared-out.log"
$svErrLog = Join-Path $Root "logs\serveo-err.log"
$svOutLog = Join-Path $Root "logs\serveo-out.log"
$pairHtml = Join-Path $Root "logs\pair.html"
$serveoKeyPath = Join-Path $Root "data\serveo_ed25519"

function Ensure-ServeoKey {
  param([string]$KeyPath)
  if (Test-Path $KeyPath) {
    return $true
  }
  $sshKeygen = "C:\Windows\System32\OpenSSH\ssh-keygen.exe"
  if (-not (Test-Path $sshKeygen)) {
    $cmd = Get-Command ssh-keygen -ErrorAction SilentlyContinue
    if ($cmd) { $sshKeygen = $cmd.Source }
  }
  if (-not $sshKeygen -or -not (Test-Path $sshKeygen)) {
    return $false
  }
  try {
    $keyDir = Split-Path -Parent $KeyPath
    New-Item -ItemType Directory -Force -Path $keyDir | Out-Null
    $argStr = "-t ed25519 -N `"`" -f `"$KeyPath`" -q"
    $p = Start-Process -FilePath $sshKeygen -ArgumentList $argStr -NoNewWindow -Wait -PassThru
    return ($p.ExitCode -eq 0 -and (Test-Path $KeyPath))
  } catch {
    return $false
  }
}

function Start-BridgeTunnel {
  param(
    [psobject]$Cfg,
    [int]$ActivePort,
    [string]$Mode,
    [switch]$SilentFallback
  )

  $result = @{
    Process = $null
    PublicBase = $null
    Label = ""
  }

  # 1) Cloudflare Named Tunnel (if configured)
  if ($Cfg.tunnelName) {
    $cfPath = $Cfg.cloudflaredPath
    if (-not $cfPath -or -not (Test-Path $cfPath)) {
      $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
      if ($cmd) { $cfPath = $cmd.Source }
    }
    if (-not $cfPath -or -not (Test-Path $cfPath)) {
      throw "未找到 cloudflared.exe，无法启动已配置的 Named Tunnel ($($Cfg.tunnelName))"
    }
    Write-Host "[Tunnel] 正在启动 Cloudflare Named Tunnel ($($Cfg.tunnelName))..." -ForegroundColor Cyan
    $proc = Start-Process -FilePath $cfPath -ArgumentList @("tunnel", "run", $Cfg.tunnelName) -RedirectStandardError $cfErrLog -RedirectStandardOutput $cfOutLog -NoNewWindow -PassThru
    $result.Process = $proc
    $result.PublicBase = $Cfg.tunnelUrl
    $result.Label = "Cloudflare Named Tunnel"
    return $result
  }

  # 2) Try Cloudflare Quick Tunnel when mode is 'auto' or 'cloudflare'
  if ($Mode -eq 'auto' -or $Mode -eq 'cloudflare') {
    $cfPath = $Cfg.cloudflaredPath
    if (-not $cfPath -or -not (Test-Path $cfPath)) {
      $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
      if ($cmd) { $cfPath = $cmd.Source }
    }
    if ($cfPath -and (Test-Path $cfPath)) {
      if (Test-Path $cfErrLog) { Remove-Item $cfErrLog -Force -ErrorAction SilentlyContinue }
      if (Test-Path $cfOutLog) { Remove-Item $cfOutLog -Force -ErrorAction SilentlyContinue }
      Write-Host "[Tunnel] 正在尝试建立 Cloudflare 临时公网隧道..." -ForegroundColor Cyan
      $cfProc = Start-Process -FilePath $cfPath -ArgumentList @("tunnel", "--url", "http://127.0.0.1:$ActivePort", "--no-autoupdate") -RedirectStandardError $cfErrLog -RedirectStandardOutput $cfOutLog -NoNewWindow -PassThru
      $cfFailedReason = $null
      for ($i = 0; $i -lt 40; $i++) {
        if (Test-Path $cfErrLog) {
          $txt = Get-Content $cfErrLog -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
          if ($txt -match 'https://[a-zA-Z0-9-]+\.trycloudflare\.com') {
            $result.PublicBase = $Matches[0]
            $result.Process = $cfProc
            $result.Label = "Cloudflare Quick Tunnel"
            return $result
          }
          if ($txt -match 'status 429') {
            $cfFailedReason = 'Cloudflare 临时隧道当前触发限流 (429)'
            break
          }
          if ($txt -match 'failed to request quick Tunnel|provisioning failed|connection refused') {
            $cfFailedReason = 'Cloudflare 临时隧道创建失败'
            break
          }
        }
        if ($cfProc.HasExited) {
          $cfFailedReason = "cloudflared 已退出 (code=$($cfProc.ExitCode))"
          break
        }
        Start-Sleep -Milliseconds 500
      }

      if ($cfProc -and -not $cfProc.HasExited) {
        Stop-Process -Id $cfProc.Id -Force -ErrorAction SilentlyContinue
      }
      if ($Mode -eq 'cloudflare') {
        throw ($cfFailedReason -or '未能建立 Cloudflare 临时隧道')
      }
      if (-not $SilentFallback) {
        Write-Host "[Tunnel] $($cfFailedReason)，自动切换至内置 SSH HTTPS 隧道 (serveo.net)..." -ForegroundColor Yellow
      }
    } elseif ($Mode -eq 'cloudflare') {
      throw "未找到 cloudflared.exe，请先安装：winget install Cloudflare.cloudflared"
    }
  }

  # 3) Fallback (or explicit) Serveo SSH HTTPS Tunnel with persistent identity key
  if ($Mode -eq 'auto' -or $Mode -eq 'serveo') {
    $sshPath = "C:\Windows\System32\OpenSSH\ssh.exe"
    if (-not (Test-Path $sshPath)) {
      $sshCmd = Get-Command ssh -ErrorAction SilentlyContinue
      if ($sshCmd) { $sshPath = $sshCmd.Source }
    }
    if (-not $sshPath -or -not (Test-Path $sshPath)) {
      throw "未找到 Windows 内置 ssh.exe，无法启动 serveo.net 备用隧道"
    }
    if (Test-Path $svErrLog) { Remove-Item $svErrLog -Force -ErrorAction SilentlyContinue }
    if (Test-Path $svOutLog) { Remove-Item $svOutLog -Force -ErrorAction SilentlyContinue }

    $hasKey = Ensure-ServeoKey -KeyPath $serveoKeyPath
    Write-Host "[Tunnel] 正在建立内置 SSH HTTPS 隧道 (serveo.net)..." -ForegroundColor Cyan
    $svArgs = @(
      "-T",
      "-o", "StrictHostKeyChecking=no",
      "-o", "ServerAliveInterval=15",
      "-o", "ServerAliveCountMax=3",
      "-o", "TCPKeepAlive=yes",
      "-o", "ConnectTimeout=10",
      "-o", "ExitOnForwardFailure=yes"
    )
    if ($hasKey) {
      $svArgs += @("-i", $serveoKeyPath, "-o", "IdentitiesOnly=yes")
    }
    $svArgs += @("-R", "80:127.0.0.1:$ActivePort", "serveo.net")

    $svProc = Start-Process -FilePath $sshPath -ArgumentList $svArgs -RedirectStandardOutput $svOutLog -RedirectStandardError $svErrLog -NoNewWindow -PassThru
    for ($i = 0; $i -lt 30; $i++) {
      $combined = ""
      if (Test-Path $svOutLog) { $combined += (Get-Content $svOutLog -Raw -Encoding UTF8 -ErrorAction SilentlyContinue) }
      if (Test-Path $svErrLog) { $combined += "`n" + (Get-Content $svErrLog -Raw -Encoding UTF8 -ErrorAction SilentlyContinue) }
      if ($combined -match 'https://[a-zA-Z0-9.-]+\.(serveo\.net|serveousercontent\.com)') {
        $result.PublicBase = $Matches[0]
        $result.Process = $svProc
        $result.Label = "Serveo SSH HTTPS Tunnel"
        return $result
      }
      if ($svProc.HasExited) { break }
      Start-Sleep -Milliseconds 500
    }
    if ($svProc -and -not $svProc.HasExited) {
      Stop-Process -Id $svProc.Id -Force -ErrorAction SilentlyContinue
    }
  }

  return $result
}

function Sync-PairingState {
  param(
    [int]$ActivePort,
    [string]$Token,
    [string]$PublicBase,
    [string]$TunnelLabel
  )
  if (-not $PublicBase) { return $null }
  $mobileUrl = "$PublicBase/?token=$Token"
  try {
    $pairPayload = @{ publicBase = $PublicBase; tunnelLabel = $TunnelLabel } | ConvertTo-Json -Compress
    Invoke-RestMethod -Uri "http://127.0.0.1:$ActivePort/api/pairing" -Method Post -Headers @{ Authorization = "Bearer $Token" } -ContentType "application/json" -Body $pairPayload -TimeoutSec 5 | Out-Null
  } catch { }
  try {
    node (Join-Path $Root "server\dist\qr.js") $mobileUrl $pairHtml | Out-Null
  } catch { }
  return $mobileUrl
}

try {
  New-Item -ItemType Directory -Force -Path (Join-Path $Root "logs") | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $Root "data") | Out-Null

  # Ensure builds exist
  if (-not (Test-Path (Join-Path $Root "server\dist\index.js"))) {
    Write-Host "[Build] 正在编译服务端..." -ForegroundColor Cyan
    npm --prefix (Join-Path $Root "server") run build
    if ($LASTEXITCODE -ne 0) { throw "服务端编译失败" }
  }
  if (-not (Test-Path (Join-Path $Root "web\dist\index.html"))) {
    Write-Host "[Build] 正在编译手机端 Web UI..." -ForegroundColor Cyan
    npm --prefix (Join-Path $Root "web") run build
    if ($LASTEXITCODE -ne 0) { throw "前端编译失败" }
  }

  $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
  if ($Port -gt 0) {
    $env:BRIDGE_PORT = "$Port"
  }

  # Best-effort: start Antigravity shared CLI server so desktop `agy --hub` / `agy -r` shares live session state
  $agyCmd = Get-Command agy -ErrorAction SilentlyContinue
  if ($agyCmd) {
    try {
      & $agyCmd.Source server start *> $null
      Write-Host "[Antigravity] 已确保共享 CLI 服务运行（电脑端可用 agy --hub / agy -r 接管）" -ForegroundColor DarkGray
    } catch { }
  }

  Write-Host "[Server] 正在启动本地桥接网关..." -ForegroundColor Cyan
  $serverProc = Start-Process -FilePath "node" -ArgumentList "`"$(Join-Path $Root 'server\dist\index.js')`"" -WorkingDirectory $Root -NoNewWindow -PassThru

  # Wait for /api/health
  $cfgPath = Join-Path $Root "config.local.json"
  $ready = $false
  $activePort = if ($Port -gt 0) { $Port } else { 8787 }
  for ($i = 0; $i -lt 30; $i++) {
    if ($serverProc.HasExited) { throw "网关进程异常退出 (exit $($serverProc.ExitCode))" }
    if (Test-Path $cfgPath) {
      $cfgTemp = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($cfgTemp.port) { $activePort = [int]$cfgTemp.port }
    }
    try {
      $res = Invoke-RestMethod -Uri "http://127.0.0.1:$activePort/api/health" -TimeoutSec 2
      if ($res.ok) { $ready = $true; break }
    } catch { }
    Start-Sleep -Milliseconds 400
  }
  if (-not $ready) { throw "本地网关启动超时 (http://127.0.0.1:$activePort)" }

  $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $token = $cfg.accessToken
  $localUrl = "http://127.0.0.1:$activePort/?token=$token"
  $desktopLiveUrl = "http://127.0.0.1:$activePort/?token=$token&desktop=1&pair=1"

  $tunnelRes = Start-BridgeTunnel -Cfg $cfg -ActivePort $activePort -Mode $Tunnel
  $tunnelProc = $tunnelRes.Process
  $publicBase = $tunnelRes.PublicBase
  $tunnelLabel = $tunnelRes.Label

  Write-Host ""
  Write-Host "==========================================================" -ForegroundColor Green
  Write-Host "  双模工作台已就绪！（Codex x Antigravity 手机远程桥接）" -ForegroundColor Green
  Write-Host "==========================================================" -ForegroundColor Green
  Write-Host "  电脑本地地址: $localUrl" -ForegroundColor Gray

  if ($publicBase) {
    $mobileUrl = Sync-PairingState -ActivePort $activePort -Token $token -PublicBase $publicBase -TunnelLabel $tunnelLabel
    Write-Host "  公网隧道通道: $tunnelLabel" -ForegroundColor Cyan
    Write-Host "  手机公网地址: $mobileUrl" -ForegroundColor Yellow
    if ($tunnelLabel -like "*Serveo*") {
      Write-Host "  提示：首次在手机浏览器打开 Serveo 链接时，如出现安全确认页点「继续」即可。" -ForegroundColor DarkYellow
    }
    Write-Host ""
    Write-Host "  正在生成备用扫码页并打开电脑端实时工作台..." -ForegroundColor Cyan
    Write-Host ""
    Start-Process $desktopLiveUrl
    Write-Host "  电脑端实时工作台已打开（手机连上后二维码会自动收起，实时同步对话与思维链）" -ForegroundColor Green
    Write-Host ""
    Write-Host "  只要电脑不关机、本窗口不关闭，上述二维码与链接持续有效；可复制地址或保存二维码截图发给手机备用。" -ForegroundColor Cyan
    Write-Host "  提示：出门前保持本窗口开启；按 Ctrl+C 可安全退出并恢复休眠。" -ForegroundColor DarkGray
  } else {
    Start-Process $desktopLiveUrl
    Write-Host "  未能建立公网隧道，已打开本地工作台；将在后台继续尝试自动重连..." -ForegroundColor Red
  }

  $backoffSchedule = @(3, 6, 15, 30)
  $backoffIdx = 0

  while (-not $serverProc.HasExited) {
    if ($tunnelProc -and -not $tunnelProc.HasExited) {
      Start-Sleep -Seconds 2
      $backoffIdx = 0
      continue
    }

    if ($publicBase) {
      Write-Host "[Tunnel] 检测到公网隧道意外断开，正在自动重连..." -ForegroundColor Yellow
    } else {
      Write-Host "[Tunnel] 正在尝试重新建立公网隧道..." -ForegroundColor Yellow
    }

    $waitSec = $backoffSchedule[[Math]::Min($backoffIdx, $backoffSchedule.Length - 1)]
    $backoffIdx += 1

    try {
      $nextRes = Start-BridgeTunnel -Cfg $cfg -ActivePort $activePort -Mode $Tunnel -SilentFallback
      if ($nextRes.PublicBase) {
        $tunnelProc = $nextRes.Process
        $tunnelLabel = $nextRes.Label
        $newPublicBase = $nextRes.PublicBase
        $newMobileUrl = Sync-PairingState -ActivePort $activePort -Token $token -PublicBase $newPublicBase -TunnelLabel $tunnelLabel

        if ($newPublicBase -eq $publicBase) {
          Write-Host "[Tunnel] 公网隧道已自动恢复，原二维码与连接地址继续有效：$newPublicBase" -ForegroundColor Green
        } else {
          $publicBase = $newPublicBase
          Write-Host "[Tunnel] 公网隧道已重新建立（新地址）：$newMobileUrl" -ForegroundColor Yellow
        }
        $backoffIdx = 0
        continue
      }
    } catch {
      Write-Host "[Tunnel] 重连失败：$($_.Exception.Message)" -ForegroundColor DarkYellow
    }

    Start-Sleep -Seconds $waitSec
  }
} finally {
  Write-Host "`n[Cleanup] 正在停止服务并恢复电源设置..." -ForegroundColor DarkGray
  if ($tunnelProc -and -not $tunnelProc.HasExited) {
    Stop-Process -Id $tunnelProc.Id -Force -ErrorAction SilentlyContinue
  }
  if ($serverProc -and -not $serverProc.HasExited) {
    Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
  }
  Remove-Item $pairHtml -Force -ErrorAction SilentlyContinue
  try {
    [BridgePower]::SetThreadExecutionState([BridgePower]::ES_CONTINUOUS) | Out-Null
  } catch { }
}
