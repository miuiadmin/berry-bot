//! Berry Core client shared core (M2): platform-agnostic state machine,
//! REST/WS transport wrappers, SSE decoder, storage abstraction and a thin
//! high-level `BerryClient`.
//!
//! # FFI-friendly API shape (wasm-bindgen / UniFFI bindings)
//!
//! Bindings should expose four shapes, which map 1:1 onto this crate:
//!
//! 1. **Opaque handle + commands**: `BerryClient` is a cheap-to-clone `Arc`
//!    wrapper (`#[derive(Clone)]`). Binding layers hand out one handle per
//!    connection and forward `send_prompt`, `cancel`, `open_session`,
//!    `connect_ws`, `snapshot`, ... as commands.
//! 2. **Read-only snapshots**: `ClientSnapshot` / `SessionView` (and the
//!    smaller `state::*` records) are plain `serde` `Serialize + Deserialize`
//!    data, so a binding can hand the UI a JSON blob or generated struct.
//!    Snapshots never alias internal state; the UI can hold them freely.
//! 3. **Event notifications**: push, never pull. `BerryClient::set_listener`
//!    accepts `Fn(ClientNotification) + Send + Sync` (a UniFFI callback
//!    interface / a wasm-bindgen `js_sys::Function` closure), and
//!    `BerryClient::subscribe_notifications()` returns a
//!    `tokio::sync::broadcast::Receiver<ClientNotification>` for async
//!    consumers. `ClientNotification::StateChanges` carries a
//!    `Vec<StateChange>` produced by the pure state machine, suitable for
//!    incremental UI patches.
//! 4. **Pure functions for tests/bindings**: `state::apply_event`,
//!    `state::handle_snapshot_required`, `state::apply_snapshot`,
//!    `sse::decode_sse`, `ws::parse_hub_frame`, `ws::reconnect_delay`.
//!
//! Storage: `ClientStorage` is a **sync** trait (load/save whole state or a
//! single session). This crate ships [`MemoryStorage`] for tests and
//! in-memory clients, plus [`SqliteStorage`] (native targets only, bundled
//! SQLite via `rusqlite`) for real persistence; wasm uses `MemoryStorage` /
//! a JS host backend.
//!
//! Transport: `RestClient` uses `reqwest` over HTTPS; `WsClient` uses
//! `tokio-tungstenite` (rustls native roots for `wss://`); [`SseClient`] is
//! the native SSE fallback network client (reqwest streaming +
//! [`SseDecoder`]). `BerryClient::connect_ws_with_reconnect` drives WS
//! reconnection/backoff, re-subscription and an application-level
//! `client.ping` heartbeat (dead-connection detection);
//! `BerryClient::connect_sse` / `connect_sse_with_reconnect` run the SSE
//! fallback into the state machine (the latter reconnects from the last
//! applied cursor). The failed-prompt outbox is persisted through
//! [`ClientStorage::load_outbox`] / [`ClientStorage::save_outbox`] when a
//! storage backend is configured.
//!
//! State machine notes (see [`state`] for details):
//! - `BerryEvent`s are deduplicated by `eventId` and by monotonic `(epoch,
//!   seq)`. A newer `epoch` resets payload-derived state.
//! - Thinking items live in `messages` with `kind = MessageKind::Thinking`
//!   (documented on [`state::TimelineMessage`]).
//! - Offsets in `message.delta` / `thinking.delta` are counted in Unicode
//!   scalar values (`str::chars().count()`), which is what the stream buffer
//!   validates against.

pub mod client;
pub mod error;
pub mod frame;
pub mod presenters;
pub mod read_state;
pub mod rest;
pub mod runtime;
pub mod semantics;
pub mod snapshot_state;
#[cfg(not(target_arch = "wasm32"))]
pub mod sqlite_storage;
pub mod sse;
#[cfg(not(target_arch = "wasm32"))]
pub mod sse_client;
pub mod state;
mod status_state;
pub mod storage;
#[cfg(not(target_arch = "wasm32"))]
pub mod terminal;
pub mod view;
#[cfg(not(target_arch = "wasm32"))]
#[path = "ws.rs"]
pub mod ws;
#[cfg(target_arch = "wasm32")]
#[path = "ws_browser.rs"]
pub mod ws;

pub use berry_protocol;

pub use client::BerryClient;
pub use client::{
    BerryClientConfig, ClientNotification, DEFAULT_WS_PING_INTERVAL_MS, OutboxEntry, OutboxFailure,
    OutboxRetryReport, ReplayReport,
};
pub use error::ClientError;
pub use frame::{
    HubFrame, RECONNECT_BACKOFF_FACTOR, RECONNECT_BASE_DELAY_MS, RECONNECT_MAX_DELAY_MS,
    parse_hub_frame, reconnect_delay, reconnect_delay_ms,
};
pub use presenters::{
    ComposerCapabilityModel, DraftsOutboxPresenter, InteractionPresenter, PromptWaitView,
    PushDecoder, PushPayload, SidebarViewModel, TimelinePatch, TimelinePatchOp,
    TimelineRenderModel, TurnView,
};
pub use rest::{MachineDto, MachineListResponse, MessageJson, PromptAck, RestClient};
pub use snapshot_state::{
    RemoteSnapshot, RemoteSnapshotError, SnapshotPromptEntry, SnapshotState, apply_remote_snapshot,
    apply_snapshot_state,
};
#[cfg(not(target_arch = "wasm32"))]
pub use sqlite_storage::SqliteStorage;
pub use sse::{SseDecoder, SseEvent, decode_sse};
#[cfg(not(target_arch = "wasm32"))]
pub use sse_client::{
    SseClient, SseFrame, SseStream, feed_utf8_chunk, is_snapshot_required_payload,
};
pub use state::{
    ClientState, CompactionItem, ConnectionState, ConnectionStatus, DiffArtifact, ErrorEntry,
    ErrorRetryInfo, FileArtifact, GoalCommandInfo, ImageArtifact, MAX_SEEN_EVENT_IDS, MessageKind,
    MessageRole, NoticeItem, PermissionResolution, PromptState, PromptStatus, PromptWaitState,
    QuestionResolution, ResolvedPermission, ResolvedQuestion, SessionModeInfo, SessionSnapshot,
    SessionState, StateChange, StreamBuffer, TimelineMessage, TurnState, append_local_user_message,
    append_local_user_message_at, apply_event, apply_snapshot, handle_snapshot_required, now_ms,
    reset_session_for_resync,
};
pub use storage::{ClientStorage, MemoryStorage};
#[cfg(not(target_arch = "wasm32"))]
pub use terminal::{TERMINAL_RESET_SCREEN, TerminalClient, TerminalConfig, TerminalEvent};
pub use view::{ClientSnapshot, SessionView};
pub use ws::{WsClient, WsReceiver, WsSender, connect_split, connect_split_with_token};
