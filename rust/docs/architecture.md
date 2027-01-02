# Berry Rust 架构与命名

> 2026-12-26 · 依据 `Berry-Rust全面改造总方案-2026-12-26.md`（v0.3，决策 #12 归档 + 统一命名）。
> **2026-12-29 核对（HEAD `10db730d`）**：补充 K2 客户端内核（BerryClient 进 wasm）、工具记录独立成行（迁移 0033）、时间线单游标与并行读、内容未读/读态、会话与 peer MCP 工具、告警/升级/部署窗口现状、DSH seedHistory 定案；见 §3.10–§3.19。最近两天的变更与坑见 `~/code/test/文档/技术调研/Berry-近两日提交复盘与避坑-2026-12-29.md` 与 Berry 2.0 架构计划 [`plans/berry-2.0-architecture-plan.md`](plans/berry-2.0-architecture-plan.md)。完整环境变量清单以 `config.rs`/`*.example` 为准（§4 为关键项）。
> **v0.4 纠偏（2026-12-26 晚）**：**不新建前端**——旧 `web/`（及旧 `android/`、`ios/`）保留为壳，数据/同步层改接 Rust Berry Core（Web 走 wasm，原生后续 UniFFI）；`web-next/`、`android-next/`、`ios-next/` 仅**本地协议原型，非产品、不部署、不用于生产/迁移**。现行计划见 `~/code/test/文档/技术调研/Berry-Rust全面复盘与旧Web改造计划-2026-12-26.md`（取代 v0.3 中把 web-next 当交付前端的说法；2026-12-29 起的执行主线以 **Berry 2.0 架构计划**（[`plans/berry-2.0-architecture-plan.md`](plans/berry-2.0-architecture-plan.md) 缺口/修复清单 + [`plans/berry-2.0-rust-redesign.md`](plans/berry-2.0-rust-redesign.md) 内核重做方案）为准）。
> 契约真相源在代码：`rust/crates/berry-protocol` 与生成的 `rust/schema/berry-protocol.schema.json`；本文是导航与总览，不重复协议细节（见 [`protocol-v1.md`](protocol-v1.md)）。

## 1. 术语表

| 术语 | 代码名 / 路径 | 含义 |
|---|---|---|
| **Berry Bot**（统一产品/二进制） | `berry-bot`（单一可执行文件；`2.2-W0-12` 迁移中） | 整个产品的唯一安装入口：子命令 `hub`（Berry Core 服务端）、`runtime`（本机运行时）、CLI 子命令、`import`、`shim`、`upgrade`/`doctor`；一个 BuildStamp、一套安装/升级/签名身份。 |
| **Berry Bot Runtime**（原 Runner） | `berry-bot runtime`（crate 计划名 `berry-bot-runtime`） | 每台机器一个的机器级常驻运行时（Owner 2027-01-02 定名，不再使用 “runner”）：一次启动，无运行目录限制；连接 Berry Core、托管 AI Agent 子进程、把原生事件归一为 `BerryEvent`、内置模型网关、工具 socket/终端 PTY、文件访问、本机心跳与升级。旧 `berry-runner` / `BERRY_RUNNER_*` / `runner.*` / `/ws/v1/runner` 仅作 `2.2-W0-12` 迁移期兼容别名，收尾清零。 |
| **Berry Core**（服务端） | `berry-bot hub`（原 `berry-hub` crate） | 中心服务端：REST `/api/v1/*`、WS（client / runtime / terminal）、SSE、鉴权与 namespace 隔离、事件日志与投影、命令路由、模型目录、出站通知等。 |
| **Berry Core client core**（客户端核心） | `berry-client-kernel`（crate） | 三端共享客户端核心：事件状态机、`ClientSnapshot` / `SessionView`、REST / WS / SSE 连接、重连与游标恢复、outbox、存储抽象（native `SqliteStorage`）。经 wasm（旧 `web/` 壳改造接入）或 UniFFI（旧 `android/`、`ios/` 壳后续改造）暴露给前端壳；`web-next/`、`android-next/`、`ios-next/` 仅原型验证用 |
| **AI Agent** | 被 `berry-bot runtime` 拉起的 agent CLI | Claude Code、Codex、Pi 以及 DSH / Cursor / OpenCode / Kimi / Hermes / Grok / ZCode / Copilot / agy 等 ACP flavor。**一个 Berry Agent 可管理多个 AI Agent**。 |
| **Device / Machine** | `machineId` / MySQL `machines` 表 | 注册到 Berry Core 的一台运行 Berry Agent 的机器；代码与协议名固定为 `machine`，产品语义可称设备。 |
| **客户端（client）** | 协议 client 端点 | **旧前端壳（保留 UI，数据层改造）**：旧 `web/`（React）+ `berry-client-kernel` via wasm；旧 `android/`、`ios/` 后续接 UniFFI。`web-next/`、`android-next/`、`ios-next/` 仅原型，非产品不部署。走 REST + WS `/ws/v1/client` + SSE。 |

> **命名约定（Owner 2027-01-02 定名，取代 2026-12-29「内部不改名」旧约定）**：产品与唯一可执行文件统一为 **Berry Bot / `berry-bot`**；原 runner 角色正式改名 **Berry Bot Runtime**（命令 `berry-bot runtime`），**不再使用 “runner” 作为产品/二进制/进程/服务名**。更深层的概念/模块用 `runtime` 描述（`runtime.*`、`/ws/v1/runtime`、`BERRY_RUNTIME_*`、crate `berry-bot-runtime`）；迁移期输入双别名：hub/runner 接受 `runtime.*` 方法（`berry_protocol::normalize_runtime_method` 映射到内部 `runner.*`）、`/ws/v1/runtime(-relay)` 与 `/api/v1/runtime-builds`、`/api/v1/runtime/auth/enroll`、`/api/v1/machines/{id}/restart-runtime`、`/runtime-tokens`，旧 `runner.*` / `BERRY_RUNNER_*` / `/ws/v1/runner` 同窗兼容，2.2 收尾物理清零。Hub 服务端为 `berry-bot hub`（crate `berry-hub` 可保留内部名），MySQL 表名 `machine` 不改。

## 2. Workspace crate 地图与依赖方向

实际 workspace = `rust/Cargo.toml` 的 `crates/*`，共 17 个 crate（含 2.2 新增）：

| crate | 角色 | 一句话职责 |
|---|---|---|
| `berry-bot` | 统一产品可执行文件 bin | 单一 `berry-bot`：`hub`（Berry Core）/ `runtime`（Berry Bot Runtime，原 runner）/ `import` / CLI 子命令；按 argv0 兼容旧 `berry-hub`/`berry-runner`/`berry-importer`/`berry` 别名；一个 BuildStamp、一套固定 macOS 签名身份（`2.2-W0-12`）。 |
| `berry-shim` | 不可变 A/B 引导壳 | 极薄启动引导器（零业务逻辑）：读 `slot-state.json` 拉起 `slots/slot-a|b/berry-bot`（Windows 为 `berry-bot.exe`），A/B 候选、确认窗、失败回滚；单元名 `berry-bot-runtime-ab.service` / `com.berry.bot.runtime` / Windows Service `BerryBotRuntime`；控制通道 Unix socket（`shim.sock`）或 Windows 命名管道 `\\.\pipe\berry-shim-<fnv64(root)>`。 |
| `berry-protocol` | 协议库 + `berry-schema` bin | 协议 v1 唯一真相源：`BerryEvent` 信封 + 全量 payload taxonomy、record、WS 帧、REST DTO、版本/能力常量；生成 `schema/berry-protocol.schema.json` 并自带 schema 新鲜度测试。 |
| `berry-domain` | 零 I/O 纯领域核 | 代数类型 `TurnLifecycle` / `HandshakeState`、增量 `fold_delta -> DomainEffect`（覆盖全部事件类：turn/tool/subagent/workflow/goal/plan/background/error/notice/usage/outbox）、`SessionCheckpoint` 基线、顺序无关 `CommutativeTurnEndReading`。Hub、Store、Runner、Client-Core 共用；由 `check-architecture.sh` A1 守零 I/O 红线。 |
| `berry-tools` | 统一工具真源 | 单一 `ToolSpec` 注册表 + `tool -> route -> capability` 矩阵 + 审批策略（fail-closed）；Hub MCP 网关 / `/api/v1/tools/*`、Runner `ToolTransport` 与 `berry` CLI 共用同一份注册表。零 SQL / 零 I/O。 |
| `berry-store` | MySQL 仓储库 | sqlx（MySQL 8）：`migrations/0001…0038`、仓储（sessions / events / messages / queue / auth / devices / machines / models / search / 模型目录 `catalog` / 中继令牌与调用审计 `relay` / 会话任务 `session_tasks` / 工具记录 `session_tool_records` 0033 / 轮次计数 0034 / Checkpoint 基线 `session_checkpoints` 0035 / `call_id` 加宽 0036 / `session_events.schema_version` 持久化 0037 / 模型网关治理 `model_usage_daily`+`model_budgets` 0038）；事件日志事务内 `(epoch, seq)` 分配、幂等、游标分页与 `snapshot_required`；迁移编号唯一/只增不改由 `check-migrations.sh` 守门。 |
| `berry-hub` | 服务端库（入口 `berry-bot hub`，旧 `berry-hub` 别名保留迁移） | axum：REST `/api/v1/*`、WS `/ws/v1/client` `/ws/v1/runtime` `/ws/v1/terminal`（旧 `/ws/v1/runner` 迁移别名）、SSE、Bearer 鉴权 + 多用户 namespace 隔离、模型目录与模型网关（`model_catalog` / `model_catalog_http` / `relay` / `model_keys`，见 §3.1）、队列、会话任务调度（`session_tasks` / `session_tasks_http`，见 §3.3）、权限/提问路由、出站通知（webhook / Telegram / ServerChan）。 |
| `berry-runner` | Berry Bot Runtime 库（入口 `berry-bot runtime`，旧 `berry-runner` 别名保留迁移）+ 测试 mock bins | WS 客户端 + 心跳/重连；`AgentAdapter`（通用 ACP、Claude stream-json、Codex app-server、Pi、9 个声明式 ACP flavor）——四适配器位于 `src/adapters/{claude,codex,acp,pi}/`，共用基座在 `src/kit/`（A6 守门）；按会话的模型启动（`model_launch`：Claude Code 环境注入、dsh 叠加提供方）、本机设置采集与网关探测（`collect` / `probe`）；权限审批 / 提问 broker；终端 PTY（portable-pty）。测试用 `berry-test-mock-agent` / `-codex` / `-pi`。 |
| `berry-client-kernel` | 客户端内核库（双层上层，Wasm+UniFFI 共用） | 平台无关：完整 `BerryClient`（REST / WS 重连心跳 / 订阅游标 / 快照同步与自动 resync / outbox / `ClientStorage`）、事件状态机 `apply_event`、`ClientSnapshot` / `SessionView`，以及 W1-07 六大 Presenter 的内核侧（`TimelineRenderModel` + 强类型 `TimelinePatch`、`SidebarViewModel`、`ComposerCapabilityModel`、`InteractionPresenter`、`DraftsOutboxPresenter`/`TurnView`/`PromptWaitView`、`DeepLinkRoute` 路由）；wasm32 用浏览器 fetch/WebSocket + localStorage（K2 已全量运行在 wasm32，见 §3.11）。A1 禁止依赖 native/rusqlite/服务器 crate。 |
| `berry-client-native` | 客户端原生层（仅原生，不进 Wasm） | 承接 `SqliteStorage`（rusqlite bundled）、`PushDecoder`（`berry-push-v1` E2E 解密）、`TerminalClient`（PTY `/ws/v1/terminal`）与原生 HTTP SSE 客户端等仅在原生编译的能力；依赖 `berry-client-kernel`，`berry-client-wasm` 不得依赖本 crate（W1-07 双层门禁）。 |
| `berry-client-wasm` | wasm-bindgen 封装 | `BerryClientWasm`（连接/订阅/发送/视图/快照/存储 + W1-07 `timelineModelJson`/`interactionJson`/`composerJson`/`draftsOutboxJson`/`turnViewJson`）、`TimelinePresenterWasm`（增量 `TimelinePatch` 流）、`sidebarViewJson`/`pushRouteJson` → `pkg/` 供旧 `web/` 壳经 `web/src/core-bridge/` 接入；W1-07 终态 pkg ~1.73MB raw / gzip-9 ≤ 520 KiB（`check-wasm-size.sh` + `check-wasm-symbols.sh` 门禁）。 |
| `berry-client-uniffi` | UniFFI 封装 | `BerryClientFfi`（async REST/WS/SSE 方法 + listener 回调）、强类型 `TimelinePresenterFfi`/`TimelinePatchFfi` 与原生层 `SqliteStorage`/`TerminalClient`/`PushDecoder` → `generated/{kotlin,swift}` 供旧 `android/`/`ios/` 后续改造（当前暂停）；`ClientNotification` 含 `event/sessions_changed/bots_changed/scope_subscribed` 等变体映射。 |
| `berry-importer` | 迁移 / 导入 bin | 旧 Berry SQLite（三家族消息解码成 `BerryEvent` `origin:replay`，未知 raw 兜底）与 Claude / Codex / OpenCode / Pi / Cursor 本地会话导入；`--dry-run` 只读统计；幂等重跑。 |
| `berry-probe` | 网关探测库 | 问一个网关「这把 key 通不通、有哪些模型」：模型列表（各协议、兼容后缀回退）与单 token 请求；hub（持 key）与 runner（持本机 key）共用。只返回结论，不返回 key 与响应体。 |
| `berry-testkit` | 开发期测试基座（dev-only） | 确定性 `FakeClock`、事件流故障注入 `FaultControl`（drop/duplicate/swap/move/seq-gap/strip-cursor）、以及唯一 golden trace 夹具与 `GoldenSummary`——`berry-domain` / `berry-store` / `berry-client-kernel` / `berry-client-wasm` 必须收敛到同一终态。仅允许 `[dev-dependencies]` 引用（A5 守门）。 |
| `berry-e2e` | 进程级 e2e 测试 | 拉起真实 `berry-hub` + 真实 `berry-runner`（驱动 mock ACP agent）+ 真实 WS/REST 客户端；临时 MySQL 库（`BERRY_TEST_MYSQL_URL` 未设则 skip）。 |

