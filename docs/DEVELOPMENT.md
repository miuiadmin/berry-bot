# Berry Bot 开发指南（DEVELOPMENT.md）

本文档面向参与 `miuiadmin/berry-bot` 开发的人类开发者与 AI Coding Agents，汇总架构边界、**Web 与 Android 协作原则**、版本契约、本地验证与发版部署流程。AI Agent 的强制约束与任务边界另见根目录 [AGENTS.md](../AGENTS.md)。

---

## 开发前先查《架构宪法》

[《Berry Bot 架构宪法》](ARCHITECTURE_CONSTITUTION.md) 定义各端共同的正确性和恢复标准。涉及消息、同步、连接或命令执行时，先从弱网验收矩阵选取场景，再写实现与回归测试。例如修改发送重试，除了正常发送，还要模拟“已提交但回执丢失”，核对重启后的消息记录和实际执行次数。评审时附上各端实测结果与未验证项。

涉及重连、版本协商、升级、守护或会话生命周期时，按 [RFC 002 自愈与升级连续性总计划](archive/ARCHITECTURE_RFC_002.md) 检查：谁负责恢复、何时复查、怎样证明原对话可用、如何避免重复执行。分别记录进程就绪、会话可交互和原任务结果。

未来桌面客户端见 [RFC 003](archive/ARCHITECTURE_RFC_003.md)。新会话逻辑应分离界面、用户同步与设备执行，保留无界面运行路径，禁止将窗口关闭绑定到任务终止。

### 设计评审：先写清楚三件事

1. **身份与权限（C1、C5）**：谁在操作，哪台设备执行，谁拥有唯一管理权？换账号、撤权和旧实例迟到时怎么隔离？
2. **状态归属（C2–C4）**：哪个模块写入权威结果，哪些仅在本机？提交后丢响应、关窗或两端同时操作时如何核验？
3. **恢复责任（C6）**：所有窗口都关闭时谁继续处理？重启后从哪条记录恢复？人工停止如何撤销旧恢复意图？

### 设备代理交付边界（C7–C8）

Headless 独立安装；Desktop 内置同一 Berry Agent。两种形态的差异放在安装、系统服务注册与更新适配层，不复制命令执行、AI Agent 适配或恢复逻辑。评审时验证：停本机代理仍可操作远端；关闭桌面窗口手机仍可使用已启用的本机代理；转换安装形态后设备 ID 不变、服务和更新管理权不重复。

## 1. 仓库架构与模块边界

下列目录描述当前实现。目标架构、模块依赖规则、状态存储选型和迁移计划见 [RFC 001：Core 与多 Agent 协作](archive/ARCHITECTURE_RFC_001.md)。

```text
berry-bot/
├── shared/        # @berry/protocol — 统一版本号、API_VERSION、Zod Schema、共享类型与状态逻辑
├── hub/           # 自托管 Hub 服务（HTTP REST、SSE 推送、Socket.IO /cli 网关、SQLite 存储、同步引擎）
├── cli/           # Runner 与 CLI（DSH / Claude Code / Codex / OpenCode / Gemini / Cursor 等代理封装）
├── web/           # React + Vite Web / PWA 桌面与浏览器客户端（构建后内嵌进 Hub 单二进制）
├── android/       # Berry Bot 原生 Android 客户端（Kotlin + Jetpack Compose，包名 com.berry.bot）
├── android-web/   # Android WebView 轻量外壳（run.hapi.web）
├── ios/           # 原生 iOS / macOS Catalyst 客户端
├── relay/         # 加密推送中继服务
├── deploy/        # 发布脚本：stage-release（本机暂存）、deploy-release（主机一键发布）、swap-hub / swap-web（换装与网页）、prune-hub、验收脚本
└── docs/          # 开发文档、版本规范、设计规范与协议契约
```

核心数据流：
1. **Runner / CLI → Hub**：经 Socket.IO `/cli` 建连注册机器、上报会话元数据、流式输出与 RPC 响应。
2. **Hub → 客户端（Web / Android / iOS）**：普通读/写走 HTTP REST，增量状态与流式事件走 SSE；远程终端走 `/terminal`。
3. **契约真相源**：TypeScript 侧集中在 `shared/`（`@berry/protocol`），Android Kotlin 侧对应映射在 `android/core/protocol/`。

---

## 2. 客户端演进原则：设计语言分叉，功能必须同步

这是 Berry Bot 跨端研发的核心约定，请在设计与评审任何客户端改动时严格遵循：

### 2.1 设计语言正式分叉（不强制同步视觉）
- **Berry Bot Android 客户端（`android/`）** 与 **Web 客户端（`web/`）** 的视觉设计语言与交互形态**已经正式分叉**。
  - **Android**：以单手移动操作为核心，遵循独立的原生 **Berry Design** 体系（详见 [DESIGN.md](DESIGN.md) 与 [android/docs/BERRY_DESIGN_SPEC.md](../android/docs/BERRY_DESIGN_SPEC.md)）。
  - **Web**：以桌面浏览器/多栏工作台为核心，遵循自身 Web CSS 变量与桌面快捷键交互体系。
- **原则**：两端**没有必要同步设计语言**——不需要把 Android 的圆角/卡片/手势/动效强行搬到 Web，也不需要把 Web 的悬浮操作/工具栏排版硬塞进 Android。只有在明确提出跨端视觉对齐需求时，才按需参考对方样式。

