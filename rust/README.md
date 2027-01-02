# Berry Rust workspace

> **⚠ v0.4 纠偏（2026-12-26 晚）**：前端**不新建**——**正式前端 = 旧 `web/` 壳改造接 Rust Berry Core（进行中）**，旧 `android/`、`ios/` 同样保留为壳（后续接 UniFFI Core）；`web-next/`、`android-next/`、`ios-next/` 仅**本地协议原型，非产品、不部署、不用于生产/迁移**。本套件当前只提供 Rust 底层与迁移/部署（`quickstart` 默认只起 hub+runner+MySQL，不启动 web-next；仅本地调试可显式 `--prototype-web`）。现行计划见 `~/code/test/文档/技术调研/Berry-Rust全面复盘与旧Web改造计划-2026-12-26.md`。

Berry 全面改造为 Rust：**Berry Core**（服务端，crate `berry-hub`）+ **Berry Agent**（runner / agent 宿主，crate `berry-runner`）+ **Berry Core client core**（三端共享的客户端核心，crate `berry-client-kernel`）。
总方案见 `~/code/test/文档/技术调研/Berry-Rust全面改造总方案-2026-12-26.md`（v0.3，其中前端/交付物口径已被上条 v0.4 纠偏取代）。

> **快速上手 / 迁移 / 部署**：见 [`docs/quickstart.md`](docs/quickstart.md)（本地 `bash rust/deploy/scripts/quickstart.sh up`，默认不起 web-next、原型加 `--prototype-web`；旧数据迁移 `migrate.sh`；备份 `backup.sh`；发布构建 `build-release.sh --no-web` 只要 Rust 侧；生产 systemd/nginx 模板在 `rust/deploy/`，其中 `berry-web.service`/`web.env.example` 仅 prototype-only）。

> **命名约定**：产品名统一为 **Berry Core（hub）** / **Berry Agent（runner）**；crate 名、二进制名、协议方法前缀（`hub.*` / `runner.*`）与 MySQL 表名仍保留代码名 `berry-hub` / `berry-runner` / `runner` / `machine`。术语表、crate 地图、数据流与完整环境变量总表见 [`docs/architecture.md`](docs/architecture.md)。

> **旧前端与新原型**：旧 `web/` 保留为正式前端壳，数据/同步层改接 `berry-client-wasm`（改造进行中，见 v0.4 计划）；旧 `android/`、`ios/` 同样保留为壳，后续接 `berry-client-uniffi`。旧 TS `../hub`、`../cli`、`../shared` 等已**冻结**，只作 parity 参照，W4 切流验证完成后归档；`web-next/`、`android-next/`、`ios-next/` 已**冻结为原型/测试夹具**，不作产品、不部署、不用于迁移。旧 TS 时代文档已归档至 [`../docs/archive/`](../docs/archive/README.md)。

## Crate 状态（M0–M3 已实现，M3 其余批次进行中）