依赖方向（无环）：

```text
berry-protocol（含 tool_semantics：tool_reading / merge_tool_record / close_tool_record 单一真源）
  ├─► berry-store ──► berry-hub ◄──┐
  │       └───────► berry-importer │
  ├─► berry-runner ────────────────┤
  └─► berry-client-kernel            │
          │                 berry-probe（依赖 berry-protocol）
          ├─► berry-client-wasm
          └─► berry-client-native ──► berry-client-uniffi（同时依赖 kernel）

berry-e2e  （不依赖内部 crate 源码：按进程调用已编译的 hub / runner / mock 二进制）
```

> `berry-testkit` 已成独立 crate（仅开发期依赖，A5 守门）；`berry-runner-agents` 仍未单独成 crate——四适配器在 `berry-runner/src/adapters/`、共用基座在 `src/kit/`，测试 mock 二进制在 `src/bin/`。

## 3. 数据流

### 3.1 模型目录与模型网关（E-07 / E-08 / H-12）

**目录在中枢、key 也在中枢。** 与旧实现（key 留在机器、中枢经帧化 WS 转给持 key 的 runner）不同，Rust 中枢自己持有每个网关的 key 并直接调用上游：

- **存储**（迁移 `0012_model_catalog`）：`model_sources`（网关记录 + 封存的 key `api_key_enc`）、`catalog_models`、`catalog_machines`（每台机器用哪个网关/档位/座席的记录）、`catalog_state`（revision、关闭开关、被忘记的机器）、`relay_tokens`（按会话的中继令牌，只存 SHA-256）、`model_call_audit`（经中继的每次调用/拒绝，**不含 key、令牌与内容**，保留 7 天）。
- **key 的来向只有一个：向上。** runner 在 `hub.collect` 里把本机 Claude Code 设置（`~/.claude/settings.json` 的 `env`）与 dsh 凭据里被点名的环境变量值交给中枢；中枢用 `BERRY_SECRET_KEY`（XChaCha20-Poly1305）封存。中枢按渠道绑定的服务 Runtime 经 `hub.gateway.configure` 把该渠道的 routes+key（与派生 relay token）下发给对应 Runtime 的内置小网关（`2.2-W1-08`）；旧 Runtime 的机器代发见下面「经机器代发」。中枢在 runner `hello` 时若该机器记录缺失或超过 10 分钟即重读（`collect_if_stale`）。
- **没有机器持钥的网关**（密钥在还没切过来的机器上，例如单台远端主机独有的「模型网关-gpt」）可以由所有者亲手交给中枢：`PUT /api/v1/model-catalog/sources/{id}/key` `{"key"}`——中枢封存后，任何机器的会话都经中继够得着它；`DELETE` 同一路径把它忘掉。密钥只写不读：答复 `{ok, sourceId, hadKey, hasKey}` 与目录状态里从不出现，日志只记网关 id；中枢没有 `BERRY_SECRET_KEY` 时拒绝（409 `no-secret`）。
- **可达规则**（`model_catalog/plan.rs::reach`）：`Relay`——中枢持有该网关 key；`Direct`——网关登记在某台机器名下（loopback 地址）且就是这台机器，或中枢没有 key 而这台机器自己有；否则 `no-key` / `machine-local`。一个 key 都没有的网关不会被假装可用。
- **启动计划随每条 prompt 下发**：`PromptSession.modelLaunch`（Claude：座席环境、`--model`、网关地址、`keyHere`；dsh：叠加提供方路由与固定路由改址）与 `PromptSession.relay`（`RelayGrant{urlBase, token, sources, expiresAt}`，仅当计划里有需要经中枢的网关）。runner 据此为**子进程**注入环境——令牌是短命、限定会话与网关、可撤销的；真 key 只在 `Direct` 模式下使用且本就是机器自己的。Claude Code 另得一份 `--settings` 文件（0600、每轮新建、放在操作者参数之后、退出即删）：Claude Code 会用它自己 `settings.json` 的 `env` 盖掉进程环境，而托管配置的机器上那里正写着网关地址，只有 `--settings` 文件的 `env` 才盖得过它。经中继时文件里只有会话令牌；`Direct` 模式下文件不含机器的 key（Claude Code 本来就从机器自己的设置里读它）。dsh 的叠加文件 0600、每轮新建、进程退出即删，文件里只有 `apiKeyEnv` 名字。会话里记的网关路由名两种都认：`berry-<8hex>`，以及改名之前的 `hapi-<8hex>`（迁移过来的旧会话都是它）；叠加里让 dsh 恢复会话用的提供方别名带的是该模型**完整的**目录定义（上下文窗口、输出上限、推理档位），只写一个 `{id}` 的空壳会让 `session/resume` 以“不支持该档位”失败。
- **dsh 的模型与档位是配置项**（`acp_options.rs`）：dsh 没有 `session/set_model`，它的模型和"思考档位"都是 `configOptions`，用 `session/set_config_option` 改；值是不透明字符串（模型是一段 JSON 编码的提供方与模型对），照来时的样子送回。runner 从 `session/new|resume|load` 和每次 set 的回答里读 `configOptions`，分组选项摊平、空值丢掉（同旧 runner）。每轮**先设模型，再设档位**（切模型会重置档位）：会话要的档位模型没有（很多模型没有 `max`）就要它最高的那一档，并把实际生效的档位经 `runner.session.state{reasoningEffort}` 告诉中枢——存为 `metadata.modelReasoningEffort`，下一次 prompt 交代的就是它；`default`/`auto` 是不切换；agent 以"不认识这个档位"拒绝时回退一次（当前档位，否则最高的另一档）。其他 ACP agent 照旧走 `session/set_model`。
- **dsh 进程怎么启动**（`model_launch.rs`、`flavors.rs`）：每轮为会话写一份叠加文件（`<state>/tmp/dsh-overlays/`，0600，回合结束即删）以 `--patch` 传给 dsh；路由的密钥在文件里只是环境变量名（`apiKeyEnv`），令牌进子进程环境。计划里任何一处带着像凭据的东西——键名含 KEY/TOKEN/SECRET/PASSWORD/CREDENTIAL/AUTH 而值是字符串（`…ENV/VAR/REF/NAME/PATH/FILE` 这种只说密钥住在哪的除外）——就整份不写：会话照常启动、跑在本机自己的路由上，并在会话里说明原因（照旧实现：宁可模型切不过，也不肯不起会话）。重开的会话按 dsh 自己的记录（`~/.dsh/storages/session_projcache/sessions/<id>.json` 的 `modelSelection.{pending,lastUsed}`）把它上次的 provider 名定义进路由表——dsh 按名字开会话，表里没有这个名字就打不开；有同模型的路由逐字段照抄一份（含 `reasoning`），否则取第一条目录路由，否则被改址的固定路由，否则本机自己的路由。模型行保真：`llm-deepseek` 行照机器自己路由的写法（描述、上下文窗口、输出上限、图片预算、`inputModalities`），`llm-pi-ai` 行里没定义的模型写成 `input`（只留 text/image）；没有输出上限的补 131072（网关会拒 dsh 的全局默认值）。`DSH_PERMISSION_MODE` 只在启动时读：`read-only`→`read-only`，`yolo` 或会话没说→`danger-full-access`（dsh 默认自动批准），`default`/`safe-yolo` 不设；本机自己设了就用本机的。
- **dsh 的两个桥**（`dsh_bridges.rs`，旧 `dshQuestionBridge.ts` / `dshAssistantStreamBridge.ts`）：dsh 的 ACP profile 不把它原生的 `ask_user_question` 和原始的助手输出流放上 ACP 线——一个模型步骤要到结束才出声，重试与上下文压缩也不报告。两个小插件（Cordis，以 `--patch` 注入 dsh 进程）各连到 runner 里一个本机回环 HTTP 服务（一次性令牌，经环境变量交给进程、插件读完即删；回合结束服务即停、文件即删）：提问桥 `POST /question` 把模型的问题变成中枢上的 `question.requested`（与 Cursor 的 `ask_question` 同一记录形状，客户端按同一张卡回答），答案经同一条 `respond_question` 回来并按旧规则映射回 dsh 工具的形状（按序号或 id 取选项标签、自由文本、单选只留一个、未答即"跳过"）；流式桥 `POST /stream` 把每个模型请求的累计文本/推理快照变成增量，与 dsh 提交的块互相去重——一个尝试「已说过什么」只记在一处，两条通道谁先到都只说一遍（实录 dsh 0.3.0-rc.5：提交的块先上 ACP 线，桥的末快照与 end 晚约 1 毫秒；工具调用之后的那一步，桥可以落后一整步，上一步的 end 与这一步的快照在回合结束后才到——那时它们什么都不要再说了），失败被弃的尝试收尾成终态（下一段另起一条流，答案里不会留着半句；工具调用等边界之后的话也是另一条流，结算过的流不再被写入），重试/上下文压缩/长时间拼工具调用按类别节流后作为提示说给会话。桥只随官方的 `dsh --profile acp` 形状启动，别的适配器要显式打开，`=0` 关闭。回合以 `max_tokens` 结束时，会话被告知"输出被截断"。
- **中继**（`relay.rs`，`/api/v1/relay/{claude|dsh}/{sourceId}/{tail}`）：流式反代，令牌鉴权（会话绑定、网关限定、12h 空闲过期、每会话最多 8 个），匿名/按地址/按会话三级令牌桶，首字节 180s、流空闲 300s、单次 30min、body 32MiB；拒绝码：`no-token`、`token-unknown`、`origin-refused`、`gateway-unknown`、`gateway-no-key`、`rate-limit-*`、`body-too-large`……（响应头 `x-berry-relay-reason`）。会话归档/删除即撤销令牌。所有模型调用都由机器执行（中枢从不直连上游；见下面「经机器代发」：`hub.relay_open` / `runner.relay_chunk`，审计行的 `provider` 记那台机器）。中枢为调用方持有的答案**按字节计、不掐断**：攒到 8MiB 就发 `hub.relay_pause`，机器暂停读网关（连接保留，网关随之等待）；降到 2MiB 发 `hub.relay_resume`。旧实现在 16 片（768KiB）时就以 `machine-buffer-full` 丢弃调用——机器贴着网关、调用方远在中枢之外时，一有突发就整段失败（2026-12-28 一夜 24 次）；现在只有持有量超过 32MiB（调用方完全不读）才这样丢弃，不认识 pause/resume 的旧 runner 照常读、只是多发几帧。机器中途掉线以 `machine-went-away` 结束。
- **经机器代发**（`2.2-W1-08` 收尾，`relay.rs` + runner `relay_calls.rs`）：中枢自身不再直连任何上游（旧 `send_direct` / `RelayRoutes` / `probe_hub_reach` 已删），每次调用都交给机器执行：服务 Runtime 声明 `gatewayRoutes` 时，中枢把调用交给它的内置回环网关（`hub.relay_open` 到 `127.0.0.1:18790/...`，带派生 relay token 与 `x-berry-source-id`；旧回环引擎源按原地址与原 key 直呼）；固定源（`relayMachineId`）只经 pin 机；其余旧 Runtime 由可代发机器（`relaysModelCalls`）把请求原样发出（key 放回令牌位；≤6 MiB 一帧，更大时分片 `hub.relay_req_chunk`）。`hub.relay_open{callId, method, url, headers, body|bodyB64|bodyZstdB64}` 的答复是网关响应头，正文按 ≤48 KiB 分片以 `runner.relay_chunk` 回传、`runner.relay_end` 收尾，连不上/超时以 RPC 错误答复。中枢这头按字节持有答案（8 MiB pause / 2 MiB resume，>32 MiB 断为 `machine-buffer-full`）；调用方走了发 `hub.relay_abort`；runner 连接断了记 `machine-went-away`。审计行 `provider` 写实际代发的机器 id。没有可用机器或服务 Runtime 离线回 503 `gateway-offline`，机器代发无法连接网关回 502 `gateway-unreachable`、首字节超时回 504。
- **管理 REST**（`model_catalog_http.rs`，仅 owner）：目录状态（全部机器，含未读取的与已离开的）、网关改名/改址/删除（在用拒绝 `gateway-in-use`）、模型增（已存在则重新勾选）/改/勾选/删（机器在用拒绝 `model-in-use`）、发现模型、全量或单机重读、探测、忘记机器（离开期间不再列出，回来即重读）、关闭目录。
- **探测**（`hub.probe` / `berry-probe`）：中枢持 key 的网关由中枢自己探；只有机器持 key 的网关由 runner 用本机 key 探（请求不带 key）。结果只在内存里；一台机器何时再探：刚被重读之后**立刻**（它持有的可能变了）、在线每 10 分钟、目录里出现了它够得着却还没问过的网关（例如另一台机器刚给中枢带来一个 key）、页面点「重新探测」时立刻；离开 10 分钟即忘。同一台机器同一时刻只探一次。设置页每个模型×每台机器的 ✓/✗ 即来自这里。
- **多写者**：导入器 `berry-importer catalog` 在中枢之外写目录表。每次写入（中枢或导入器）的戳都严格大于库里的戳；中枢每 30 秒对一次戳，有更新的就整体重载（持写锁，不丢自己的改动）。revision 以旧目录的 revision 为底线只增不减。
- **读不出来不致命**：密钥不对时中枢照常启动，目录为 `broken`（页面显示原因），所有目录写操作 503，会话按机器自己的配置运行。
- **随 Agent Runtime 的内置模型网关**（Track 3-B，`berry-runner/src/model_gateway/`）：每个跑 `berry-bot runtime` 的主机默认在 `127.0.0.1:18790` 起一个小的 Rust 协议转换引擎（Anthropic Messages / OpenAI Responses / Gemini / Chat 互转，同协议字节透传），随 runner 进程启停、不另起服务；路由与上游 key 只在本机（`<state_dir>/model-gateway.json`，也见环境表）。中枢目录把它登记为 `http://127.0.0.1:18790` 的源，会话经 hub 中继 + 机器代发落到该机器自己的引擎。启动/路由/注册步骤与 v1 边界见 [`model-gateway.md`](model-gateway.md)。


