# AGENTS.md

> **Berry Bot 开发与 AI Agent 协作手册**（当前主线：Rust 栈）
> 最后整理：2026-12-29 · 快照 `main` HEAD `10db730d`。
> 原则：这里只放**每次任务都必须遵守的约束与入口**；架构细节看 `rust/docs/architecture.md`，协议看 `rust/docs/protocol-v1.md`，文档写法看 `rust/docs/README.md`，带日期的研究/复盘/计划在 `~/code/test/文档/技术调研/`。
>
> 仓库：`miuiadmin/berry-bot`（独立维护；基础架构引用并衍生自 `tiann/hapi`，AGPL-3.0）。产品代码归属以本仓库约定为准。

---

## 1. 当前主线与边界（先看这段）

- **Rust 重写是唯一主线**，分支 `main`；旧 TypeScript 栈（`hub/`、`cli/` 旧 TCP/Socket.IO/SSE 同步引擎、`shared/`、Android/iOS 旧壳）保留为历史/参照，不再作为新功能落点。
- **产品前端仍是旧 `web/` 壳**：只保留 UI，数据/同步层改走 `berry-client-core` → wasm（`berry-client-wasm`）/ 原生后续 `berry-client-uniffi`，经 `web/src/core-bridge/` 接新协议 `/api/v1`、`/ws/v1`。`web-next/`、`android-next/`、`ios-next/` **仅原型，非产品、不部署**。
- **当前目标：Web 做到 100%**。Android / iOS **暂停**（不规划、不估时、不要求同步），除非用户明确点名恢复；恢复时按原「设计语言分叉、功能/协议同步」规则补齐。
- **移植功能，不移植代码**：业务规则/状态/协议进 Rust（`berry-protocol` / `berry-store` / `berry-hub` / `berry-runner` / `berry-client-core`）；旧 Web 壳只做薄传输与视图适配。**不在旧同步引擎（`message-window-store` / `useSSE` / `core-bridge` 兜底）上继续叠补丁**，不重建旧 API/SSE/Socket.IO 兼容层。
- **产品命名**：Berry Core（= `berry-hub`）、Berry Agent（= `berry-runner`）、Device/Machine（代码与协议字段仍 `machine`）；Claude Code / Codex / DSH 等称 **AI Agent**。不得全局替换协议字段、设备身份或存储路径。
- 重构期结束判据（M7.4）：**时间线单游标完成且 Web Parity 100%**；之后恢复全量部署前门禁（见 §5）。

---

## 2. 开工前：先读什么、先查什么

**必读顺序（按任务裁剪，不要盲读全部）**
1. 本文件
2. [`rust/docs/architecture-constitution.md`](rust/docs/architecture-constitution.md)（**2.0 架构宪法 · 12 条黄金准则 + 三层强制核验 + 高危 6 问自检**）
3. [`rust/docs/pitfalls.md`](rust/docs/pitfalls.md)（**工程避坑手册**：452 提交 8 类结构深坑与防呆位置）
4. [`rust/docs/development.md`](rust/docs/development.md)（**开发与 Worktree 并行基建指南**）
5. [`rust/docs/README.md`](rust/docs/README.md)（文档地图与写作规范）与 [`rust/docs/architecture.md`](rust/docs/architecture.md)（架构总览）
6. 任务相关：`rust/docs/protocol-v1.md`、`rust/docs/adr/`、`rust/docs/quickstart.md`、`rust/deploy/README.md`
7. 演进计划与统一总账（仓库内唯一真源）：
   - [`rust/docs/plans/berry-2.0-master-backlog.md`](rust/docs/plans/berry-2.0-master-backlog.md)（**Berry 2.0 统一总账 · Track 0–4**：全仓库 141 份文档唯一归口 Backlog）
   - [`rust/docs/plans/berry-2.0-architecture-plan.md`](rust/docs/plans/berry-2.0-architecture-plan.md)（**Berry 2.0 架构计划**：现役止血清单 W0–W7 + D1–D13 定案）
   - [`rust/docs/plans/berry-2.0-rust-redesign.md`](rust/docs/plans/berry-2.0-rust-redesign.md)（**Berry 2.0 架构计划**：Rust 内核重做方案 Wave 0–6 + A1–A6 定案）
   - `~/code/test/文档/技术调研/Berry-近两日提交复盘与避坑-2026-12-29.md`
   - `~/code/test/文档/技术调研/Berry-对话不稳全面复盘-2026-12-29.md`
   - `~/code/test/文档/运维状态/Berry-Rust切流记录-2026-12-27.md`、`未完成事项聚合输入-2026-12-28.md`

