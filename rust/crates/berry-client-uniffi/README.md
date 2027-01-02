# berry-client-uniffi

> 术语：本文 `hub` / `runner` 指 Berry Core / Berry Agent；本 crate 是 Berry Core client core（`berry-client-kernel`）的 Kotlin / Swift 绑定。术语与总览见 [`../../docs/architecture.md`](../../docs/architecture.md)。

UniFFI 0.33 绑定（proc-macro 模式）：把 `berry-client-kernel::BerryClient` 暴露给
Kotlin（Android）与 Swift（iOS）。

- `#[derive(uniffi::Object)] BerryClientFfi`：不透明客户端句柄
- `#[derive(uniffi::Record)] BerryClientConfigFfi { http_url, ws_url, client_token, client_version }`
- `#[derive(uniffi::Error)] ClientFfiError { Client { message } }`
- `#[uniffi::export(callback_interface)] ClientListener { fn on_notification(kind, payload_json) }`
- `uniffi-bindgen` bin：`uniffi::uniffi_bindgen_main()`，从 cdylib 元数据直接生成多语言绑定

## 导出 API

| 方法 | 模式 | 说明 |
|---|---|---|
| `BerryClientFfi(config)` | 构造 | 创建句柄（无持久化、无连接） |
| `connectWs()` | async | 连 WebSocket + `client.hello` + 启动读循环（`hub.event` 自动进状态机） |
| `connectWsWithReconnect()` | async | 同上，但后台自动重连（指数退避 + 重新 hello + 按本地游标自动重订阅）；连接建立后周期发 `client.ping` 心跳（默认 15s），`2×间隔` 内无任何入站帧视为死连接并主动断开重连 |
| `disconnectWs()` | async | 断开 WS 并停读循环/重连 |
| `shutdown()` | async | 停全部后台任务：WS（含重连）+ 所有 SSE 任务 |
| `connectSse(sessionId, afterEpoch?, afterSeq?)` | async | 打开 SSE 降级流并在后台消费进状态机（事件→`StateChanges`，`snapshot-required`→`needsResync`）；流结束不自动重连 |
| `connectSseWithReconnect(sessionId, afterEpoch?, afterSeq?)` | async | 同上，但流意外结束时按指数退避自动重连，并从「最后已应用 cursor」续读（`after=`+`Last-Event-ID`）；`snapshot-required` → `needsResync` 并停止重连（`syncFromSnapshot` 后可再次调用重开）；初始连接同步打开，失败直接返回错误 |
| `disconnectSse(sessionId)` | async | 停掉该会话的后台 SSE 任务 |
| `listSessionsJson(limit?)` | async | `GET /api/v1/sessions` → `SessionListResponse` JSON |
| `listMachinesJson()` | async | `GET /api/v1/machines` → `MachineListResponse` JSON（`{machines: [{id, namespace, name, runnerVersion, capabilities, onlineState, lastSeenAt, createdAt, updatedAt, health, runnerBuild, metadata, draining, drainingUntil, slot, generation, role}]}`，camelCase；`health` 缺项为 `null` 不伪造 0，按 Bearer 身份过滤 namespace）；401 `unauthorized` 等映射为客户端错误 |
| `createSessionJson(machineId, agent, cwd?, tag?, model?)` | async | `POST /api/v1/sessions` body `{machineId, agent, cwd?, tag?, model?}`（空白可选字段省略为 `null`）→ 新建的 `SessionDto` JSON；400 `invalid_request` / 401 `unauthorized` / 403 `namespace_forbidden` / `machine_namespace_mismatch` / 409 `runner_unavailable` 映射为客户端错误（文案含 hub `code`）；不改本地状态（随后 `listSessionsJson` + `syncFromSnapshot` + `openSession` 打开） |
| `openSession(sessionId, afterEpoch?, afterSeq?)` | async | 发 `client.subscribe`；`afterEpoch`/`afterSeq` 必须同时给或同时不给；返回 `{"requestId": "..."}` JSON |
| `replaySessionJson(sessionId, afterEpoch?, afterSeq?, maxPages?)` | async | REST 追平 `GET .../events` → `ReplayReport` JSON（`applied/pages/cursor/snapshotRequired`） |
| `sendPrompt(sessionId, prompt, clientMessageId?)` | async | `POST .../prompt` → `PromptAck` JSON（`state` = `dispatched` 或 `queued`）；失败时 prompt 留在内存 outbox（同 `clientMessageId`）。`queued` 时 hub 还会发 `prompt.queued`（同 `clientMessageId`+text），乐观用户消息按 `clientMessageId` 去重不重复 |
| `searchJson(q, limit?, sessionId?)` | async | `GET /api/v1/search` → `SearchResponse` JSON（`{sessions, messages}`）；带 `sessionId` 只搜该会话消息 |
| `listModelsJson(agent?)` | async | `GET /api/v1/models` → `ModelCatalogResponse` JSON（`{models, source, updatedAt?}`） |
| `getQueueJson(sessionId)` | async | `GET .../queue` → `SessionQueueResponse` JSON（`{items: [QueuedPromptDto]}`） |
| `cancelQueued(sessionId, clientMessageId)` | async | `POST .../queue/{clientMessageId}/cancel` → `QueuedPromptActionResponse` JSON（`state: "cancelled"`）；409 `not_queued` / 404 `queued_prompt_not_found` 映射为客户端错误 |
| `steerQueued(sessionId, clientMessageId)` | async | `POST .../queue/{clientMessageId}/steer` → `QueuedPromptActionResponse` JSON（`state: "steered"`）；409 `runner_unavailable` 映射为客户端错误 |
| `registerDevice(platform, pushToken, deviceId?)` | async | `POST /api/v1/devices` 解包 `{device}` → `DeviceDto` JSON；400 `invalid_device` 映射为客户端错误 |
| `listDevicesJson()` | async | `GET /api/v1/devices` → `DeviceListResponse` JSON（`{devices: [DeviceDto]}`） |
| `deleteDevice(id)` | async | `DELETE /api/v1/devices/{id}`（204）；404 `device_not_found` 映射为客户端错误 |
| `syncFromSnapshot(sessionId)` | async | 拉 `GET .../snapshot` → 清空该会话派生态 → 逐个应用 `recentEvents` → 应用快照 `state` 投影（B6h，存在时；时间线 `messages`/`streams` 保留）→ 把 cursor/epoch/lastSeq 设到 snapshot `cursor` 并清 `needsResync`；返回应用事件数（`UInt`/`UInt32`） |
| `applySnapshotStateJson(sessionId, stateJson)` | 同步 | 把 hub `snapshot.state` 投影 JSON（store `SessionStateProjection` camelCase 形状）overlay 到本地会话（未知会话会创建）：替换派生字段（mode/goal/goalCommands/plan/workflows/background/subagents/pendingPermissions/questions/usage/usageRoundSummaries/rateLimit/activeTurn/turns/errors/notices/compactions/prompts/waiting/tools/images/diffs），保留时间线 `messages`/`streams` 与 cursor/epoch；返回 `StateChange[]` JSON（首个为 `snapshot_applied`）；非法 JSON 在修改状态前报错 |
| `setSessionMode(sessionId, permissionMode?, interactionMode?, commandId?)` | async | `POST .../mode` → `SetSessionModeResponse` JSON（`{session, mode, dispatched, commandId}`）；至少给一个模式轴；400 `invalid_permission_mode`/`invalid_interaction_mode`、401、404、409 `machine_capability_mismatch` 均映射为客户端错误（文案含 hub `code`） |
| `goalCommand(sessionId, command, objective?, tokenBudget?, commandId?)` | async | `POST .../goal` → `GoalCommandResponse` JSON（`{commandId, command, state, goal?, eventIds}`）；`command` = `set`/`show`/`clear`/`pause`/`resume`（`show` 返回 `state:"locally_executed"`）；409 `runner_unavailable`/`turn_active`/`goal_conflict`/`goal_not_found` 与 400 映射为客户端错误 |
| `respondPlan(sessionId, planId, decision, feedback?, commandId?)` | async | `POST .../plan/approve` → 202 `PlanResponseResponse` JSON（`{commandId, planId, decision, state, plan?, eventIds}`）；`decision` = `approve`/`reject`；409 `plan_not_proposed`/`stale_plan`/`plan_resolved`/`runner_unavailable` 与 400 映射为客户端错误；状态更新由 `plan.updated` 事件驱动 |
| `respondPermission(sessionId, requestId, optionId?, payloadJson?)` | async | `POST .../permissions/{requestId}` → `CommandResponse` JSON；`payloadJson` 是可选 `payload` 字段的 JSON |
| `respondQuestion(sessionId, requestId, answersJson?, commandId?)` | async | `POST .../questions/{requestId}` → `CommandResponse` JSON；`answersJson` 是可选 `answers` 字段的 JSON（`None`/空串 = 拒绝应答/decline），非法 JSON 在网络调用前报错 |
| `forkSession(sessionId, uptoSeq?, tag?, newId?)` | async | `POST .../fork` 解包 `{session}` → 新 fork 的 `SessionDto` JSON（`uptoSeq` 省略 = 整会话）；400 `invalid_request` / 404 `session_not_found` / 409 `conflict` 映射为客户端错误；不改本地状态 |
| `rewindSession(sessionId, toSeq)` | async | `POST .../rewind` 解包 `{session}` → 改写 epoch 后的 `SessionDto` JSON（`lastSeq = 0`）；409 `turn_active` 等映射为客户端错误（错误文案含 hub `code`）；不改本地状态，在线订阅者会收到 `hub.snapshot-required`（`epoch_changed`）→ `needsResync`，调用方随后 `syncFromSnapshot` 重新同步 |
| `cancel(sessionId, reason?)` | async | `POST .../cancel` |
| `outboxJson()` | 同步 | 内存 outbox（失败待重发 prompt）→ `OutboxEntry[]` JSON |
| `retryPrompt(clientMessageId)` | async | 重发一条 outbox 条目（同 `clientMessageId`，hub 幂等）→ `PromptAck` JSON |
| `retryOutboxJson()` | async | 重试全部 outbox 条目 → `OutboxRetryReport` JSON |
| `applyEventJson(eventJson)` | 同步 | 反序列化 `BerryEvent` 并应用 → `StateChange[]` JSON |
| `snapshotJson()` | 同步 | 全量 `ClientSnapshot` JSON（`{connection, sessions}`） |
| `sessionViewJson(sessionId)` | 同步 | 单会话 `SessionView` JSON，未知返回 `null`/`None` |
| `setListener(listener)` / `clearListener()` | 同步 | 注册/清除通知回调 |