```text
                   ┌──────────────────────────────────────────────┐
                   │ 旧前端壳（保留 UI；数据层接 Rust Core）        │
                   │  旧 web/ (wasm) · 旧 android/ · 旧 ios/       │
                   │  （web-next/android-next/ios-next 仅原型）     │
                   └───────────────┬──────────────────────────────┘
                                   │ 调用 berry-client-kernel
                                   │ REST /api/v1/*  +  WS /ws/v1/client  +  SSE 降级
                                   │ (终端另有 WS /ws/v1/terminal)
                 ┌─────────────────▼─────────────────────────────┐
                 │              berry-hub（Berry Core）           │
                 │  REST · WS client/runner/terminal · SSE · 鉴权   │
                 │  事件日志/投影 · 队列 · 模型目录 · 通知            │
                 └───────┬─────────────────────────────┬──────────┘
                         │ sqlx (MySQL 8)              │ 出站通知
                         ▼                              ▼
                   MySQL（migrations 0001–0005）     webhook / Telegram / ServerChan
                         ▲
                         │ 旧 SQLite / 本地 transcript（BerryEvent replay）
                   berry-importer

                         ▲ WSS /ws/v1/runner（双向 JSON 帧）
                 ┌───────┴─────────────────────────────┐
                 │        berry-runner（Berry Agent）    │
                 │ 机器身份 · 心跳 · 命令执行 · 事件归一   │
                 └───────┬─────────────────────────────┘
                         │ stdio / PTY（ACP、Claude、Codex、Pi、flavors）
                 ┌───────▼─────────────────────────────┐
                 │ AI Agent（Claude Code / Codex / …）   │
                 └──────────────────────────────────────┘
```

> **v0.4 前端纠偏**：图中客户端层 = **旧 `web/` 壳**（React UI 保留，数据/同步层经 `web/src/core-bridge/` 接 `berry-client-wasm`，改造进行中）与旧 `android/`、`ios/` 壳（后续接 `berry-client-uniffi`）；`web-next/`、`android-next/`、`ios-next/` 是早期误建的原型，**不是产品、不部署、不用于生产/迁移**，只作协议调试/夹具保留（见 `Berry-Rust全面复盘与旧Web改造计划-2026-12-26.md` §2.2）。

**四类通道**

- **Berry Agent ↔ Berry Core**：WSS `/ws/v1/runner`。runner→hub：`runner.hello`、`runner.heartbeat`、`runner.event`（`RunnerEventBatch`）、`runner.command.receipt`、`runner.terminal_output/exit/error`；hub→runner：`hub.command.prompt|cancel|respond_permission|respond_question|terminal_open|terminal_input|terminal_resize|terminal_close`、`hub.ping`。
- **客户端 ↔ Berry Core**：**旧前端壳**经 Rust Core 走新协议（旧 Web 不直接说旧协议；`web-next` 原型仅作调试参考，不部署）。REST `/api/v1/*`（`/health`、auth register/login/me/logout、sessions、events、snapshot、messages、search、prompt、cancel、queue、permissions、questions、models、devices、machines）；WS `/ws/v1/client`（`client.hello` / `subscribe` / `unsubscribe` / `ping` ↔ `hub.welcome` / `event` / `subscribed` / `snapshot-required` / `event-gap` / `pong` / `error`）；SSE `GET /api/v1/sessions/{id}/events/stream?after=epoch:seq`（降级通道，`event: berry-event` / `snapshot-required`，`Last-Event-ID` 续传）。
- **终端 WS**：客户端 `GET /ws/v1/terminal`（`terminal.open|input|resize|close` ↔ `terminal.opened|output|exit|error`），hub 通过 runner WS 转发 `hub.command.terminal_*` / `runner.terminal_*`，runner 侧真实 PTY（base64 分块，≤16 KiB/帧）。终端属于调用方而非连接（E-10）：页面断线 PTY 保留并留最近 256 KiB 输出，回来时 `terminal.open{reattach:true}` 续接同一终端并回放，`BERRY_TERMINAL_DETACHED_TIMEOUT_MS` 内无人回来才关。
- **importer**：读取旧 Berry SQLite 或第三方本地 transcript（Claude / Codex / OpenCode / Pi / Cursor）→ 写 MySQL `sessions` / `messages` / `session_events`（`origin: replay`，确定性 `eventId` 幂等）。

**事件写路径（权威顺序）**

1. runner 把 agent 原生事件归一为 `BerryEvent`，批量经 `runner.event` 上报。
2. hub 校验 session 归属 → `berry-store::append_event` 在单事务内锁 `session_event_heads`、分配单调 `seq`（`UNIQUE(session_id, event_id)` 幂等，重复返回原 `(epoch, seq)` + `deduplicated`）。
3. 投影 `messages` / `message_search` / `session_state` 等；向订阅的 WS/SSE 客户端广播；按策略触发出站通知。
4. 客户端按 `(epoch, seq)` 游标续传；游标失效或跨 epoch 时走 `snapshot_required` → `GET .../snapshot` 重新同步。

**MySQL 表概览（`berry-store/migrations`）**

| 迁移 | 表 / 变更 | 用途 |
|---|---|---|
| `0001_init.sql` | `users`, `auth_tokens`, `machines`, `sessions`, `session_event_heads`, `session_events`, `messages`, `session_state`, `turns`, `commands`, `devices`, `files` | 单份干净基线：账号、机器、会话、事件日志（权威 `(epoch, seq)`、`event_id` 唯一）、消息投影、状态快照、turn、命令、推送设备、文件。 |
| `0002_auth.sql` | `users` 加 `username` / `password_hash`（唯一）；`auth_tokens` 加 `namespace` 与 `expires_at` 索引 | 多用户鉴权（argon2 密码、sha256 token 哈希、TTL）。 |
| `0003_message_search.sql` | `message_search`（`FULLTEXT … WITH PARSER ngram`） | 消息全文搜索（CJK ≥2 字，`utf8mb4_unicode_ci`）。 |
| `0004_devices_push.sql` | `devices` 加 `token_hash` / `device_id` / `updated_at`，唯一键 `(platform, token_hash)` | 推送设备幂等登记（当前只登记，实际推送发送未做）。 |
| `0005_prompt_queue.sql` | `session_prompt_queue`（自增 `queue_id` FIFO，唯一 `(session_id, client_message_id)`） | 活跃 turn 期间的持久化 prompt 队列（重启保留）。 |
| `0019_push_subscriptions.sql` | `push_subscriptions`（主键 `endpoint_hash`，按 `namespace` 索引） | 浏览器的 Web Push 订阅（RFC 8030）；原生推送设备仍在 `devices`。 |

### 3.2 会话身份：原生会话 ID（H-08）

- 会话元数据里存着 agent 自己的会话 ID，键名沿用旧中枢的 `<agent>SessionId`（`dshSessionId`、`claudeSessionId`……）。中枢下每条 prompt 时以 `PromptSession.nativeSessionId` 交代，runner 拿它恢复（ACP：`session/resume`，agent 不提供时 `session/load`），不再靠猜。
- runner 自己拿到的 ID 在**会话第一条消息发出之前**上交（`runner.session.state` 带 `id` 即一问）；中枢存不下来就不发消息——ID 没有可靠落下就宁可不发（12-25 那类"重开后续不上"的根因）。Claude / Codex / Pi 要到回合中途才知道 ID，所以在后台交接；ACP 在 `session/prompt` 之前。
- **dsh 被钉在它的会话上**：恢复失败、agent 返回了另一个 ID、或它不能恢复——这一轮失败（说明里写明"nothing was sent"），绝不悄悄 `session/new`；其他 ACP flavor 保留宽松回退。恢复回放的历史不进事件流；回合结束 `session/close`（agent 提供 `close` 能力时）。

### 3.3 会话任务：定时与循环任务（C-06 / H-14）

- 一个任务属于一个会话，按计划给它发 prompt：`repeat` 每 `interval_ms` 一次（或到 `max_runs` 为止），`queue` 把一组 prompt 依次发出、相邻两次隔 `interval_ms`。表 `session_tasks` / `session_task_runs`（迁移 `0013`）的列沿用旧中枢，旧任务原样迁入（`berry-importer legacy-tasks`）。
- 中枢的调度器（`session_tasks`）每 5 秒看一遍到期和有未结 prompt 的任务，每个任务推进一步：**到期**的 prompt 走普通的 prompt 通道（会话在忙就排在队列里，与人的 prompt 无异）；**未结**的 prompt 在 agent 跑过之后结算为 `taken`（prompt 之后有消息，或它上面起过一个已结束的回合）；runner 一分钟没接的 prompt 再送一次（15 s → 60 s，共三次），然后任务带着 `prompt_not_taken` 等到截止（prompt 发出后 `max(2 × interval, 30 min)`），过了截止就放弃（`skipped / delivery_unresolved`，消息盖 `lost`，发 `prompt.delivery_verified`）。
- 语义照旧中枢 `hub/src/sync/sessionTaskRunner.ts` 与 12-25 的修复：迟到的那一拍跳过错过的格点；上一条 prompt 还没结时路过的格点记一次 `skipped / previous_prompt_waiting`（同一 prompt 至多每小时一条）；机器离线或会话不可用——任务保持 active、按退避重试、每个新错误码一条历史；会话被归档——未结的 prompt 等满宽限后收回（不计次），任务暂停并写 `session_archived`；发完的任务自删，运行记录每会话留 500 条 / 30 天。
- 调度的每一步都是对任务行的比较并交换，两个 tick（或 tick 与人的暂停）不会同时动同一条 prompt。REST：`/api/v1/sessions/{id}/tasks`（GET / POST）、`…/tasks/history`、`…/tasks/{taskId}`（PATCH / DELETE）、`…/tasks/{taskId}/run`，按任务 id 的别名 `/api/v1/session-tasks…` 给终端的 `berry-bot runtime task list|pause|resume`；每次变动发 `session.tasks.changed`，旧 Web 桥接成 `session-tasks-changed` 后重取。会话 DTO 带 `activeTaskCount` / `nextTaskRunAt`。`BERRY_SESSION_TASKS_TICK_MS=0` 关掉调度器。
- 切换时补的两条（12-27）：prompt 的本地 id 是 `berry-task:{taskId}:{n}`，`n` 取任务计数加一——除非会话上已有**另一条消息**占着这个号（旧中枢在快照之后又发过一轮，导入时带的是它自己的消息 id，新 prompt 挤不进去），那就顺延到第一个空号，计数直接写成这个号；任务自己发出又收回的那条不算占号，照旧写回它上面。活动任务若既没有排期也没有未结 prompt（一步被打断留下的），每个 tick 都把它当成现在到期去发；对它 `PATCH {"state":"active"}` 同样补上排期。

### 3.4 一条 prompt 的下落（C-04，12-27 补）

- 用户消息行记着两件事实：`invoked_at`——agent 什么时候接走了它（runner 报 `turn.started` 时写，只写一次；旧中枢是 CLI 回 `messages-consumed` 时写，语义相同）；`delivery_state`——走到哪一步：`queued`（在 `session_prompt_queue` 里排队）、`dispatched`（交给了 runner）、`cancelled`、`lost`。旧 Web 把 `invokedAt` 非空的用户行当作已在时间线里，否则当作"等 agent 接收"；导入时这两列原样带过来，历史消息才不会被显示成一堆待确认。
- 旧中枢在线时只裁剪**已被接走**的旧消息行。导入器据此认人：旧库里已经没有的行（旧中枢的消息 id 一律是 uuid；本中枢自己的 prompt 用客户端的 id），这里却仍读作 `queued` 且没有队列行，就是接走之后被裁了——记为已接走（时间取它发出的时候；真正的接走时间随行一起没了），报告里是 `messages_pruned_taken`。没有本地消息 id 的旧库用户行也一样（旧中枢从不会为谁留着它）。旧库仍有、仍说没接走的 prompt 保持原样（由中枢标成 `lost`）。旧库里已经没有的整个会话，这里若还有，它的 prompt 也一样看一遍。重新导入时，一个对"何时被接走"一无所知的来源也不会把这里已知被接走的行改回 `queued`。
- `queued` 却在队列里没有行的 prompt 在这里永远不会发出（导入带来的，或下发被打断的）：中枢启动时和之后每分钟把它们标成 `lost`，旧 Web 显示成"未能确认送达"，由人重发或丢弃。
- 取消（`POST …/queue/{clientMessageId}/cancel`）由中枢按行本身回答：在队列里就出队；不在队列里、agent 也没接走、此刻也没在交给 agent 的（遗留的、`lost` 的、交出去没下文的）就地标成 `cancelled` 并发 `prompt.cancelled`——"取消这条消息"总有结论；agent 已接走或已经取消的回 409 `not_queued`，没这行回 404 `queued_prompt_not_found`。
- `POST /api/v1/sessions/{id}/messages/states {"localIds":[…]}` 按客户端消息 id 回答每条 prompt 的 `createdAt` / `invokedAt` / `deliveryState`（旧中枢的 `getLocalMessageStates`）；旧 Web 桥接用它回答 `queued-state`（"核验状态"、断线后的对账），不再靠页面自己看到的去猜。
- 重发（`POST …/messages/{messageId}/retry`，12-30 补）：`lost` 的、交出去没下文的 prompt 由人点"重试"，中枢把它按原来的文字和附件放回队列队首（`requeue_prompt_first`），行改回 `queued`、发 `prompt.requeued{reason:"retry"}`，会话空闲就当场派发。回答一律 200，从中枢自己的记录读：`retried` / `queued`（本来就在排队，顺手当场派发）/ `invoked`（agent 已接走，带 `invokedAt`）/ `not_now`（此刻正在交给 agent，或任务的 prompt——任务自己会再发）/ `not_found`（没这行，或已取消）。旧中枢的 `retryIndeterminateMessage` 与 `deliverQueuedMessageNow` 在这里是同一条规则，旧 Web 桥接把两种旧状态词各映射各的。旧 Web 上这个按钮此前落到未桥接的旧路由（501），12-30 线上撞到。

### 3.5 连接断了之后：回合跨重连（12-27 补）