**动手前 30 秒**
- `git log --oneline -5`、`git status`、`git rev-parse HEAD`：确认 tip 与脏文件；**别人未提交的文件不碰、不 stage、不提交**。
- 涉及用户可见症状：先取证（线上 SQL / `journalctl` / nginx access log / 真浏览器/WebSocket 帧 / 真实 agent 原始 stdout），再定性根因层；「本地测试通过」≠ 用户设备已看到（Service Worker 旧壳、runner 未换都会挡住）。
- 涉及交互/状态/连接/审批：先对照[《架构宪法》](docs/ARCHITECTURE_CONSTITUTION.md)与现有不变量；**正确性优先于速度；超时不等于失败，重连不等于同步完成，Hub 接收不等于代理已执行。**

---

## 3. 必须遵守的铁律

### 3.1 根因归位，不打补丁
- 同一个症状反复出现时，走「取证 → 根因 → 归位修复」；禁止用新超时/新特判掩盖旧超时，禁止把业务规则写进旧 Web 兜底层。
- 一个事实只认一个权威源：turn/queue/读态/未读/工具记录/事件都以 Rust 侧模型与存储为准；派生视图可重建，不新增第七个状态源。所有 turn/queue 操作带 `turn_id` 围栏。
- 权限与安全默认 fail closed：`always-allow` 只能记住**用户精确看过并批准的请求**；shell/解释器/破坏性工具不记前缀规则；敏感路径必须先规范化（`..`/symlink/相对路径/大小写）再判断；不可解析就拒绝。
- 异步、流合并、缓冲与取消路径要有取消/Drop flush、顺序保证与端到端测试；回合终止是显式状态机（result/后台/权限/取消/超时），不是随手一个定时器。

### 3.2 共享工作树纪律（多会话并行）
- **一条分支同一时间只有一个部署者**；其他人只提交/迭代，不换装。
- 提交前只 `git add <明确文件>`；不要 `git add -A`；不要提交别人未提交的改动；提交前看 tip 是否变化。
- 不要在共享主工作树跑 `cargo`/vitest 全量；用独立干净工作树 + 私有 `CARGO_TARGET_DIR`；构建期间检查 `git ls-remote`/本地 tip，变了就重建。
- 一次只动自己负责的模块；共享文件（`ws_runner.rs`、`acp.rs`、`client.rs`、`core-bridge/events.ts` 等）先对齐归属或分 hunk。
- 本机既可能是生产 runner 宿主又是开发机：测试/起 runner 前剥离会话环境里的 `BERRY_*`（`check.sh` 已处理；手动脚本也要用自己的状态/缓冲目录）。

### 3.3 数据库迁移
- **只增不改**：提交过的 `rust/crates/berry-store/migrations/*.sql` 是历史，不改内容、不换编号、不删除；新变更用新文件、更大且唯一编号。
- **先扩展后收缩**：只加表/加可空列/加索引；删列、改名、改类型留到后续发布。新构建要容忍库里多出的迁移，保证回滚可行。
- 迁移编号唯一、不重号、不换号由 `rust/scripts/check-migrations.sh`（`check.sh` 第 1 步）与 CI 守门；换装前 `deploy-hub.sh --check-only` 对生产 `_sqlx_migrations` 逐条比 SHA-384。不要编辑已应用迁移的校验和。
- 迁移必须可回滚策略明确：回滚只换二进制、不碰库；需要无损的地方写启动/后续迁移对账或回填；回滚后重新升级的丢失要文档化并测试。