| crate | 状态 | 说明 |
|---|---|---|
| `crates/berry-protocol` | ✅ 2.0 | `BerryEvent` 统一事件、稳定 `eventId`、协议 v1 帧/REST DTO、`tool_semantics.rs` 单一工具语义真源、版本/能力常量；`berry-schema` 生成 `schema/berry-protocol.schema.json` |
| `crates/berry-domain` | ✅ 2.0 | 零 I/O 纯域内核：`TurnLifecycle`、`HandshakeState` FSM、`fold_delta -> DomainEffects`、`SessionCheckpoint`、顺序无关 `CommutativeTurnEndReading`（原生 + `wasm32`） |
| `crates/berry-mcp` | ✅ 2.0 | 零 SQL 统一 MCP 工具目录与能力策略矩阵（17 工具、Ordinary/BotHome/Worker 审批策略、路由与 schema 单一真源） |
| `crates/berry-probe` | ✅ 2.0 | 轻量独立探针 crate（模型网关与端到端探测共用） |
| `crates/berry-testkit` | ✅ 2.0 | Dev-only 统一测试套件：`FakeClock`、`FaultControl`、四端共享 26 事件 `golden_trace` 夹具（A5 门禁守护） |
| `crates/berry-store` | ✅ 2.0 | MySQL（sqlx 0.9）：迁移 `0001_init.sql`–`0036_widen_tool_record_call_id.sql`（共 35 条，历史缺 `0023`）；事件日志事务分配 `(epoch, seq)`、单调 CAS `session_checkpoints`、`session_tool_records`（`VARCHAR(512)`）、auth/devices/queue/files/search/usage 全仓储 |
| `crates/berry-hub` | ✅ M1/M2/M3 | axum：REST `/api/v1/*`（auth、sessions、events、snapshot（含 `state` 投影）、messages、search、prompt、cancel、queue、permissions、questions、mode、goal、plan approve、models、devices、machines、files（上传/下载/分块/附件/scratchlist）、辅助路由（bootstrap/features/hub settings+audit/agent directory/bind codes/maintenance prune+status/activity observations/telemetry））+ `/health`、WS runner/client/terminal、SSE、Bearer 鉴权 + 多用户/namespace 隔离、模型目录、持久队列、出站通知（webhook/Telegram/ServerChan）、会话模式能力校验、goal/plan 命令路由与 `workflow` 纯函数解析/归一化（`berry_hub::workflow`） |
| `crates/berry-runner` | ✅ M1/M3 | Berry Agent daemon（WS 客户端 + 重连 + 心跳）、`AgentAdapter`（通用 ACP、Claude stream-json、Codex app-server、Pi、9 个声明式 ACP flavor）、权限审批/提问 broker、终端 PTY；测试 mock bins `berry-test-mock-agent`/`-codex`/`-pi` |
| `crates/berry-e2e` | ✅ M1/M3 | 真实进程 e2e：hub + runner(mock ACP) + WS/REST 客户端（含权限/提问/终端/队列）；`cargo build --workspace` 后跑，需 `BERRY_TEST_MYSQL_URL` |
| `crates/berry-client-kernel` | ✅ M2/M3/W1-07 | 客户端内核（Wasm+UniFFI 共用）：状态机 apply_event、Snapshot 视图、RestClient/WsClient/SSE 客户端、WS 自动重连、BerryClient、MemoryStorage、内存 outbox、6 大 Presenter + 增量 TimelinePatch |
| `crates/berry-client-native` | ✅ W1-07 | 客户端原生层（不进 Wasm）：SqliteStorage（rusqlite）、PushDecoder（berry-push-v1 E2E）、TerminalClient（PTY） |
| `crates/berry-client-wasm` | ✅ M2 | wasm-bindgen 0.2.131 → `pkg/`（BerryCoreWasm：applyEventJson/ingestHubFrameJson/snapshotJson/listener 等；wasm 网络由 JS host 喂帧）。**旧 `web/` 壳改造的接入层**（`web/src/core-bridge/`）；`web-next/` 仅作原型用法参考，非产品 |
| `crates/berry-client-uniffi` | ✅ M2/M3 | UniFFI 0.33 → `generated/{kotlin,swift}`（BerryClientFfi async + ClientListener 回调；Swift typecheck 通过；Kotlin 无 kotlinc 仅生成）。供旧 `android/`、`ios/` 壳后续改造；`android-next/`、`ios-next/` 仅原型，非产品 |
| `crates/berry-importer` | ✅ M3 | 旧 Berry SQLite→MySQL 迁移（三家族解码→BerryEvent replay）+ 第三方本地会话导入器（Claude / Codex / OpenCode / Pi / Cursor）；`--dry-run` |
| 测试 mock bins | — | 位于 `crates/berry-runner`：`berry-test-mock-agent` / `berry-test-mock-codex` / `berry-test-mock-pi`（不单独设 `berry-testkit` crate） |

## 构建与测试

```bash
cd rust
cargo test -p berry-protocol

# berry-store / berry-hub / berry-e2e 的 MySQL 集成测试需要 MySQL 8：
# 本机测试实例（容器 berry-mysql8-test）：mysql://root:root@127.0.0.1:33307/berry_test
BERRY_TEST_MYSQL_URL=mysql://root:root@127.0.0.1:33307/berry_test cargo test -p berry-store
BERRY_TEST_MYSQL_URL=mysql://root:root@127.0.0.1:33307/berry_test cargo test -p berry-hub
# 未设置该 env 时，MySQL 测试自动 skip（打印说明）

cargo test -p berry-runner        # 不需要 MySQL（假 hub + mock agent）
cargo fmt --all

# 轻量压测冒烟（零依赖 Bun 脚本；需已运行的 hub，不负责起 hub/MySQL）
bun rust/scripts/load-smoke.ts --hub http://127.0.0.1:18899 --token ct --runner-token rt --sessions 8 --events 100 --clients 8
```

（测试用临时库：每个测试创建独立 `berry_test_*` 数据库并在结束时 DROP。）

### 统一门禁：`rust/scripts/check.sh`

