# Agent Mobile Bridge（双模工作台 · Codex × Antigravity）

出门在外用 **Android 手机（4G/5G 互联网）** 随时操控并协同家里 Windows 电脑上的 **OpenAI Codex** 与 **Google Antigravity (`agy`)** —— 复用桌面端原有登录态与配额，无需公网 IP、无需在手机上开 VPN。

## ✨ 核心亮点

- **单选秒切**：同一工作区随时切换 Codex 或 Antigravity（各自保留独立会话上下文），也支持输入 `@codex` / `@agy` 快捷路由
- **一键转交（Handoff）**：在任意一条回答下方点「转交 Antigravity / 转交 Codex」，自动附带上一阶段结论 + 当前 `git status --short` + `git diff --stat`
- **内置协同流水线**：
  - `规划 → 实现`：Antigravity 只读分析出方案 → 自动交接给 Codex 实施
  - `实现 → 审查`：Codex 完成改动 → 自动交接给 Antigravity 审查 diff 和潜在问题
  - `双模对比`：两者只读并行分析同一问题，方便对比方案
- **电脑近期工作同步**：侧边栏直接列出 Codex 桌面端历史会话（通过 `thread/resume` 原生续聊）以及 Antigravity 桌面端 / CLI 近期进度（导入对话记录，一键继续或转交）
- **可折叠电脑监控小屏 + 远程切窗**：顶部一键展开轻量 JPEG 快照小屏，支持主屏幕或单独锁定 Antigravity / Codex 窗口，内置「双AI并排 / Antigravity置顶 / Codex置顶 / 收起扫码页」快捷按钮，3 秒自动刷新、点击全屏双指放大，收起后零流量
- **远程审批 & Git Diff**：Codex 请求执行命令或修改文件时，手机端弹出「允许一次 / 本会话允许 / 拒绝」卡片并震动提醒；右上角一键查看 `git status` 与彩色 `git diff`
- **原生 Android App（Capacitor 6）**：内置摄像头扫码器，独立 App 切屏不丢，域名变化时点顶部「扫码重连」1 秒更新
- **零 VPN 冲突公网穿透**：优先走 **Cloudflare Tunnel**；当临时域名触发 429 限流时自动回退至 Windows 内置 OpenSSH **`serveo.net` HTTPS 隧道**

## 🏗️ 架构概览

```text
[Android App (Capacitor 6 / PWA)]
       │  HTTPS / WSS (Bearer Token 鉴权 + 断线重连)
       ▼
[公网加密隧道：Cloudflare Tunnel / Serveo SSH 自动回退]
       │
       ▼
[Windows 本地编排网关 (Node.js + TypeScript, 仅绑定 127.0.0.1:8787)]
   ├── Codex Adapter        ──▶ codex app-server (stdio JSON-RPC 2.0, 复用桌面登录态)
   ├── Antigravity Adapter  ──▶ agy CLI (stream-json, 复用桌面登录态)
   ├── Recent Sessions      ──▶ Codex thread/list+read & Antigravity brain/CLI 进度
   ├── Screen Monitor       ──▶ node-screenshots (窗口/屏幕) + Pillow 可选压缩
   └── Orchestrator         ──▶ 单选 / 一键转交 / 协同流水线 / 工作区写锁
```

## 🚀 快速开始

### 1. 前置依赖（Windows）
- **Node.js 20+** 与 **Git**
- **OpenAI Codex CLI**：`npm install -g @openai/codex`（先确认 `codex login status` 已登录）
- **Google Antigravity CLI (`agy`)**：按官方文档安装（默认路径 `%LOCALAPPDATA%\agy\bin\agy.exe`）
- **cloudflared**（可选，用于 Cloudflare Tunnel）：`winget install Cloudflare.cloudflared`
- **Python + Pillow**（可选，用于将监控快照进一步压缩至 ~40KB）：如路径不在 `PATH`，可在 `config.local.json` 中设置 `"pythonPath"`

### 2. 安装依赖并构建
```powershell
npm run install:all
npm run build
```

### 3. 一键启动电脑端
双击仓库根目录的 [`启动手机远程桥接.bat`](./启动手机远程桥接.bat)（或运行 [`start-bridge.ps1`](./start-bridge.ps1)）：
- 自动开启 Windows 防休眠保护（关闭窗口 / `Ctrl+C` 自动恢复）
- 自动启动本地网关（`127.0.0.1:8787`），首次启动生成随机访问密钥至 `config.local.json`
- 自动建立公网加密隧道并在浏览器弹出**高清白底 SVG 二维码页面**（可加 `-Tunnel serveo` 或 `-Tunnel cloudflare` 手动指定通道）

### 4. 连接 Android 手机
- **推荐（原生 App）**：前往 GitHub [Releases](../../releases) 下载最新 `agent-mobile-bridge-v0.2.0.apk` 安装，打开 App 点 **「扫码连接电脑」** 扫一下浏览器弹出的二维码即可。
- **免安装（PWA）**：直接用 Android Chrome / Edge 扫码打开 → 菜单选「添加到主屏幕」。

> 注：若使用 `serveo.net` 备用通道且手机浏览器首次出现安全提示页，点击继续即可。使用「监控小屏」时需保持电脑**未锁屏**（可以关显示器息屏）。

## 🛠️ 自行打包 Android APK

需要 **JDK 17** 与 **Android SDK (`platforms;android-35`)**：

```powershell
cd web
npm run build
npx cap sync android
cd android
.\gradlew.bat assembleDebug
# 产物位于 web\android\app\build\outputs\apk\debug\app-debug.apk
```

## 🔧 进阶配置（可选）

### 1. 绑定固定域名（重启免重新扫码）
创建一个 Cloudflare Named Tunnel 后，在本地 `config.local.json` 中添加：
```json
{
  "tunnelName": "your-tunnel-name",
  "tunnelUrl": "https://your-domain.example.com"
}
```

### 2. 开启两家 Agent 自主互调（MCP）
项目内置 [`server/src/mcp/bridge-mcp.ts`](./server/src/mcp/bridge-mcp.ts)（编译后为 `server/dist/mcp/bridge-mcp.js`，提供 `ask_codex` / `ask_antigravity` 工具），按需手动注册到 `~/.codex/config.toml` 或 `~/.gemini/config/mcp_config.json`：

```toml
# ~/.codex/config.toml 示例
[mcp_servers.agent_bridge]
command = "node"
args = ["<project-dir>\\server\\dist\\mcp\\bridge-mcp.js"]
```

```json
// ~/.gemini/config/mcp_config.json 示例
{
  "mcpServers": {
    "agent_bridge": {
      "command": "node",
      "args": ["<project-dir>\\server\\dist\\mcp\\bridge-mcp.js"]
    }
  }
}
```

## 🔒 安全说明

- 本地网关严格绑定 `127.0.0.1`，不直接暴露局域网端口。
- 首次运行生成的 `config.local.json`、`data/`、`logs/`、`*.apk` 均已加入 `.gitignore`，请勿提交或分享自己的访问密钥。
- 若怀疑密钥泄露，可调用 `POST /api/token/rotate`（需带原密钥）或删除 `config.local.json` 中的 `accessToken` 后重启服务。

## 📄 License

[MIT](./LICENSE)