### 3.4 部署与回滚
- 中枢只用 `bash rust/deploy/scripts/deploy-hub.sh`（从 tip 干净工作树构建 → 迁移预检 → 换装 → 健康门禁 → 失败自动回滚 → 台账）；回滚只用 `deploy-hub.sh --rollback [--to prev|last-good|prev-<label>]`。
- Web 只用 `bash rust/deploy/scripts/deploy-web.sh`；runner 发布只从 tip，按 canary + soak（默认 30 分钟）逐台升级；升级模式 `idle/forced/resume` 默认 resume（注意不要打断忙碌回合，见计划 D3/W7）。
- 部署窗口：10:00–12:00 / 15:00–18:00 北京时间（回滚可随时；紧急缺陷由 owner 当场放行；窗口目前仅文档规定，强制/记录在计划 W7-4 落地）。
- 不手工 `install`/`mv` 活二进制，不从落后或脏的工作树构建；不留未登记的临时换装；每次留回滚件与台账。
- rollback 意味着**上一个构建，永远不是旧 hub 或旧数据库**。`/health` 200 不代表功能对；部署后按用户环境核对（持久 profile/旧 Service Worker、中文内容、一台忙 runner：打开旧会话、发带工具调用的中文、未读清掉、列表 5 秒内变、上翻一页不甩）。

### 3.5 密钥与通知配额
- 公开仓库永远不含密钥/凭据：ServerChan SendKey、Telegram bot token、VAPID 私钥、`BERRY_*` 密钥赋值只放主机 `/etc/berry/alert.env`、`/etc/berry/hub.env`（mode 600）；仓库只留 `*.example`。
- `rust/scripts/check-secrets.sh` 在 `check.sh` 第一步与 pre-commit（`.githooks/pre-commit`，每个 clone 开一次 `git config core.hooksPath .githooks`）执行。
- ServerChan 免费档每日 5 条，主机告警与中枢通知共用同一 SendKey：中枢必须设 `BERRY_SERVERCHAN_DAILY_CAP`（默认安全值见计划 D1）；agent `notify` 默认不要花 ServerChan；告警演练用本地 sink，别发到真实微信；接入新通道按 `.agents/skills/berry-notify-channel/SKILL.md`。

### 3.6 测试安全阀（快速通道也不能省）
即使处于「快速修补、快速上线」阶段，以下三条也不许省：
1. **部署后在独立干净工作树后台跑一次全量**：`bash rust/scripts/check.sh`（带 `BERRY_TEST_MYSQL_URL` / `BERRY_TEST_REQUIRE_DB=1`）与 Web `bun run --cwd web vitest run` + `typecheck`；红要么修，要么当场写明原因并记录，不许当“既有失败”带过。
2. **该有测试的地方上线前就有**：投递/队列路径、丢数据、重复执行、新 SQL、新请求结构体；**带库测试必须真带库**——`BERRY_TEST_MYSQL_URL` 未设时自动探测 `127.0.0.1:33307→33306`，找不到直接失败；`BERRY_CHECK_ALLOW_NO_DB=1` 只限临时冒烟，结果不能当门禁；`cargo test` 加 `--no-fail-fast` 且确认没有 skip。
3. **部署后的核对要像用户的环境**（见 §3.4 最后一条）；`/health` 200、未登录 401、全新 profile 英文会话都不算。

- 测试夹具必须贴真实协议：真实 CLI/DSH/Codex 帧或 schema-valid fixture；不要用简化假数据锁住错行为（假 CLI 要模拟 result 后等 stdin；Codex fixture 要符合生成 schema；DSH 用真实事件对象）。
- 测试脚本不得读取宿主的 `BERRY_*` 生产环境（`check.sh` 已剥离；自写 harness 也要隔离）。