同步方法只碰内存状态机（`tokio::sync` 锁），不依赖网络/运行时，可在任意线程调用。
async 方法用 `#[uniffi::export(async_runtime = "tokio")]`，由 UniFFI 生成 suspend/async 函数；
内部 `tokio::spawn` 的 WS 读循环运行在 uniffi `async_compat` 的 tokio 兼容运行时上。

### 通知 `(kind, payloadJson)`

- `state_changes` — `StateChange[]` JSON
- `hub_frame` — 原始 hub 帧 `HubFrame` JSON
- `connected` — `{"hubVersion","protocolVersion","apiVersion"}`
- `disconnected` — `{"message"}`
- `error` — `{"message"}`

回调可能从 tokio worker 线程触发；Android/iOS 壳自行切回主线程。回调里避免同步重入
`BerryClientFfi` 的阻塞调用（回调发生在状态更新之后，锁已释放，但需注意线程）。

## 构建与生成绑定

```sh
cd rust
cargo build -p berry-client-uniffi
cargo run -p berry-client-uniffi --bin uniffi-bindgen -- generate \
  --library /Users/murongcheng/.cargo-target/debug/libberry_client_uniffi.dylib \
  --language kotlin --out-dir crates/berry-client-uniffi/generated/kotlin
cargo run -p berry-client-uniffi --bin uniffi-bindgen -- generate \
  --library /Users/murongcheng/.cargo-target/debug/libberry_client_uniffi.dylib \
  --language swift --out-dir crates/berry-client-uniffi/generated/swift
```

