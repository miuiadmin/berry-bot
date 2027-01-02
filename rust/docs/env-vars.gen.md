# BERRY_* 环境变量总表（生成物，勿手改）

> 生成：`bash rust/scripts/check-env-docs.sh --generate`（来源：生产源码中的 `BERRY_*` 字面量；
> `.env_remove("BERRY_...")` 等被移除变量的字面量不计入）。
> 变量说明以 `rust/docs/architecture.md` §4 为准；新增变量请同步补说明后重新生成。

| 变量 | 生产源码来源 | 说明 |
|---|---|---|
| `BERRY_AB_CONFIRM_MS` | `rust/crates/berry-runner/src/ab.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_ADMIN_TOKEN` | `rust/crates/berry-runner/src/tool_transport.rs` | Hub 管理员令牌；由 `tool_transport::attach_env` 从全部子 Agent 环境变量强制剥离（`RC-P5`）。 |
| `BERRY_AGENT_CWD` | `rust/crates/berry-runner/src/config.rs` | turn 默认工作目录。 |
| `BERRY_AGENT_DATA_DIR` | `rust/crates/berry-runner/src/local.rs` | runner 本地数据根（`agent=berry` 的会话与 agent 文件；`local.rs`）。 |
| `BERRY_AGENT_SPEC` | `rust/crates/berry-runner/src/config.rs`, `rust/crates/berry-runner/src/doctor.rs` | agent spec：`claude`、`codex[:cmd]`、`pi[:cmd]`、`acp:<cmd> [args…]`、`mock:<path>` 或声明式 flavor（`dsh`/`cursor`/`opencode`/`kimi`/`hermes`/`grok`/`zcode`/`copilot`/`agy`）。一个 Runner 进程按**会话自己的 `agent`** 选适配器，向中枢上报并提供的是：这个 spec 命名的那种、各 `BERRY_AGENT_SPEC_<AGENT>`（如 `BERRY_AGENT_SPEC_DSH=dsh`）命名的、本机装了的内置 CLI（`claude`/`codex`/`pi`）；声明式 flavor 只有被 spec 点名才提供（默认命令装了不等于能跑）。没有说明 agent 的会话用这个 spec 的 agent。中枢下发的 prompt 带 `session`（agent、model、permissionMode、interactionMode、reasoningEffort），Runner 据此在回合前对齐会话配置。 |
| `BERRY_ALERTS_DISABLED` | `rust/crates/berry-hub/src/alerts.rs` | 设为 `1`/`true` 时 hub 不启动告警循环（告警扫描整体关闭）。 |
| `BERRY_ALLOWED_ORIGINS` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_ALLOW_ADHOC_CODE_SIGNATURE` | `rust/crates/berry-runner/src/ota_verify.rs` | 仅本地开发逃生门：`1`/`true` 时允许 ad-hoc cdhash 签名通过 `ota_verify`（生产/发布禁用）。 |
| `BERRY_ALLOW_QUERY_TOKEN` | `rust/crates/berry-hub/src/http_guard.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_ANDROID_PUSH` | `rust/crates/berry-hub/src/config.rs` | 原生推送（Android）传输：`auto`（配了 FCM 服务账号走 FCM，否则配了中继地址走中继，否则关）/ `fcm` / `relay` / `off`。载荷始终 `berry-push-v1` 端到端加密（见 §3.6b）。 |
| `BERRY_API_URL` | `rust/crates/berry-runner/src/tasks.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_APNS_BASE_URL` | `rust/crates/berry-hub/src/config.rs` | APNs 基址覆盖（自建网关 / 测试）。 |
| `BERRY_AUTH_MAX_TOKENS_PER_USER` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_AUTH_RATE_LIMIT_MAX` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_AUTH_RATE_LIMIT_WINDOW_MS` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_AUTH_TOKEN` | `rust/crates/berry-runner/src/tool_transport.rs` | Hub 认证令牌；由 `tool_transport::attach_env` 从全部子 Agent 环境变量强制剥离（`RC-P5`）。 |
| `BERRY_AUTH_TOKEN_TTL_DAYS` | `rust/crates/berry-hub/src/config.rs` | 用户 access token 过期天数（无效值回退默认）。 |
| `BERRY_BIND_CODE_TTL_MS` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_BLOB_DIR` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_BLOB_MAX_TOTAL_BYTES` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_BOT_UNIFIED` | `rust/crates/berry-bot/src/main.rs`, `rust/crates/berry-runner/src/tool_transport.rs` | 内部标记：由 `berry-bot` 入口设置，`tool_transport` 据此在每回合 PATH 中放置指向当前可执行文件的 `berry` 符号链接（单二进制 argv0 路由到 CLI）。 |
| `BERRY_CLAUDE_PATH` | `rust/crates/berry-runner/src/adapters/claude/mod.rs`, `rust/crates/berry-runner/src/doctor.rs` | Claude CLI 二进制路径。 |
| `BERRY_CLAUDE_RESULT_SILENCE_MS` | `rust/crates/berry-runner/src/adapters/claude/mod.rs` | Claude `result` 之后的静默等待窗口（测试可用短值；`0`/非法回退默认）。 |
| `BERRY_CLIENT_TOKEN` | `rust/crates/berry-cli/src/lib.rs`, `rust/crates/berry-e2e/src/lib.rs`, `rust/crates/berry-hub/src/config.rs` 等 6 处 | 静态管理员（Admin）token。 |
| `BERRY_CLI_BIN` | `rust/crates/berry-runner/src/tool_transport.rs` | 由 `berry-bot runtime` 在子 Agent 进程中自动注入的同目录 `berry` CLI 绝对路径，搭配 `BERRY_TOOL_SOCK` 实现零明文令牌 CLI-First 调用（`W2-1`）。 |
| `BERRY_CLI_TOKEN` | `rust/crates/berry-runner/src/tasks.rs` | runner 任务/CLI 客户端 token：`BERRY_CLIENT_TOKEN` 未设时的回落（旧 CLI 同名）。 |
| `BERRY_CODEX_APP_SERVER_BIN` | `rust/crates/berry-runner/src/adapters/codex/mod.rs`, `rust/crates/berry-runner/src/doctor.rs` | Codex app-server 二进制。 |
| `BERRY_DB_MAX_CONNECTIONS` | `rust/crates/berry-store/src/store.rs` | `berry-store` MySQL 连接池最大连接数（范围 `4..=128`；同时开启 `>200ms` 慢查询 WARN 日志）。 |
| `BERRY_DB_READ_MAX_CONNECTIONS` | `rust/crates/berry-store/src/store.rs` | `berry-store` 独立只读意图连接池最大连接数（范围 `2..=64`，懒建连，隔离全文本搜索/`/metrics` 与实时事件写盘，`2.1-W0-02`）。 |
| `BERRY_DIRECTORY_MAX_ENTRIES` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_DIRECTORY_ROOTS` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_DISABLE_PEER_TOOLS` | `rust/crates/berry-hub/src/mcp_http.rs` | 设为 `1`/`true` 时在 Hub 工具网关强制禁用普通会话的 peer 协同工具（`list_peers`/`inspect_peer`/`ping_peer`/`spawn_peer`，Bot Home 豁免，`HB-P2`）。 |
| `BERRY_DSH_ACP_ARGS_JSON` | `rust/crates/berry-runner/src/flavors.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_DSH_ACP_COMMAND` | `rust/crates/berry-runner/src/flavors.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_DSH_ACP_CONFIG` | `rust/crates/berry-runner/src/flavors.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_DSH_KEY_FIXED` | `rust/crates/berry-hub/src/model_catalog/plan.rs`, `rust/crates/berry-protocol/src/model_launch.rs` | dsh 改址固定路由的 API key 环境变量名（`model_launch::DSH_FIXED_KEY_ENV`，随计划下发为 `apiKeyEnv`）。 |
| `BERRY_DSH_NATIVE_QUESTIONS` | `rust/crates/berry-runner/src/dsh_bridges.rs` | dsh 提问桥：`1` 开、`0` 关；不说则只随官方 `dsh --profile acp`（可带 `--patch`）的启动形状启用。 |
| `BERRY_DSH_QUESTIONS_TOKEN` | `rust/crates/berry-runner/src/dsh_bridges.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_DSH_QUESTIONS_URL` | `rust/crates/berry-runner/src/dsh_bridges.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_DSH_STREAM_BRIDGE` | `rust/crates/berry-runner/src/dsh_bridges.rs` | dsh 助手输出流桥，取舍同上。 |
| `BERRY_DSH_STREAM_TOKEN` | `rust/crates/berry-runner/src/dsh_bridges.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_DSH_STREAM_URL` | `rust/crates/berry-runner/src/dsh_bridges.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_E2E_LOG` | `rust/crates/berry-e2e/src/lib.rs` | `berry-e2e` 进程输出日志级别（`info` / `debug`，排查 e2e 用）。 |
| `BERRY_FCM_API_BASE` | `rust/crates/berry-hub/src/config.rs` | FCM API 基址覆盖（自建网关 / 测试）。 |
| `BERRY_FORK_MAX_EVENTS` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_HOME` | `rust/crates/berry-runner/src/machine_id.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_HTTP_RATE_LIMIT_BURST` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_HTTP_RATE_LIMIT_PER_MIN` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_HUB_AUTO_TITLE_PER_TURN` | `rust/crates/berry-hub/src/config.rs` | Claude 会话每轮经 `change_title` 改写标题的开关（见 §3.9）。 |
| `BERRY_HUB_BIND` | `rust/crates/berry-e2e/src/lib.rs`, `rust/crates/berry-hub/src/config.rs` | 监听地址。 |
| `BERRY_HUB_DELTA_TTL_HOURS` | `rust/crates/berry-hub/src/config.rs` | 已结算流的旧 delta 保留小时数（`0` 关闭裁剪；每小时裁剪当前 epoch）。 |
| `BERRY_HUB_MYSQL_URL` | `rust/crates/berry-e2e/src/lib.rs`, `rust/crates/berry-hub/src/config.rs`, `rust/crates/berry-runner/src/child_env.rs` 等 4 处 | MySQL DSN；启动时自动跑 migrations。 |
| `BERRY_HUB_SOCKET_WRITE_WAIT_MS` | `rust/crates/berry-hub/src/config.rs` | WS 单写任务：一帧写出超过该时长即判半开连接并断开（2026-12-29 半开僵死教训）。 |
| `BERRY_HUB_TOKEN` | `rust/crates/berry-hub/src/config.rs`, `rust/crates/berry-runner/src/child_env.rs`, `rust/crates/berry-runner/src/cli.rs` 等 6 处 | 共用回退 token；下列具体 token 未设时使用。 |
| `BERRY_HUB_TURN_STALL_MS` | `rust/crates/berry-hub/src/config.rs` | 中枢单一沉默权威（D7）：仅统计可见进展（非 thinking-only / usage），超时发提示并走 `NoServerChan` 告警；`0` 关掉（`protocol-v1.md` §25）。 |
| `BERRY_HUB_UPGRADE_CUT_QUIET_MS` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_HUB_URL` | `rust/crates/berry-cli/src/lib.rs`, `rust/crates/berry-runner/src/config.rs`, `rust/crates/berry-runner/src/doctor.rs` 等 4 处 | Berry Core WS URL，如 `ws://127.0.0.1:8787/ws/v1/runner`。 |
| `BERRY_HUB_URLS` | `rust/crates/berry-runner/src/ws.rs` | 逗号分隔的 Runner 多 Hub 备选入口列表（如 `https://berry.ucyy.cn,https://agent.supertoken.lol:8443`）；主入口建连失败时自动轮转故障切换（`2.1-W3-05`/`RC-M10`）。 |
| `BERRY_HUB_VERSION` | `rust/crates/berry-e2e/src/lib.rs`, `rust/crates/berry-hub/src/config.rs` | `/health` 返回的 `version`。 |
| `BERRY_IMPORTER_BIN` | `rust/crates/berry-runner/src/cli.rs` | `berry-runner import` 委托的导入器二进制路径（`--importer-bin` 优先）。 |
| `BERRY_IMPORTER_CLAUDE_ROOT` | `rust/crates/berry-importer/src/cli.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_IMPORTER_CODEX_ROOT` | `rust/crates/berry-importer/src/cli.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_IMPORTER_CURSOR_ROOT` | `rust/crates/berry-importer/src/cli.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_IMPORTER_DRY_RUN` | `rust/crates/berry-importer/src/cli.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_IMPORTER_EXISTING_ONLY` | `rust/crates/berry-importer/src/cli.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_IMPORTER_MACHINE_ALIASES` | `rust/crates/berry-importer/src/cli.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_IMPORTER_MYSQL` | `rust/crates/berry-importer/src/cli.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_IMPORTER_OPENCODE_ROOT` | `rust/crates/berry-importer/src/cli.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_IMPORTER_PI_ROOT` | `rust/crates/berry-importer/src/cli.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_IMPORTER_SETTINGS` | `rust/crates/berry-importer/src/cli.rs` | `berry-importer catalog`：旧中枢 `settings.json` 路径（`--settings` 同义）。 |
| `BERRY_IMPORTER_SQLITE` | `rust/crates/berry-importer/src/cli.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_IOS_PUSH` | `rust/crates/berry-hub/src/config.rs` | 原生推送（iOS）传输：`relay` / `apns` / `off`。 |
| `BERRY_KEYRING_WRITE_V1` | `rust/crates/berry-hub/src/config.rs` | 密钥环扩展/收缩开关：`1/true/on/yes` 时新封存记录写 `v1\\|\\|kid\\|\\|nonce\\|\\|ciphertext`，否则写 legacy `nonce\\|\\|ciphertext`；无论取值，打开均兼容两种格式。全网 Runner 升级完成后再切 `1` 并轮换。 |
| `BERRY_LEGACY_JWT_SECRET_FILE` | `rust/crates/berry-hub/src/auth.rs` | 旧 TS 中枢 HS256 JWT 密钥文件：设置后才验旧 JWT（兼容旧客户端 token）。 \| 2.2-W0-02 起旧 HS256 JWT 只映射为普通 `User`（`scopes=user`、按 `ns` 限定 namespace），不再获得 Admin 权限。 |
| `BERRY_LOG_FORMAT` | `rust/crates/berry-hub/src/server.rs` | `json` 时 Hub 日志以 NDJSON 输出（带 current span 字段），供日志采集；默认纯文本。 |
| `BERRY_MACHINE_ID` | `rust/crates/berry-runner/src/config.rs`, `rust/crates/berry-runner/src/machine_id.rs` | `runner.hello` 中的稳定 machine id（或 `--machine-id`）。未配置时依次取本机旧安装的 `~/.berry-bot/settings.json` → `machineId`、`runner.state.json` → `startedWithMachineId`（兼容 `~/.hapi`），都没有才用主机名；这样迁移过来的会话仍属于本机。旧 Runner 还在同一机器 ID 下运行时拒绝启动（`BERRY_RUNNER_ALLOW_LEGACY_RUNNER=1` 可越过）。 |
| `BERRY_MACOS_SIGN_IDENTIFIER` | `rust/crates/berry-runner/src/ota_verify.rs` | macOS 固定签名 identifier；`ota_verify`/`upgrade.rs` 核对 requirement 必须含该 identifier 与 certificate leaf，拒绝 ad-hoc cdhash。 |
| `BERRY_MAINTENANCE_DEFAULT_DAYS` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_MAX_ATTACHMENTS_PER_PROMPT` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_MAX_ATTACHMENT_BYTES_PER_PROMPT` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_MAX_SCRATCHLIST_ATTACHMENTS` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_MAX_UPLOAD_BYTES` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_MODEL_CATALOG_FILE` | `rust/crates/berry-hub/src/config.rs` | 模型目录 JSON 路径（`{"models":[...]}` 或裸数组）；非法/缺失/重复 id 启动即失败。 |
| `BERRY_NOTICE_PLANNER` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_NOTIFY_TIMEOUT_MS` | `rust/crates/berry-hub/src/notify.rs` | 通知 HTTP 超时。 |
| `BERRY_NOTIFY_TURN_END` | `rust/crates/berry-hub/src/notify.rs` | `turn.ended` 通知策略：`failed` \\| `all` \\| `off`。 |
| `BERRY_NOTIFY_WEBHOOK_URL` | `rust/crates/berry-hub/src/notify.rs` | 出站通知 webhook（POST JSON）。 |
| `BERRY_OTA_PUBLIC_KEY_FILES` | `rust/crates/berry-hub/src/config.rs` | 逗号分隔的 Ed25519 SPKI PEM 文件列表，用于 Hub 上传 `X-Berry-Ota-Manifest` 时即验签（支持双钥过渡；首把为旧/主钥，省略 `otaPubkeys` 的旧 Runner 只认首把签的 `signature`）；未设或读空时回退内置 `berry-runner/ota-public.pem`。上传审计记 `matchedFingerprints`/`primarySignerFingerprint`/`declaredPubkeys`，派发前按机器声明的 `otaPubkeys` 校验。 |
| `BERRY_OTA_REQUIRE_SIGNATURE` | `rust/crates/berry-runner/src/upgrade.rs` | 可选：设为 `1`/`true` 时，`berry-bot runtime` 强制校验升级响应头 `X-Berry-Ota-Manifest` 的内嵌 Ed25519 签名（缺失或篡改一律拒装，`RC-P4`）。 |
| `BERRY_OTA_TRANSITION_PUBLIC_KEY_FILES` | `rust/crates/berry-runner/src/ota_verify.rs` | 可选：逗号分隔的 Ed25519 SPKI PEM 路径；`berry-bot runtime` 运行时在内置主钥之外追加信任的过渡备钥（指纹随 `runner.hello` 的 `capabilities.otaPubkeys` 上报，指纹=公钥 SPKI DER 的 SHA-256 小写十六进制）。 |
| `BERRY_OTLP_LOGS_URL` | `rust/crates/berry-hub/src/otlp_logs.rs` | 设置 `http(s)://…/v1/logs` 后 Hub 额外把 tracing 事件以 OTLP/HTTP JSON 批量导出（有界队列 1024、2s/200 条批）；不设则只写 stdout。 |
| `BERRY_PERMISSION_RULES` | `rust/crates/berry-runner/src/permission_rules.rs` | always-allow 规则 kill switch：`off`/`0`/`false`/`no` 时不读也不记规则（每次请求都问），磁盘上已有规则文件保持不动；其他值/未设照常。 |
| `BERRY_PI_COMMAND` | `rust/crates/berry-runner/src/adapters/pi/mod.rs`, `rust/crates/berry-runner/src/doctor.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_PI_PATH` | `rust/crates/berry-runner/src/adapters/pi/mod.rs`, `rust/crates/berry-runner/src/doctor.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_PUBLIC_URL` | `rust/crates/berry-hub/src/config.rs` | 中枢的公网地址（如 `https://berry.example.com`）：会话的中继令牌指向 `{url}/api/v1/relay`。未设时会话的中转无法进行，只有本机持 key 的网关可用。 |
| `BERRY_PUSH_RELAY_URL` | `rust/crates/berry-hub/src/config.rs` | 推送中继基址（如 `https://push.hapi.run`）；未设时 `relay` 传输不可用。 |
| `BERRY_QUEUE_MAX_PER_SESSION` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RELAY_BREAKER_COOLDOWN_MS` | `rust/crates/berry-hub/src/config.rs` | 单源熔断开路后的冷却时间（1s–1h 夹取；之后半开探一次）。 |
| `BERRY_RELAY_BREAKER_FAILURES` | `rust/crates/berry-hub/src/config.rs` | 单源熔断：连续 provider 失败多少次后开路（`0` 关闭熔断）。 |
| `BERRY_RELAY_DRAIN_MS` | `rust/crates/berry-hub/src/config.rs` | Hub 停止信号后在途 LLM 流的最长 drain 窗口（0=立即以 `hub-shutdown` 结束；≤10min）。 |
| `BERRY_RELAY_FIRST_BYTE_TIMEOUT_MS` | `rust/crates/berry-hub/src/config.rs` | 模型中继等待上游首字节超时（5s–30min 夹取；读入类型化 `Config`）。 |
| `BERRY_RELAY_MAX_INFLIGHT` | `rust/crates/berry-hub/src/config.rs` | 全局在途模型中继调用上限（1..10000）；超过即 429 `relay_inflight_limit`，许可随响应体结束/断开释放。 |
| `BERRY_RELAY_MODEL_PRICES_JSON` | `rust/crates/berry-hub/src/config.rs` | 模型单价 JSON（按模型名 → `{inputUsdPerMillion, outputUsdPerMillion, cacheReadUsdPerMillion, cacheWriteUsdPerMillion}`），用于 relay 调用成本估算（微美元整数）；未设则只记 usage 不记成本。 |
| `BERRY_RELAY_SCRUB_ERROR_BODIES` | `rust/crates/berry-hub/src/config.rs` | 是否对 4xx/5xx 小 JSON/文本错误体做上游基础设施脱敏（`projects/<id>`、`aiplatform.googleapis.com`）；流式响应不动。 |
| `BERRY_RELAY_STREAM_IDLE_TIMEOUT_MS` | `rust/crates/berry-hub/src/config.rs` | 模型流开始后最长静默（1s–1h 夹取）。 |
| `BERRY_RELAY_TOKEN_IDLE_MS` | `rust/crates/berry-hub/src/config.rs` | 会话 relay token 的空闲有效期（默认 12h；1min–24h 夹取）。 |
| `BERRY_RETENTION_DAYS` | `rust/crates/berry-hub/src/config.rs` | 事件/消息保留天数（maintenance prune 用）；`BERRY_TELEMETRY_WEB_RETENTION_DAYS` 默认 14。 |
| `BERRY_RETENTION_SWEEP_MS` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_AB` | `rust/crates/berry-runner/src/ab.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_ALLOW_LEGACY_RUNNER` | `rust/crates/berry-runner/src/machine_id.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_AUTH_MODE` | `rust/crates/berry-hub/src/config.rs` | Runner WS 凭据模式：`dual` 同时接受共享 `BERRY_RUNNER_TOKEN` 与机器绑定的 per-machine token（`X-Berry-Machine-Id` + `machine_tokens` 哈希）；`per_machine` 只接受合法 per-machine token。切换前先用 `POST /api/v1/runner/auth/enroll` 为每台机器换取凭据。 |
| `BERRY_RUNNER_CANARY_MACHINES` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_GENERATION` | `rust/crates/berry-runner/src/ab.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_HEARTBEAT_MS` | `rust/crates/berry-runner/src/config.rs` | 心跳间隔。 |
| `BERRY_RUNNER_MAX_CONCURRENT_TURNS` | `rust/crates/berry-runner/src/config.rs` | 单 runner 并发回合上限；随 `runner.hello.capabilities.maxConcurrentTurns` 上报，hub 以此做机器级准入（满槽时 prompt 留在 hub 持久队列、`prompt.wait_changed` 报 `machine_capacity`），runner 内仍以信号量兜底。 |
| `BERRY_RUNNER_MODEL` | `rust/crates/berry-runner/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_MODEL_GATEWAY_BIND` | `rust/crates/berry-runner/src/ab.rs`, `rust/crates/berry-runner/src/model_gateway/mod.rs`, `rust/crates/berry-runner/src/model_launch.rs` | Agent Runtime 内置模型网关监听地址（随 `berry-runner run` 自启；`off`/`0` 关闭；非回环绑定必须配 token）。 |
| `BERRY_RUNNER_MODEL_GATEWAY_PORT_FILE` | `rust/crates/berry-runner/src/ab.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_MODEL_GATEWAY_ROUTES` | `rust/crates/berry-runner/src/model_gateway/mod.rs` | 内置模型网关路由文件（JSON：`routes:[{model,upstreamProtocol\|upstream_protocol,baseUrl\|base_url,upstreamModel?,apiKeyEnv?,apiKeyFile?}]`；上游 key 只从 env/0600 文件读）。 |
| `BERRY_RUNNER_MODEL_GATEWAY_TOKEN` | `rust/crates/berry-runner/src/model_gateway/mod.rs` | 内置模型网关要求的调用方令牌（缺省只允许回环；hub source key 用它）。 |
| `BERRY_RUNNER_MODEL_GATEWAY_URL` | `rust/crates/berry-runner/src/ab.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_NAMESPACE` | `rust/crates/berry-runner/src/config.rs` | `runner.hello` 上报的 namespace。 |
| `BERRY_RUNNER_OUTBOUND_QUEUE` | `rust/crates/berry-runner/src/util.rs` | runner→hub WS 有界出站队列容量（帧）；非法/`0` 回退默认。 |
| `BERRY_RUNNER_PERMISSIONS` | `rust/crates/berry-runner/src/config.rs` | ACP 权限模式：`auto`（自动选中 allow）/ `defer`（等客户端决定）。 |
| `BERRY_RUNNER_PERMISSION_TIMEOUT_MS` | `rust/crates/berry-runner/src/adapters/codex/mod.rs` | 权限/审批等待客户端决定的超时（独立于提问超时；`0`/非法回退默认）。 |
| `BERRY_RUNNER_QUESTION_TIMEOUT_MS` | `rust/crates/berry-runner/src/adapters/acp/mod.rs` | ACP 提问等待客户端回答的超时。 |
| `BERRY_RUNNER_REAP_ORPHAN_CHILDREN` | `rust/crates/berry-runner/src/process.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_ROLE` | `rust/crates/berry-runner/src/ab.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_RUN_DIR` | `rust/crates/berry-runner/src/ab.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_SHIM_SOCK` | `rust/crates/berry-runner/src/ab.rs`, `rust/crates/berry-runner/src/tool_transport.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_SILENCE_LIMIT_SECS` | `rust/crates/berry-hub/src/relay_ws.rs`, `rust/crates/berry-hub/src/ws_runner.rs` | 中枢判定 runner WS 静默断开的超时秒数（范围 `15..=300`；默认 45s = 3 次心跳）。 |
| `BERRY_RUNNER_SLOT` | `rust/crates/berry-runner/src/ab.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_SPOOL_DIR` | `rust/crates/berry-runner/src/ab.rs`, `rust/crates/berry-runner/src/spool.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_SPOOL_MAX_BYTES` | `rust/crates/berry-runner/src/spool.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_SPOOL_MAX_EVENTS` | `rust/crates/berry-runner/src/spool.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_STATE_DIR` | `rust/crates/berry-runner/src/platform.rs`, `rust/crates/berry-runner/src/state.rs`, `rust/crates/berry-shim/src/main.rs` | runner 状态目录（session 绑定/native session id 等以文件保存；设置后跨进程恢复，rewind/clear 必须清对应缓存，见 §3.17）。 |
| `BERRY_RUNNER_STATE_TTL_MS` | `rust/crates/berry-runner/src/state.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_STREAM_HOLD_MS` | `rust/crates/berry-runner/src/config.rs` | 流式 delta 合并窗口（`0` 关闭，见 §3.18）。 |
| `BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS` | `rust/crates/berry-runner/src/util.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_TERMINAL_SHELL` | `rust/crates/berry-runner/src/util.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNNER_TOKEN` | `rust/crates/berry-e2e/src/lib.rs`, `rust/crates/berry-hub/src/config.rs`, `rust/crates/berry-runner/src/child_env.rs` 等 7 处 | runner Bearer token。 |
| `BERRY_RUNNER_TURN_STALL_MS` | `rust/crates/berry-runner/src/config.rs` | runner 本地沉默提示阈值（D7 默认 `0` 关闭，由中枢单一判定；设 `>0` 时每 5min 重复至上限）。 |
| `BERRY_RUNNER_TURN_TIMEOUT_MS` | `rust/crates/berry-runner/src/config.rs` | 单回合硬超时（非 0 时生效）；不要用短超时掩盖生命周期状态机缺失。 |
| `BERRY_RUNNER_UPGRADE_SOAK_MS` | `rust/crates/berry-hub/src/config.rs` | canary 机器升级后的浸泡观察时长。 |
| `BERRY_RUNNER_UPGRADE_TICK_MS` | `rust/crates/berry-hub/src/config.rs` | hub 驱动 runner 升级检查周期。 |
| `BERRY_RUNTIME_AB` | `rust/crates/berry-shim/src/main.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNTIME_GEN` | `rust/crates/berry-runner/src/ab.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNTIME_GENERATION` | `rust/crates/berry-shim/src/main.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNTIME_MODEL_GATEWAY_BIND` | `rust/crates/berry-shim/src/main.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNTIME_MODEL_GATEWAY_PORT_FILE` | `rust/crates/berry-shim/src/main.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNTIME_ROLE` | `rust/crates/berry-shim/src/main.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNTIME_ROOT` | `rust/crates/berry-runner/src/ab.rs`, `rust/crates/berry-runner/src/platform.rs`, `rust/crates/berry-shim/src/main.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNTIME_RUN_DIR` | `rust/crates/berry-shim/src/main.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNTIME_SHIM_SOCK` | `rust/crates/berry-runner/src/tool_transport.rs`, `rust/crates/berry-shim/src/main.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNTIME_SLOT` | `rust/crates/berry-runner/src/ab.rs`, `rust/crates/berry-shim/src/main.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNTIME_SPOOL_DIR` | `rust/crates/berry-shim/src/main.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_RUNTIME_STATE_DIR` | `rust/crates/berry-runner/src/platform.rs`, `rust/crates/berry-shim/src/main.rs` | 数据根：会话状态、auth、spool、A/B runtime 根（`<state_dir>/runtime`）。旧名 `BERRY_RUNNER_STATE_DIR` 在 2.2-W0-12 迁移窗内作别名（`berry-protocol::env_compat` 启动时双向映射）。 |
| `BERRY_RUNTIME_TOKEN` | `rust/crates/berry-runner/src/tool_transport.rs` | 机器接入 hub 的 runtime token；旧名 `BERRY_RUNNER_TOKEN` 迁移期别名。 |
| `BERRY_SECRET_KEY` | `rust/crates/berry-hub/src/config.rs` | 封存模型目录网关 key 的密钥（32 字节 base64，或任意文本——按 SHA-256 派生）。未设：中枢不持有任何 key，会话只能用机器自己持 key 的网关（`Direct`）。已封存的 key 换密钥后打不开：中枢照常启动，目录报 `broken`（见 §3.1），设置页可见。 |
| `BERRY_SECRET_KEY_PREVIOUS` | `rust/crates/berry-hub/src/config.rs` | 密钥环轮换用：逗号分隔的旧密钥（与 `BERRY_SECRET_KEY` 同格式）。开启 `BERRY_KEYRING_WRITE_V1=1` 后新封存记录写为 `v1\\|\\|kid(8 hex)\\|\\|nonce\\|\\|ciphertext`；旧密钥只参与打开旧记录（含换格式前的 `nonce\\|\\|ciphertext`），不用于封存新 key，也不派生 relay token。 |
| `BERRY_SERVERCHAN_API_BASE` | `rust/crates/berry-hub/src/notify.rs` | ServerChan API 基址。 |
| `BERRY_SERVERCHAN_BACKGROUND_ONLY` | `rust/crates/berry-hub/src/notify.rs` | 设为 `1`/`true` 时，若当前 namespace 有前台可见网页客户端在线，则跳过 ServerChan 推送以节省每日 5 条免费额度（`2.1-W2-03`/`PS-P4`）。 |
| `BERRY_SERVERCHAN_DAILY_CAP` | `rust/crates/berry-hub/src/notify.rs` | 中枢 ServerChan 日上限；免费档与主机共享每日 5 条，生产应设置（安全默认 2 待 D1）。 |
| `BERRY_SERVERCHAN_SENDKEY` | `rust/crates/berry-hub/src/notify.rs` | ServerChan 通知。 |
| `BERRY_SESSION_ID` | `rust/crates/berry-cli/src/send.rs`, `rust/crates/berry-runner/src/tool_transport.rs` | 会话内子 Agent 的安全会话标识（无令牌），随 `ToolTransport` 注入。 |
| `BERRY_SESSION_TASKS_TICK_MS` | `rust/crates/berry-hub/src/config.rs` | 会话任务调度器的间隔；`0` 关掉调度器（任务和记录仍在，只是不再发出，见 §3.3）。 |
| `BERRY_TELEGRAM_API_BASE` | `rust/crates/berry-hub/src/notify.rs` | Telegram API 基址。 |
| `BERRY_TELEGRAM_BOT_TOKEN` | `rust/crates/berry-hub/src/notify.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_TELEGRAM_CHAT_ID` | `rust/crates/berry-hub/src/notify.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_TELEMETRY_MAX_BATCH` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_TELEMETRY_WEB_RETENTION_DAYS` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_TERMINAL_DETACHED_TIMEOUT_MS` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_TERMINAL_IDLE_TIMEOUT_MS` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_TERMINAL_MAX_PER_CONN` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_TERMINAL_MAX_PER_MACHINE` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_TERMINAL_MAX_PER_SESSION` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_TERMINAL_SHELL` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_TEST_MYSQL_URL` | `rust/crates/berry-e2e/src/lib.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_TEST_REQUIRE_DB` | `rust/crates/berry-e2e/src/lib.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_TIMELINE_MAX_CONCURRENCY` | `rust/crates/berry-hub/src/db_exec.rs` | `GET /api/v1/sessions/{id}/timeline` 并发读信号量上限（范围 `1..=64`，防移动/网页重连风暴打满 MySQL，`2.1-W0-02`）。 |
| `BERRY_TITLE_LLM_KEY` | `rust/crates/berry-hub/src/sessions_http.rs` | 可选：搭配 `BERRY_TITLE_LLM_URL` 使用的 Bearer API Key（`HB-P5`）。 |
| `BERRY_TITLE_LLM_MODEL` | `rust/crates/berry-hub/src/sessions_http.rs` | 可选：自动标题与标题建议使用的模型名（`HB-P5`）。 |
| `BERRY_TITLE_LLM_URL` | `rust/crates/berry-hub/src/sessions_http.rs` | 可选：低成本自动标题 OpenAI 兼容网关基址（如 `https://llm.supertoken.lol/v1`），驱动 `POST /api/v1/sessions/{id}/title-suggestion` 与异步标题精修（`HB-P5`）。 |
| `BERRY_TOKEN` | `rust/crates/berry-cli/src/lib.rs`, `rust/crates/berry-runner/src/child_env.rs`, `rust/crates/berry-runner/src/tool_transport.rs` | `berry` CLI（`berry-cli`）调用 `/api/v1/tools/call` 时的默认 Bearer 令牌（回退 `BERRY_CLIENT_TOKEN`）。 |
| `BERRY_TOOL_SOCK` | `rust/crates/berry-cli/src/lib.rs`, `rust/crates/berry-cli/src/send.rs`, `rust/crates/berry-runner/src/child_env.rs` 等 4 处 | 会话内 `ToolTransport` 端点：Unix 为短路径 `0600` 本地 Unix Socket（`<run_dir>/tool-sock/<tag>.sock` 或 `/tmp/br/<tag>.sock`），Windows 为命名管道 `\\.\pipe\berry-tool-gen-<N>-<tag>`（`2.2-W2-06`，同一 JSON-line 协议）；`berry` CLI 优先经它调用 `local/*` 与 `hub/*` 工具（子进程 `env` 零明文令牌）。 |
| `BERRY_UPLOAD_CHUNK_BYTES` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_UPLOAD_MIME_ALLOWLIST` | `rust/crates/berry-hub/src/config.rs` | （待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate） |
| `BERRY_USER_TERMINAL` | `rust/crates/berry-runner/src/terminal.rs` | 标记交互式 Web Terminal PTY 子 shell（同时剥离 `BERRY_*TOKEN`/`MYSQL_URL`/`TOOL_SOCK` 敏感凭据，`2.1-W0-01`/`RC-P5`）。 |
| `BERRY_VAPID_PRIVATE_KEY` | `rust/crates/berry-hub/src/config.rs` | Web Push 的签名私钥（32 字节，base64url 无填充；公钥由它导出）。未设：中枢不发 Web Push，`GET /api/v1/push/key` 答 404 `push_not_configured`。 |
| `BERRY_VAPID_SUBJECT` | `rust/crates/berry-hub/src/config.rs` | Web Push 签名里的联系地址。 |
| `BERRY_WATCHDOG_FAIL_LIMIT` | `rust/crates/berry-hub/src/watchdog.rs` | 进程内活性看门狗连续双池探活失败阈值（范围 `2..=60`，每 10s 一次）；仅在检测到进程内连接池卡死（`size>0 && idle==0`）达阈值时主动 `exit(75)` 触发 systemd 重启自愈，MySQL 自身离线时不触发重启动荡。 |
| `BERRY_WINDOWS_AUTHENTICODE` | `rust/crates/berry-runner/src/platform.rs` | Windows PE 升级包的 Authenticode 验签策略（`2.2-W2-06`）：`off` 跳过、`warn` 校验失败只记日志仍安装（默认）、`require` 未签名/无效一律拒装；Ed25519 `X-Berry-Ota-Manifest` 校验始终独立生效。 |
| `BERRY_WORKSPACE_ROOTS` | `rust/crates/berry-runner/src/ws.rs` | 逗号/分号分隔的 Runner 工作区根目录列表；经 `runner.hello` 的 `capabilities.workspaceRoots` 上报 Hub 供前端工作区浏览（`2.1-W1-06`/`RC-M8`）。 |
| `BERRY_WORKTREE_BASE_PATH` | `rust/crates/berry-runner/src/worktree.rs` | 工作树会话的子 Agent 环境变量：仓库根目录（`WorktreeInfo.basePath`；`worktree::apply_worktree_env`，`RC-M7`）。 |
| `BERRY_WORKTREE_BRANCH` | `rust/crates/berry-runner/src/worktree.rs` | 工作树会话的子 Agent 环境变量：工作分支名。 |
| `BERRY_WORKTREE_CREATED_AT` | `rust/crates/berry-runner/src/worktree.rs` | 工作树会话的子 Agent 环境变量：工作树创建时间（epoch ms，十进制字符串）。 |
| `BERRY_WORKTREE_NAME` | `rust/crates/berry-runner/src/worktree.rs` | 工作树会话的子 Agent 环境变量：工作树名称。 |
| `BERRY_WORKTREE_PATH` | `rust/crates/berry-runner/src/worktree.rs` | 工作树会话的子 Agent 环境变量：工作树绝对路径（= 会话 `cwd`）。 |