### 3.7 协议、事件与客户端兼容
- 真相源：`rust/crates/berry-protocol` 与生成的 `rust/schema/berry-protocol.schema.json`；改类型后 `cargo run -q -p berry-protocol --bin berry-schema > schema/berry-protocol.schema.json`，schema freshness 由 `check.sh` 守门。
- **只做加法**：可选字段/新事件/new payload variant；不改已发布字段语义、不加必填、关闭枚举新增值必须配 `#[serde(other)]` 或能力门禁（旧 Web wasm 是严格解码器）。
- 上线顺序：**hub + migrations → 新 web/wasm → runner**；runner 先于 hub 会导致新事件被旧 hub 存成 unknown；回滚顺序相反但回滚不碰库。
- 事件分类/语义单一表（`event_class`/semantics）；记录合并集中到协议 `merge_from`，禁止各 store/client/transcript 手写子集；新记录字段必须有全字段 fold 测试。
- 客户端内核 `BerryClient` 是同一套代码跑 native/wasm/UniFFI；热路径不深克隆整份会话状态；REST/WS 有超时/abort；resync 不阻塞读循环；wasm 改动重建 pkg 并检查 diff/体积。
- 改动连接、审批、消息、升级或恢复时，检查权威写入方、恢复责任方、人工停止条件；验证断网、混合版本、恢复期间再次中断，核对原会话与真实执行次数（宪法 C1–C8 与计划 W7-2）。

### 3.8 文档与进度
- 先看 [`rust/docs/README.md`](rust/docs/README.md)：规范写“现在是什么/必须怎样”，dated 研究/复盘/计划写快照 SHA/证据/局限，链接不复制；改代码同批更新对应文档。
- 计划进度写进文档：Berry 2.0 架构计划在 `rust/docs/plans/`（随仓库提交）；避坑 / 复盘与切流记录在 `~/code/test/文档/`（本地知识库只改不提交）；Parity 与遗留清单在 `文档/技术调研/`、`文档/运维状态/未完成事项聚合输入-2026-12-28.md`。
- Tracker 的“已完成”要能对上代码与验证；未跑测试不得写“已验证”；不要把“已完成”写进安全相关项而没有对抗测试（`allow_always` 的教训）。
- 公开仓库文档不放内部主机/凭据/未脱敏生产数据；本地知识库路径用 `~/code/test/文档/...` 约定。

### 3.9 任务边界与交付
- 完成用户要求的交付物与相关验证；不要在第一个实现就停，除非用户要求检查点。
- 在任务范围内修根因；无关问题报告而不是顺手大重构/扩功能。
- 做合理、可逆的选择并继续；只有缺关键信息、需要额外授权、或要覆盖他人改动时才问；不影响的部分继续。
- 保留既有用户/其他会话的改动；**编辑或生成文件不等于获准提交、推送或发布**。只 commit/push/deploy 当用户明确要求。
- 交付说明：改了什么、跑了什么检查/结果、未验证项与剩余局限；简洁清楚。

### 3.10 UI 审计只补不删（铁律）
- **审计、重构、对齐 ZCode / 旧版时，绝不删除用户可见的功能、信息块、操作入口或数据字段**；口径不严谨就改准确标签、标明来源/时间窗口、降级或折叠，不得以“不真实/不属于平均值”为由整块拿掉。
- 删除或隐藏任何已有可见内容必须**先经用户明确同意**并在交付说明里写明替代方案；发现可疑项先报告、列出证据，默认保留。
- 改 UI 前对照计划、旧版/线上表现和现有交互，确认“原本有什么”再动手；测试必须锁住“详细信息仍在、数值正确”，**禁止写断言某功能已不存在的“通过”测试来固化删减**。
- 审计报告只列缺口与建议；实现时只增补、修正、对齐，不顺手砍功能。

---

## 4. 当前阶段重点（2026-12-29 快照）