- 回合属于 runner 进程，不属于它和中枢的那条连接。runner 的 `Shared`（适配器、在跑的回合、提问与权限的等待、终端）随进程活到头，一条连接只借用它：连接断了只是拆掉出站队列、关掉这条连接开的 PTY、把落盘队列刷一遍——在跑的回合照跑，产生的事件进 spool，重连后按批回放（H-09）。只有 runner 自己要退出时才取消回合（`settle`）。没有配 spool 目录时，断线期间的事件仍会丢。
- runner 问中枢的话（`runner.session.state`：原生会话 id 上交、推理档位）在断线期间等连接，不计时；连上之后每条连接只问一次，中枢在那条连接上 `timeout` 内没答才算没答。连接又断了，问题跟着去下一条。等待方自己先走了，问题就从名单里拿掉。
- 重连的 `runner.hello` 带 `activeTurns`：每个在跑回合的 `sessionId` / `turnId` / `startedAtMs` / `promptMessageId`。中枢收到后，先清这台机器会话上的旧记录，再把这些回合放回去（只认它自己会话的；时间戳超前就取现在），然后才试着下发各会话的队首——排在后面的 prompt 继续等，会话不会被当成空闲。回放里迟到的 `turn.started` 照旧记 `invoked_at`（`promptMessageId` 就是为此带的：中枢若在"下发"和"听到 turn.started"之间重启过，仍然知道 agent 什么时候接走了这条）。没带 `activeTurns` 的是旧 runner，它的回合随连接一起没了，照旧全清。
- 中枢这头，连接断开时先看这条连接是不是还是该机器的登记：不是（被更新的连接顶替了）就什么都不动。是，就标机器离线、清它在跑的回合记录（队列里的 prompt 留在 `session_prompt_queue`，重连的 hello 再发）。
- 后台任务（`background.*`）在 runner 里跟着回合走，回合结束 runner 自己 flush 成 `lost`；例外是暖进程（DSH）：它把还活着的 job 带进下一轮，也能在没有回合的会话里继续跑。所以中枢对账的时点是 hello：这台机器会话上还没结束的后台任务，属于 `activeTurns` 里那些会话（回合自己会报它们的结局）或 `backgroundSessions` 里那些会话（暖进程上报还有活 job 的会话）的留下，其余的发 `background.lost{reason:"runner_reconnected"}`。`activeTurns` 仍只决定回合收尾（`end_turns_the_runner_no_longer_runs`），不决定后台任务生死。断线那一刻只对旧 runner 立即判 `background.lost{reason:"runner_offline"}`（它的进程随连接一起没了）；会保留回合的 runner 断线时不动，等它的下一次 hello。被顶替的旧连接没有属于自己的断线，它的后台任务在顶替它的那次 hello 里结清。
- 重连退避只在连接接连很快失败时翻倍（500 ms → 30 s）；一条连接只要稳定了 60 秒，它无论怎么断的，下一次等待都从头起——安静跑了几个小时之后中枢重启，不该等成第 n 次重试。
- 命令回执（`runner.command.receipt`）：回合跨中枢重启结束后的回执，中枢内存里已不记得这条命令，但 `commands` 账本里的行还在——照常更新成它的结局（UPDATE 不会建行，L-10 的"陌生命令不留痕"不变），记 INFO 而不是 WARN。
- 新旧互相兼容：旧中枢不认识 `activeTurns` / `promptMessageId`，忽略之；新中枢对不带这些字段的旧 runner 按旧办法处理。

### 3.6 Web Push：唤醒不在屏上的页面（12-28 补）

- 旧中枢里配过 VAPID、有过订阅，是降级功能里唯一有使用痕迹的，按新协议补齐（`push.rs`）。订阅是 `push_subscriptions` 的一行：推送服务的 `endpoint`、浏览器的 `p256dh` 与 `auth`、所属命名空间。REST：`GET /api/v1/push/key`、`PUT` / `DELETE /api/v1/push/subscriptions`、`POST /api/v1/push/test`；旧 Web 的 `usePushNotifications` 由桥接改指这里。
- **规则在 Rust 里**：页面在屏上时自己就收到会话的事件，中枢不再推；页面隐藏（`client.visibility{visible:false}`、连接断开）时才把 `permission.requested` / `question.requested` / 完成的 `turn.ended` 推给该命名空间的全部订阅；`error.occurred` 无论谁在屏上都推。谁在屏上由中枢按连接记（管理员的页面对全部命名空间都算）。
- 每条推送按浏览器的密钥加密（aes128gcm）、由 `BERRY_VAPID_PRIVATE_KEY` 签名（公钥由它导出，浏览器用 `GET /api/v1/push/key` 取），TTL 24 小时；推送服务答 404/410 的订阅删除，答其他的记一次失败。日志只写订阅端点的哈希前缀，从不写端点（知道端点的人就能向那个浏览器推）。发送在事件路径之外异步进行。
- 中枢没有配 VAPID 私钥时不发推送，`GET /api/v1/push/key` 答 404 `push_not_configured`，旧 Web 的开关照旧显示为不可用。

### 3.6b 原生推送：FCM v1 / APNs / 中继 + `berry-push-v1` 端到端加密（2.2-W2-04）

- 契约见 `docs/api/native-companion-contract.md`。设备在 `POST /api/v1/devices` 注册时带上 `pushKey`（32 字节 AES-256-GCM 密钥的标准 base64）与命名空间（用户固定在自己命名空间；管理员可指定，缺省 `default`）；`devices.push_key` / `devices.namespace` 由迁移 0043 添加，注册响应从不回显 `pushKey`。
- 通知规划器的 `native_push` 通道（排在 `webpush` 之前）向会话命名空间里带密钥的设备发送：明文是数据载荷的规范 JSON（递归键排序、无空白、缺省字段省略，值全为字符串），用设备密钥 AES-256-GCM 加密，`AAD = "berry-push-v1"`，信封 `base64(nonce[12] || ciphertext || tag[16])`，上限 3200 字节（超限先退到最小载荷，仍超限则本次失败、不截断密文）。`native_push` 已送达时同通知的 `webpush` 行记为无接收方（一条通知只弹一次）；页面在屏时非关键通知不推（与 Web Push 同规则）。
- 传输：Android `fcm`（服务账号 RS256 OAuth2 → FCM v1，data-only `berry_v`/`berry_e`、priority HIGH、`restricted_package_name`）或 `relay`（`POST {relay}/v1/push`）；iOS `apns`（HTTP/2 + ES256 提供者令牌、`hapi:{v,e}`）或 `relay`。FCM `404`/`UNREGISTERED`、APNs `410`/`BadDeviceToken`、中继 `410` 删除设备行；其余失败保留设备行并由通知 outbox 重试。

### 3.7 工具结果里的图片（12-28 补）

- agent 读过的图（`Read` 一张截图）、工具产出的图，runner 以 base64 放在 tool 结果块里上报。中枢把它留成会话的文件（`tool_images.rs`）：按内容哈希定 id（`file_img` + SHA-256 前 40 位，同一张图读多少次都是一个文件），存 blob 与 `files` 行，转发给页面、做投影用的那份事件里该块改为引用文件（`source.type = "file"`，带 `file_id` / `file_name`），不再带字节；事件日志仍保留 runner 的原话。旧 Web 的图片消息按 `imageId` 到 `GET /api/v1/files/{id}/content?inline=1` 取图，桥接在 tool 结果行之后给每个图片块一行 `generated-image`（实时与分页同一套行 id）。切换前已入库的事件由 transcript 读取时补做（幂等）。单张上限 25 MiB，类型取 source 的声明或从字节判断（jpeg/png/gif/webp/bmp）。

### 3.8 Bots：主聊天、台账、回执与工具（G-05 / H-15，12-28 补）

- **一个 bot = 一个主聊天会话 + 一条记录**（`bots`，迁移 `0020`）。主人建它时中枢让机器准备主目录（`hub.local` 的 `prepareBotHome`：不能是家目录或其上级、空目录或它自己的目录，写入 `AGENTS.md` / `CLAUDE.md`），开主聊天，发第一条消息。台账（`bot_items` / `bot_item_events`）、提问、主人评论的转述、暂停与恢复都在中枢（`bots.rs`）；业务规则不进壳。
- **工具**随 prompt 下发（`PromptSession.bot`，带一枚只属于这个会话的令牌）：`2.2-W3-01` 起 runner 只把它留在进程内的 `ToolTransport`（`BERRY_TOOL_SOCK`）后面，子 Agent 通过 `berry` CLI 调 `bot_item` / `bot_task` / `answer_peer` / `peer` 等工具（中枢 `/api/v1/tools/call` → MCP 网关）：中枢凭令牌分得出"是 bot 写的"。令牌不进子进程环境/参数/日志（`BotLaunch` 的 `Debug` 不印它），也不再需要 0600 MCP 配置文件。
- **回执**（`receipts.rs`）是中枢的一行记录，不是进程里的等待：child 的 `turn.ended` 结算它，定时看一眼只认证据（离线满 30 分钟、消息被取消、取走后空闲满 2 分钟）。worker 的请求由中枢告知 bot 一次（脱敏摘要），暂停的 bot 不被叫醒。
- **旧 Web**：`routes-bots.ts` 把 12 条 `/api/bots…` 原样接到中枢；`hub.bots.changed` 翻成 `bots-changed` / `bot-items-changed`。导入器 `legacy-bots`。协议见 `protocol-v1.md` §18。

### 3.9 会话自己的工具：`change_title`（B-07，12-29 补）

- **为什么**：Claude 自己不给会话起标题——旧栈靠 Berry 的 MCP 工具 `change_title`（旧库 90 天 307 次真实调用，全部来自 Claude 会话；旧中枢 `autoTitlePerTurn` 开着，即每轮结束前改写标题）。其它 Berry 工具（`display_media`、`ask_user_question`、`session_waiting`…）90 天 0 次真实调用，不移植。
- **能力面是窄的**（`session_tools.rs`）：Claude 会话的 prompt 带 `PromptSession.tools{toolToken, titlePerTurn}`；令牌是会话自己的（subject kind `session`，scope `session-tools`），只开一条路由 `PUT /api/v1/sessions/{id}/title`，别的入口（REST、client WS、terminal WS）默认拒绝（`auth::refuse_session_tools`）。规则在库里一个事务内成立：用户锁定的标题永远不被覆盖，锁定时连事件都不留（`Store::append_agent_rename`）。
- **runner** 只是搬运：Claude 的会话收到 `berry` CLI 系统引导与标题指引（`berry session title "<title>"`），走 `ToolTransport` → 中枢 `/api/v1/tools/call` → `change_title`；`--allowedTools Bash(berry:*)` 免去 CLI 的额外确认（中枢仍守自己的审批策略；操作者自己的系统提示优先）。协议见 `protocol-v1.md` §26。

### 3.10 一个回合什么时候结束（12-29 更新）

- **规则**：回合结束由 agent 的明确信号 + runner 状态机判定，**不是固定超时**。Claude 适配器读到 `result` 后：若仍有 live 的后台任务/工作流/子代理，stdin 保持打开直到它们排空，才进入退出 grace 并关 stdin（`10db730d`）；空 `result`（`num_turns=0`，如 resume 后响应排队通知）不设置 outcome；取消/超时杀整个进程组。Codex 以 `turn/completed` 终态通知结束，Pi 以自己的结束消息结束；DSH 由 ACP prompt 响应 + `turn/end`/bridge 通知协调（顺序与 outcome 竞态见 §3.17/计划 W4-3）。
- **为什么写下来**：12-28 22:53–12-29 06:52 曾因 CLI 在 `--input-format stream-json` 下打印 `result` 后等 stdin 不退出而整晚挂回合；随后用 1s quiet-close / 120s 静默杀修补又引入截断与误杀后台，直到 `10db730d` 改成后台感知 + 空 result 保护。禁止再用固定定时器掩盖生命周期状态机缺失。
- **测试**：`tests/claude_adapter.rs`、`tests/claude_result_silence.rs`；真实 2.1.358 冒烟与本地 mock 夹具。

### 3.11 客户端内核 K2：BerryClient 进 wasm（12-29）

- **结构**：`berry-client-kernel` 的完整 `BerryClient`（REST/Ws/SSE、重连+心跳、订阅游标、快照同步与自动 resync、outbox、storage trait）已能跑在 wasm32（`runtime.rs`、`ws_browser.rs`、`rest.rs` 浏览器 fetch、`BrowserLocalStorage`）；`berry-client-wasm` 导出 `BerryClientWasm`（web 实际使用的方法 + 六个 Presenter 视图，`pkg` ~1.73MB raw / ~521KB gzip，W1-07 终态 ≤520 KiB）；`web/src/core-bridge/` 退为薄适配（I/O 垫片 + 旧组件视图适配 + P0 表；W2-03/W3-02 切片后核心模式直接走 `web/src/core/` 原生传输 + `web/src/api/core*.ts` 原生 `/api/v1` 适配器，`core-bridge` 11,906 LOC / **0 条 Legacy RouteDef**，W1-07 `TimelinePresenterWasm` 经 `web/src/core/presenter.ts` + `CoreEventHub` 接入消费）；`berry-client-uniffi` 映射同一 `ClientNotification`（`event`/`sessions_changed`/`bots_changed`/`scope_subscribed`）。
- **持久化现状**：wasm localStorage 只写不读（session 存了但 `load` 未接线；outbox 真实路径仍是壳 `web/src/lib/sendOutbox.ts`），750ms 合并写 + `pagehide` 同步 flush + 单会话 >2MB 不落盘。K2-3 去留见 2.0 架构计划 D9。
- **已知待修（P1/P2）**：每事件整会话深克隆 + 持久化再克隆；wasm fetch 无超时/AbortSignal/`cache:'no-store'`；自动 resync 在单条 WS 读循环内 await 快照；每帧 `HubFrame` 序列化；心跳 select 泄漏 JS timer + 非单调 `Date.now`；订阅跟踪泄漏；`inSnapshotCall` 全局抑制与 `needs_resync` 过滤；缺 wasm32 门禁。详见 2.0 架构计划 W5-5 / `k2k3-1..15`。
- `?core=old` 旧桥保留；`web-next/` 等仍非产品。

### 3.12 事件分类、读态与未读（12-29）

