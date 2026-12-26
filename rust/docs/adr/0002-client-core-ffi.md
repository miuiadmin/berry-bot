# ADR 0002 — 客户端 Berry Core 的 FFI 形态（UniFFI + wasm-bindgen）

- 日期：2026-12-26
- 状态：已采纳（实现中）
- 依据：总方案 v0.3 §2/§6（客户端统一 Rust Berry Core；Web = wasm-bindgen，Android/iOS = UniFFI；iOS 只写代码不做任何测试）

## 背景

客户端所有共享业务逻辑（连接、事件消费、时间线状态机、缓存、离线队列、游标恢复、会话列表、模型目录…）都在
`crates/berry-client-core`（Rust，平台无关）。三端前端壳只做 UI 与平台能力。需要一套对 Kotlin/Swift/TS 都友好的 FFI 形态。

## 决定

### 1. 分层

```
berry-protocol  ←  berry-client-core  ←  berry-client-wasm (Web/TS)   ← Web 前端(TS/React)
                                      ←  berry-client-uniffi (Kotlin/Swift) ← Android(Kotlin/Compose) / iOS(SwiftUI, 只写码不测试)
```

- `berry-client-core` 不依赖任何平台/UI 库；tokio（native）与 wasm 目标差异用 `cfg(target_arch = "wasm32")` 处理。
- `berry-client-wasm`：`wasm-bindgen` 0.2 + `wasm-bindgen-futures`，产物 `pkg/`（.wasm + .js + .d.ts）。
- `berry-client-uniffi`：`uniffi`（proc-macro 模式，`uniffi::setup_scaffolding!()`），提供 `uniffi-bindgen` bin（`uniffi::uniffi_bindgen_main()`），
  由它生成 Kotlin / Swift 绑定；Android 侧 `.so`、iOS 侧 xcframework 后续在 CI/本机按目标 triple 编译。

### 2. 对外 API 风格（FFI 安全）

- **不透明句柄**：`BerryClient`（一个句柄实例一个连接世界；内部 `Arc`，`#[derive(uniffi::Object)]`）。
- **构造**：`BerryClientConfig { http_url, ws_url, client_token, client_version, namespace }`（简单 record）。
- **命令（async）**：`connect()`、`shutdown()`、`list_sessions(limit)`、`open_session(session_id, after?)`、
  `subscribe_session(session_id, after?)`、`unsubscribe_session(session_id)`、`send_prompt(session_id, prompt, client_message_id?)`、
  `cancel(session_id, reason?)`、`respond_permission(...)`、`snapshot()`（同步/快照返回 `ClientSnapshot`）。
  UniFFI：async fn（`async_runtime` 由 uniffi 的 tokio 集成或回调驱动）；wasm-bindgen：返回 `Promise`。
- **事件回调**：`set_listener(listener)` —— UniFFI callback interface `ClientListener { fn on_notification(&self, notification: ClientNotification); }`；
  wasm：`Function` 回调。通知内容用结构化 record + `event_json: String`（BerryEvent 原始 JSON，保证三端协议字节一致、避免每加事件改绑定）。
- **状态读取**：`snapshot() -> ClientSnapshot`（强类型、可序列化 DTO）+ 增量 `ClientNotification`；UI 可选全量重绘或增量更新。
- **错误**：`ClientError` error enum（`Unauthorized`、`Http{status, code, message}`、`Transport`、`Protocol`、`NotConnected`、`Storage`、`Internal`），不外抛 panic。
  FFI 边界加 `catch_unwind` 兜底。

### 3. 线程与运行时

- native：core 内持有 tokio runtime；回调从 tokio worker 线程触发（Kotlin/Swift 侧负责切回主线程）。
- wasm：单线程；使用 `wasm-bindgen-futures::spawn_local` + `futures-timer`/`wasm-timer` 替代 tokio 定时器；tokio 不用 "full"，按 target 裁剪。
  （实现时 `berry-client-core` 的网络层需保证 wasm 可编译：reqwest 启 `wasm` 或换 `gloo-net`，WS 换 `gloo-net::websocket`。
  **过渡策略**：M2 先用 native 实现通过测试；wasm 兼容性在 `berry-client-wasm` 阶段补 `cfg` 后端。）
- 不可在回调里调用阻塞 FFI；`subscribe_session` 等异步调用返回后由 listener 推进状态。

### 4. 存储注入

- core 定义 `ClientStorage` trait（load/save 会话快照/游标/outbox）。native 实现内存（默认）+ 后续 SQLite（`rusqlite` bundled，Android/iOS 可编译）；
  wasm 实现 IndexedDB/内存。
- 平台安全存储（token）由前端注入：`BerryClientConfig.client_token` 由壳从 Keychain/Keystore/IndexedDB 读入，core 不落盘。

### 5. 打包与版本

- `berry-client-wasm`：`cargo build -p berry-client-wasm --target wasm32-unknown-unknown` → `wasm-bindgen --target web --out-dir pkg target/.../berry_client_wasm.wasm`；
  `wasm-bindgen-cli 0.2.131` 与 `wasm-bindgen` crate 版本必须一致（Cargo.toml pin `=0.2.131`）。
- `berry-client-uniffi`：`cargo run -p berry-client-uniffi --bin uniffi-bindgen -- generate --library <cdylib> --language kotlin|swift --out-dir <dir>`；
  Android/iOS 目标 triple 需 `rustup target add` 与对应 linker（M3/M4 补）。
- 版本与 `berry-protocol::PROTOCOL_VERSION` / `API_VERSION` 同步；绑定产物带 coreVersion + protocolVersion。
- iOS 只要求代码生成 + 编译检查，**不写/不跑测试**（用户决策）。

## 后果

- 三端业务逻辑单一来源；新增事件只改 `berry-protocol` + `berry-client-core` + 绑定重新生成，前端只更新视图。
- 绑定层保持薄：不把泛型/生命周期/Send 约束泄漏给 FFI；事件 JSON 透传降低绑定 churn。
- wasm 网络后端差异是唯一需要双实现的点（native reqwest/tungstenite vs wasm gloo-net），状态机与存储接口共用。
