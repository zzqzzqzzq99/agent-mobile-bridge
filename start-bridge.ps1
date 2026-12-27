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

try {
  New-Item -ItemType Directory -Force -Path (Join-Path $Root "logs") | Out-Null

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

  $publicBase = $null
  $tunnelLabel = ""

  # 1) Cloudflare Named Tunnel (if configured)
  if ($cfg.tunnelName) {
    $cfPath = $cfg.cloudflaredPath
    if (-not $cfPath -or -not (Test-Path $cfPath)) {
      $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
      if ($cmd) { $cfPath = $cmd.Source }
    }
    if (-not $cfPath -or -not (Test-Path $cfPath)) {
      throw "未找到 cloudflared.exe，无法启动已配置的 Named Tunnel ($($cfg.tunnelName))"
    }
    Write-Host "[Tunnel] 正在启动 Cloudflare Named Tunnel ($($cfg.tunnelName))..." -ForegroundColor Cyan
    $tunnelProc = Start-Process -FilePath $cfPath -ArgumentList @("tunnel", "run", $cfg.tunnelName) -RedirectStandardError $cfErrLog -RedirectStandardOutput $cfOutLog -NoNewWindow -PassThru
    $publicBase = $cfg.tunnelUrl
    $tunnelLabel = "Cloudflare Named Tunnel"
  } else {
    # 2) Try Cloudflare Quick Tunnel when mode is 'auto' or 'cloudflare'
    if ($Tunnel -eq 'auto' -or $Tunnel -eq 'cloudflare') {
      $cfPath = $cfg.cloudflaredPath
      if (-not $cfPath -or -not (Test-Path $cfPath)) {
        $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
        if ($cmd) { $cfPath = $cmd.Source }
      }
      if ($cfPath -and (Test-Path $cfPath)) {
        if (Test-Path $cfErrLog) { Remove-Item $cfErrLog -Force -ErrorAction SilentlyContinue }
        if (Test-Path $cfOutLog) { Remove-Item $cfOutLog -Force -ErrorAction SilentlyContinue }
        Write-Host "[Tunnel] 正在尝试建立 Cloudflare 临时公网隧道..." -ForegroundColor Cyan
        $cfProc = Start-Process -FilePath $cfPath -ArgumentList @("tunnel", "--url", "http://127.0.0.1:$activePort", "--no-autoupdate") -RedirectStandardError $cfErrLog -RedirectStandardOutput $cfOutLog -NoNewWindow -PassThru
        $cfFailedReason = $null
        for ($i = 0; $i -lt 40; $i++) {
          if (Test-Path $cfErrLog) {
            $txt = Get-Content $cfErrLog -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
            if ($txt -match 'https://[a-zA-Z0-9-]+\.trycloudflare\.com') {
              $publicBase = $Matches[0]
              $tunnelProc = $cfProc
              $tunnelLabel = "Cloudflare Quick Tunnel"
              break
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

        if (-not $publicBase) {
          if ($cfProc -and -not $cfProc.HasExited) {
            Stop-Process -Id $cfProc.Id -Force -ErrorAction SilentlyContinue
          }
          if ($Tunnel -eq 'cloudflare') {
            throw ($cfFailedReason -or '未能建立 Cloudflare 临时隧道')
          }
          Write-Host "[Tunnel] $($cfFailedReason)，自动切换至内置 SSH HTTPS 隧道 (serveo.net)..." -ForegroundColor Yellow
        }
      } elseif ($Tunnel -eq 'cloudflare') {
        throw "未找到 cloudflared.exe，请先安装：winget install Cloudflare.cloudflared"
      }
    }

    # 3) Fallback (or explicit) Serveo SSH HTTPS Tunnel
    if (-not $publicBase -and ($Tunnel -eq 'auto' -or $Tunnel -eq 'serveo')) {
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
      Write-Host "[Tunnel] 正在建立内置 SSH HTTPS 隧道 (serveo.net)..." -ForegroundColor Cyan
      $svArgs = @(
        "-T",
        "-o", "StrictHostKeyChecking=no",
        "-o", "ServerAliveInterval=30",
        "-o", "ConnectTimeout=10",
        "-o", "ExitOnForwardFailure=yes",
        "-R", "80:127.0.0.1:$activePort",
        "serveo.net"
      )
      $svProc = Start-Process -FilePath $sshPath -ArgumentList $svArgs -RedirectStandardOutput $svOutLog -RedirectStandardError $svErrLog -NoNewWindow -PassThru
      for ($i = 0; $i -lt 30; $i++) {
        $combined = ""
        if (Test-Path $svOutLog) { $combined += (Get-Content $svOutLog -Raw -Encoding UTF8 -ErrorAction SilentlyContinue) }
        if (Test-Path $svErrLog) { $combined += "`n" + (Get-Content $svErrLog -Raw -Encoding UTF8 -ErrorAction SilentlyContinue) }
        if ($combined -match 'https://[a-zA-Z0-9.-]+\.(serveo\.net|serveousercontent\.com)') {
          $publicBase = $Matches[0]
          $tunnelProc = $svProc
          $tunnelLabel = "Serveo SSH HTTPS Tunnel"
          break
        }
        if ($svProc.HasExited) { break }
        Start-Sleep -Milliseconds 500
      }
      if (-not $publicBase -and $svProc -and -not $svProc.HasExited) {
        Stop-Process -Id $svProc.Id -Force -ErrorAction SilentlyContinue
      }
    }
  }

  Write-Host ""
  Write-Host "==========================================================" -ForegroundColor Green
  Write-Host "  双模工作台已就绪！（Codex x Antigravity 手机远程桥接）" -ForegroundColor Green
  Write-Host "==========================================================" -ForegroundColor Green
  Write-Host "  电脑本地地址: $localUrl" -ForegroundColor Gray

  if ($publicBase) {
    $mobileUrl = "$publicBase/?token=$token"
    try {
      $pairPayload = @{ publicBase = $publicBase; tunnelLabel = $tunnelLabel } | ConvertTo-Json -Compress
      Invoke-RestMethod -Uri "http://127.0.0.1:$activePort/api/pairing" -Method Post -Headers @{ Authorization = "Bearer $token" } -ContentType "application/json" -Body $pairPayload -TimeoutSec 5 | Out-Null
    } catch { }
    Write-Host "  公网隧道通道: $tunnelLabel" -ForegroundColor Cyan
    Write-Host "  手机公网地址: $mobileUrl" -ForegroundColor Yellow
    if ($tunnelLabel -like "*Serveo*") {
      Write-Host "  提示：首次在手机浏览器打开 Serveo 链接时，如出现安全确认页点「继续」即可。" -ForegroundColor DarkYellow
    }
    Write-Host ""
    Write-Host "  正在生成备用扫码页并打开电脑端实时工作台..." -ForegroundColor Cyan
    Write-Host ""
    node (Join-Path $Root "server\dist\qr.js") $mobileUrl $pairHtml
    Start-Process $desktopLiveUrl
    Write-Host "  电脑端实时工作台已打开（手机连上后二维码会自动收起，实时同步对话与思维链）" -ForegroundColor Green
    Write-Host ""
    Write-Host "  提示：出门前保持本窗口开启；按 Ctrl+C 可安全退出并恢复休眠。" -ForegroundColor DarkGray
  } else {
    Start-Process $desktopLiveUrl
    Write-Host "  未能建立公网隧道，已打开本地工作台；请检查 logs\cloudflared-err.log 或 logs\serveo-err.log" -ForegroundColor Red
  }

  while (-not $serverProc.HasExited -and (-not $tunnelProc -or -not $tunnelProc.HasExited)) {
    Start-Sleep -Seconds 2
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