- **P0**：权限 always-allow 规则超授予 + 敏感路径阀可绕过（`permission_rules.rs`/`sensitive_paths.rs`）——优先重写，见 Berry 2.0 架构计划 W1。
- **P1**：Claude result 后生命周期残余与错误分类清理；Codex 线程/compact/approvals/amendment；DSH warm config_options/subagent 生命周期/idle 顺序/seedHistory 生命周期；merge 状态与 TurnEnded 一致性；图片剥离与 payload 上限；K2 wasm 每事件克隆/fetch 无超时/resync 阻塞；工具记录/时间线正确性与性能；S-09 告警盲区。
- **已定案**：DSH 0.3 无原生 fork/rewind，当前 `seedHistory` 是正确架构（只修其 bug，不再开原生能力任务）。
- 详细任务、状态、依赖、owner 拍板项见 **Berry 2.0 架构计划**：缺口/修复清单 [rust/docs/plans/berry-2.0-architecture-plan.md](rust/docs/plans/berry-2.0-architecture-plan.md) 与内核重做方案 [rust/docs/plans/berry-2.0-rust-redesign.md](rust/docs/plans/berry-2.0-rust-redesign.md)。

---

## 5. 验证矩阵（按改动类型选）

| 改动类型 | 必须的验证 |
|---|---|
| 仅文档/计划 | 检查本地链接、`git diff`、与代码快照一致；无需代码测试 |
| Rust crate 局部 | 相关 `cargo test -p <crate>`；必要时 `cargo clippy`/fmt |
| 协议/`berry-protocol`/事件 | `cargo test -p berry-protocol`；schema 重新生成 + diff；旧 JSON 反序列化/枚举增长测试；跨 crate parity |
| Store/SQL/迁移 | MySQL 8 带库测试（`BERRY_TEST_MYSQL_URL` + `BERRY_TEST_REQUIRE_DB=1`）；`check-migrations.sh`；查询 EXPLAIN/基准（涉及性能时） |
| Runner/适配器 | 对应测试 + 真实协议夹具（Claude 2.1.358 / Codex 0.180 / DSH 0.3.0-rc.5）；取消/超时/权限/多 result/resume/两线程/warm 状态 |
| Hub/队列/通道 | 投递/重连/spool-drained/hello/ack/取消/告警/混合版本测试；升级与 graceful shutdown |
| client-core / wasm / Web | `cargo test -p berry-client-core`；`cargo check --target wasm32-unknown-unknown -p berry-client-core -p berry-client-wasm`（有 target 时）+ pkg 重建 diff；`bun run --cwd web typecheck` + `bun run --cwd web test`；`?core=old` 路径 |
| 部署/运维脚本 | 沙箱自测/`--dry-run`；模拟时钟窗口/回滚/告警本地 sink；prod-smoke 退出码 |
| 全量门禁 | `bash rust/scripts/check.sh`（无 skip；独立工作树、私有 `CARGO_TARGET_DIR`）；CI `rust-check` 绿 |

> 当前统一入口：`bash rust/scripts/check.sh [--quick]`（密钥形状 → 迁移唯一性 → **架构宪法机械核验 `check-architecture.sh`** → fmt → schema freshness → clippy → `cargo test --workspace --no-fail-fast`）。`--quick` 只跳过测试；`BERRY_CHECK_STRICT_CLIPPY=1` 才 `-D warnings`。Web 测试独立：`bun run --cwd web typecheck`、`bun run --cwd web test`。

---

## 6. 仓库约定（Rust 主线下）

