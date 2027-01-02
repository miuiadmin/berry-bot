# berry-client-wasm

> 术语：本文 `hub` / `runner` 指 Berry Core / Berry Agent；本 crate 是 Berry Core client core（`berry-client-kernel`）的 Web 绑定。术语与总览见 [`../../docs/architecture.md`](../../docs/architecture.md)。

Web (wasm-bindgen) 绑定：把 `berry-client-kernel` 的完整客户端（**`BerryClientWasm`**，含 REST/WebSocket 传输、重连心跳、订阅与游标、快照自愈、outbox 持久化）以及共享纯语义（`semantics`、`read_state`）以单一入口暴露给浏览器 JS/TS。

## 职责边界（Wave 5 单一入口）

- **唯一浏览器入口为 `BerryClientWasm`**（见 `src/client.rs`）：旧 `BerryCoreWasm` 双入口绑定已于 `da81944f` 移除，浏览器不再维护 JS 侧手工帧解析/状态机副本。
- `src/semantics.rs` 与 `src/read_state.rs` 向 Web 暴露列表排序、注意力、进行中判定与已读状态转移的单一真源函数。
- 原生测试目标（`#[cfg(not(target_arch = "wasm32"))]`）仍保留 `core::BerryCore`，供 `cargo test -p berry-client-wasm` 快速离线验证纯状态机与 golden trace。

## 持久化

`berry-client-kernel` 的 `ClientStorage` trait 在浏览器侧由 `src/storage.rs`（`LocalStorage` 实现）承接，native 侧由 `SqliteStorage` 实现。IndexedDB 扩展设计见 [`INDEXEDDB.md`](./INDEXEDDB.md)。

## 构建

`pkg/` 与 `pkg.source-hash` **不再提交进 git**（Berry 2.2 `2.2-W0-07`）：`web/` 经
`web/src/core-bridge/` 加载它，构建链按源码指纹（本 crate、`berry-client-kernel`、
`berry-protocol`、`berry-domain` 的 `src/` 与 `Cargo.toml`，工作区 `Cargo.toml`、`Cargo.lock`）
命中内容寻址缓存后物化 `pkg/`。`check.sh`、`deploy-web.sh`、`rust-check.yml`、`webapp.yml`
都先跑 `build-wasm-pkg.sh --ensure`，再以 `check-wasm-fresh.sh`/`check-wasm-size.sh` 核对。
2026-12-30 的事故就是产物落后了源码一天（存储层 D9 的修复在源码里、不在发出的 wasm 里）。

```sh
bash rust/scripts/build-wasm-pkg.sh            # 按源码指纹命中/填充内容寻址缓存并物化 pkg/
bash rust/scripts/build-wasm-pkg.sh --ensure   # 已有 pkg/ 且指纹一致则跳过，否则命中缓存或重建
bash rust/scripts/build-wasm-pkg.sh --verify   # 不动 pkg/：按当前源码重建到临时目录，与 pkg/ 逐字节比对
bash rust/scripts/check-wasm-fresh.sh          # 只核对：pkg/ 与源码同步（check.sh / deploy-web.sh 跑的就是它）
```

工具链：`wasm32-unknown-unknown` target + `wasm-bindgen` CLI **0.2.131**（脚本核对它与 Cargo.toml 的
pin `wasm-bindgen = "=0.2.131"` 一致）。脚本做的就是下面三步（`CARGO_TARGET_DIR` 照常生效）：

```sh
cd rust
cargo build -p berry-client-wasm --target wasm32-unknown-unknown --profile wasm-release
wasm-bindgen --target web --remove-name-section --remove-producers-section \
  --out-dir crates/berry-client-wasm/pkg \
  <target-dir>/wasm32-unknown-unknown/wasm-release/berry_client_wasm.wasm
bash scripts/check-wasm-size.sh && bash scripts/check-wasm-fresh.sh --print > crates/berry-client-wasm/pkg.source-hash
```

同一台机器上同一份源码的两次重建逐字节一致，所以 `--verify` 不一致就是 `pkg/` 不是从这份源码干净
重建出来的（另一台机器上 registry 路径不同，不做这个比对）。

产物在 `crates/berry-client-wasm/`：

- `pkg/berry_client_wasm.js`（ES module glue，`--target web`）
- `pkg/berry_client_wasm_bg.wasm`
- `pkg/berry_client_wasm.d.ts`
- `pkg/berry_client_wasm_bg.wasm.d.ts`
- `pkg.source-hash`（产物的源码指纹，脚本本地写下；已 gitignore，不进仓库）

native 单测（纯 `BerryCore`）：

```sh
cargo test -p berry-client-wasm
```

## API

```ts
import init, { BerryCoreWasm, protocolVersion, apiVersion, coreVersion } from './pkg/berry_client_wasm.js';

await init();
const core = new BerryCoreWasm();
core.setListener((kind: string, payloadJson: string) => {
  // kind = "state_changes" -> StateChange[] JSON
  // kind = "connection"    -> ConnectionState JSON (from setConnectionJson)
});
```