- **单一事件表**：`berry-protocol/src/event_class.rs` 定义 `CONTENT_EVENT_TYPES`（21 类，含 `command.completed`），store 的未读/内容 SQL 与 fork/rewind 从它派生（`ea8ad81e`）；旧 Web contentRevision 也已对齐（`08f19d76`，必须持续 parity 测试防手抄漂移）。
- **读态**：读确认是单调内容游标（`a033ff30`、`15e976c8`），旧「409 版本步进」语义取消；`sessions` 产品列（0026）承载列表热字段，列表 SQL 不再解析 metadata。
- **未读**：按内容事件计数（`ea8ad81e`），粒度与 not-in-transcript notice / resolution / user prompt 的计入仍待 owner 决策（D8）；历史 `transcript_seq` 差值公式与 `basis:"last_call"` 的历史 usage 行需要文档/数据清理。
- **事件语义**：`BerryEvent` 信封 + payload taxonomy 以 `berry-protocol`/`protocol-v1.md` 为准；`notice.inTranscript`（`12a396f1`）允许行内提示入时间线；记录合并集中到 `merge_from`（Subagent 已有，Tool/Goal/Background/Workflow 已落地但仍有状态/默认值缺陷见 2.0 架构计划 W5-1）。

### 3.13 工具记录与时间线（12-29）

- **工具记录成行**：迁移 `0033_session_tool_records.sql`（`61f6a659`）把每会话工具记录从 `session_state.tools` 大列拆为行表（`session_tool_records`，`call_id` 目前 VARCHAR(191)，复合子代理 id 可到 266 字符需后续迁移）；投影与行镜像在正常 append/fork/rewind/rebuild/delete 一致。
- **时间线单游标**：`(epoch, seq)` 单游标贯穿消息/工具/思考（`8e8c9d1c`，M7.4），旧 Web `getMessages` 一次 `/timeline` 请求，`BEFORE_ANY_SEQ` 已移除；页内按 span 读工具（`f259e107`）、整页 lookback 一次读（`a50a3afb`）、5 路并行与冷 reasoning 并发（`7a25b04d`）。
- **已知待修**：`/timeline` 页路径绕过 `agentId` 导致子代理工具卡重复（`tools_timeline-2`）；重复 terminal 重戳 `ended_seq` 翻页重复（`-3`）；span 边界丢弃活跃长调用（`-4`）；`Interrupted/Unverifiable` 终态定义在 merge/fold/close 不一致（`-6`）；`TurnEnded` 关闭工具只在 store 且会话级（`-7`）；0033 回滚重升丢数据/旧列未回收（`-9`）；未读列表 N+1（生产 limit=500）/缺索引（`-11`）；lookback 无 LIMIT 取最旧 256（`-12`）等。
- **分类与路由**：子代理 tool trace 通过 `agentId` 路由到子代理卡片（`59ba20de`/`0fcb7c61`）；客户端/旧 Web/服务端必须同一规则。

### 3.14 工具目录、CLI-First 与 `machine_local_read`（2.2-W2-01 / W3-01）

- **单一工具真源**：`berry-tools` 是唯一工具目录：`ToolSpec`（名称、描述、JSON Schema、站点、能力、审批策略、Hub 路由、`local/*` 传输别名）共 26 项（15 Hub + 11 Local，零 SQL/零 I/O）。Hub MCP 网关（`POST /api/v1/mcp`）、CLI-First `/api/v1/tools/{call,catalog}`、Runner `ToolTransport`（`BERRY_TOOL_SOCK`）与 `berry` CLI 全部从它派生；没有第二份工具清单。
- **能力与审批**：`CapabilitySet` 按会话类别（Ordinary / BotHome / Worker）fail-closed；`inspect_peer`/`ping_peer`/`session_task`/`session_search` 等对普通会话需 `Prompt`，`spawn_peer` 走 `HubEnforcedPrompt`，`bot_item`/`bot_task` 只对 BotHome 的 `bot-tools` 令牌开放（普通 `session-tools` 与 `worker-tools` 拒绝）。`/api/v1/tools/call` 的审批两步走：先返回 202 `pending_approval` + `approvalId` + `argsSha256`，主人调 `POST /api/v1/mcp/approvals`（只许 human 令牌）后以同一参数重试才执行；MCP 直接调用未批准则 `-32004 approval_required`。工具 token 不能自批、不能开 PTY/WS/人类路由。
- **Hub 工具**：`change_title`、`notify`、`list_peers`、`inspect_peer`、`ping_peer`、`spawn_peer`（必投递首条消息，名字/标题/首消息都落在新会话与 runner 的 `hub.command.prompt` 上）、`answer_peer`、`session_job`、`session_task`、`goal`、`bot_item`（台账 `add/list/show/set/done/ask/comment`；`ask.options` 同时接受 schema 的字符串数组与 `{label}` 对象）、`bot_task`（日程 `add/list/pause/resume/delete`）、`list_machines`、`session_search`、`machine_local_read`。
- **`machine_local_read`**：只读检查一个会话所在机器的 `directory`（`hub.local listDirectory`，缺省会话 `cwd`）、`files`（带 `path` 读单文件 `readFile`；不带 `path` 列工作区 `searchFiles`）与 `git_diff`（带 `path` 取单文件 `gitDiffFile`，不带 `path` 取 `gitDiffNumstat`）。全部经中枢 → 会话机器的 `hub.local` 安全通道，复用浏览器文件路由；`sessionIdPrefix` 只解析到调用者 namespace 内可访问的会话（完整 id 或唯一前缀，否则 `session_not_found` / `ambiguous_prefix`）。机器侧 `sensitive_paths::is_credential_sensitive_resolved` 黑名单（W0-09）对目录列表（凭据目录拒绝、凭据条目隐藏）、文件搜索、读文件、`gitDiffFile`/numstat/status 全部生效，凭据读取返回 `permission_denied`，hub 不返回任何文件内容。
- **Runner 与 CLI**：`2.2-W3-01` 起 4 家 Adapter 不再有 MCP bridge / 明文 `BERRY_SESSION_TOKEN`：Runner 每回合只起 `0600` 的 `ToolTransport` Unix socket（Windows `2.2-W2-06` 为命名管道 `\\.\pipe\berry-tool-gen-<N>-<tag>`，同一 JSON-line 协议）并注入 `berry` CLI 系统引导（`tool_guidance.rs`）。子 Agent 用 `berry catalog` / `berry call <tool> --args '<json>'`，或快捷子命令：`berry peer list|inspect|ping|spawn`、`berry notify`、`berry session title|jobs`、`berry tasks`、`berry goal`、`berry bot-item`（别名 `bot_item`）、`berry bot-task`（别名 `bot_task`）、`berry machine-local-read`（别名 `machine_local_read`/`local-read`）、`berry skill list|lookup`、`berry ask`、`berry send-file`、`berry display-image`、`berry file put|get|ls`、`berry find`、`berry grep`、`berry search`、`berry machines`。`local/*` 工具在 Runner 本地执行（`local/ping`、技能、搜索、媒体/文件中转、`ask_user_question`），其余经 `POST /api/v1/tools/call` 到中枢；会话令牌留在 Runner 进程内，子进程只拿 `BERRY_TOOL_SOCK`（与 `BERRY_SESSION_ID` 等安全子集）。退出码：`0` ok、`2` `pending_approval`、`3` 403、`1` 其它错误。Windows 上适配器子进程挂 Job Object（`KILL_ON_JOB_CLOSE`）整树强杀；`host_health` 用 `GetSystemTimes`/`GlobalMemoryStatusEx`/`GetDiskFreeSpaceExW`/`GetTickCount64` 采 CPU/RAM/磁盘/uptime 与估算 load1；`permission_denied` 的 `detail` 携带 `path`/`osCode`/`guidance`/`requiresElevation`（Windows 为 `windows_uac`）经 Hub 下发客户端展示 OS 授权引导。
- **旧 Web**：`routes-bots.ts` 把 12 条 `/api/bots…` 原样接到中枢；`hub.bots.changed` 翻成 `bots-changed` / `bot-items-changed`。导入器 `legacy-bots`。协议见 `protocol-v1.md` §18。

### 3.15 权限、提问与敏感路径（现状）

- **Claude 控制通道**：`can_use_tool`→权限卡→`control_response`；`AskUserQuestion` 走 question broker（`23fabbc2`）；`control_cancel_request`/客户端 abort 会取消挂起请求（`738cca96`）；`control_cancel_request` 已有 per-request 取消。
- **权限规则（W1 重写后）**：`permission_rules.rs`（`c4170cda`，规则文件 `version: 2`）只记用户精确批准过的请求：精确 argv（普通命令，单段、无操作符、不经解释器 `bash/sh/python/node/rm/mv/cp/chmod/find/xargs/env/npx/cat` 等）、精确规范路径或显式目录、同权限模式 + 同 cwd 作用域；`Subject::Tool` / Codex amendment / 复合或不可解析 shell 一律不记规则；敏感路径（`sensitive_paths.rs`，词法规范化 + symlink + `~` 展开 + 组件边界）fail-closed。规则持久化在 runner `state_dir`（原子写），`session.drop` 调 `forget_rules` 撤销；`BERRY_PERMISSION_RULES=off|0|false|no` 为 kill switch（不读不记、文件不动，切回即恢复）。**回滚影响**：降级到 W1 之前的二进制不加载 v2 规则文件（不会误放宽，退化为逐次询问）；恢复新版本后原规则自动生效，无需删文件。并发/撤销边界见 `permission_rules` 单测（12 条）。
- **Codex/DSH**：审批/问题/elicit 桥接已有；amendment 选项顺序与规则记录仍是 P1（W3-4）；`ExitPlanMode` 2.1.358 计划文件流程未接线（W2-3）。

### 3.16 通知、告警、升级与部署（S-09/S-11 现状）

- **通知**：webhook / Telegram / ServerChan / Web Push；`GET /api/v1/notify/status` 报告各通道结果；ServerChan 免费档每日 5 条由中枢/主机共享（中枢 `BERRY_SERVERCHAN_DAILY_CAP`，默认 0=不限，生产手工设 2；建议安全默认 2 + agent notify 不花）；hub 告警目前只走 Web Push，0 订阅/失败仅 debug 日志（owner-4）。
- **告警**：hub 已有 runner 离线、prompt 未被取、未配对 turn、ingest lag、5xx、备份/磁盘/站点（host）；已知盲区：accepted 后 `turn.started` 不来、hub 重启后 `online_state` 仍 online、active turn 永久沉默只写 notice、half-open 45s watchdog 无测试（W0-ops）。
- **升级**：runner 构建只从 tip 发布，canary 机器 + 30 分钟 soak，一次一台；模式 `idle/stalled/drain/forced/resume`（默认 `stalled`，12-30 改：只切没人驱动的回合——已开始、不是在等人、按中枢的可见进展钟（与 stall 提示同一口径，中枢重启后退回读该回合最后一条非 notice 事件）沉默超过 `BERRY_HUB_UPGRADE_CUT_QUIET_MS`（默认 10 分钟）——没答完的把 prompt 记下来在新构建上重发，答过的不重发；正在作答的回合不动，构建 staged 等空闲再换。此前默认 `resume` 会把所有在跑的回合都切掉；`742557c8`/`68fc2a7c`/`f04f9267`）。`drain` 扣住新派发最多 3 分钟（`40264a2f`：此前没有时限，一台机器上有个两小时的回合，别的会话就一直收不到消息）；自动升级不查忙闲是当前风险（P-05）。
- **部署**：`deploy-hub.sh`/`deploy-web.sh` 从 tip 干净树构建 → 迁移预检 → 健康门禁 → 自动回滚 → 台账；回滚只换二进制不碰库；部署窗口 10:00–12:00/15:00–18:00 北京目前仅文档，未强制/未记录（W7-4）；`prod-smoke.py` 未接 hub-swap（建议 opt-in）；主机优雅关闭/交换路径已有（`c98a26e8`/`26057e52`/`801b0da8`）。

### 3.17 DSH fork/rewind 与 seedHistory（定案）

- **定案**：DSH 0.3.0-rc.5 无原生 fork/rewind（ACP `sessionCapabilities` 只有 `close/list/resume`；rewind bundle 已在 0.3 alpha 移除；内部 `session/fork` 仅在 web-app 的 session-controller；旧 TS helper 锁 0.2.2-rc.5）。**Berry 统一用 `seedHistory` 把历史消息作为新会话的 prelude 灌入**（`session_ops.rs`/`history.rs`/`acp.rs`/`ws_runner.rs`），这对 Claude/Codex/Pi/DSH 是正确通用架构；不再把原生 fork/rewind 当缺失功能。
- **待修生命周期 bug（P1）**：clear/delete/truncate 不清 `metadata.seedHistory`（下次 prompt 重灌已删内容）；runner 在 rewind/clear 后不清 cached/persisted native id，下次仍 resume 旧 DSH 会话并叠 seed；`TurnStarted` 在 cwd 检查/ACP session-new 之前清 seed 过急；`seedHistory` 未在 DTO 内部键中过滤、fork/rewind/clear 返回旧行；缺 e2e/转义/预算测试。详见 2.0 架构计划 W4-5（`dsh-2..6`）。

### 3.18 流合并与 turn notices（12-29）

- **流合并**：`stream_hold.rs`（`04c08a47`，默认 100ms，可 `BERRY_RUNNER_STREAM_HOLD_MS` 配置/0 关闭）把同 stream 连续 delta 合并为一个事件，按事件生成顺序发出（`c098a284`）；当前缺 cancel/Drop flush 与 order/cancel 测试（2.0 架构计划 W5-5）。
- **turn notices**：协议 `turn_notices` 定义沉默/无文本回复规则；runner 与 hub 可各自发（`BERRY_RUNNER_TURN_STALL_MS` 默认 3min，`BERRY_HUB_TURN_STALL_MS` 默认 6min）；`notice.inTranscript` 允许被时间线渲染为行。已知：`ThinkingSettled` 覆盖 `Text`、notice/retry 计为 `Spoke`、双看门狗可能双发、stall 内容计入未读（W5-3/R-22）。

### 3.19 文档与门禁（指向）

