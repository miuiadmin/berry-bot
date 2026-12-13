# Berry Bot

> 跨端 AI 编程代理工作台与移动伴侣 —— 统一管理 **Hub · Runner/CLI · Web · Berry-HAPI Android · iOS**。

[![Release](https://img.shields.io/github/v/release/miuiadmin/berry-bot?display_name=tag)](https://github.com/miuiadmin/berry-bot/releases/latest)
[![API Version](https://img.shields.io/badge/API-v1-2ea44f)](docs/VERSIONING.md)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)

Berry Bot 让你在手机、平板与浏览器中随时随地操控运行在自有开发机上的 AI 编程代理（**DSH / Claude Code / Codex / OpenCode / Gemini / Cursor** 等），提供自托管 Hub、多机 Runner 调度、零闪烁原生 Android 客户端与可验证的底层时间线同步引擎。

---

## 核心特性

### 1. 统一版本与独立 API 契约（Unified Versioning & API Version）
- **四端统一版本号**：Hub、Runner/CLI、Web、Berry-HAPI Android（含 Web Shell / iOS）共享同一套语义化版本号（从 **`v0.1.0`** 重新出发），一次发版同步产出全平台可执行文件与签名 APK。
- **独立 `API 版本`（当前 `v1`）**：将应用演进版本与 Hub ↔ Runner ↔ Client 的通信契约解耦。`/health` 响应体、HTTP 响应头 `X-Berry-Api-Version`、`hapi --version` 以及 Web / Android「关于」页均明确展示 `API Version`。详见 [`docs/VERSIONING.md`](docs/VERSIONING.md)。

### 2. Berry-HAPI 原生 Android 客户端（`com.berry.hapi`）
- **进入会话零闪烁**：LRU 详情保活、首帧同步快照与跨会话共享 Markdown 缓存、视口收缩同帧锚底，杜绝进入对话时的标题空态、骨架闪屏、裸 Markdown 闪烁与列表回弹。
- **可验证时间线同步引擎**：双游标 `verifiedThrough` vs `observedHead` 防止 SSE 跳帧误认证；5 MiB 分离阅读投影 `PinnedHistory` 实现长历史零网络往返翻页与后台活尾并发追赶；常驻前景 Turn-End 对账（运行 5s / 空闲 15s + 停笔 250ms 自动补齐）；独立预热缓存池与前台让路调度。
- **精致即时通讯级发送与消息操作**：弹簧上浮飞入发消息动效、气泡左侧投递加载圈与 iOS 风格红色 `!` 一键重发、底部操作栏内联失败原因，以及面向用户消息与助手回复的**编辑、重发与底层上下文删除**。

### 3. 底层上下文级消息删除（DSH & Claude Code）
- 提供独立接口 `POST /api/sessions/:id/messages/:messageId/delete`（支持 `dryRun` 影响预览与 `expectedEpoch` 乐观锁），不仅从 Hub 数据库清除记录，还同步改写底层 Agent 上下文（DSH 原生 `surfaceOp: replace` 折叠、Claude Code JSONL 原子重写与 `parentUuid` 重连），保证被删消息不会再出现在后续模型上下文中。

### 4. 自托管 Hub 与多机 Runner
- **单二进制部署**：Hub、Runner/CLI 与内嵌 Web 前端编译为无外部依赖的独立可执行文件（Linux x64/arm64、macOS arm64/x64、Windows x64），并已移除内嵌 WireGuard/tunwg 隧道组件。
- **多代理与多机协同**：支持多台开发机同时在线注册、远程目录浏览、跨机模型中继、会话分支/回退、定时与重复任务、语音与附件传输。

---

## 仓库结构

```text
berry-bot/
├── shared/        # @hapi/protocol — 统一版本号、API_VERSION、协议 Schema 与共享类型
├── hub/           # 自托管 Hub 服务（HTTP API、SSE、SQLite 持久化、RPC 网关与同步引擎）
├── cli/           # Runner 与 CLI（DSH / Claude Code / Codex / OpenCode / Gemini 等代理适配）
├── web/           # React + Vite Web / PWA 前端（内嵌进 Hub 单二进制）
├── android/       # Berry-HAPI 原生 Android 客户端（Kotlin + Jetpack Compose）
├── android-web/   # Android WebView 轻量外壳（run.hapi.web）
├── ios/           # 原生 iOS / macOS Catalyst 客户端
├── deploy/        # 生产 Hub 原子换装（swap-hub.sh）与六步验收脚本（acceptance-restart.sh）
└── docs/          # 协议契约、版本规范与架构设计文档
```

---

## 快速开始

### 1. 下载正式发行版
前往 [**Releases**](https://github.com/miuiadmin/berry-bot/releases/latest) 获取对应平台的二进制与签名 APK：
- `hapi-linux-x64-baseline` / `hapi-linux-arm64` — Linux Hub & Runner
- `hapi-darwin-arm64` / `hapi-darwin-x64` — macOS Runner & CLI
- `hapi-windows-x64.exe` — Windows CLI
- `berry-hapi-android-<version>-<versionCode>.apk` — Berry-HAPI 原生 Android 客户端
- `checksums.sha256` — 全量产物的 SHA-256 校验清单

### 2. 启动 Hub 与 Runner
```bash
# 查看统一版本与 API 版本
hapi --version
# -> hapi version: 0.1.0 (api v1)

# 在服务器启动 Hub（默认端口 3006）
hapi hub

# 在开发机启动常驻 Runner
hapi runner start --workspace-root ~/code
```

### 3. 本地开发与测试
需要 [Bun](https://bun.sh/)（>= 1.3）与 JDK 21（Android 构建）：

```bash
# 安装依赖
bun install

# 类型检查与测试
bun run typecheck:hub && bun run typecheck:cli && bun run typecheck:web
bun run test:shared
bun run test:hub
bun run test:cli
bun run test:web

# Android 单元测试与构建
cd android
./gradlew :core:protocol:test :core:data:testDebugUnitTest :app:testDebugUnitTest :app:assembleDebug
```

---

## 代码引用与致谢（Attribution）

本项目为独立维护的仓库，基础架构与核心协议实现**引用并衍生自开源项目 [`tiann/hapi`](https://github.com/tiann/hapi)**（AGPL-3.0 协议），并在此基础上持续演进出 Berry Bot 的统一版本与 API 契约体系、Berry-HAPI 原生 Android 体验、可验证时间线同步与底层上下文级消息删除等能力。感谢上游作者及开源社区的贡献。

---

## 许可证

遵循 [GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)。