| 方法 | 返回 | 说明 |
|---|---|---|
| `new BerryCoreWasm()` | `BerryCoreWasm` | 空状态句柄 |
| `applyEventJson(eventJson)` | `StateChange[]` JSON 字符串 | 反序列化 `BerryEvent` 并应用；非法 JSON 抛错（`JsValue` 错误字符串） |
| `ingestHubFrameJson(frameJson)` | `StateChange[]` JSON 字符串 | 识别 `hub.event` → `apply_event`；`hub.snapshot-required` → `handle_snapshot_required(sessionId, reason)`；`hub.event-gap`（带 `sessionId`）→ `handle_snapshot_required(sessionId, "event_gap")`；其它帧返回 `"[]"` |
| `handleSnapshotRequired(sessionId, reason)` | `StateChange[]` JSON 字符串 | 标记 `needsResync` |
| `applySnapshotJson(sessionId, snapshotJson)` | `StateChange[]` JSON 字符串 | 应用 `SessionSnapshot`；`snapshot.sessionId` 必须等于 `sessionId`，否则抛错且不改状态 |
| `applySnapshotStateJson(sessionId, stateJson)` | `StateChange[]` JSON 字符串 | 应用 hub `GET .../snapshot` 的 `state` 投影（store `SessionStateProjection` camelCase 形状）到该会话（未知会话会创建）：替换派生字段（mode/goal/goalCommands/plan/workflows/background/subagents/pendingPermissions/questions/usage/usageRoundSummaries/rateLimit/activeTurn/turns/errors/notices/compactions/prompts/waiting/tools/images/diffs），保留由 `recentEvents` 派生的时间线 `messages`/`streams` 与 cursor/epoch；非法 JSON 抛错且不改状态；返回首个 `snapshot_applied` change |
| `applyRemoteSnapshotJson(sessionId, snapshotJson)` | `StateChange[]` JSON 字符串 | 消费 REST `GET /api/v1/sessions/{id}/snapshot` 的**原样响应** `{session, cursor, recentEvents, state?}`：校验 `session.id == sessionId` → reset 派生态 → 逐条应用 `recentEvents` → 有 `state` 则 overlay（旧 hub 无 `state`/`state:null` 时用 DTO 的 `permissionMode`/`interactionMode` 落 mode）→ 落 `title` 与 `cursor`/`epoch`/`lastSeq` → 追加 `snapshot_applied`。顺序与 native `BerryClient::sync_from_snapshot` 相同（共享 `berry_client_kernel::apply_remote_snapshot`），一次调用只发一条 `state_changes`。非法 JSON 或 `session.id` 不匹配抛错且不改状态；`recentEvents` 可缺省为空 |
| `appendLocalUserMessage(sessionId, text, localId?)` | `StateChange[]` JSON 字符串 | 写入/更新本地乐观用户消息（`user_message` change；无变化返回 `"[]"`，不触发通知）。`localId` 建议传与 `POST /prompt` 相同的 `clientMessageId`：同 id 同文本去重、同 id 异文本原地替换，后续 live `prompt.queued`（同 clientMessageId+text）不会重复；省略/空白 `localId` 会自动生成 `local-<ms>-<n>`（仅客户端，不能与 hub 行对齐）。调用前应先有会话快照（epoch/cursor 已落座），否则新 epoch 的首个事件会按既有规则重置派生态 |
| `setConnectionJson(connectionJson)` | `ConnectionState` JSON 字符串 | 用 camelCase `ConnectionState` JSON（`{status, hubVersion?, protocolVersion?, apiVersion?, lastError?, lastConnectedAt?, reconnectAttempt?}`）整体替换连接状态（缺失字段取默认，未知字段忽略）。实际变化时向 listener 发 `"connection"`（payload 为更新后的 JSON），并反映在 `snapshotJson().connection`；非法 JSON/未知 `status` 抛错且不改状态 |
| `snapshotJson()` | `ClientSnapshot` JSON 字符串 | `{connection, sessions}` 全量只读快照 |
| `sessionViewJson(sessionId)` | `SessionView` JSON 字符串 或 `undefined` | 单会话视图 |
| `resetSessionForResync(sessionId, reason?)` | `StateChange[]` JSON 字符串 | 清空派生状态并标记 resync，`reason` 默认 `"manual_resync"` |
| `setListener(cb \| null)` | `void` | 注册/清除通知回调 `cb(kind, payloadJson)` |
| `clearListener()` | `void` | 清除回调 |
| `protocolVersion()` / `apiVersion()` / `coreVersion()` | `number` / `string` | `berry-protocol` 的 `PROTOCOL_VERSION` / `API_VERSION` 与 crate 版本 |

回调时序：每次产生非空 `StateChange` 时触发 `"state_changes"`（payload 为
`StateChange[]` JSON）；无变化的调用不触发。`setConnectionJson` 实际改变连接状态时
触发 `"connection"`（payload 为 `ConnectionState` JSON）；其余调用不发该 kind。
注意：回调里不要重入调用同一个 `BerryCoreWasm` 实例的 `&mut self` 方法
（wasm-bindgen 借用检查会报递归使用），把后续调用排到微任务/下一帧即可。

状态语义沿用 `berry-client-kernel` 的 `state` 模块：事件按 `eventId` 与
`(epoch, seq)` 去重，新 `epoch` 重置派生态，`message.delta` 偏移按 Unicode
标量计数校验等。