- 文档地图与写作规范见 [`README.md`](README.md)；现行 `check.sh` 顺序：密钥形状 → 迁移编号唯一 → fmt → schema freshness → clippy → `cargo test --workspace --no-fail-fast`（必须带库，剥离调用方 `BERRY_*`；`--quick` 跳过测试）。env 文档核对已落地（`rust/scripts/check-env-docs.sh`，`check.sh` 第 4b 步）；wasm32 编译/pkg freshness、node 测试必跑仍为待落地门禁（2.0 架构计划 W6-10）。

## 4. 环境变量总表

配置只保留必要项（连接 / 凭据 / 路径 / 端口等），旧 244 个 `BERRY_*` **不保留**（见 [`adr/0001-drop-legacy.md`](adr/0001-drop-legacy.md)）。
本表是变量说明真源；代码字面量派生清单见自动生成的 [`env-vars.gen.md`](env-vars.gen.md)（`bash rust/scripts/check-env-docs.sh --generate`，忽略 `env_remove` 字面量；默认模式核验生成物新鲜度与文档覆盖）。

### Berry Core（`berry-hub`）

| 变量 | 默认 | 说明 |
|---|---|---|
| `BERRY_HUB_BIND` | `127.0.0.1:8787` | 监听地址。 |
| `BERRY_HUB_MYSQL_URL` | （必填） | MySQL DSN；启动时自动跑 migrations。 |
| `BERRY_DB_MAX_CONNECTIONS` | `24` | `berry-store` MySQL 连接池最大连接数（范围 `4..=128`；同时开启 `>200ms` 慢查询 WARN 日志）。 |
| `BERRY_DB_READ_MAX_CONNECTIONS` | `16` | `berry-store` 独立只读意图连接池最大连接数（范围 `2..=64`，懒建连，隔离全文本搜索/`/metrics` 与实时事件写盘，`2.1-W0-02`）。 |
| `BERRY_TIMELINE_MAX_CONCURRENCY` | `8` | `GET /api/v1/sessions/{id}/timeline` 并发读信号量上限（范围 `1..=64`，防移动/网页重连风暴打满 MySQL，`2.1-W0-02`）。 |
| `BERRY_TITLE_LLM_URL` | 未设置 | 可选：低成本自动标题 OpenAI 兼容网关基址（如 `https://llm.supertoken.lol/v1`），驱动 `POST /api/v1/sessions/{id}/title-suggestion` 与异步标题精修（`HB-P5`）。 |
| `BERRY_TITLE_LLM_KEY` | 未设置 | 可选：搭配 `BERRY_TITLE_LLM_URL` 使用的 Bearer API Key（`HB-P5`）。 |
| `BERRY_TITLE_LLM_MODEL` | `glm-5.3-flash` | 可选：自动标题与标题建议使用的模型名（`HB-P5`）。 |
| `BERRY_CLI_BIN` | 自动探测 | 由 `berry-bot runtime` 在子 Agent 进程中自动注入的同目录 `berry` CLI 绝对路径，搭配 `BERRY_TOOL_SOCK` 实现零明文令牌 CLI-First 调用（`W2-1`）。 |
| `BERRY_ADMIN_TOKEN` | 仅宿主私有 | Hub 管理员令牌；由 `tool_transport::attach_env` 从全部子 Agent 环境变量强制剥离（`RC-P5`）。 |
| `BERRY_AUTH_TOKEN` | 仅宿主私有 | Hub 认证令牌；由 `tool_transport::attach_env` 从全部子 Agent 环境变量强制剥离（`RC-P5`）。 |
| `BERRY_OTA_REQUIRE_SIGNATURE` | `0` | 可选：设为 `1`/`true` 时，`berry-bot runtime` 强制校验升级响应头 `X-Berry-Ota-Manifest` 的内嵌 Ed25519 签名（缺失或篡改一律拒装，`RC-P4`）。 |
| `BERRY_OTA_PUBLIC_KEY_FILES` | 内置发布公钥 | 逗号分隔的 Ed25519 SPKI PEM 文件列表，用于 Hub 上传 `X-Berry-Ota-Manifest` 时即验签（支持双钥过渡；首把为旧/主钥，省略 `otaPubkeys` 的旧 Runner 只认首把签的 `signature`）；未设或读空时回退内置 `berry-runner/ota-public.pem`。上传审计记 `matchedFingerprints`/`primarySignerFingerprint`/`declaredPubkeys`，派发前按机器声明的 `otaPubkeys` 校验。 |
| `BERRY_OTA_TRANSITION_PUBLIC_KEY_FILES` | 未设置 | 可选：逗号分隔的 Ed25519 SPKI PEM 路径；`berry-bot runtime` 运行时在内置主钥之外追加信任的过渡备钥（指纹随 `runner.hello` 的 `capabilities.otaPubkeys` 上报，指纹=公钥 SPKI DER 的 SHA-256 小写十六进制）。 |
| `BERRY_TOKEN` | （空） | `berry` CLI（`berry-cli`）调用 `/api/v1/tools/call` 时的默认 Bearer 令牌（回退 `BERRY_CLIENT_TOKEN`）。 |
| `BERRY_TOOL_SOCK` | （空） | 会话内 `ToolTransport` 端点：Unix 为短路径 `0600` 本地 Unix Socket（`<run_dir>/tool-sock/<tag>.sock` 或 `/tmp/br/<tag>.sock`），Windows 为命名管道 `\\.\pipe\berry-tool-gen-<N>-<tag>`（`2.2-W2-06`，同一 JSON-line 协议）；`berry` CLI 优先经它调用 `local/*` 与 `hub/*` 工具（子进程 `env` 零明文令牌）。 |
| `BERRY_SESSION_ID` | 由 Runner 注入 | 会话内子 Agent 的安全会话标识（无令牌），随 `ToolTransport` 注入。 |
| `BERRY_USER_TERMINAL` | `1`（由 Runner 注入） | 标记交互式 Web Terminal PTY 子 shell（同时剥离 `BERRY_*TOKEN`/`MYSQL_URL`/`TOOL_SOCK` 敏感凭据，`2.1-W0-01`/`RC-P5`）。 |
| `BERRY_DISABLE_PEER_TOOLS` | `0` | 设为 `1`/`true` 时在 Hub 工具网关强制禁用普通会话的 peer 协同工具（`list_peers`/`inspect_peer`/`ping_peer`/`spawn_peer`，Bot Home 豁免，`HB-P2`）。 |
| `BERRY_SERVERCHAN_BACKGROUND_ONLY` | `0` | 设为 `1`/`true` 时，若当前 namespace 有前台可见网页客户端在线，则跳过 ServerChan 推送以节省每日 5 条免费额度（`2.1-W2-03`/`PS-P4`）。 |
| `BERRY_BUILD_NUMBER` | 编译期注入 | 单调递增构建号（`git rev-list --count HEAD`），仅由叶产物 crate（`berry-hub`/`berry-runner`/`berry-cli`）`build.rs` 与 Vite 读取，绝不触发 `berry-protocol` 缓存失效（`2.2-W0-10`/P9）。 |
| `BERRY_BUILD_GIT_SHA` | 编译期注入 | 8 位短提交 SHA（脏树带 `-dirty`），编入 `BuildStamp`（`2.2-W0-10`/P9）。 |
| `BERRY_BUILD_DATE` | 编译期注入 | RFC 3339 UTC 构建时间戳，编入 `BuildStamp` 与前端 `/version.json`（`2.2-W0-10`/P9）。 |
| `BERRY_BUILD_CHANNEL` | `prod`/`dev` | 构建发布渠道（`prod`/`canary`/`dev`），编入 `BuildStamp`（`2.2-W0-10`/P9）。 |
| `BERRY_WATCHDOG_FAIL_LIMIT` | `6`（60s） | 进程内活性看门狗连续双池探活失败阈值（范围 `2..=60`，每 10s 一次）；仅在检测到进程内连接池卡死（`size>0 && idle==0`）达阈值时主动 `exit(75)` 触发 systemd 重启自愈，MySQL 自身离线时不触发重启动荡。 |
| `BERRY_HUB_URLS` | （空） | 逗号分隔的 Runner 多 Hub 备选入口列表（如 `https://berry.ucyy.cn,https://agent.supertoken.lol:8443`）；主入口建连失败时自动轮转故障切换（`2.1-W3-05`/`RC-M10`）。 |
| `BERRY_WORKSPACE_ROOTS` | （默认回退 `cwd`） | 逗号/分号分隔的 Runner 工作区根目录列表；经 `runner.hello` 的 `capabilities.workspaceRoots` 上报 Hub 供前端工作区浏览（`2.1-W1-06`/`RC-M8`）。 |
| `BERRY_HUB_TOKEN` | — | 共用回退 token；下列具体 token 未设时使用。 |
| `BERRY_RUNNER_TOKEN` | 回退 `BERRY_HUB_TOKEN` | runner 端点 Bearer token（缺省则一律 401）。 |
| `BERRY_RUNNER_AUTH_MODE` | `dual` | Runner WS 凭据模式：`dual` 同时接受共享 `BERRY_RUNNER_TOKEN` 与机器绑定的 per-machine token（`X-Berry-Machine-Id` + `machine_tokens` 哈希）；`per_machine` 只接受合法 per-machine token。切换前先用 `POST /api/v1/runner/auth/enroll` 为每台机器换取凭据。 |
| `BERRY_CLIENT_TOKEN` | 回退 `BERRY_HUB_TOKEN` | 静态管理员（Admin）token。 |
| `BERRY_HUB_VERSION` | crate 版本 | `/health` 返回的 `version`。 |
| `BERRY_PUBLIC_URL` | 未设 | 中枢的公网地址（如 `https://berry.example.com`）：会话的中继令牌指向 `{url}/api/v1/relay`。未设时会话的中转无法进行，只有本机持 key 的网关可用。 |
| `BERRY_SECRET_KEY` | 未设 | 封存模型目录网关 key 的密钥（32 字节 base64，或任意文本——按 SHA-256 派生）。未设：中枢不持有任何 key，会话只能用机器自己持 key 的网关（`Direct`）。已封存的 key 换密钥后打不开：中枢照常启动，目录报 `broken`（见 §3.1），设置页可见。 |
| `BERRY_SECRET_KEY_PREVIOUS` | 未设 | 密钥环轮换用：逗号分隔的旧密钥（与 `BERRY_SECRET_KEY` 同格式）。开启 `BERRY_KEYRING_WRITE_V1=1` 后新封存记录写为 `v1\|\|kid(8 hex)\|\|nonce\|\|ciphertext`；旧密钥只参与打开旧记录（含换格式前的 `nonce\|\|ciphertext`），不用于封存新 key，也不派生 relay token。 |
| `BERRY_KEYRING_WRITE_V1` | `0`（关闭） | 密钥环扩展/收缩开关：`1/true/on/yes` 时新封存记录写 `v1\|\|kid\|\|nonce\|\|ciphertext`，否则写 legacy `nonce\|\|ciphertext`；无论取值，打开均兼容两种格式。全网 Runner 升级完成后再切 `1` 并轮换。 |
| `BERRY_AUTH_TOKEN_TTL_DAYS` | `30` | 用户 access token 过期天数（无效值回退默认）。 |
| `BERRY_MODEL_CATALOG_FILE` | 内置 11 条目录 | 模型目录 JSON 路径（`{"models":[...]}` 或裸数组）；非法/缺失/重复 id 启动即失败。 |
| `BERRY_NOTIFY_WEBHOOK_URL` | 未设禁用 | 出站通知 webhook（POST JSON）。 |
| `BERRY_TELEGRAM_BOT_TOKEN` / `BERRY_TELEGRAM_CHAT_ID` | 未设禁用 | Telegram 通知。 |
| `BERRY_TELEGRAM_API_BASE` | `https://api.telegram.org` | Telegram API 基址。 |
| `BERRY_SERVERCHAN_SENDKEY` | 未设禁用 | ServerChan 通知。 |
| `BERRY_SERVERCHAN_API_BASE` | `https://sctapi.ftqq.com` | ServerChan API 基址。 |
| `BERRY_NOTIFY_TIMEOUT_MS` | `5000` | 通知 HTTP 超时。 |
| `BERRY_NOTIFY_TURN_END` | `failed` | `turn.ended` 通知策略：`failed` \| `all` \| `off`。 |
| `BERRY_VAPID_PRIVATE_KEY` | 未设禁用 | Web Push 的签名私钥（32 字节，base64url 无填充；公钥由它导出）。未设：中枢不发 Web Push，`GET /api/v1/push/key` 答 404 `push_not_configured`。 |
| `BERRY_VAPID_SUBJECT` | `mailto:admin@berry.ucyy.cn` | Web Push 签名里的联系地址。 |
| `BERRY_ANDROID_PUSH` | `auto` | 原生推送（Android）传输：`auto`（配了 FCM 服务账号走 FCM，否则配了中继地址走中继，否则关）/ `fcm` / `relay` / `off`。载荷始终 `berry-push-v1` 端到端加密（见 §3.6b）。 |
| `BERRY_IOS_PUSH` | `off` | 原生推送（iOS）传输：`relay` / `apns` / `off`。 |
| `BERRY_PUSH_RELAY_URL` | 未设禁用 | 推送中继基址（如 `https://push.hapi.run`）；未设时 `relay` 传输不可用。 |
| `FCM_SERVICE_ACCOUNT_PATH` | 未设 | Firebase 服务账号 JSON 路径（直连 FCM v1，RS256 OAuth2）。 |
| `FCM_ANDROID_PACKAGE` | `com.berry.bot` | FCM 消息的 `restricted_package_name`。 |
| `APNS_KEY_P8_PATH` / `APNS_KEY_ID` / `APNS_TEAM_ID` / `APNS_BUNDLE_ID` | 未设 | 直连 APNs 的 ES256 提供者密钥与主题（四项齐备才启用 `apns`）。 |
| `APNS_ENV` | `production` | APNs 环境：`production` / `sandbox`。 |
| `BERRY_FCM_API_BASE` | `https://fcm.googleapis.com` | FCM API 基址覆盖（自建网关 / 测试）。 |
| `BERRY_APNS_BASE_URL` | 按 `APNS_ENV` | APNs 基址覆盖（自建网关 / 测试）。 |
| `BERRY_SESSION_TASKS_TICK_MS` | `5000` | 会话任务调度器的间隔；`0` 关掉调度器（任务和记录仍在，只是不再发出，见 §3.3）。 |
| `BERRY_HUB_TURN_STALL_MS` | `360000` | 中枢单一沉默权威（D7）：仅统计可见进展（非 thinking-only / usage），超时发提示并走 `NoServerChan` 告警；`0` 关掉（`protocol-v1.md` §25）。 |
| `BERRY_RUNNER_SILENCE_LIMIT_SECS` | `45` | 中枢判定 runner WS 静默断开的超时秒数（范围 `15..=300`；默认 45s = 3 次心跳）。 |
| `BERRY_HUB_AUTO_TITLE_PER_TURN` | 开 | Claude 通过 `change_title` 改标题的规则：开 = 每轮结束前改写成当前任务（旧中枢当时的设置）；`0/false/off/no` = 只在目标明显变化时改一次。随 prompt 带给 runner（见 §3.9）。 |
| `RUST_LOG` | `info` | tracing `EnvFilter`。 |
| `BERRY_LOG_FORMAT` | `text` | `json` 时 Hub 日志以 NDJSON 输出（带 current span 字段），供日志采集；默认纯文本。 |
| `BERRY_OTLP_LOGS_URL` | 空 | 设置 `http(s)://…/v1/logs` 后 Hub 额外把 tracing 事件以 OTLP/HTTP JSON 批量导出（有界队列 1024、2s/200 条批）；不设则只写 stdout。 |