- Workspace 在 `rust/Cargo.toml`：`berry-protocol`、`berry-store`、`berry-hub`、`berry-runner`、`berry-client-core`、`berry-client-wasm`、`berry-client-uniffi`、`berry-importer`、`berry-probe`、`berry-e2e`。依赖方向见 `rust/docs/architecture.md` §2。
- 旧 TS/Bun 工作区（`cli/`、`hub/`、`shared/`、`relay/`、`web/` 的旧脚本等）保留为历史/壳；`web/` 仍是当前产品前端（Vite + React + core-bridge）；Android/iOS 旧壳暂停。
- 不手改生成物：`rust/schema/berry-protocol.schema.json`（`berry-schema`）、`rust/crates/berry-client-wasm/pkg/**` 与 `pkg.source-hash`（已 gitignore、不进 git；`bash rust/scripts/build-wasm-pkg.sh --ensure` 按源码指纹从内容寻址缓存物化，`check.sh` / `deploy-web.sh` / CI 自动生成后以 `check-wasm-fresh.sh` 核对）、`shared/fixtures/**`（`bun run gen:fixtures`）、`shared/tokens|icons`（`gen:tokens`/`gen:icons`）。
- 命名：产品名 Berry Core / Berry Agent / AI Agent；crate、二进制、协议前缀（`hub.*`/`runner.*`）、MySQL 表名保持历史名（`berry-hub`/`runner`/`machine`）。Android applicationId `com.berry.bot`，不恢复旧 `Berry-HAPI` 命名。
- Cargo.lock 受跟踪，release 构建 `--locked`；小磁盘：不要随手 `cargo clean` 清共享 `~/.cargo-target`（见 `rust/README.md`）。
- Session-attached jobs（跨回合进程）用 `berry-bot job run ...` / MCP `session_job` 的 update/clear/list；默认不挂，细节见 `docs/guide/session-jobs.md`（旧栈指南，行为仍适用时）。
- 旧 `docs/` 多数为 TS 时代文档/归档，只作历史参考；不以它们覆盖 `rust/docs/` 的现行规范。

---

## 7. 文档索引（现行）

| 主题 | 入口 |
|---|---|
| 文档地图与写作规范 | [`rust/docs/README.md`](rust/docs/README.md) |
| **2.0 架构宪法与黄金准则** | [`rust/docs/architecture-constitution.md`](rust/docs/architecture-constitution.md)（机械核验：`rust/scripts/check-architecture.sh`） |
| **工程避坑手册（仓库真源）** | [`rust/docs/pitfalls.md`](rust/docs/pitfalls.md) |
| **开发与 Worktree 基建指南** | [`rust/docs/development.md`](rust/docs/development.md) |
| Rust 架构总览 | [`rust/docs/architecture.md`](rust/docs/architecture.md) |
| 协议规范 v1 | [`rust/docs/protocol-v1.md`](rust/docs/protocol-v1.md) |
| 本地开发/构建 | [`rust/docs/quickstart.md`](rust/docs/quickstart.md)、[`rust/README.md`](rust/README.md) |
| 架构决策 | [`rust/docs/adr/`](rust/docs/adr/) |
| 部署/迁移/回滚 | [`rust/deploy/README.md`](rust/deploy/README.md) |
| 架构宪法（长期不变量） | [`docs/ARCHITECTURE_CONSTITUTION.md`](docs/ARCHITECTURE_CONSTITUTION.md) |
| 版本与 API 版本 | [`docs/VERSIONING.md`](docs/VERSIONING.md) |
| Web 开发说明 | [`web/README.md`](web/README.md) |
| **Berry 2.0 统一总账 & 架构计划** | [`rust/docs/plans/berry-2.0-master-backlog.md`](rust/docs/plans/berry-2.0-master-backlog.md)（Track 0–4 唯一总账）、[`berry-2.0-architecture-plan.md`](rust/docs/plans/berry-2.0-architecture-plan.md)（W0–W7）、[`berry-2.0-rust-redesign.md`](rust/docs/plans/berry-2.0-rust-redesign.md)（Wave 0–6） |
| 本地避坑/复盘 | `~/code/test/文档/技术调研/Berry-近两日提交复盘与避坑-2026-12-29.md`、`Berry-对话不稳全面复盘-2026-12-29.md` |
| 切流/遗留 | `~/code/test/文档/运维状态/Berry-Rust切流记录-2026-12-27.md`、`未完成事项聚合输入-2026-12-28.md` |
| 旧 TS 时代文档归档 | [`docs/archive/README.md`](docs/archive/README.md) |

---

*本文件由 2026-12-29 文档整理重写：旧 TS 时代的 Bun/Socket.IO/Android 强制同步等规则不再作为 Rust 主线约束；恢复 Android/iOS 或触碰旧栈时再启用对应文档并补充。*