```bash
bash rust/scripts/check.sh          # 全量：密钥形状 → 迁移唯一 → fmt → schema 新鲜度 → clippy → cargo test --workspace
bash rust/scripts/check.sh --quick  # 只跑 密钥形状 + 迁移 + fmt + schema + clippy（跳过测试）
bash rust/scripts/check.sh --help   # 用法
```

- 可在任意 cwd 运行（脚本内部 `cd` 到 `rust/`）。
- **密钥形状**：`rust/scripts/check-secrets.sh`（同 `.githooks/pre-commit`）。
- **迁移唯一**：`rust/scripts/check-migrations.sh` 查 `crates/berry-store/migrations/` 的 `NNNN_名称.sql` 编号唯一、从 1 连续、不换号不重号（2026-12-28 两个 `0020` 撞号让中枢 crash-loop 的教训）；换装前对生产库逐条比 SHA-384 的预检在 `deploy/scripts/host/hub-swap.sh`。
- **迁移只增不改（CI）**：`rust/scripts/check-migration-history.sh` 相对 `HEAD^1` 查迁移目录没有已提交文件被修改/删除/改名（有就红；浅克隆跳过）；自测 `--self-test`。
- **fmt**：`cargo fmt --all -- --check`；失败提示运行 `cargo fmt --all`。
- **schema 新鲜度**：重新运行 `berry-schema` 到临时文件并与提交的 `schema/berry-protocol.schema.json` `diff -u`；失败提示重生成命令 `cargo run -q -p berry-protocol --bin berry-schema > schema/berry-protocol.schema.json`。
- **clippy**：`cargo clippy --workspace --all-targets`，默认**不加** `-D warnings`（既有风格 warning 不阻断，exit 0 即通过）；需要严格时设 `BERRY_CHECK_STRICT_CLIPPY=1`（追加 `-- -D warnings`）。
- **测试**：`cargo test --locked --workspace --no-fail-fast`。若未设 `BERRY_TEST_MYSQL_URL`，脚本探测本地默认测试 MySQL（`127.0.0.1:33307` → `33306`，`root:root` / `berry_test`）；找不到库**直接失败**（`BERRY_CHECK_ALLOW_NO_DB=1` 才允许临时冒烟）。带库时脚本设 `BERRY_TEST_REQUIRE_DB=1`：缺库的测试直接 panic，不再静默 skip 装绿。

## 环境变量（新配置体系，旧 244 个 BERRY_* 不保留）