### Berry Bot Runtime（`berry-bot runtime`）

CLI 参数（`--hub` / `--token` / `--machine-id` / `--agent` / `--cwd` / `--heartbeat-ms` / `--permissions` / `--namespace`）优先于同名环境变量。

| 变量 | 默认 | 说明 |
|---|---|---|
| `BERRY_HUB_URL` | （必填，或 `--hub`） | Berry Core WS URL，如 `ws://127.0.0.1:8787/ws/v1/runner`。 |
| `BERRY_RUNNER_TOKEN` | （必填，或 `--token`） | runner Bearer token。 |
| `BERRY_RUNTIME_STATE_DIR` | `~/.berry`（旧 `~/.berry-runner` 兼容读取） | 数据根：会话状态、auth、spool、A/B runtime 根（`<state_dir>/runtime`）。旧名 `BERRY_RUNNER_STATE_DIR` 在 2.2-W0-12 迁移窗内作别名（`berry-protocol::env_compat` 启动时双向映射）。 |
| `BERRY_RUNTIME_TOKEN` | — | 机器接入 hub 的 runtime token；旧名 `BERRY_RUNNER_TOKEN` 迁移期别名。 |
| `BERRY_MACHINE_ID` | 旧安装的机器 ID，否则主机名 | `runner.hello` 中的稳定 machine id（或 `--machine-id`）。未配置时依次取本机旧安装的 `~/.berry-bot/settings.json` → `machineId`、`runner.state.json` → `startedWithMachineId`（兼容 `~/.hapi`），都没有才用主机名；这样迁移过来的会话仍属于本机。旧 Runner 还在同一机器 ID 下运行时拒绝启动（`BERRY_RUNNER_ALLOW_LEGACY_RUNNER=1` 可越过）。 |
| `BERRY_AGENT_SPEC` | `claude` | agent spec：`claude`、`codex[:cmd]`、`pi[:cmd]`、`acp:<cmd> [args…]`、`mock:<path>` 或声明式 flavor（`dsh`/`cursor`/`opencode`/`kimi`/`hermes`/`grok`/`zcode`/`copilot`/`agy`）。一个 Runner 进程按**会话自己的 `agent`** 选适配器，向中枢上报并提供的是：这个 spec 命名的那种、各 `BERRY_AGENT_SPEC_<AGENT>`（如 `BERRY_AGENT_SPEC_DSH=dsh`）命名的、本机装了的内置 CLI（`claude`/`codex`/`pi`）；声明式 flavor 只有被 spec 点名才提供（默认命令装了不等于能跑）。没有说明 agent 的会话用这个 spec 的 agent。中枢下发的 prompt 带 `session`（agent、model、permissionMode、interactionMode、reasoningEffort），Runner 据此在回合前对齐会话配置。 |
| `BERRY_AGENT_SPEC_<AGENT>` | — | 追加某一种 agent 的启动 spec（agent 名大写，如 `BERRY_AGENT_SPEC_CODEX=codex:/opt/codex`），让一个进程同时会跑多种 agent；与 `BERRY_AGENT_SPEC` 同名时以 `BERRY_AGENT_SPEC` 为准。 |
| `BERRY_AGENT_CWD` | 进程 cwd | turn 默认工作目录。 |
| `BERRY_RUNNER_HEARTBEAT_MS` | `15000` | 心跳间隔。 |
| `BERRY_RUNNER_PERMISSIONS` | `defer` | ACP 权限模式：`auto`（自动选中 allow）/ `defer`（等客户端决定）。 |
| `BERRY_PERMISSION_RULES` | 开 | always-allow 规则 kill switch：`off`/`0`/`false`/`no` 时不读也不记规则（每次请求都问），磁盘上已有规则文件保持不动；其他值/未设照常。 |
| `BERRY_RUNNER_NAMESPACE` | hub 侧 `default` | `runner.hello` 上报的 namespace。 |
| `BERRY_RUNNER_QUESTION_TIMEOUT_MS` | `300000`（300s） | ACP 提问等待客户端回答的超时。 |
| `BERRY_CLAUDE_PATH` | `claude` | Claude CLI 二进制路径。 |
| `BERRY_CODEX_APP_SERVER_BIN` | `codex` | Codex app-server 二进制。 |
| `BERRY_PI_PATH` / `BERRY_PI_COMMAND` | `pi` | Pi 二进制（`BERRY_PI_PATH` 优先于 `BERRY_PI_COMMAND`）。 |
| `BERRY_DSH_NATIVE_QUESTIONS` | 官方形状时开 | dsh 提问桥：`1` 开、`0` 关；不说则只随官方 `dsh --profile acp`（可带 `--patch`）的启动形状启用。 |
| `BERRY_DSH_STREAM_BRIDGE` | 官方形状时开 | dsh 助手输出流桥，取舍同上。 |
| `BERRY_DSH_ACP_COMMAND` / `BERRY_DSH_ACP_ARGS_JSON` / `BERRY_DSH_ACP_CONFIG` | `dsh --profile acp` | dsh flavor 的默认启动命令（旧 TS 同名覆盖，语义照旧）：`COMMAND` 指定二进制；`ARGS_JSON` 整体替换参数（必须是字符串数组，否则启动报错）；`CONFIG` 是一份叠加配置——官方 CLI 没有同名 flag，按 `--profile acp --patch <file>` 传，自定义命令则按 `--config <file>`；只给自定义命令时不带任何参数（自定义包装脚本不该悄悄收到官方 flag）。spec 里显式写的（`dsh:<cmd>`、`dsh --extra`）优先于环境。 |

> 旧 TS 的 `BERRY_HERMES_ACP_COMMAND` / `BERRY_ZCODE_ACP_COMMAND` / `COPILOT_CLI_PATH` 当前 runner **尚未接线**，不属于现行配置。

### 12-28/29 新增关键配置（节选；完整清单以 `berry-hub/src/config.rs`、`berry-runner/src/config.rs` 与 `hub.env.example` 为准）

| 变量 | 默认 | 说明 |
|---|---|---|
| `BERRY_RUNNER_STATE_DIR` | 未设不持久化 | runner 状态目录（session 绑定/native session id 等以文件保存；设置后跨进程恢复，rewind/clear 必须清对应缓存，见 §3.17）。 |
| `BERRY_RUNNER_TURN_TIMEOUT_MS` | `14400000`（4h） | 单回合硬超时（非 0 时生效）；不要用短超时掩盖生命周期状态机缺失。 |
| `BERRY_RUNNER_TURN_STALL_MS` | `0`（关闭） | runner 本地沉默提示阈值（D7 默认 `0` 关闭，由中枢单一判定；设 `>0` 时每 5min 重复至上限）。 |
| `BERRY_RUNNER_STREAM_HOLD_MS` | `100` | 流式 delta 合并窗口（`0` 关闭，见 §3.18）。 |
| `BERRY_RUNNER_MAX_CONCURRENT_TURNS` | `8` | 单 runner 并发回合上限；随 `runner.hello.capabilities.maxConcurrentTurns` 上报，hub 以此做机器级准入（满槽时 prompt 留在 hub 持久队列、`prompt.wait_changed` 报 `machine_capacity`），runner 内仍以信号量兜底。 |
| `BERRY_RUNNER_UPGRADE_TICK_MS` | `120000` | hub 驱动 runner 升级检查周期。 |
| `BERRY_RUNNER_UPGRADE_SOAK_MS` | `1800000`（30min） | canary 机器升级后的浸泡观察时长。 |
| `BERRY_SERVERCHAN_DAILY_CAP` | `0`（不限） | 中枢 ServerChan 日上限；免费档与主机共享每日 5 条，生产应设置（安全默认 2 待 D1）。 |
| `BERRY_RETENTION_DAYS` | `0`（关闭） | 事件/消息保留天数（maintenance prune 用）；`BERRY_TELEMETRY_WEB_RETENTION_DAYS` 默认 14。 |
| `BERRY_HUB_AUTO_TITLE_PER_TURN` | 开 | Claude 会话每轮经 `change_title` 改写标题的开关（见 §3.9）。 |

### 补充登记（W6-10 `check-env-docs` 核对后补齐）

> 以下由 `rust/scripts/check-env-docs.sh` 逐名核对生产源码后补录；新增 `BERRY_*` 读取时同一提交必须在此登记，否则 `check.sh` 第 4b 步失败。

| 变量 | 默认 | 说明 |
|---|---|---|
| `BERRY_AGENT_DATA_DIR` | `~/.berry-agent` | runner 本地数据根（`agent=berry` 的会话与 agent 文件；`local.rs`）。 |
| `BERRY_WORKTREE_BASE_PATH` | 由 Runner 注入 | 工作树会话的子 Agent 环境变量：仓库根目录（`WorktreeInfo.basePath`；`worktree::apply_worktree_env`，`RC-M7`）。 |
| `BERRY_WORKTREE_BRANCH` | 由 Runner 注入 | 工作树会话的子 Agent 环境变量：工作分支名。 |
| `BERRY_WORKTREE_NAME` | 由 Runner 注入 | 工作树会话的子 Agent 环境变量：工作树名称。 |
| `BERRY_WORKTREE_PATH` | 由 Runner 注入 | 工作树会话的子 Agent 环境变量：工作树绝对路径（= 会话 `cwd`）。 |
| `BERRY_WORKTREE_CREATED_AT` | 由 Runner 注入 | 工作树会话的子 Agent 环境变量：工作树创建时间（epoch ms，十进制字符串）。 |
| `BERRY_CLAUDE_RESULT_SILENCE_MS` | `120000`（120s） | Claude `result` 之后的静默等待窗口（测试可用短值；`0`/非法回退默认）。 |
| `BERRY_CLI_TOKEN` | — | runner 任务/CLI 客户端 token：`BERRY_CLIENT_TOKEN` 未设时的回落（旧 CLI 同名）。 |
| `BERRY_DSH_KEY_FIXED` | — | dsh 改址固定路由的 API key 环境变量名（`model_launch::DSH_FIXED_KEY_ENV`，随计划下发为 `apiKeyEnv`）。 |
| `BERRY_DSH_QUESTIONS_URL` / `BERRY_DSH_QUESTIONS_TOKEN` | 每回合生成 | runner 注入 dsh 子进程的提问桥回环地址与一次性令牌（内部，勿手工设置）。 |
| `BERRY_DSH_STREAM_URL` / `BERRY_DSH_STREAM_TOKEN` | 每回合生成 | runner 注入 dsh 子进程的助手流桥回环地址与一次性令牌（内部）。 |
| `BERRY_E2E_LOG` | 未设 | `berry-e2e` 进程输出日志级别（`info` / `debug`，排查 e2e 用）。 |
| `BERRY_HUB_DELTA_TTL_HOURS` | `24` | 已结算流的旧 delta 保留小时数（`0` 关闭裁剪；每小时裁剪当前 epoch）。 |
| `BERRY_HUB_SOCKET_WRITE_WAIT_MS` | `20000` | WS 单写任务：一帧写出超过该时长即判半开连接并断开（2026-12-29 半开僵死教训）。 |
| `BERRY_IMPORTER_SETTINGS` | — | `berry-importer catalog`：旧中枢 `settings.json` 路径（`--settings` 同义）。 |
| `BERRY_LEGACY_JWT_SECRET_FILE` | 未设 | 旧 TS 中枢 HS256 JWT 密钥文件：设置后才验旧 JWT（兼容旧客户端 token）。 | 2.2-W0-02 起旧 HS256 JWT 只映射为普通 `User`（`scopes=user`、按 `ns` 限定 namespace），不再获得 Admin 权限。 |
| `BERRY_RELAY_FIRST_BYTE_TIMEOUT_MS` | `60000` | 模型中继等待上游首字节超时（5s–30min 夹取；读入类型化 `Config`）。 |
| `BERRY_RELAY_STREAM_IDLE_TIMEOUT_MS` | `300000` | 模型流开始后最长静默（1s–1h 夹取）。 |
| `BERRY_RELAY_DRAIN_MS` | `0` | Hub 停止信号后在途 LLM 流的最长 drain 窗口（0=立即以 `hub-shutdown` 结束；≤10min）。 |
| `BERRY_RELAY_TOKEN_IDLE_MS` | `43200000` | 会话 relay token 的空闲有效期（默认 12h；1min–24h 夹取）。 |
| `BERRY_RELAY_SCRUB_ERROR_BODIES` | `1` | 是否对 4xx/5xx 小 JSON/文本错误体做上游基础设施脱敏（`projects/<id>`、`aiplatform.googleapis.com`）；流式响应不动。 |
| `BERRY_RELAY_BREAKER_FAILURES` | `5` | 单源熔断：连续 provider 失败多少次后开路（`0` 关闭熔断）。 |
| `BERRY_RELAY_BREAKER_COOLDOWN_MS` | `30000` | 单源熔断开路后的冷却时间（1s–1h 夹取；之后半开探一次）。 |
| `BERRY_RELAY_MAX_INFLIGHT` | `128` | 全局在途模型中继调用上限（1..10000）；超过即 429 `relay_inflight_limit`，许可随响应体结束/断开释放。 |
| `BERRY_RELAY_MODEL_PRICES_JSON` | 未设 | 模型单价 JSON（按模型名 → `{inputUsdPerMillion, outputUsdPerMillion, cacheReadUsdPerMillion, cacheWriteUsdPerMillion}`），用于 relay 调用成本估算（微美元整数）；未设则只记 usage 不记成本。 |
| `BERRY_RUNNER_MODEL_GATEWAY_BIND` | `127.0.0.1:18790` | Agent Runtime 内置模型网关监听地址（随 `berry-runner run` 自启；`off`/`0` 关闭；非回环绑定必须配 token）。 |
| `BERRY_RUNNER_MODEL_GATEWAY_ROUTES` | `<state_dir>/model-gateway.json` 或 `~/.berry/model-gateway.json` | 内置模型网关路由文件（JSON：`routes:[{model,upstreamProtocol|upstream_protocol,baseUrl|base_url,upstreamModel?,apiKeyEnv?,apiKeyFile?}]`；上游 key 只从 env/0600 文件读）。 |
| `BERRY_RUNNER_MODEL_GATEWAY_TOKEN` | 路由文件 `token` | 内置模型网关要求的调用方令牌（缺省只允许回环；hub source key 用它）。 |
| `BERRY_RUNNER_OUTBOUND_QUEUE` | `1024` | runner→hub WS 有界出站队列容量（帧）；非法/`0` 回退默认。 |
| `BERRY_RUNNER_PERMISSION_TIMEOUT_MS` | `300000`（300s） | 权限/审批等待客户端决定的超时（独立于提问超时；`0`/非法回退默认）。 |
| `BERRY_ALERTS_DISABLED` | 未设（告警开） | 设为 `1`/`true` 时 hub 不启动告警循环（告警扫描整体关闭）。 |
| `BERRY_IMPORTER_BIN` | 自动探测 `berry-importer` | `berry-runner import` 委托的导入器二进制路径（`--importer-bin` 优先）。 |