### 2.2 业务功能与底层协议必须同步（强制要求）
- **能力不掉队**：凡是新增或修改业务功能、状态机规则、边界条件处理或接口能力，**Web 与 Android 两端必须保持功能同步**，避免长期出现“只有一端能用”的功能断层。典型同步范围包括：
  - 底层上下文级消息删除（`POST /api/sessions/:id/messages/:messageId/delete`）
  - 可验证双游标时间线同步与历史分页语义
  - 机器人（Bots）列表分组、创建、暂停/恢复、归档、账本与需求角标
  - 会话附属长任务（Session Jobs）、定时/重复任务、权限与模型切换
  - 统一版本号与 `API Version` 展示
- **协议同步闭环**：改动 HTTP/SSE/RPC 契约时，按以下顺序一次收口：
  1. 更新 `shared/` Schema 与类型（必要时评估是否升级 `API_VERSION`）；
  2. 更新 `hub/` 与 `cli/` 服务端实现及单测；
  3. 同步落地 `web/` 前端功能与单测；
  4. 同步更新 `android/core/protocol/`、`android/core/data/` 与 `android/app/` 功能与单测。

---

## 3. 版本号与 API 版本管理

详见 [VERSIONING.md](VERSIONING.md)：

- **统一应用版本号**：四端（Hub / Runner·CLI / Web / Berry Bot Android，含 `android-web` / `ios`）统一使用单一语义化版本号（如 `0.1.0`，Tag 为 `v0.1.0`）。
  - 修改统一版本号时同步检查：`shared/src/buildInfo.ts`、`cli/package.json`、`android/gradle.properties`、`android/app/build.gradle.kts`、`android-web/app/build.gradle.kts`、`ios/Hapi.xcodeproj/project.pbxproj`。
- **独立 `API_VERSION`**：
  - TypeScript：`shared/src/version.ts`（`API_VERSION = 1`、`API_VERSION_HEADER = 'X-Berry-Api-Version'`）
  - Android：`android/core/protocol/.../ProtocolVersion.kt`（`SUPPORTED_API_VERSION = 1`）
  - 仅在发生不兼容协议演进时递增 `API_VERSION`；日常向后兼容的新增字段与功能保持 `v1` 不变。

---

## 4. 本地开发、构建与测试命令

### 4.1 环境要求
- [Bun](https://bun.sh/) `>= 1.3`（JS/TS 工作区、单测、单二进制编译）
- JDK `21` + Android SDK（Android 编译与 JVM 单元测试）

### 4.2 常用开发与验证命令

```bash
# 安装工作区依赖
bun install

# 并行启动本地 Hub 与 Web 开发服务
bun run dev

# 全量 TypeScript 类型检查
bun run typecheck
# 或按包检查：
bun run typecheck:hub && bun run typecheck:cli && bun run typecheck:web && bun run typecheck:relay

# 按包运行单元测试
bun run test:shared
bun run test:hub
bun run test:web
bun run test:cli
bun run test:relay

# 生成物漂移检查（切勿手改生成文件）
bun run gen:fixtures
bun run gen:tokens --check
bun run gen:icons --check
```

### 4.3 Android 工程验证与构建

```bash
cd android

# 三模块完整 JVM 单元测试（protocol / data / app）
./gradlew :core:protocol:test :core:data:testDebugUnitTest :app:testDebugUnitTest

# Debug APK 构建
./gradlew :app:assembleDebug

# 正式签名 Release APK（需配置 BERRY_UPLOAD_KEYSTORE / BERRY_UPLOAD_KEYSTORE_PASSWORD / BERRY_UPLOAD_KEY_ALIAS 环境变量）
./gradlew -PberryVersionCode=$(date +%s) -PberryVersionName=0.1.0 :app:assembleRelease
```

---

## 5. 打包与线上发布流程

1. **自动化发版（推荐）**：在 `main` 推送统一版本标签 `vX.Y.Z`（或手动触发 `.github/workflows/build.yml`），CI 自动执行全部门禁、编译 5 平台可执行文件（源码已不含 WireGuard/tunwg）及签名 `berry-bot-android-<version>-<versionCode>.apk` 并生成 `checksums.sha256`。
2. **线上 Hub 升级（0.2.79 起两条命令）**：
   - 发布出来之后，在本机执行 `deploy/scripts/stage-release.sh --version <版本>`：下载 Release 的归档与 `checksums.sha256`、核对哈希、写 `PROVENANCE.txt`，连同部署脚本发到 Hub 宿主机；
   - 在宿主机先 `bash /root/deploy/deploy-release.sh --version <版本> --dry-run` 看计划，再去掉 `--dry-run`：候选隔离启动、`swap-hub.sh` 换中枢、`/health` 核对构建身份、`swap-web.sh --adopt-core` 让 nginx 提供中枢自己发布的网页并经公网逐文件校验、`acceptance-restart.sh` 验收——每一步不过就停在那一步，全部通过才算交付完成；
   - 0.2.79 之前的 hub 与回滚仍直接用 `swap-hub.sh` / `swap-web.sh`。
3. **详情参考**：[RELEASE.md](RELEASE.md) 与 `deploy/scripts/`。