（若 `CARGO_TARGET_DIR` 不同，把 `--library` 路径换成实际 target-dir 下的
`libberry_client_uniffi.dylib` / `.so` / `.dll`。）

本仓库已保留生成物：

- `generated/kotlin/uniffi/berry_client_uniffi/berry_client_uniffi.kt`
- `generated/swift/berry_client_uniffi.swift`
- `generated/swift/berry_client_uniffiFFI.h`
- `generated/swift/berry_client_uniffiFFI.modulemap`

`cargo build -p berry-client-uniffi` 同时产出 `cdylib` + `staticlib` + `rlib`。

## 各平台后续目标（M3/M4）

本机只做 host（macOS aarch64）构建与绑定生成；Android/iOS 产物需对应 Rust target：

- Android：`rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android i686-linux-android`，
  NDK 配置 `CARGO_TARGET_<TRIPLE>_LINKER=<ndk>/toolchains/llvm/prebuilt/<host>/bin/<triple><api>-clang`，
  `cargo build -p berry-client-uniffi --release --target <triple>` 产出 `libberry_client_uniffi.so`，
  配合 `generated/kotlin/` 使用（JNA 加载）。
- iOS：`rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios`，
  `cargo build -p berry-client-uniffi --release --target <triple>` 产出 `libberry_client_uniffi.a`
  （staticlib），用 `generated/swift/berry_client_uniffi.swift` + `FFI.h` +
  `FFI.modulemap`（作为 module map）通过 xcodebuild/xcframework 打包。