> 注：本节为 12-29 补录的关键项；`architecture.md §4` 尚未覆盖全部 `BERRY_*`（2.0 架构计划 W6-9 要求加 `check-env-docs` 自动核对，当前以 `config.rs`/`hub.env.example` 为准）。

### Importer（`berry-importer`）

| 变量 | 说明 |
|---|---|
| `BERRY_IMPORTER_SQLITE` | `legacy` / `legacy-machines` / `legacy-tasks` 子命令：旧 Berry SQLite 路径。`legacy-tasks` 把旧的循环/队列任务连同运行记录迁入：活动任务默认迁成**暂停**（旧中枢还在跑它们，两边不能同时跑一个任务），旧 Runner 停掉后用 `--resume-active` 迁成活动的、立即到期。 |
| `BERRY_IMPORTER_MYSQL` | 各子命令：目标 MySQL DSN。 |
| （同上两项）`legacy-bots` | 把旧中枢的 bots、台账与流水、还在等的回执原样迁入（G-05）。主聊天没迁过来的 bot 标成 `failed`，还在建一半的也是。 |
| `BERRY_IMPORTER_MACHINE_ALIASES` | `legacy` / `legacy-machines`：`旧id=新id`，逗号分隔（命令行 `--machine-alias`，可重复）。同一台机器更早一次安装用过的 id：它的会话写成新的 id，旧 id 不再登记成一台永远离线的机器（本机就是 `3d1c0075…=9713add0…`）。 |
| `BERRY_IMPORTER_EXISTING_ONLY` | `legacy`（命令行 `--existing-only`）：只更新这里已经有的会话和消息——这里删掉的消息不带回，这里也没有的会话不新建。旧中枢不再是记录方之后的再导入用它；旧侧新建的会话要带过来时不能用它。导入时消息行的 `invoked_at` / `delivery_state` 原样带过来（第一版导入器丢了这两列，历史消息全成了"等 agent 接收"）。这里删掉的**会话**不看这个开关：见下一行。 |
| （仅命令行）`--bring-deleted` | `legacy`：把这里删掉的会话带回来。中枢删会话（`DELETE /sessions/{id}`、归档清理）时在 `deleted_sessions`（迁移 `0014`）留一行墓碑，导入器任何模式下都跳过这些会话（报告 `sessions_tombstoned`）——人在新这边删掉的旧会话，旧库再导一遍也不会复活，最终导入用普通模式也不用担心。带回来之后墓碑抹掉，之后的导入照常更新它。 |
| `BERRY_IMPORTER_DRY_RUN` | 真值（`1`/`true` 等）等价 `--dry-run`。 |
| `BERRY_IMPORTER_CLAUDE_ROOT` | `claude`：扫描根（如 `~/.claude/projects`）。 |
| `BERRY_IMPORTER_CODEX_ROOT` | `codex`：扫描根（如 `~/.codex/sessions`）。 |
| `BERRY_IMPORTER_OPENCODE_ROOT` | `opencode`：数据根（缺省 `$OPENCODE_HOME` → `$XDG_DATA_HOME/opencode` → `~/.local/share/opencode`）。 |
| `BERRY_IMPORTER_PI_ROOT` | `pi`：会话根（缺省 `$PI_CODING_AGENT_SESSION_DIR` → `$PI_CODING_AGENT_DIR/sessions` → `~/.pi/agent/sessions`）。 |
| `BERRY_IMPORTER_CURSOR_ROOT` | `cursor`：Cursor 数据根 / `User` 目录 / `store.db` / `state.vscdb`。 |

### 2.2-W0-12 迁移别名与 macOS 稳定签名

| 变量 | 说明 |
|---|---|
| `BERRY_RUNNER_AB` | 旧名别名（映射到 `BERRY_RUNTIME_AB`）：显式开启 A/B 槽位模式。 |
| `BERRY_RUNNER_GENERATION` | 旧名别名（`BERRY_RUNTIME_GENERATION`）：本代际 generation。 |
| `BERRY_RUNNER_MODEL_GATEWAY_PORT_FILE` | 旧名别名（`BERRY_RUNTIME_MODEL_GATEWAY_PORT_FILE`）：动态网关端口文件。 |
| `BERRY_RUNNER_ROLE` | 旧名别名（`BERRY_RUNTIME_ROLE`）：`active` / `candidate` / `draining`。 |
| `BERRY_RUNNER_RUN_DIR` | 旧名别名（`BERRY_RUNTIME_RUN_DIR`）：本代际运行目录 `run/gen-N`。 |
| `BERRY_RUNNER_SLOT` | 旧名别名（`BERRY_RUNTIME_SLOT`）：当前槽位 `a` / `b`。 |
| `BERRY_RUNNER_SPOOL_DIR` | 旧名别名（`BERRY_RUNTIME_SPOOL_DIR`）：离线 spool 目录。 |
| `BERRY_RUNNER_SPOOL_MAX_BYTES` | 旧名别名（`BERRY_RUNTIME_SPOOL_MAX_BYTES`）：spool 字节上限。 |
| `BERRY_RUNNER_SPOOL_MAX_EVENTS` | 旧名别名（`BERRY_RUNTIME_SPOOL_MAX_EVENTS`）：spool 事件上限。 |
| `BERRY_RUNNER_STATE_TTL_MS` | 旧名别名（`BERRY_RUNTIME_STATE_TTL_MS`）：会话状态过期时间。 |
| `BERRY_RUNNER_TERMINAL_SHELL` | 旧名别名（`BERRY_RUNTIME_TERMINAL_SHELL`）：终端固定 shell。 |
| `BERRY_RUNNER_REAP_ORPHAN_CHILDREN` | 旧名别名（`BERRY_RUNTIME_REAP_ORPHAN_CHILDREN`）：启动清理孤儿 agent 子进程。 |
| `BERRY_MACOS_SIGN_IDENTIFIER` | `berry-bot` | macOS 固定签名 identifier；`ota_verify`/`upgrade.rs` 核对 requirement 必须含该 identifier 与 certificate leaf，拒绝 ad-hoc cdhash。 |
| `BERRY_ALLOW_ADHOC_CODE_SIGNATURE` | 未设 | 仅本地开发逃生门：`1`/`true` 时允许 ad-hoc cdhash 签名通过 `ota_verify`（生产/发布禁用）。 |
| `BERRY_WINDOWS_AUTHENTICODE` | `warn` | Windows PE 升级包的 Authenticode 验签策略（`2.2-W2-06`）：`off` 跳过、`warn` 校验失败只记日志仍安装（默认）、`require` 未签名/无效一律拒装；Ed25519 `X-Berry-Ota-Manifest` 校验始终独立生效。 |
| `BERRY_BOT_UNIFIED` | 未设（统一入口启动时置 `1`） | 内部标记：由 `berry-bot` 入口设置，`tool_transport` 据此在每回合 PATH 中放置指向当前可执行文件的 `berry` 符号链接（单二进制 argv0 路由到 CLI）。 |

### 测试与检查

| 变量 | 说明 |
|---|---|
| `BERRY_TEST_MYSQL_URL` | MySQL 集成测试 DSN（如 `mysql://root:root@127.0.0.1:33307/berry_test`）；未设时 MySQL 测试自动 skip。 |
| `BERRY_CHECK_STRICT_CLIPPY` | 仅 `rust/scripts/check.sh` 使用：`1` 时 clippy 追加 `-- -D warnings`。 |

## 5. 测试与门禁

统一入口：

```bash
bash rust/scripts/check.sh          # 全量门禁
bash rust/scripts/check.sh --quick  # 只跑 fmt + schema + clippy
bash rust/scripts/check.sh --help
```

`rust/scripts/check.sh` 步骤（脚本在任意 cwd 可运行，内部 `cd rust/`）：

1. **格式**：`cargo fmt --all -- --check`（失败提示运行 `cargo fmt --all`）。
2. **Schema 新鲜度**：`cargo run -q -p berry-protocol --bin berry-schema` 输出到 mktemp 文件，与 `schema/berry-protocol.schema.json` `diff -u`；失败提示重生成命令 `cargo run -q -p berry-protocol --bin berry-schema > schema/berry-protocol.schema.json`。
3. **Clippy**：`cargo clippy --workspace --all-targets`（默认**不加** `-D warnings`，exit 0 即通过；设 `BERRY_CHECK_STRICT_CLIPPY=1` 才追加 `-- -D warnings`）。
4. **测试**：`cargo test --workspace`。`BERRY_TEST_MYSQL_URL` 未设时，脚本自动探测本地默认测试 MySQL（`127.0.0.1:33307` → `33306`，`root:root` / `berry_test`）并在可用时临时设置；最终仍未设则照常跑（MySQL 测试自动 skip，脚本打印说明）。`--quick` 跳过本步。

手动分 crate 测试示例见 [`../README.md`](../README.md)。

## 6. 文档索引

| 文档 | 内容 |
|---|---|
| [`README.md`](README.md) | **Rust 文档导航与写作规范**：文档地图、单一真源、规范 vs 快照、状态词表、提交前检查。 |
| [`../README.md`](../README.md) | Rust workspace 首页：命名、crate 状态、构建与测试、环境变量摘要。 |
| [`quickstart.md`](quickstart.md) | 本地开发、构建、运行与测试快速上手。 |
| [`protocol-v1.md`](protocol-v1.md) | Berry Protocol v1：传输、握手、`BerryEvent`、游标与恢复、WS 方法、REST 端点、鉴权与 namespace、终端。 |
| [`adr/0001-drop-legacy.md`](adr/0001-drop-legacy.md) | ADR 0001 — 趁 Rust 重写彻底丢掉历史遗留（SQLite / 三家族消息 / 旧 env / 旧文档归档等）。 |
| [`adr/0002-client-core-ffi.md`](adr/0002-client-core-ffi.md) | ADR 0002 — 客户端 Berry Core 的 FFI 形态（UniFFI + wasm-bindgen）。 |
| `../schema/berry-protocol.schema.json` | 协议类型机器可读 JSON Schema（生成物，不手改）。 |
| [`../../docs/ARCHITECTURE_CONSTITUTION.md`](../../docs/ARCHITECTURE_CONSTITUTION.md) | 架构宪法（长期不变量 / 十条铁律，保留原地）。 |
| [`../../docs/VERSIONING.md`](../../docs/VERSIONING.md) | 统一应用版本号与独立 API 版本契约（旧栈文档，版本/API 部分仍参考）。 |
| [`plans/berry-2.0-architecture-plan.md`](plans/berry-2.0-architecture-plan.md) | **Berry 2.0 架构计划 · 缺口/修复清单**（修复/兼容/安全/运维/验证 W0–W7，含 owner 决策 D1–D13）。 |
| [`plans/berry-2.0-rust-redesign.md`](plans/berry-2.0-rust-redesign.md) | **Berry 2.0 架构计划 · Rust 内核重做方案**（统一事件/reducer/链路/Berry MCP/Agent 基座/插件/wasm Client，Wave 0–6）。 |
| `~/code/test/文档/技术调研/Berry-近两日提交复盘与避坑-2026-12-29.md` | **近两日提交复盘 + 避坑清单**（迁移撞号、共享工作树、Claude 生命周期、K2 wasm、工具时间线、告警盲区等）。 |
| `~/code/test/文档/技术调研/Berry-对话不稳全面复盘-2026-12-29.md` | 线上「对话不稳」五类症状的结构性根因与证据（R1–R7、S1–S5）。 |
| `~/code/test/文档/运维状态/Berry-Rust切流记录-2026-12-27.md` | 切流/部署/线上事件流水账（含 §60–§76）。 |
| `~/code/test/文档/运维状态/未完成事项聚合输入-2026-12-28.md` | 未完成/待拍板事项聚合（注意需与最新代码对账）。 |
| `~/code/test/文档/技术调研/Berry-Rust全面复盘与旧Web改造计划-2026-12-26.md` | 历史 v0.4 纠偏计划（旧 `web/` 壳 + Rust Core wasm；已被 Berry 2.0 架构计划取代为执行主线）。 |
| [`../../docs/archive/README.md`](../../docs/archive/README.md) | 旧 TS 时代文档归档说明。 |
