# Agent Mobile Bridge（双模工作台 · Codex × Antigravity）

[![CI](https://github.com/zzqzzqzzq99/agent-mobile-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/zzqzzqzzq99/agent-mobile-bridge/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/zzqzzqzzq99/agent-mobile-bridge?color=10b981)](https://github.com/zzqzzqzzq99/agent-mobile-bridge/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-6366f1.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178c6.svg)](https://www.typescriptlang.org/)
[![Android](https://img.shields.io/badge/Android-Capacitor%206%20APK-3ddc84.svg)](https://github.com/zzqzzqzzq99/agent-mobile-bridge/releases/latest)

一个本地优先、免 VPN 的**跨厂商双 AI 编码 Agent 统一控制面** —— 将 **OpenAI Codex** 与 **Google Antigravity (`agy`)** 揉进同一个工作区，支持在 **Android 原生 App** 与 **电脑实时工作台** 中平等切换、共享上下文、并行竞技与自动互审，完整复用本机原有订阅与登录态。

---

## ✨ 核心特性（v0.5.0）

- **🧠 无感双向增量上下文同步（Shared Brain）**：房间级双同步水位线（`codexSyncedMessageId` / `agySyncedMessageId`）—— 直接切换 `Codex` ↔ `Antigravity` 就像换模型一样，自动增量注入另一方新增对话、工具操作与 `git status`，绝不重复灌入自身原生历史。
- **⚔️ Git Worktree 并行沙箱竞技场（`worktree_arena`）**：同时为 Codex 与 Antigravity 创建独立 `git worktree` 分支并行实现同一需求，主工作区零污染；完成后直观展示双方改动文件数、`+insertions / -deletions` 与彩色 Unified Diff，支持**一键合并胜者分支并自动清理全部沙箱**。
- **🔁 自动互审闭环状态机（`auto_review_loop`）**：`Codex 实现 → Antigravity 严格审查 (VERDICT: APPROVED | CHANGES_REQUESTED) → Codex 自动修复`（最多 2 轮），全程可中断、留存审计日志。
- **🔎 模型 & 推理强度完全透明**：实时追踪 `thread/start` / `thread/resume` / `model/rerouted`，每条消息直接标注实际模型名（如 `gpt-6.3-astra`）、推理强度与自动同步条数；输入栏支持一键切换推理强度（`默认 / 快 / 中 / 深 / 极深`）。
- **🖥️ 轻量单窗口快照监控 & Win32 远程排窗**：按需展开 ~40KB JPEG 窗口快照（支持主屏幕或锁定 `Antigravity` / `Codex (chatgpt.exe)` 单窗口），点击全屏双指缩放，内置「双AI并排 / 置顶 / 收起扫码页」远程窗控与防休眠保护。
- **📱 Android 原生 APK & 免 VPN 双隧道容灾**：Capacitor 6 原生打包 + 内置相机扫码器；针对 Android 单 VPN 槽位冲突，优先使用 Cloudflare Tunnel，触发 `429` 限流时自动回退至 Windows 内置 OpenSSH `serveo.net` HTTPS 隧道。

---

## 🏗️ 系统架构

```mermaid
flowchart TB
    subgraph Clients["客户端层（实时 WebSocket 双向同步）"]
        APK["Android 原生 App<br/>Capacitor 6 + 内置扫码器"]
        Desk["电脑端实时工作台<br/>http://127.0.0.1:8787"]
    end

    subgraph Tunnel["公网穿透容灾层（免 VPN）"]
        CF["Cloudflare Tunnel"]
        SV["Serveo SSH HTTPS<br/>429 自动回退"]
    end

    subgraph Gateway["Windows 本地编排网关 (Node.js + TS, 127.0.0.1)"]
        Auth["Bearer Token / 限流鉴权"]
        Orch["Orchestrator 编排引擎<br/>水位线同步 / 互审闭环 / 写锁"]
        Arena["Git Worktree Arena<br/>隔离分支 / Diff 指标 / 一键合入"]
        Screen["Screen & Window Control<br/>node-screenshots + Pillow + Win32"]
        Store["Store & Project Journal<br/>rooms.json + .agent-bridge/WORKLOG.md"]
    end

    subgraph Runtimes["本地 AI Agent 运行时（复用桌面登录态）"]
        Codex["codex app-server<br/>双向 JSON-RPC 2.0"]
        Agy["agy CLI<br/>NDJSON stream-json"]
    end

    APK -->|HTTPS / WSS| CF
    CF -.->|429 fallback| SV
    CF --> Auth
    SV --> Auth
    Desk --> Auth
    Auth --> Orch
    Auth --> Screen
    Orch --> Store
    Orch --> Arena
    Orch --> Codex
    Orch --> Agy
    Arena --> Codex
    Arena --> Agy
```

### 双水位线增量同步与沙箱竞技场流程

```mermaid
sequenceDiagram
    participant U as User (Android / Desktop)
    participant G as Orchestrator Gateway
    participant A as Antigravity (agy)
    participant C as Codex (app-server)
    participant W as Git Worktree Arena

    U->>G: Turn 1 (@agy): 给出方案 / 约定暗号
    G->>A: 执行（无冗余同步）
    A-->>G: 回复完成 → 更新 agySyncedMessageId

    U->>G: Turn 2 (直接切 @codex): 按方案实现
    G->>G: 计算 Codex 水位线后的增量对话 + git status
    G->>C: 自动注入增量上下文 + 新指令
    C-->>G: 返回实际模型/推理强度 + 代码改动 → 更新 codexSyncedMessageId

    U->>G: 启动「沙箱竞技场」
    G->>W: 创建 arena/*/codex 与 arena/*/antigravity
    par 并行实现（主分支零污染）
        G->>C: Codex Worktree
        G->>A: Antigravity Worktree
    end
    W-->>U: 并列统计 (+add / -del) + 彩色 Diff 对比
    U->>G: 一键采纳胜者合并
    G->>W: merge --no-ff & 清理全部临时 worktree/分支
```

---

## 📊 与现有方案定位对比

| 方案 | 层级定位 | 跨厂商平等切换 | 无感增量上下文 | Git Worktree 并行 | Android 免 VPN | 窗口快照/排窗 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **Agent Mobile Bridge** | 跨厂商统一控制面 | ✅ | ✅ 双水位线 | ✅ 含一键合入 | ✅ 双隧道容灾 | ✅ |
| 官方 App（Codex / AGY） | 单厂原生遥控 | ❌ | ❌ | 部分 | ✅ | ❌ |
| Orca / T3 Code | 开源多 Agent ADE | 多标签并行 | ❌ | ✅ | 视配置 | ❌ |
| Grok Bot / 云端群聊 | 云端常驻协作 | 偏云端沙箱 | 频道共享 | ❌ | ✅ | ❌ |
| RustDesk / Moonlight | 远程桌面串流 | 桌面操作 | - | - | 需组网/中继 | 整屏视频流 |

---

## 🚀 快速开始

### 1. 前置依赖（Windows）
- **Node.js 20+** 与 **Git**
- **OpenAI Codex CLI**：`npm install -g @openai/codex`（先确认 `codex login status` 已登录）
- **Google Antigravity CLI (`agy`)**：按官方文档安装（默认 `%LOCALAPPDATA%\agy\bin\agy.exe`）
- **cloudflared**（可选）：`winget install Cloudflare.cloudflared`
- **Python + Pillow**（可选，用于进一步压缩窗口快照及 Win32 远程排窗；不在 `PATH` 可在 `config.local.json` 中设置 `"pythonPath"`）

### 2. 安装依赖、构建与运行测试
```powershell
npm run install:all
npm run build
npm test
```

### 3. 一键启动电脑端
双击仓库根目录的 [`启动手机远程桥接.bat`](./启动手机远程桥接.bat)（或运行 [`start-bridge.ps1`](./start-bridge.ps1)）：
- 自动开启 Windows 防休眠保护（关闭窗口 / `Ctrl+C` 自动恢复）
- 启动本地网关（`127.0.0.1:8787`），首次启动在 `config.local.json` 生成随机访问密钥
- 建立公网隧道并在电脑端打开**实时同步工作台 + 高清白底 SVG 二维码**（支持 `-Tunnel serveo` 或 `-Tunnel cloudflare`）

### 4. 连接 Android 手机
- **推荐（原生 App）**：从 GitHub [Releases](https://github.com/zzqzzqzzq99/agent-mobile-bridge/releases/latest) 下载最新 `agent-mobile-bridge-v0.5.0.apk` 安装 → 打开 App 点 **「扫码连接电脑」**。
- **免安装（PWA）**：Android Chrome / Edge 扫码打开 → 菜单选「添加到主屏幕」。

---

## 🧪 自动化测试与 CI

项目使用 Node.js 内置 `node:test` 与 `node:assert/strict` 构建零外部测试框架依赖的测试套件，并接入 **GitHub Actions CI**（每次 `push` / `PR` 自动验证服务端构建、全部单测/集成测与前端构建）：

- `server/test/auth.test.ts`：常量时间 Token 校验、多渠道提取与 429 防爆破限流
- `server/test/orchestrator.test.ts`：`@mention` 路由、双水位线增量上下文同步、审查结论解析、多轮 `auto_review_loop` 自动终止
- `server/test/worktreeArena.test.ts`：真实临时 Git 仓库创建隔离 worktree、并发修改、Diff 指标统计、胜者 `--no-ff` 合并与零残留清理

```powershell
npm test
```

---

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

---

## 🔧 进阶配置（可选）

### 1. 绑定固定域名（Cloudflare Named Tunnel）
```json
// config.local.json
{
  "tunnelName": "your-tunnel-name",
  "tunnelUrl": "https://your-domain.example.com"
}
```

### 2. 开启两家 Agent 自主互调（MCP）
项目内置 [`server/src/mcp/bridge-mcp.ts`](./server/src/mcp/bridge-mcp.ts)（`server/dist/mcp/bridge-mcp.js`，提供 `ask_codex` / `ask_antigravity` 工具），按需注册到 `~/.codex/config.toml` 或 `~/.gemini/config/mcp_config.json`。

## 🔒 安全说明

- 本地网关严格绑定 `127.0.0.1`，所有 `/api/*`（除 `/api/health`）与 `/ws` 均校验随机密钥并内置失败限流。
- `config.local.json`、`data/`、`logs/`、`.agent-bridge/`、`*.apk` 均已加入 `.gitignore`。
- 支持 `POST /api/token/rotate` 轮换密钥（旧设备立即失效）。

## 📄 License

[MIT](./LICENSE)