- 生成时 Kotlin 默认尝试 `ktlint` 格式化（未安装时仅告警，不影响产物）。

## 验证

- `cargo test -p berry-client-uniffi`：纯状态机与 FFI 参数校验单测（构造、`applyEventJson`、
  `snapshotJson`、`sessionViewJson`、listener 通知、非法 JSON 报错、cursor 参数校验、
  `respondPermission` 的非法 `payloadJson` 与无 hub transport 报错、`outboxJson`、
  B9b 新 REST 方法（`searchJson` / `listModelsJson` / `getQueueJson` / `cancelQueued` /
  `steerQueued` / `registerDevice` / `listDevicesJson` / `deleteDevice` / `syncFromSnapshot`）
  在无 hub 时暴露 transport 错误且不改状态；B9c `respondQuestion`（非法 `answersJson` / 合法与省略 JSON 下
  transport 错误）、`forkSession`、`rewindSession` 同样在无 hub 时暴露 transport 错误且不改状态；
  B9d `connectSseWithReconnect` 校验 cursor 参数成对并在无 hub 时暴露 transport 错误；
  B6f `applySnapshotStateJson`（非法 JSON 报错且不改状态、合法投影写入 view）、`setSessionMode` /
  `goalCommand` / `respondPlan` 在无 hub 时暴露 transport 错误且不改状态）。
- **B6f 已重新生成** `generated/kotlin/uniffi/berry_client_uniffi/berry_client_uniffi.kt`、
  `generated/swift/berry_client_uniffi.swift`（新增 `applySnapshotStateJson` / `setSessionMode` /
  `goalCommand` / `respondPlan`）；iOS 侧由 `ios/Packages/BerryKit/Sources/BerryCore/Generated/` 保存同步副本（`bash ios/scripts/sync-uniffi-bindings.sh --check` 校验）；`android-next` 内保留的旧副本需由壳侧同步。
- **B10c 已重新生成** 同一对 Kotlin/Swift 生成物（新增 `listMachinesJson` / `createSessionJson`），
  并已同步到 `android-next/app/src/main/java/uniffi/berry_client_uniffi/berry_client_uniffi.kt`
  （套用 Kotlin 2.x `ClientFfiException.Client` 修补）与 `ios/Packages/BerryKit/Sources/BerryCore/Generated/`（`ios-next` 已按 2.2-W3-04 删除；Darwin 版 modulemap 在
  `ios/Packages/BerryKit/Sources/berry_client_uniffiFFI/include/`）。
  `berry-client-kernel` 新增 `MachineDto` / `MachineListResponse`、`RestClient::list_machines`、
  `RestClient::create_session_for_machine`（`POST /api/v1/sessions`，复用 protocol 的
  `CreateSessionRequest`），`BerryClient` 同名包装；`transport_fake.rs` 的
  `rest_client_machines_and_create_session_round_trip` 断言路径/query/body/解析与 403/400/409 错误透传，
  uniffi `b10c_list_machines_and_create_session_surface_transport_errors_without_hub` 断言无 hub 时
  transport 错误且不改状态。wasm（`berry-client-wasm`）不导出这两个方法：wasm 层 transport-free，
  网络由 JS host 直接 `fetch` `/api/v1/machines` 与 `POST /api/v1/sessions`（未改 wasm/pkg）。
- 本机**无 kotlinc**，Kotlin 生成物未做编译校验（Android 侧由 Gradle `:app:compileDebugKotlin` 验证）。
- Swift：`swiftc -typecheck` 校验 `berry_client_uniffi.swift` 通过
  （需把 `berry_client_uniffiFFI.modulemap` 以 `module.modulemap` 放进 `-I` 目录）。

## Berry 2.2 `2.2-W2-05` 对齐（2027-01-01）

- **持久化**：`BerryClientFfi.open(config, dbPath)` 用内置 SQLite（`SqliteStorage`）建句柄——整份状态、会话行与
  outbox（含附件）随进程重启恢复；`loadPersistedState()` / `savePersistedState()` 对应
  `load_persisted_state` / `save_persisted_state`。`open` 创建时已从 SQLite 恢复 outbox。
  单测含**真杀进程**恢复：子进程写入状态/outbox/附件后被 SIGKILL（不关连接、不 checkpoint），
  新进程重新 `open` 同一 SQLite 文件恢复整份状态、会话行、outbox 与附件。
