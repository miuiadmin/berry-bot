# AGENTS.md

Berry Bot is a standalone, local-first platform for running coding agents with remote control via web and mobile clients (`miuiadmin/berry-bot`, default branch `main`).
CLI wraps agents → Hub (Socket.IO) → Web / Berry Bot Android / iOS clients (REST + SSE).

> 代码来源致谢：本项目为独立维护仓库，基础架构引用并衍生自 `tiann/hapi`（AGPL-3.0，详见 [README.md](README.md#代码引用与致谢attribution)）。日常开发以本仓库 `main` 与本文件约定为准，不再围绕 fork/upstream 同步叙事展开。

---

## Rust 架构重构（当前主线 · 分支 `rust-rewrite`）

Berry Bot 正在从 TypeScript 栈（`hub/`、`cli/`）迁到 Rust 栈（`rust/crates/`：`berry-hub` 中枢、`berry-runner`、`berry-store`、`berry-protocol`、`berry-client-core`）。**架构不变：旧 `web/` 壳保留为产品前端，只换数据层**——经 `web/src/core-bridge/` 接 Rust 中枢（新协议 `/api/v1`、`/ws/v1`）。生产入口 `berry.ucyy.cn` 已在这条线上（2026-12-27 02:32 共存切流）。以下口径由用户在 2026-12-27 晚拍板，任何会话接手都照此执行：

1. **先做 Web，做到 100%。** 当前唯一目标是让旧 Web 壳在 Rust 底层上功能齐全：把 `core-bridge` 里还没接的（返回 501）和被降级的（返回空、功能消失）旧接口逐个补齐，按用户受影响的程度排序。**Android / iOS 暂停：不做、不规划、不量工作量，除非用户明确要求。** 暂停期间不要求 Android 与 Web 同步功能；恢复时再补。
2. **移植的是功能，不是代码。** 不照搬、不翻译旧 TypeScript 实现。缺的能力按架构归位重新实现：业务规则进 Rust（中枢的新协议 REST/事件、Runner 的 hub→runner 命令、`berry-client-core`），壳的数据层只做薄传输和纯函数投影。**不在 Rust 中枢上重建旧的 `/api/*`、SSE、Socket.IO 兼容层**，也不以任何形式保留旧线协议。属于外部事实的行为（某个 agent 把 skills 放在哪、第三方工具的格式）照旧，旧代码的结构、命名、捷径不带过来。
3. **本阶段少做测试、快速上线——少的是上线前的等待，不是正确性。** 以快速修补、快速部署为主：上线前不跑全量门禁，靠编译（`cargo build`、`tsc`、`vite build`）；每批留好回滚件。下面三条不许省（2026-12-28 复盘：少了它们的两天，66 条补丁里有 16 条来自修复与交付的方式本身）：
   - **部署后在后台跑一次全量**：`bash rust/scripts/check.sh`（带 `BERRY_TEST_MYSQL_URL`）与 Web 的 `vitest` + `tsc`，在单独的干净工作树里跑（私有 `CARGO_TARGET_DIR`；不要在主工作树里跑 cargo；不要同时跑两个 vitest）。红的要么修，要么当场写明原因并记进切流记录——不许当「既有失败」带着走。
   - **该有测试的地方上线前就有**：投递/队列路径、丢数据、重复执行，加上新写的 SQL 与请求结构体。带库测试必须真的带库：`BERRY_TEST_MYSQL_URL` 没设时它们静默跳过、照样显示绿色，所以 `cargo test` 要带 `--no-fail-fast`，并确认没有跳过。
   - **部署后的核对要像用户的环境**：持久 profile（带旧 Service Worker 的壳）、中文内容、一台正忙的 runner——打开旧会话、发一条带工具调用的中文、未读清掉、列表 5 秒内变、上翻一页不甩飞。`/health` 200、未登录 401、全新 profile 里的英文会话，都不算核对。
   重构期结束判据（2026-12-28 定，即 M7.4 里程碑）：**时间线单游标（M7.4）完成且 Web Parity 100%**。到点起下文「Verification and Completion」的全量要求恢复，部署前必须带库全量 `bash rust/scripts/check.sh`（skip=0）与 Web `vitest` + `tsc`，CI 必过。复盘与验收标准：`~/code/test/文档/技术调研/Berry-Rust迁移复盘-补丁潮根因与架构优化-2026-12-28.md` §3.4、§5。
4. **计划和进度写进文档**：Parity 清单与 W0–W4 计划在 `~/code/test/文档/技术调研/Berry-Rust改造Parity清单-2026-12-26.md`、`…全面复盘与旧Web改造计划-2026-12-26.md`，切流与部署记录在 `~/code/test/文档/运维状态/Berry-Rust切流记录-2026-12-27.md`，Rust 栈的设计在 `rust/docs/architecture.md`、`rust/docs/protocol-v1.md`。每落地一批就更新，文档仓库只改不提交。
5. **部署（2026-12-28 起中枢只有一个入口）**：中枢用 `bash rust/deploy/scripts/deploy-hub.sh`——从 `rust-rewrite` 的当前 tip 开干净工作树构建，换装前对生产库做迁移预检，换完过健康门禁，不过就自动回滚，并写台账。不要手工 `install`/`mv` 中枢二进制，不要从落后于 tip 的工作树出构建。**回滚也只走一个入口**：`bash rust/deploy/scripts/deploy-hub.sh --rollback [--to prev|last-good|prev-<label>]`（`--list` / `--dry-run`）——它只换二进制、不碰库，并做迁移快照对账与健康门禁。中枢、本机 Runner、Web 三件按需更换；旧中枢（3006）与 nginx 不动。Web 用 `bash rust/deploy/scripts/deploy-web.sh`，同样只从 tip 构建。细则见下文「部署与迁移纪律」与 [rust/deploy/README.md](rust/deploy/README.md)。

**2026-12-28 补充（用户再次强调，2026-12-28 07:55）：手上一堆问题要「快速地、彻底地」解决** ——
- **先做 Web，做到 100%**：Web 端（`web/` 壳 + `web/src/core-bridge/` + Rust core/hub/runner 上属于 Web 的能力）是唯一目标；**Android 先不管**（除非用户明确点名要做），不规划、不量工作量、不要求两端同步。
- **不要照搬旧实现，按架构重构计划移植功能**：用户可见的修复必须落在根因层——业务规则/数据/协议进 Rust（`berry-runner` / `berry-hub` / `berry-store` / `berry-client-core`），旧 Web 壳只留展示与薄投影；**不在旧同步引擎（message-window-store / useSSE / core-bridge 的兜底层）上继续叠补丁**。同一个症状反复出现时，先按「取证 → 根因 → 归位修复」走，不搬旧 TS 逻辑、不为掩盖症状加大兼容层。
- **先取证再动手**：用户可见症状先看线上证据——nginx access log 对时（用户设备的 IP/UA）、中枢 MySQL（`session_events` / `session_read_state` / `sessions`）、真浏览器（Playwright + 静态 token，必要时抓 WS 帧），确认根因层再改；「本地测试通过」不等于用户设备已看到（Service Worker 旧壳、runner 尚未换新都会让已提交的修复到不了用户）。
- **少做测试、快速修补、快速上线**：以能上线为优先；口径与三条不许省的安全阀见上面第 3 条（2026-12-28 复盘后修订）。每批留回滚件。
- 分析报告与结论写进 `~/code/test/文档/技术调研/` 与切流记录（只改不提交到测试库）。

**部署与迁移纪律（多个会话并行改同一个生产，2026-12-28 定）** —— 当天生产中枢因换装停机三次（最长 53 分钟），起因都是「换装这件事靠人小心」：

- **中枢只通过 `rust/deploy/scripts/deploy-hub.sh` 换。** 它从 tip 构建并在换之前把迁移目录和生产库逐条比对（SHA-384），换之后看门禁，不过就回滚。手工 `install` + `systemctl restart` 返回 0 不代表中枢活着。
- **迁移只增不改。** `rust/crates/berry-store/migrations/` 里提交过的文件是历史：不改内容、不换编号、不删除；新变更是新文件、更大的编号、编号唯一，也不能把已打过的内容换个编号再放一遍。生产库的 `_sqlx_migrations` 是事实，目录要和它对齐；拿不准就先跑 `bash rust/deploy/scripts/deploy-hub.sh --check-only`。
- **迁移要让上一个构建还能跑。** 只加表、加可空列；删列、改名、改类型放到下一次发布（先加后删）。中枢启动时容忍库里多出的迁移，这样换装失败时才退得回去。
- **只从 tip 构建，Hub 和 Web 都是。** Hub 走 `deploy-hub.sh`，Web 走 `bash rust/deploy/scripts/deploy-web.sh`（主工作树的 `web/`、`shared/` 有未提交改动就不部署；构建时看到的线上入口变了就不换）。换之前 `git rev-parse refs/heads/rust-rewrite`，构建期间 tip 动了就重建，否则会把别人刚上线的改动顶掉。
- **一条分支同一时间只有一个部署者。** 几个会话并行改 `rust-rewrite` 时，中枢、Web、runner 构建只由其中一方换装；另一方只提交、不换装。提交前看 tip 动没动，不把别人未提交的文件带进自己的提交。2026-12-28 并行会话互盖造成 3 次线上回退，另有一次是从未提交的工作区出了构建（复盘文档 §3.3）。
- **密钥不进仓库。** Server酱 SendKey、Telegram bot token、`BERRY_*` 密钥只放中枢主机上的 `/etc/berry/alert.env`、`/etc/berry/hub.env`（mode 600），仓库里只有 `*.example` 模板；仓库是公开的，密钥进了提交只能去服务商那边作废重发。`rust/scripts/check-secrets.sh` 在 `check.sh` 第一步和提交前钩子（`.githooks/pre-commit`，每个 clone 开一次：`git config core.hooksPath .githooks`）各查一遍。接入或更换通知通道按 `.agents/skills/berry-notify-channel/SKILL.md` 走；Server酱免费档每天 5 条、中枢和主机告警共用，中枢那边必须设 `BERRY_SERVERCHAN_DAILY_CAP`。
- **主机上有护栏，但它兜的不是这些。** 中枢连续 5 次起不来，主机会在约 15 秒内自动换回 `berry-hub.last-good`，失败构建留作 `berry-hub.bad-<时间>`（`journalctl -t berry-hub-rescue`）。它兜的是停机，不兜「换上去的是旧构建」和「起来了但功能不对」。

---

## 架构宪法（开发与评审必读）

遵循 [《Berry Bot 架构宪法》](docs/ARCHITECTURE_CONSTITUTION.md)。**正确性优先于速度；超时不等于失败，重连不等于同步完成，Hub 接收不等于代理已执行。**

- 改动消息、缓存、同步、连接或命令执行前，先确定适用的铁律、受影响端及故障场景。设计语言可独立演进，功能与可靠性标准必须一致。
- 保留可恢复的原稿或发送记录；结果未知先核验，不盲目重发。发现缺口必须补齐，未验证的数据不得标为已同步。
- 交付时按宪法的验收矩阵说明已测与未测范围。发现静默丢失、重复执行、串会话或虚假成功等问题，阻断相关发布。

### 跨端连续性（宪法 C1–C8）

- **手机必须能从零发起对话。** Android、iOS 新建与续聊分开验收。仅后台 Berry Agent 在线、无桌面窗口、无已有会话时，手机应能选设备、目录、AI Agent 和可用模型并发送首条消息。创建响应丢失时先查原结果，不能重复启动或错投。

- 按[桌面与手机接续方案](docs/ARCHITECTURE_RFC_003.md)预留桌面入口。**切换客户端不切换执行设备，关窗不终止后台任务，打开会话不重复启动 AI Agent。** 本机不是特权入口，本机代理停用不影响操作其他已授权设备。
- **一套内核，两种发行形态（C7–C8）。** Headless 独立安装 Berry Agent；Desktop 必须内置同一 Agent 并统一安装，不要求另装、不另发纯界面包。窗口与后台分进程，内置不代表已获远控授权。改安装、升级或卸载时验证设备身份复用、单一管理实例、单一更新管理者和中断回退。
- 变更连接、审批、消息或升级时，检查权威写入方、恢复责任方和人工停止条件。按 [RFC 002](docs/ARCHITECTURE_RFC_002.md) 验证断网、混合版本与恢复期间再次中断，核对原会话和真实执行次数。
- 评审与交付注明适用条款、证据和未验证端。桌面端实现前用独立副本模拟，不把模拟结果当成桌面真机通过。

## 架构演进与命名

参见 [RFC 001：Core 与多 Agent 协作](docs/ARCHITECTURE_RFC_001.md)。目标命名为 **Berry Core**（原 Hub）、**Berry Agent**（原 Runner，设备管理代理）、**Device**（原 Machine）。Claude Code、Codex、DSH 等仍称 **AI Agent**。一个 Berry Agent 可管理多个 AI Agent。提案不代表新命令已可用；实现时以当前契约为准，禁止全局替换协议字段、设备身份和存储路径。

## 客户端设计语言与功能同步原则（重要铁律）

**Android 客户端（`android/`，`com.berry.bot`）与 Web 客户端（`web/`）的设计语言已经正式分叉：**

1. **设计语言分叉，不强制同步视觉（Design Language Divergence）**
   - **Berry Bot Android 客户端**遵循原生移动端 **Berry Design** 规范（详见 [docs/DESIGN.md](docs/DESIGN.md) 与 [android/docs/BERRY_DESIGN_SPEC.md](android/docs/BERRY_DESIGN_SPEC.md)）。
   - **Web 客户端**面向桌面与浏览器工作台，遵循自身的 Web 视觉与排版体系（`web/src/index.css` 及桌面端交互习惯）。
   - **没有必要、也不应当为了“长得一样”去在 Android 和 Web 之间机械同步视觉设计、组件外观、圆角/间距体系或交互动效**（除非用户/任务明确要求对齐某一项具体视觉样式）。
2. **业务功能与底层协议必须同步（Feature & Protocol Parity — Mandatory）**
   - 凡是**产品功能、交互能力、状态语义、数据同步机制与 HTTP/SSE/RPC 协议**（例如：底层上下文级消息删除、可验证时间线同步、机器人创建/分组/归档/账本、会话任务与定时发送、模型目录、统一版本号与 `API Version` 展示等），**必须在 Web 与 Android 两端同步落地**。
   - 新增或变更任何跨端协议字段时，必须同步更新 TypeScript 契约 `shared/`（`@berry/protocol`）与 Kotlin 契约 `android/core/protocol/`，并在两端补齐对应功能与回归测试。
   - 底层共享色值/图标生成脚本（`bun run gen:tokens` / `bun run gen:icons`）仅作为基础主题变量与基础图标资产桥接，**不代表 Android 必须照搬 Web 的页面设计或布局样式**。
   - **Rust 重构期（见上文「Rust 架构重构」）**：Web 优先做到 100%，Android / iOS 暂停，期间不要求两端同步；恢复 Android 时按本条补齐。新协议字段写进 `rust/crates/berry-protocol`（契约见 `rust/docs/protocol-v1.md`），`shared/` 的旧契约只服务旧栈。

---

## 统一版本与独立 API 版本（Versioning Contract）

详见 [docs/VERSIONING.md](docs/VERSIONING.md)：

- **统一应用版本号（Unified App Version）**：`shared`、`hub`、`cli`、`web`、`android`、`android-web`、`ios` 共享同一语义化版本号（当前起自 `0.1.0`）。发版时通过 Git Tag `vX.Y.Z` 统一产出全平台单二进制与签名 APK。
- **发版固定为 `0.2.x`**：常规发版只将补丁号加 1，最高 `0.2.9999`。版本与 OTA 按整数分段比较（`0.2.9` → `0.2.10`）。到达上限后暂停，除非用户明确要求，否则不得切换版本系列。详见 [0.2.x 发布规则](docs/VERSIONING.md#02x-发布规则)。
- **独立 API 版本（`API_VERSION`）**：定义于 `shared/src/version.ts`（当前 `API_VERSION = 1`，HTTP 响应头 `X-Berry-Api-Version: 1`）与 `android/core/protocol/.../ProtocolVersion.kt`（`SUPPORTED_API_VERSION = 1`）。`GET /health`、`berry-bot --version`、Web 与 Android「设置 → 关于」均独立展示应用版本与 API 版本。

---

## 开发文档索引（Find Context When Needed）

阅读原则：从任务直接相关文件入手，按需查阅下方文档，不必按固定顺序通读全部 README。

| 主题 | 入口文档 |
|------|----------|
| 项目总览、快速开始与致谢 | [README.md](README.md) |
| **开发者总手册（架构、协作、构建、部署）** | **[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)** |
| 文档导航总索引 | [docs/README.md](docs/README.md) |
| 统一版本与独立 API 版本契约 | [docs/VERSIONING.md](docs/VERSIONING.md) |
| Android 设计定位与总则（设计分叉、能力同步） | [docs/DESIGN.md](docs/DESIGN.md) |
| Berry Design 完整组件/视觉规范（Android 专属） | [android/docs/BERRY_DESIGN_SPEC.md](android/docs/BERRY_DESIGN_SPEC.md) |
| 发版、签名、产物与门禁清单 | [docs/RELEASE.md](docs/RELEASE.md) |
| 路线图与边界 | [docs/ROADMAP.md](docs/ROADMAP.md) |
| CLI / Runner / 代理适配与会话生命周期 | [cli/README.md](cli/README.md) |
| Hub API、鉴权、SSE 同步与通知 | [hub/README.md](hub/README.md) |
| Web 路由、组件与数据层 | [web/README.md](web/README.md) |
| Berry Bot Android 原生客户端工程 | [android/README.md](android/README.md)、[docs/android-chat-render-pipeline-v2.md](docs/android-chat-render-pipeline-v2.md) |
| 共享协议类型与 Zod Schema | `shared/src/types.ts`, `schemas.ts`, `version.ts`, `buildInfo.ts`, `modes.ts` |
| 原生客户端协议契约 / iOS / Relay | [docs/api/client-contract/index.md](docs/api/client-contract/index.md), [ios/README.md](ios/README.md), [relay/README.md](relay/README.md) |
| 会话附属长任务（Session Jobs） | [docs/guide/session-jobs.md](docs/guide/session-jobs.md), `cli/src/commands/job.ts` |
| 机器人（Bots）与账本 | [docs/guide/bots.md](docs/guide/bots.md), `hub/src/bots/botService.ts`, `cli/src/modules/bot/` |

---

## Task Boundaries

- Complete the requested deliverable and relevant verification; do not stop at the first implementation unless the user requested a review checkpoint.
- Fix causes within the task's scope. Report unrelated problems rather than turning them into refactors or additional features.
- Make reasonable, reversible choices and continue. Ask when missing information materially affects correctness, an action needs additional authorization, or progress requires overwriting someone else's changes. Continue unaffected work.
- Preserve existing user/agent changes. Editing or generating files does not imply permission to commit, push, or release.
- Keep communication concise and clear; report results, checks performed, and remaining limitations.

---

## Repository Conventions

- Bun workspaces: `cli`, `shared`, `hub`, `web`, `website`, `docs`, `relay`. Run workspace scripts from the repo root; package-scoped commands may use `bun run --cwd <package> ...` or run inside that package directory. Android (`android/`) and iOS (`ios/`) use Gradle / Xcode toolchains respectively.
- TypeScript strict; keep code typed. Prefer 4-space indentation. `@/*` resolves to a package's `src/*`.
- Shared protocol package is `@berry/protocol`; runtime schemas live in `shared/src/schemas.ts` (Zod).
- Android app identity: application name **`Berry Bot`**, `applicationId = "com.berry.bot"`, Kotlin package root `app.berry.*`, Gradle root project `berry-bot-android`. Do not re-introduce legacy `Berry-HAPI` / `com.berry.hapi` / `app.berry.*` naming into Android.

---

## Cross-Component Invariants

- CLI↔Hub uses Socket.IO `/cli` with the CLI access token. Web terminals use `/terminal` with a client JWT; ordinary web/native updates use REST + SSE. Preserve namespace isolation (`CLI_API_TOKEN:<namespace>`).
- Metadata/state updates are versioned; preserve stale-update rejection. Permission controls use per-flavor catalogs in `shared/src/modes.ts`, further constrained by session capabilities.
- `shared/fixtures/**` is generated from the web chat pipeline and serves as the wire/state conformance fixture source for native clients. Never hand-edit fixtures: run `bun run gen:fixtures` whenever fixture inputs change.
- `shared/tokens/berry-tokens.json` + `android/app/src/main/kotlin/app/berry/companion/ui/theme/BerryTokens.kt` and `shared/icons/berry-icons.json` + `android/app/src/main/kotlin/app/berry/companion/ui/components/BerryIcons.kt` are generated via `bun run gen:tokens` and `bun run gen:icons` (`--check` verifies parity). Never hand-edit generated files.

---

## Session-Attached Jobs (Outliving Work)

When an agent starts process-shaped work that will keep running after the agent goes idle (`nohup`, batch imports, long scripts, external daemons), attach it so the session list stays truthful while `active: false`. This is **not** thinking progress / todos / in-agent background tools.

0. **Default is not to attach.** Only for a process that must outlive this agent *and* that the operator would reopen the chat to ask about. Never for tests, builds, installs, typechecks, or anything that finishes in this turn.
1. **For that process-shaped work:** Shell `berry-bot job run <session-id> <key> --label … --progress unknown|fraction|until … -- <cmd>` (auto-heartbeat + exit status; `--progress` required). Use `"$BERRY_SESSION_ID"` only when it matches the operator chat row (`/sessions/<id>` in the web URL). Pass `--wake-on-terminal` only when the operator asked to be woken.
2. MCP `session_job` **refuses `action=set`**. Use it only for `update` / `clear` / `list` on a job the supervisor already created.
3. Manual CLI `set` only with a self-heartbeating wrapper (`update` ≥~10m); never MCP set + nohup.
4. Prefer honest `--remaining`+`--total` or `--done`/`--total` for a determinate fill; omit counts if unknown. Never invent a percent.

Full guide: [docs/guide/session-jobs.md](docs/guide/session-jobs.md).

---

## Verification and Completion

Choose checks by the change's impact:

| Change | Verification |
|--------|--------------|
| Documentation only | Check edited content, local links, and `git diff`; no code test suite required. |
| Package-local code | Relevant unit tests and that package's `typecheck`; add regression coverage where needed. |
| Shared contracts / cross-package behavior | `bun run typecheck && bun run test`, plus affected Android/iOS conformance tests. |
| Android code (`android/`) | `./gradlew :core:protocol:test :core:data:testDebugUnitTest :app:testDebugUnitTest` (plus `:app:assembleDebug` / `:app:assembleRelease` when packaging changes). |

- Root scripts: `bun run test:<package>` (`cli`, `hub`, `web`, `shared`, `relay`); `bun run typecheck:<package>` (`cli`, `hub`, `web`, `relay`). CLI/web tests use Vitest; hub/shared/relay use Bun test.
- Review changes (`git diff`, `git status`) for correctness, security, and regressions before reporting completion.
