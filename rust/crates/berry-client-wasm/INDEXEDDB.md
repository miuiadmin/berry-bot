# Web 端 IndexedDB 持久化后端设计（提案，M3 后续）

> 状态：**设计稿，未实现**。本轮（M3 B9d）只落了 core 的存储 trait 扩展
> （`ClientStorage::load_outbox` / `save_outbox` 默认实现）与 native 侧
> `SqliteStorage` 的 `outbox` 表；`berry-client-wasm` 的导出 API 与 `pkg/`
> 产物未变，Web 端的 IndexedDB 适配留给 JS host / 后续阶段。

## 目标

让 Web 端与 native 端共用同一套 `berry-client-kernel` 持久化语义：

| 逻辑存储 | 键 | 值 | 说明 |
|---|---|---|---|
| `kv_state` | 固定 `"state"` | `ClientState` JSON | 全量状态快照（`load_state` / `save_state`） |
| `sessions` | `sessionId` | `SessionState` JSON | 单会话行级读写（`load_session` / `save_session` / `delete_session`） |
| `meta` | key | string | 绑定层簿记（schema 版本、设备信息等） |
| `outbox` | `clientMessageId` | `OutboxEntry` JSON | 失败待重发 prompt（`load_outbox` / `save_outbox`） |

字段与 SQLite 后端（`crates/berry-client-native/src/sqlite_storage.rs`）一一对应，JSON
即 `serde_json` 线格式（`camelCase`）。`outbox` 另建 `created_at` 索引，读取按
`createdAt` 升序（与 SQLite `ORDER BY created_at, client_message_id` 对齐）。

## 为什么不能直接实现 `ClientStorage`

`ClientStorage` 是 **同步** trait（native 侧调用点是 `BerryClient::build`、
`enqueue_outbox` 等同步路径）；IndexedDB 全部 API 异步。采用「**内存镜像 +
写穿队列**」：

1. 启动：JS host 打开 IndexedDB（`onupgradeneeded` 幂等建上述 object store），
   把 `kv_state`、`sessions`、`outbox` 读入内存镜像（一个 wasm 侧的
   `MemoryStorage` 等价物）。镜像填好后核心才进入可交互状态。
2. 运行时：core 的同步 `save_*` 先更新镜像（立即可见、不阻塞 UI），同时把
   「要落盘的快照」推入异步写穿队列。
3. 写穿：队列按顺序在**单个 `readwrite` 事务**里执行：
   - `save_session` → `sessions.put(session, sessionId)`
   - `delete_session` → `sessions.delete(sessionId)`
   - `save_outbox` → 同事务 `outbox.clear()` 后逐条 `put(entry)`（整表快照语义，
     与 SQLite 事务内清空重写一致）
   - `save_state` → `kv_state.put(state, "state")`
4. 失败处理：写穿失败只 `console.warn`（镜像不回滚），下次保存整表快照会覆盖
   恢复一致——与 native 侧「持久化失败只 log，不影响内存操作」一致。
5. 页面生命周期：`visibilitychange === "hidden"` / `pagehide` 时 `await` 队列排空
   （best-effort；不依赖 `beforeunload` 里异步事务完成）。

## 与 wasm 绑定的接线方式

两种可行接线，建议先做 A：

- **A. JS host 薄适配（不改 wasm API）**：Web 端已经由 JS host 拥有连接和
  `fetch`；host 在创建 `BerryCoreWasm` 后，用 JS 读 IndexedDB 恢复状态并喂
  `applySnapshotJson` / 状态迁移，outbox 由 host 自己的 IndexedDB 事务维护
  （同样按上表 schema）。`pkg/` 无需重建。
- **B. wasm 侧 `IndexedDbStorage` shim**：在 `berry-client-wasm` 的 `wasm32`
  gating 模块里用 `web-sys`/`js-sys` 写一个 `ClientStorage` 实现，启动时
  `wasm_bindgen_futures::Jsfuture` 读完镜像再构造同步 `ClientStorage` 视图；
  需要新增 crate 依赖并重建 `pkg/`，收益是 Rust 侧单测可复用的语义更多。

## 版本与兼容

- DB 名建议 `berry-client`，`version = 1`；`onupgradeneeded` 里按
  `db.objectStoreNames.contains(...)` 幂等建 store 与索引。
- 未来加列/改结构：`meta["schemaVersion"]` 记录版本，迁移在
  `onupgradeneeded` 中按版本号顺序执行（不要依赖 `version` 与 native
  schema 同号，二者独立演进）。
- 旧的未知字段：反序列化 `ClientState` / `SessionState` / `OutboxEntry` 均
  `#[serde(default)]`，缺失字段取默认值，向后兼容。
- 存储配额：会话 JSON 可能很大但数量有限；outbox 仅在失败时增长。可在 host
  首次启动时 `navigator.storage.persist()` 申请持久化，并在 `QuotaExceededError`
  时按最旧 session 淘汰（仅影响缓存，游标会由 hub 重放追平）。
- 安全：**token 不进 IndexedDB**（ADR 0002 §4：由壳从 Keychain/Keystore 读取后
  经 `BerryClientConfig` 注入）；IndexedDB 只存会话/状态机投影与 outbox 文本。

## 测试计划（实现时）

- JS 侧用 `fake-indexeddb` 跑：outbox 整表快照写入/恢复/清空、按 `created_at`
  排序、含中文与长文本 round-trip、写穿失败不回滚镜像。
- 重开 DB 后新建 `BerryCoreWasm` 能恢复 `ClientSnapshot` 与 outbox 列表。
- Rust 侧继续用 `MemoryStorage`（已实现 outbox 字段）跑不依赖浏览器的单测。