- **Outbox 附件与删清**：`OutboxEntry.attachments`（`AttachmentRef[]`，camelCase）随失败 prompt 入 outbox 并在
  `retryPrompt` 时重发；新增 `removeOutboxEntry(clientMessageId) -> Boolean`、`clearOutbox() -> UInt`。
- **补齐核心方法**：`healthJson`、`getSessionJson`、`patchSessionJson`、`createSessionRequestJson`、
  `listEventsJson`、`sendPromptWith`（`commandId` + `attachmentsJson`）、`searchSessionMessagesJson`、
  `usageSummaryJson`、`listSessionsFilteredJson`、`syncFromSnapshotLightJson`、
  `syncFromSnapshotWithLimitJson`、`fetchSnapshotJson`、`connectWsPersistent`、`wsSubscribe`、
  `wsUnsubscribe`、`wsPing`、`wsSendNotification`、`subscribeNamespace`、`unsubscribeNamespace`、
  `setVisibility`、`handleSnapshotRequiredJson`、`applySnapshotJson`。
- **同步状态机（零 `block_on`/`thread::park`）**：`berry-client-kernel` 的 `ClientState` 锁改为
  `std::sync::RwLock`（临界区短且不含 `.await`）；新增同步方法 `snapshot_sync` / `session_view_sync` /
  `apply_event_sync` / `handle_snapshot_required_sync` / `apply_snapshot_sync` / `apply_snapshot_state_sync`，
  原 async API 全部保留并委托给同步实现（async 调用方兼容）。UniFFI 同步方法
  （`applyEventJson` / `snapshotJson` / `sessionViewJson` / `applySnapshotStateJson` /
  `handleSnapshotRequiredJson` / `applySnapshotJson`）直接调用上述同步方法，不 park tokio worker；
  可在 tokio runtime 内、多线程以及 listener 回调重入时安全调用（单测覆盖）。
- **22 个 domain 辅助 + 版本**：`sortSessionsJson`、`sessionAttentionJson`、`sessionJobStateJson`、
  `attachedJobClaimJson`、`sessionInProgressJson`、`deduplicateSessionsJson`、`prepareSidebarSessionsJson`、
  `filterSessionsStatusJson`、`filterWorkingSessionsJson`、`sessionDedupKeyJson`、`sessionShouldShowJson`、
  `sessionIsStubJson`、`sessionSearchIndexJson`、`sessionSearchMatchesJson`、`groupSessionsJson`、
  `groupSessionMachinesJson`、`bucketRunningSessionsJson`、`mergeReadStateJson`、`readStateEffectiveJson`、
  `rebaseQueuedReadIntentJson`、`readIntentAfterConflictJson`、`ackReadStateJson`，以及
  `protocolVersion()` / `apiVersion()` / `coreVersion()`。实现与 `berry-client-wasm` 共用
  `berry-client-kernel::{semantics, read_state}`（单一真源）。
- **PTY**：`TerminalClientFfi(TerminalConfigFfi{httpUrl, wsUrl, clientToken, sessionId})`——`connect(cols, rows)`
  （每次连接/重连 mint 30s stream-ticket，`terminal.open{reattach:true}` 断线重连回原 PTY）、`write(data)`、
  `resize(cols, rows)`、`closeTerminal()`（注意 UniFFI 对象自带 `AutoCloseable.close()` 只释放句柄）、
  `terminalId()`、`isConnected()`、`setListener(TerminalListener)` / `clearListener()`。事件 kind：
  `opening` / `ready` / `output`（已做跨帧 UTF-8 流式解码）/ `exit` / `error` / `disconnected`。
- **生成与校验**：`bash rust/scripts/uniffi-bindings.sh`（重新生成 + Kotlin 2.x 补丁 + kotlinc/swiftc 编译校验），
  `--check` 检查 `generated/` 是否与 bindgen 输出一致（CI `rust-check.yml` 已接入，STRICT=1）。
- **iOS XCFramework**：`bash rust/scripts/build-uniffi-xcframework.sh` 在 macOS + 完整 Xcode 上构建
  `BerryClientUniffi.xcframework`（`ios-arm64` 设备 + `ios-arm64_x86_64-simulator` 模拟器，`libtool` 合并
  双模拟器架构）；脚本强校验 host/工具、`aarch64-apple-ios` / `aarch64-apple-ios-sim` / `x86_64-apple-ios`
  三个 rustup target、各 `libberry_client_uniffi.a` 存在非空与 `lipo -archs` 架构、生成头与 Darwin
  modulemap、xcframework slice 的库/头/导出 UniFFI 符号（失败不留半成品）。CI `rust-check.yml`
  新增 `uniffi-xcframework` job（`runs-on: macos-14`）构建并上传产物。