完整表（含默认值与 importer / 测试变量）见 [`docs/architecture.md` §4](docs/architecture.md#4-环境变量总表)。常用摘要：

| 变量 | 用途 |
|---|---|
| `BERRY_HUB_BIND` | Berry Core 监听地址，默认 `127.0.0.1:8787` |
| `BERRY_HUB_MYSQL_URL` | Berry Core 的 MySQL DSN（必需） |
| `BERRY_HUB_TOKEN` | 共用 token 回退；`BERRY_RUNNER_TOKEN` / `BERRY_CLIENT_TOKEN` 未设时使用 |
| `BERRY_RUNNER_TOKEN` / `BERRY_CLIENT_TOKEN` | runner / client 的 Bearer token（`BERRY_CLIENT_TOKEN` 为静态 Admin token） |
| `BERRY_HUB_VERSION` | `/health` 返回的版本（默认 crate 版本） |
| `BERRY_HUB_URL` / `BERRY_RUNNER_TOKEN` / `BERRY_MACHINE_ID` / `BERRY_AGENT_SPEC` / `BERRY_AGENT_CWD` | Berry Agent 配置（CLI 参数优先） |
| `BERRY_RUNNER_HEARTBEAT_MS` | runner 心跳间隔，默认 15000 |
| `BERRY_RUNNER_PERMISSIONS`（或 CLI `--permissions auto|defer`） | runner 权限模式，默认 `defer`（等客户端决定） |
| `BERRY_RUNNER_NAMESPACE`（或 CLI `--namespace`） | runner 的 machine namespace，默认 `default` |
| `BERRY_RUNNER_QUESTION_TIMEOUT_MS` | runner 提问等待超时，默认 300000（300s） |
| `BERRY_AUTH_TOKEN_TTL_DAYS` | 用户 access token 过期天数，默认 30 |
| `BERRY_AUTH_RATE_LIMIT_MAX` / `BERRY_AUTH_RATE_LIMIT_WINDOW_MS` | login/register 按 username 限流：窗口内最大尝试次数（成功/失败都计数，默认 20）/ 窗口毫秒（默认 300000 = 5 分钟）；超限 429 `too_many_requests` + `Retry-After` |
| `BERRY_TERMINAL_SHELL` | 可选：服务端固定终端 shell 路径（如 `/bin/bash`）。未设时 hub 下发 `shell: null`，runner 回退 `$SHELL`/`/bin/sh`；客户端传入的 `shell`/`cwd`/`terminalId` 一律被忽略（H-01） |
| `BERRY_TERMINAL_MAX_PER_CONN` / `BERRY_TERMINAL_MAX_PER_SESSION` / `BERRY_TERMINAL_MAX_PER_MACHINE` | 终端数量上限（M-05）：每连接（默认 4）/ 每 session（默认 4）/ 每 machine（默认 16）；超限 `terminal.error{code:"too_many_terminals"}` 且不下发 runner |
| `BERRY_TERMINAL_IDLE_TIMEOUT_MS` | 终端空闲超时（默认 900000 = 15 分钟；`0` 关闭 sweeper）。`last_activity` 由 open/input/resize/output 刷新；超时后 hub 移除终端、通知 runner close 并给客户端 `terminal.exit{exitCode:null,signal:null}` |
| `BERRY_TERMINAL_DETACHED_TIMEOUT_MS` | 没有页面连着的终端保留多久（E-10，默认 600000 = 10 分钟；`0` = 只受 idle timeout 约束）。页面连接断开不关 PTY：同一调用方回来时续接同一终端并回放最近 256 KiB 输出；超时无人回来则关闭 |
| `BERRY_HTTP_RATE_LIMIT_PER_MIN` / `BERRY_HTTP_RATE_LIMIT_BURST` | 全局 HTTP 限流（M-08）：每调用者每 60s 窗口请求数（默认 600；`0` 禁用）/ 每 1s 突发上限（默认 100；`0` 不设秒级上限）。携带 bearer token（`Authorization: Bearer` 或 `?token=`）按 token 的 sha256 前 16 位分桶，无 token 按 `X-Forwarded-For` 首段或 `anonymous`；超限 429 `too_many_requests` + `Retry-After`；`/health` 豁免 |
| `BERRY_QUEUE_MAX_PER_SESSION` | 每 session 持久队列长度上限（M-10，默认 100；`0` = 不限）；满时 `POST .../prompt` 入队返回 409 `queue_full`（不插入队列行/消息/事件） |
| `BERRY_FORK_MAX_EVENTS` | 单次 fork 最多复制事件数（M-10，默认 2000；`0` = 不限）；超过返回 400 `fork_too_large`，不写入任何数据 |
| `BERRY_RETENTION_DAYS` / `BERRY_RETENTION_SWEEP_MS` | 数据保留天数（M-10，默认 `0` = 禁用）/ 周期 sweep 间隔（默认 3600000 = 1h）。启用后启动即 sweep 并周期执行：删除旧 epoch（`epoch < sessions.epoch`）且 `timestamp` 早于 cutoff 的 `session_events`、`updated_at` 早于 cutoff 的 `commands`、已过期的 `auth_tokens` |
| `BERRY_ALLOWED_ORIGINS` | 可选逗号分隔 Origin 白名单（L-15，默认未设 = 不校验）；设置后 `/api/*` 与三个 WS upgrade 带 `Origin` 且不匹配 → 403 `origin_not_allowed`；无 `Origin` 的非浏览器请求放行；`/health` 豁免 |
| `BERRY_AUTH_MAX_TOKENS_PER_USER` | 每用户保留的最多 token 数（L-01，默认 20；`0` = 不限）；login 时删除过期 token 并裁掉最旧的超额 token |
| `BERRY_MODEL_CATALOG_FILE` | 模型目录 JSON 文件路径（缺省用内置 11 条目录；非法启动即失败） |
| `BERRY_BLOB_DIR` | 文件 blob 本地根目录（F-04，默认 `./data/blobs` 相对 hub cwd；内容寻址 `<sha[..2]>/<sha>`，tmp+rename 原子写，惰性建目录） |
| `BERRY_MAX_UPLOAD_BYTES` | 单文件上传大小上限（F-01，默认 26214400 = 25 MiB；简单直传与分块上传总量共用，超限 413 `file_too_large`） |
| `BERRY_UPLOAD_CHUNK_BYTES` | 分块上传 chunkSize（F-01，默认 4194304 = 4 MiB；上限夹到 8 MiB） |
| `BERRY_UPLOAD_MIME_ALLOWLIST` | MIME 白名单（F-01，逗号分隔 `type/subtype` 或 `type/*`；未设 = 默认安全集 image/png|jpeg|gif|webp|avif、application/pdf|json|zip|octet-stream、text/plain|markdown|csv、audio/*、video/*；`*` = 允许任何合法 MIME；拒绝 415 `unsupported_media_type`） |
| `BERRY_MAX_ATTACHMENTS_PER_PROMPT` | 单条 prompt 附件数上限（F-05，默认 10；`0` = 不限；超限 400 `too_many_attachments`） |
| `BERRY_MAX_ATTACHMENT_BYTES_PER_PROMPT` | 单条 prompt（与 scratchlist）附件大小总和上限（F-05，默认 104857600 = 100 MiB；`0` = 不限；超限 400 `attachments_too_large`） |
| `BERRY_MAX_SCRATCHLIST_ATTACHMENTS` | 单条 scratchlist 附件数上限（F-03，默认 20；`0` = 不限） |
| `BERRY_PUBLIC_URL` | 可选：hub 对外基址，用于 `POST /api/v1/bind/codes` 的 `bindUri`（`berry://bind?hub=<encoded>&code=<code>`；未设则省略 `hub` 参数） |
| `BERRY_DIRECTORY_ROOTS` | `GET /api/v1/agent/directory` 允许的 hub 本机目录根（`:` 分隔；**默认空 = 端点禁用** 403 `directory_disabled`；规范化后前缀校验防 `..`/symlink 逃逸；Admin only） |
| `BERRY_DIRECTORY_MAX_ENTRIES` | 单次目录列表最多返回条目（G-11，默认 500，夹 1..=10000；超出置 `truncated:true`） |
| `BERRY_BIND_CODE_TTL_MS` | 一次性绑定码有效期（G-12，默认 300000 = 5 分钟；`POST /api/v1/bind/codes` → `POST /api/v1/bind/complete` 兑换新用户 token） |
| `BERRY_TELEMETRY_MAX_BATCH` | `POST /api/v1/telemetry/events` 单请求最多事件数（G-14，默认 100，夹 1..=500） |
| `BERRY_MAINTENANCE_DEFAULT_DAYS` | `POST /api/v1/maintenance/prune` 未给 `olderThanMs`/`days` 且 `BERRY_RETENTION_DAYS=0` 时的默认年龄天数（G-13，默认 30） |
| `BERRY_NOTIFY_WEBHOOK_URL` | 出站通知 webhook（POST JSON；未设禁用） |
| `BERRY_TELEGRAM_BOT_TOKEN` / `BERRY_TELEGRAM_CHAT_ID` / `BERRY_TELEGRAM_API_BASE` | 出站通知 Telegram（API base 默认 https://api.telegram.org） |
| `BERRY_SERVERCHAN_SENDKEY` / `BERRY_SERVERCHAN_API_BASE` | 出站通知 ServerChan（API base 默认 https://sctapi.ftqq.com） |
| `BERRY_NOTIFY_TIMEOUT_MS` / `BERRY_NOTIFY_TURN_END` | 通知超时（默认 5000ms）/ turn.ended 策略 `failed`(默认)|`all`|`off` |
| `BERRY_CLAUDE_PATH` / `BERRY_CODEX_APP_SERVER_BIN` / `BERRY_PI_PATH` / `BERRY_PI_COMMAND` | agent 二进制路径覆盖（默认 `claude` / `codex` / `pi`） |
| `BERRY_IMPORTER_SQLITE` / `BERRY_IMPORTER_MYSQL` / `BERRY_IMPORTER_DRY_RUN` / `BERRY_IMPORTER_*_ROOT` | importer 配置（legacy SQLite、目标 MySQL、dry-run、各 transcript 根目录） |
| `BERRY_TEST_MYSQL_URL` | 测试专用 MySQL DSN（未设则 MySQL 测试 skip） |
| `RUST_LOG` | hub tracing 过滤（默认 `info`） |
| `BERRY_CHECK_STRICT_CLIPPY` | 仅 `check.sh`：`1` 时 clippy 追加 `-- -D warnings` |

## 文档

- [`docs/README.md`](docs/README.md) — **Rust 文档导航与写作规范**（单一真源、文档地图、状态词表）
- [`docs/architecture.md`](docs/architecture.md) — 术语（Berry Core = hub / Berry Agent = runner）、crate 地图与依赖方向、数据流、状态/事件/读态/工具时间线、环境变量、测试与门禁
- [`docs/protocol-v1.md`](docs/protocol-v1.md) — 新协议 v1 规范（REST + WS + SSE、帧、事件、游标与幂等）
- [`docs/quickstart.md`](docs/quickstart.md) — 本地开发与运行
- [`docs/adr/0001-drop-legacy.md`](docs/adr/0001-drop-legacy.md) — 历史遗留清理决定（删 42 级迁移 / 三家族 / SQLite 特化 / 旧 env / hapi 常量等）
- [`docs/adr/0002-client-core-ffi.md`](docs/adr/0002-client-core-ffi.md) — 客户端 Berry Core 的 FFI 形态（UniFFI + wasm-bindgen）
- [`schema/berry-protocol.schema.json`](schema/berry-protocol.schema.json) — 协议类型 JSON Schema（`berry-schema` 生成，改 `berry-protocol` 类型后须重生成）
- **Berry 2.0 架构计划**：[`docs/plans/berry-2.0-architecture-plan.md`](docs/plans/berry-2.0-architecture-plan.md)（缺口/修复清单 W0–W7，含 owner 决策）、[`docs/plans/berry-2.0-rust-redesign.md`](docs/plans/berry-2.0-rust-redesign.md)（Rust 内核重做方案）
- `~/code/test/文档/技术调研/Berry-近两日提交复盘与避坑-2026-12-29.md` — 12-28/29 提交复盘与避坑清单
- `~/code/test/文档/技术调研/Berry-对话不稳全面复盘-2026-12-29.md` — 线上「对话不稳」根因与证据
- `~/code/test/文档/技术调研/Berry-旧Web改造-W1桥接设计.md` — 旧 Web 壳接 Rust Core wasm 的 W1 桥接设计（历史设计，现状见 `docs/architecture.md` §3.11）
## 磁盘与编译优化（小磁盘环境）

本机全局 `~/.cargo/config.toml` 已配置：所有 Rust 项目共享 target 目录 `~/.cargo-target`、`rustc-wrapper = sccache`、`incremental = false`，并新增 `[env] SCCACHE_CACHE_SIZE = "1G"`（sccache 缓存 LRU 上限 1G，原 3G+）。本 workspace 在 `Cargo.toml` 进一步收敛：

- `[profile.dev]` / `[profile.test]`：`debug = 0`、`incremental = false` —— 关闭调式信息（依赖图大：sqlx/axum/uniffi/rusqlite 等，full debug info 会让产物膨胀到数 GB，链接也更吃内存）。需要行号/断点时临时：`CARGO_PROFILE_DEV_DEBUG=2 cargo test ...`。
- `[profile.release]`：`debug = 0` + `strip = "debuginfo"`（发布二进制度假/体积更小）。
- **清理建议**（`~/.cargo-target` 是全机共享目录，每一步先看 `cargo clean -n` 的 dry-run 汇总）：
  - `bash rust/scripts/disk-report.sh` — 查看各目录占用（target / registry / sccache / Docker）。
  - **`cargo clean`（不带参数）会清空整个共享 `~/.cargo-target`**（当前约 28GB，含其它 Rust 项目产物——纯构建缓存，删后各项目各自重建）；`cargo clean --workspace` 实测 summary 也有 ~17GB（含共享依赖产物）；`cargo clean -p <crate>` 也可能带出数 GB 依赖产物。**不要随手执行**；只在磁盘吃紧时先 `cargo clean -n` 看清楚再决定。删整个目录等价且最干净：`rm -rf ~/.cargo-target`（下一轮 `bash rust/scripts/check.sh` 冷编约 4 分钟）。
  - 改 profile（debug=0）后旧 debug-info 产物会与新产物并存（目标目录会暂时变大），彻底回收需上面整目录清理。
  - `sccache --stop-server && rm -rf ~/Library/Caches/Mozilla.sccache` 可整体清 sccache（上限 1G，LRU 自动淘汰）。
  - 测试用 MySQL 8.4 容器 `berry-mysql8-test`（镜像 1.09GB）保留；备用 MariaDB 容器/镜像（482MB）已移除。`docker system df` 里 `swift:6.3-noble`（5.27GB）非本 workspace 资产，勿误删。
  - 不用 `cargo test --release`（另建 release 产物）；`check.sh --quick` 只跑 fmt/schema/clippy 可省测试编译。
  - 实测收益：`[profile.dev] debug=0` 后 uniffi 静态库 366MB→155MB、berry-hub 42MB→36MB、berry-runner 25MB→20MB；冷编 check.sh 全量 3m54s。
