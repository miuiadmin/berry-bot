//! High-level thin orchestration: [`BerryClient`] wraps [`RestClient`],
//! [`crate::ws::WsClient`] halves and the pure state machine behind an `Arc`
//! handle that binding layers can hand out as an opaque object.
//!
//! Notifications: [`BerryClient::set_listener`] registers an
//! `Fn(ClientNotification) + Send + Sync` callback (maps to a UniFFI callback
//! interface / wasm-bindgen closure), and
//! [`BerryClient::subscribe_notifications`] returns a
//! `tokio::sync::broadcast::Receiver<ClientNotification>` for async
//! consumers. The WS read loop applies every `hub.event` to the state
//! machine and forwards the resulting [`StateChange`]s as
//! `ClientNotification::StateChanges`.

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLockReadGuard, RwLockWriteGuard};
use std::time::Duration;

use berry_protocol::EventCursor;
use berry_protocol::{
    API_VERSION, AttachmentRef, BerryEvent, BotChange, ClientSubscribeParams,
    ClientSubscribeScopeParams, ClientVisibilityParams, CommandResponse, CreateSessionRequest,
    CreateSessionResponse, DeviceDto, DeviceListResponse, EventBatchKind, EventBatchResponse,
    GoalCommandRequest, GoalCommandResponse, HealthResponse, HubHello, HubWelcome,
    ModelCatalogResponse, PROTOCOL_VERSION, PatchSessionRequest, PlanResponseRequest,
    PlanResponseResponse, QueuedPromptActionResponse, SearchResponse, SessionDto,
    SessionListChange, SessionListResponse, SessionQueueResponse, SetSessionModeRequest,
    SetSessionModeResponse, UsageSummaryResponse, methods,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::ClientError;
use crate::frame::HubFrame;
use crate::rest::{
    MachineListResponse, PromptAck, RemoteSnapshot, RestClient, SessionListPage, SessionListQuery,
};
use crate::runtime::{self, MaybeSendSync, TaskHandle};
use crate::snapshot_state::{SnapshotState, apply_remote_snapshot};
#[cfg(not(target_arch = "wasm32"))]
use crate::sse_client::{SseClient, SseFrame, SseStream};
use crate::state::StateChange;
use crate::state::{
    ClientState, ConnectionStatus, SessionSnapshot, SessionState, append_local_user_message,
    apply_event, apply_snapshot as state_apply_snapshot, handle_snapshot_required, now_ms,
};
use crate::storage::ClientStorage;
use crate::view::{ClientSnapshot, SessionView};
use crate::ws::{WsReceiver, WsSender, connect_split_with_token};
#[cfg(not(target_arch = "wasm32"))]
use futures_util::StreamExt;

/// Default application-level WS heartbeat interval used by
/// [`BerryClient::connect_ws_with_reconnect`] when
/// [`BerryClientConfig::ws_ping_interval_ms`] is `None` (15 s).
pub const DEFAULT_WS_PING_INTERVAL_MS: u64 = 15_000;
/// Default `limit` for snapshot resyncs (recent events fetched).
pub const DEFAULT_SNAPSHOT_EVENT_LIMIT: u32 = 200;
/// Upper bound for the snapshot `limit` query.
pub const MAX_SNAPSHOT_EVENT_LIMIT: u32 = 500;

/// Configuration for [`BerryClient`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BerryClientConfig {
    /// REST base URL, e.g. `https://berry.ucyy.cn`.
    pub http_url: String,
    /// WS URL without token, e.g. `wss://berry.ucyy.cn/ws/v1/client`
    /// (a token embedded in the query string is also accepted).
    pub ws_url: String,
    /// Client bearer token (sent as `Authorization: Bearer` or exchanged for a stream ticket).
    #[serde(default)]
    pub client_token: Option<String>,
    /// Client version string sent in `client.hello`.
    #[serde(default)]
    pub client_version: Option<String>,
    /// Optional base delay (ms) for the WS reconnect backoff used by
    /// [`BerryClient::connect_ws_with_reconnect`]. When `None`, the default
    /// [`crate::frame::RECONNECT_BASE_DELAY_MS`] (500 ms) applies; the delay
    /// doubles per failed attempt, capped at
    /// [`crate::frame::RECONNECT_MAX_DELAY_MS`] (30 s). Override mainly for
    /// tests.
    #[serde(default)]
    pub reconnect_base_delay_ms: Option<u64>,
    /// Application-level WS heartbeat interval in ms used by
    /// [`BerryClient::connect_ws_with_reconnect`]. `None` uses
    /// [`DEFAULT_WS_PING_INTERVAL_MS`] (15 s); `Some(0)` disables the
    /// heartbeat; any other value sends `client.ping` every `ms`
    /// milliseconds. A pong (or any inbound frame) within `2 * interval`
    /// keeps the connection alive; otherwise the socket is treated as dead
    /// and the supervisor reconnects. Override mainly for tests.
    #[serde(default)]
    pub ws_ping_interval_ms: Option<u64>,
    /// `limit` used by automatic snapshot resyncs (and the default of the
    /// snapshot sync helpers). `None` uses [`DEFAULT_SNAPSHOT_EVENT_LIMIT`]
    /// (200); values are clamped to `1..=MAX_SNAPSHOT_EVENT_LIMIT`.
    #[serde(default)]
    pub snapshot_event_limit: Option<u32>,
    /// Per-request REST timeout in ms (`None` = 30 s). Requests are aborted
    /// and rejected rather than allowed to hang the UI forever.
    #[serde(default)]
    pub http_timeout_ms: Option<u64>,
}

impl BerryClientConfig {
    pub fn new(
        http_url: impl Into<String>,
        ws_url: impl Into<String>,
        client_token: Option<String>,
    ) -> Self {
        Self {
            http_url: http_url.into(),
            ws_url: ws_url.into(),
            client_token,
            client_version: None,
            reconnect_base_delay_ms: None,
            ws_ping_interval_ms: None,
            snapshot_event_limit: None,
            http_timeout_ms: None,
        }
    }

    pub fn with_client_version(mut self, version: impl Into<String>) -> Self {
        self.client_version = Some(version.into());
        self
    }

    /// Override the base reconnect delay (ms); see
    /// [`BerryClientConfig::reconnect_base_delay_ms`].
    pub fn with_reconnect_base_delay_ms(mut self, ms: u64) -> Self {
        self.reconnect_base_delay_ms = Some(ms);
        self
    }

    /// Override the application-level WS heartbeat interval (ms); see
    /// [`BerryClientConfig::ws_ping_interval_ms`].
    pub fn with_ws_ping_interval_ms(mut self, ms: u64) -> Self {
        self.ws_ping_interval_ms = Some(ms);
        self
    }

    /// Override the per-request REST timeout (ms); see
    /// [`BerryClientConfig::http_timeout_ms`].
    pub fn with_http_timeout_ms(mut self, ms: u64) -> Self {
        self.http_timeout_ms = Some(ms);
        self
    }

    /// Effective REST timeout: configured value clamped to 10 ms..=10 min,
    /// else 30 s.
    pub fn http_timeout(&self) -> Duration {
        Duration::from_millis(
            self.http_timeout_ms
                .unwrap_or(crate::rest::DEFAULT_HTTP_TIMEOUT_MS)
                .clamp(10, 600_000),
        )
    }

    /// Effective WS heartbeat interval: `None` disables it (`Some(0)`),
    /// otherwise `ws_ping_interval_ms` or the 15 s default.
    /// Effective snapshot `limit`: configured value clamped to
    /// `1..=MAX_SNAPSHOT_EVENT_LIMIT`, else [`DEFAULT_SNAPSHOT_EVENT_LIMIT`].
    pub fn snapshot_event_limit(&self) -> u32 {
        self.snapshot_event_limit
            .unwrap_or(DEFAULT_SNAPSHOT_EVENT_LIMIT)
            .clamp(1, MAX_SNAPSHOT_EVENT_LIMIT)
    }

    pub fn ws_ping_interval(&self) -> Option<std::time::Duration> {
        match self.ws_ping_interval_ms {
            Some(0) => None,
            Some(ms) => Some(std::time::Duration::from_millis(ms)),
            None => Some(std::time::Duration::from_millis(
                DEFAULT_WS_PING_INTERVAL_MS,
            )),
        }
    }
}

/// Handle + cancellation broadcast for one background SSE task.
#[cfg(not(target_arch = "wasm32"))]
struct SseTask {
    handle: TaskHandle,
    stop: tokio::sync::watch::Sender<bool>,
}

#[cfg(not(target_arch = "wasm32"))]
impl SseTask {
    fn cancel(self) {
        let _ = self.stop.send(true);
        self.handle.abort();
    }
}

/// wasm32 has no SSE channel (WebSocket is the transport); an empty marker
/// keeps the client's task table uniform without pulling the SSE client in.
#[cfg(target_arch = "wasm32")]
struct SseTask;

#[cfg(target_arch = "wasm32")]
impl SseTask {
    fn cancel(self) {}
}

/// Push notification emitted by [`BerryClient`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ClientNotification {
    /// Incremental state patches produced by the state machine.
    StateChanges { changes: Vec<StateChange> },
    /// Raw classified hub frame (every incoming WS frame, verbatim).
    HubFrame { frame: HubFrame },
    /// Handshake succeeded (`hub.welcome` received).
    Connected {
        hub_version: String,
        protocol_version: u16,
        api_version: u16,
    },
    /// WebSocket ended or failed.
    Disconnected { message: String },
    /// Hub or transport error worth surfacing (e.g. `hub.error`).
    Error { message: String },
    /// One live `hub.event` was applied to the state machine: the event and
    /// the state changes it produced. Live events arrive as this
    /// notification instead of [`ClientNotification::StateChanges`]; replay
    /// and snapshot paths still report `StateChanges`.
    Event {
        session_id: String,
        event: Box<BerryEvent>,
        changes: Vec<StateChange>,
    },
    /// `hub.sessions.changed`: rows of the subscribed list scope changed.
    SessionsChanged { sessions: Vec<SessionListChange> },
    /// `hub.bots.changed`: bots of the subscribed list scope changed.
    BotsChanged { changes: Vec<BotChange> },
    /// `hub.machines.changed`: runner machine status changed (`WB-P10`).
    MachinesChanged { machines: Vec<serde_json::Value> },
    /// The hub acknowledged a `scope: "namespace"` subscription.
    ScopeSubscribed { namespace: Option<String> },
}

/// Outcome of one REST snapshot sync (`sync_from_snapshot_with_limit`):
/// the snapshot that was applied (session DTO, cursor, recent events, state
/// projection), the state changes it produced and how many events were
/// replayed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotSyncOutcome {
    pub session: SessionDto,
    pub cursor: EventCursor,
    #[serde(default)]
    pub recent_events: Vec<BerryEvent>,
    #[serde(default)]
    pub state: Option<SnapshotState>,
    pub changes: Vec<StateChange>,
    pub applied: usize,
}

/// Result of a REST replay pass (`BerryClient::replay_session`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayReport {
    /// Number of events processed via `apply_event`.
    pub applied: usize,
    /// Number of REST pages fetched.
    pub pages: usize,
    /// Cursor reached (`None` when no event was ever returned).
    pub cursor: Option<EventCursor>,
    /// Set when the hub answered `snapshot_required`; `needs_resync` has been
    /// flagged on the session with this reason.
    pub snapshot_required: Option<String>,
}

/// A failed prompt retained for later delivery (in-memory outbox).
///
/// [`BerryClient::send_prompt`] pushes an entry here when the REST call
/// fails; [`BerryClient::retry_prompt`] / [`BerryClient::retry_outbox`] resend
/// it with the same `clientMessageId`, which the hub deduplicates
/// (`insert_message` upsert + command idempotency).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxEntry {
    pub session_id: String,
    pub prompt: String,
    pub client_message_id: String,
    /// `commandId` returned by the hub when known (`None` until accepted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_id: Option<String>,
    pub created_at: i64,
    /// Number of delivery attempts made so far.
    #[serde(default)]
    pub attempts: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// Files attached to the prompt; kept so a retry re-sends them too.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<AttachmentRef>,
}

/// Outcome of one [`BerryClient::retry_outbox`] pass.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxRetryReport {
    /// Number of outbox entries attempted in this pass.
    pub attempted: usize,
    /// `clientMessageId`s accepted by the hub (removed from the outbox).
    pub delivered: Vec<String>,
    /// Entries that failed again (kept in the outbox).
    pub failed: Vec<OutboxFailure>,
}

/// One failed outbox retry.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxFailure {
    pub client_message_id: String,
    pub error: String,
}

trait ListenerFn: Fn(ClientNotification) + MaybeSendSync {}
impl<T: Fn(ClientNotification) + MaybeSendSync> ListenerFn for T {}

type Listener = Arc<dyn ListenerFn>;

struct BerryClientInner {
    config: BerryClientConfig,
    rest: RestClient,
    /// Synchronous state-machine lock: the state machine is pure/short and
    /// never held across an `.await`, so a `std::sync::RwLock` lets FFI
    /// layers read/write it from foreign threads without parking a tokio
    /// runtime worker or needing a `block_on` helper.
    state: std::sync::RwLock<ClientState>,
    listener: Mutex<Option<Listener>>,
    /// Browser notifications go to the single JS listener; the broadcast
    /// channel exists only for native async consumers (unused on wasm32, so
    /// compiling tokio's broadcast into the browser wasm is dead weight).
    #[cfg(not(target_arch = "wasm32"))]
    broadcast: tokio::sync::broadcast::Sender<ClientNotification>,
    ws_sender: tokio::sync::Mutex<Option<WsSender>>,
    ws_task: Mutex<Option<TaskHandle>>,
    /// Sessions this client has subscribed to over the current WS lifetime;
    /// re-subscribed automatically (with each session's local cursor) after a
    /// reconnect driven by [`BerryClient::connect_ws_with_reconnect`].
    ws_subscriptions: Mutex<BTreeSet<String>>,
    /// Subscribed list scope (`Some(namespace)` where `None` = caller's own /
    /// all for admins); re-sent after every reconnect.
    namespace_subscription: Mutex<Option<Option<String>>>,
    /// Last page visibility told to the hub (`client.visibility`);
    /// re-sent after every reconnect.
    page_visible: Mutex<Option<bool>>,
    /// True while the reconnect supervisor should keep reconnecting.
    reconnect_enabled: AtomicBool,
    /// Wake-up signal for the reconnect supervisor's backoff sleep.
    reconnect_stop: tokio::sync::Notify,
    storage: Mutex<Option<Arc<dyn ClientStorage>>>,
    outbox: Mutex<Vec<OutboxEntry>>,
    sse_tasks: Mutex<HashMap<String, SseTask>>,
    local_counter: AtomicU64,
}

impl BerryClientInner {
    fn state_read(&self) -> RwLockReadGuard<'_, ClientState> {
        self.state
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn state_write(&self) -> RwLockWriteGuard<'_, ClientState> {
        self.state
            .write()
            .unwrap_or_else(|poison| poison.into_inner())
    }
}

/// Cheap-to-clone (`Arc`) client handle.
///
/// FFI layers expose this as an opaque object: commands (`connect_ws`,
/// `open_session`, `send_prompt`, `cancel`, `apply_event`, ...), snapshot
/// getters (`snapshot`, `session_view`) and push notifications (`set_listener`
/// / `subscribe_notifications`).
#[derive(Clone)]
pub struct BerryClient {
    inner: Arc<BerryClientInner>,
}

impl BerryClient {
    /// Create a client from config (no persistent storage).
    pub fn new(config: BerryClientConfig) -> Self {
        Self::build(config, None)
    }

    /// Create a client with a [`ClientStorage`] backend for saved state.
    pub fn with_storage(config: BerryClientConfig, storage: Arc<dyn ClientStorage>) -> Self {
        Self::build(config, Some(storage))
    }

    fn build(config: BerryClientConfig, storage: Option<Arc<dyn ClientStorage>>) -> Self {
        let rest = RestClient::new(config.http_url.clone(), config.client_token.clone())
            .with_timeout(config.http_timeout());
        #[cfg(not(target_arch = "wasm32"))]
        let (broadcast, _) = tokio::sync::broadcast::channel(256);
        // Restore any persisted outbox immediately so a restarted process can
        // retry failed prompts before touching the network.
        let initial_outbox = storage
            .as_ref()
            .map(|storage| storage.load_outbox())
            .unwrap_or_default();
        Self {
            inner: Arc::new(BerryClientInner {
                config,
                rest,
                state: std::sync::RwLock::new(ClientState::default()),
                listener: Mutex::new(None),
                #[cfg(not(target_arch = "wasm32"))]
                broadcast,
                ws_sender: tokio::sync::Mutex::new(None),
                ws_task: Mutex::new(None),
                ws_subscriptions: Mutex::new(BTreeSet::new()),
                namespace_subscription: Mutex::new(None),
                page_visible: Mutex::new(None),
                reconnect_enabled: AtomicBool::new(false),
                reconnect_stop: tokio::sync::Notify::new(),
                storage: Mutex::new(storage),
                outbox: Mutex::new(initial_outbox),
                sse_tasks: Mutex::new(HashMap::new()),
                local_counter: AtomicU64::new(0),
            }),
        }
    }

    pub fn config(&self) -> &BerryClientConfig {
        &self.inner.config
    }

    /// Underlying REST client (for endpoints not wrapped here).
    pub fn rest(&self) -> &RestClient {
        &self.inner.rest
    }

    /// Current storage backend, if configured.
    pub fn storage(&self) -> Option<Arc<dyn ClientStorage>> {
        self.inner.storage()
    }

    /// Register (or replace) the notification listener callback.
    pub fn set_listener(&self, listener: impl Fn(ClientNotification) + MaybeSendSync + 'static) {
        *self
            .inner
            .listener
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(Arc::new(listener));
    }

    /// Remove the notification listener callback.
    pub fn clear_listener(&self) {
        *self
            .inner
            .listener
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = None;
    }

    /// Subscribe to notifications as a broadcast stream (for async consumers).
    #[cfg(not(target_arch = "wasm32"))]
    pub fn subscribe_notifications(&self) -> tokio::sync::broadcast::Receiver<ClientNotification> {
        self.inner.broadcast.subscribe()
    }

    // -- state access -------------------------------------------------------

    /// Clone of the full client state (for debugging / persistence).
    pub async fn state(&self) -> ClientState {
        self.inner.state_read().clone()
    }

    /// Read-only UI snapshot of all sessions + connection state.
    pub async fn snapshot(&self) -> ClientSnapshot {
        self.snapshot_sync()
    }

    /// Synchronous [`BerryClient::snapshot`]: takes the short-lived state
    /// read lock on the calling thread and never awaits or parks a runtime
    /// worker. Safe to call from FFI threads / listener callbacks.
    pub fn snapshot_sync(&self) -> ClientSnapshot {
        self.inner.state_read().snapshot()
    }

    /// Read-only view of one session.
    /// Synchronous best-effort view read (`try_read`): always available on
    /// the single-threaded wasm target when called from JS; on native it
    /// returns `None` while another task holds the state lock for writing.
    pub fn try_session_view(&self, session_id: &str) -> Option<SessionView> {
        match self.inner.state.try_read() {
            Ok(state) => state.sessions.get(session_id).map(SessionState::to_view),
            Err(_) => None,
        }
    }

    /// Synchronous best-effort full snapshot (see [`BerryClient::try_session_view`]).
    pub fn try_snapshot(&self) -> Option<ClientSnapshot> {
        self.inner
            .state
            .try_read()
            .ok()
            .map(|state| state.snapshot())
    }

    pub async fn session_view(&self, session_id: &str) -> Option<SessionView> {
        self.session_view_sync(session_id)
    }

    /// Synchronous [`BerryClient::session_view`] (see
    /// [`BerryClient::snapshot_sync`]).
    pub fn session_view_sync(&self, session_id: &str) -> Option<SessionView> {
        self.inner.state_read().session_view(session_id)
    }

    /// Apply one event to the state machine, persist the affected session,
    /// and notify `StateChanges`. Returns the changes.
    pub async fn apply_event(&self, event: &BerryEvent) -> Vec<StateChange> {
        self.inner.apply_event_sync(event)
    }

    /// Synchronous [`BerryClient::apply_event`] for FFI shells.
    pub fn apply_event_sync(&self, event: &BerryEvent) -> Vec<StateChange> {
        self.inner.apply_event_sync(event)
    }

    /// Flag a session as needing a resync snapshot (e.g. from
    /// `hub.snapshot-required`); notifies `NeedsResync`.
    pub async fn handle_snapshot_required(
        &self,
        session_id: &str,
        reason: &str,
    ) -> Vec<StateChange> {
        self.inner.mark_snapshot_required_sync(session_id, reason)
    }

    /// Synchronous [`BerryClient::handle_snapshot_required`] for FFI shells.
    pub fn handle_snapshot_required_sync(
        &self,
        session_id: &str,
        reason: &str,
    ) -> Vec<StateChange> {
        self.inner.mark_snapshot_required_sync(session_id, reason)
    }

    /// Replace a session with an authoritative snapshot (clears `needs_resync`).
    pub async fn apply_snapshot(&self, snapshot: &SessionSnapshot) -> Vec<StateChange> {
        self.apply_snapshot_sync(snapshot)
    }

    /// Synchronous [`BerryClient::apply_snapshot`] for FFI shells.
    pub fn apply_snapshot_sync(&self, snapshot: &SessionSnapshot) -> Vec<StateChange> {
        let changes = {
            let mut state = self.inner.state_write();
            state_apply_snapshot(&mut state, snapshot)
        };
        if self.inner.has_storage() {
            let session = self
                .inner
                .state_read()
                .sessions
                .get(&snapshot.session_id)
                .cloned();
            if let Some(session) = session {
                self.inner.persist_session(&session);
            }
        }
        self.inner.notify_changes(changes.clone());
        changes
    }

    /// Overlay a hub snapshot `state` projection (the `state` field of
    /// `GET /api/v1/sessions/:id/snapshot`) onto a session's local state.
    /// Timeline/stream state already derived from `recentEvents` is preserved;
    /// derived fields (goal/plan/workflows/background/subagents/turns/usage/
    /// errors/notices/compactions/prompts/tools/artifacts/mode/state) are
    /// replaced by the projection and `needs_resync` is cleared. Returns the
    /// emitted `StateChanges`.
    pub async fn apply_snapshot_state(
        &self,
        session_id: &str,
        snapshot_state: &SnapshotState,
    ) -> Vec<StateChange> {
        self.apply_snapshot_state_sync(session_id, snapshot_state)
    }

    /// Synchronous [`BerryClient::apply_snapshot_state`] for FFI shells.
    pub fn apply_snapshot_state_sync(
        &self,
        session_id: &str,
        snapshot_state: &SnapshotState,
    ) -> Vec<StateChange> {
        let changes = {
            let mut state = self.inner.state_write();
            crate::snapshot_state::apply_snapshot_state(&mut state, session_id, snapshot_state)
        };
        if self.inner.has_storage() {
            let session = self.inner.state_read().sessions.get(session_id).cloned();
            if let Some(session) = session {
                self.inner.persist_session(&session);
            }
        }
        self.inner.notify_changes(changes.clone());
        changes
    }

    // -- REST passthroughs --------------------------------------------------

    pub async fn health(&self) -> Result<HealthResponse, ClientError> {
        self.inner.rest.health().await
    }

    pub async fn list_sessions(
        &self,
        namespace: Option<&str>,
        limit: Option<i64>,
    ) -> Result<SessionListResponse, ClientError> {
        self.inner.rest.list_sessions(namespace, limit).await
    }

    /// `GET /api/v1/sessions` with filters and conditional ETag read.
    pub async fn list_sessions_filtered(
        &self,
        query: SessionListQuery,
    ) -> Result<SessionListPage, ClientError> {
        self.inner.rest.list_sessions_filtered(&query).await
    }

    pub async fn create_session(
        &self,
        request: CreateSessionRequest,
    ) -> Result<CreateSessionResponse, ClientError> {
        self.inner.rest.create_session(request).await
    }

    /// `POST /api/v1/sessions` with the shell subset of fields:
    /// `{machineId, agent, model?, cwd?, tag?}` (blank optionals omitted).
    /// Returns the created [`SessionDto`].
    pub async fn create_session_for_machine(
        &self,
        machine_id: &str,
        agent: &str,
        model: Option<&str>,
        cwd: Option<&str>,
        tag: Option<&str>,
    ) -> Result<SessionDto, ClientError> {
        self.inner
            .rest
            .create_session_for_machine(machine_id, agent, model, cwd, tag)
            .await
    }

    /// `GET /api/v1/machines?namespace=` — runner machines visible to the
    /// caller (`{machines: [MachineDto]}`). Pass `namespace = None` for the
    /// caller's own namespace (or all machines for admins).
    pub async fn list_machines(
        &self,
        namespace: Option<&str>,
    ) -> Result<MachineListResponse, ClientError> {
        self.inner.rest.list_machines(namespace).await
    }

    pub async fn get_session(&self, id: &str) -> Result<SessionDto, ClientError> {
        self.inner.rest.get_session(id).await
    }

    pub async fn patch_session(
        &self,
        id: &str,
        patch: PatchSessionRequest,
    ) -> Result<SessionDto, ClientError> {
        self.inner.rest.patch_session(id, patch).await
    }

    /// `GET /api/v1/sessions/:id/messages` — raw `{messages: MessageDto[]}` JSON.
    pub async fn list_messages_raw(
        &self,
        session_id: &str,
        query: crate::rest::MessageListQuery,
    ) -> Result<Value, ClientError> {
        self.inner.rest.list_messages_raw(session_id, &query).await
    }

    /// `GET /api/v1/sessions/:id/messages/:messageId/context` — raw JSON.
    pub async fn message_context(
        &self,
        session_id: &str,
        message_id: &str,
        before: Option<i64>,
        after: Option<i64>,
    ) -> Result<Value, ClientError> {
        self.inner
            .rest
            .message_context(session_id, message_id, before, after)
            .await
    }

    /// `DELETE /api/v1/sessions/:id/messages/:messageId` — raw JSON.
    pub async fn delete_message(
        &self,
        session_id: &str,
        message_id: &str,
    ) -> Result<Value, ClientError> {
        self.inner.rest.delete_message(session_id, message_id).await
    }

    /// `POST /api/v1/sessions/:id/messages/states` — raw JSON.
    pub async fn message_states(
        &self,
        session_id: &str,
        local_ids: &[String],
    ) -> Result<Value, ClientError> {
        self.inner.rest.message_states(session_id, local_ids).await
    }

    /// `DELETE /api/v1/sessions/:id` (204). Only archived sessions can be
    /// deleted: an active one answers 409 `session_not_archived`.
    pub async fn delete_session(&self, id: &str) -> Result<(), ClientError> {
        self.inner.rest.delete_session(id).await
    }

    /// `POST /api/v1/sessions/:id/title-suggestion` → the suggested title.
    pub async fn suggest_session_title(&self, id: &str) -> Result<String, ClientError> {
        self.inner.rest.suggest_session_title(id).await
    }

    /// Fork a session via REST (`POST /api/v1/sessions/:id/fork`): returns
    /// the new forked `SessionDto` (same namespace as the source, epoch 0,
    /// events/messages/search copied up to `upto_seq`). `tag` overrides the
    /// copied tag; `new_id` requests a specific id (`None` = generated).
    pub async fn fork_session(
        &self,
        session_id: &str,
        upto_seq: Option<i64>,
        tag: Option<&str>,
        new_id: Option<&str>,
    ) -> Result<SessionDto, ClientError> {
        self.inner
            .rest
            .fork_session(session_id, upto_seq, tag, new_id)
            .await
    }

    /// Rewind a session via REST (`POST /api/v1/sessions/:id/rewind`):
    /// advances the session epoch and resets `lastSeq` to 0. The hub returns
    /// the updated `SessionDto`; live subscribers receive
    /// `hub.snapshot-required` and should re-snapshot/re-subscribe.
    pub async fn rewind_session(
        &self,
        session_id: &str,
        to_seq: i64,
    ) -> Result<SessionDto, ClientError> {
        self.inner.rest.rewind_session(session_id, to_seq).await
    }

    pub async fn list_events(
        &self,
        id: &str,
        after: Option<EventCursor>,
        limit: Option<i64>,
    ) -> Result<EventBatchResponse, ClientError> {
        self.inner.rest.list_events(id, after, limit).await
    }

    /// Send a prompt via REST (`POST /api/v1/sessions/:id/prompt`). Generates a
    /// `clientMessageId` when none is supplied and optimistically records the
    /// user message in the local timeline keyed by that `clientMessageId`.
    ///
    /// The ack's `state` is `"dispatched"` (immediate dispatch) or `"queued"`
    /// (the session had an active turn; the hub also emits `prompt.queued`
    /// carrying the same `clientMessageId` and text). Both the optimistic row
    /// and the queued event are upserted by `clientMessageId` via
    /// `ensure_user_message`, so the user message appears exactly once no
    /// matter which arrives first. HTTP 409 `runner_unavailable` maps to
    /// [`ClientError::RunnerUnavailable`].
    ///
    /// When the REST call fails the prompt (with its `clientMessageId`) is
    /// retained in the outbox (persisted through the configured
    /// [`ClientStorage`], in-memory otherwise); retry it with
    /// [`BerryClient::retry_prompt`] or [`BerryClient::retry_outbox`] (same
    /// `clientMessageId`, so the hub deduplicates on retry).
    pub async fn send_prompt(
        &self,
        session_id: &str,
        prompt: &str,
        client_message_id: Option<&str>,
    ) -> Result<PromptAck, ClientError> {
        self.send_prompt_with(session_id, prompt, client_message_id, None, None)
            .await
    }

    /// [`BerryClient::send_prompt`] with an optional `commandId` (idempotency
    /// key chosen by the caller) and file attachments. A failed send is kept
    /// in the outbox like `send_prompt`, attachments included.
    pub async fn send_prompt_with(
        &self,
        session_id: &str,
        prompt: &str,
        client_message_id: Option<&str>,
        command_id: Option<&str>,
        attachments: Option<Vec<AttachmentRef>>,
    ) -> Result<PromptAck, ClientError> {
        let client_message_id = client_message_id
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| self.next_client_message_id());
        match self
            .send_prompt_once(
                session_id,
                prompt,
                &client_message_id,
                command_id,
                attachments.as_deref(),
            )
            .await
        {
            Ok(ack) => {
                self.inner.remove_outbox(&client_message_id);
                Ok(ack)
            }
            Err(err) => {
                self.inner.enqueue_outbox(OutboxEntry {
                    session_id: session_id.to_string(),
                    prompt: prompt.to_string(),
                    client_message_id,
                    command_id: command_id.filter(|s| !s.is_empty()).map(str::to_string),
                    created_at: now_ms(),
                    attempts: 1,
                    last_error: Some(err.to_string()),
                    attachments: attachments.unwrap_or_default(),
                });
                Err(err)
            }
        }
    }

    /// Snapshot of the outbox (failed prompts awaiting retry). Persisted
    /// entries are loaded from storage when the client is created.
    pub fn outbox(&self) -> Vec<OutboxEntry> {
        self.inner
            .outbox
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone()
    }

    /// Drop one outbox entry without sending it (the user gave up on it).
    /// Returns `true` when an entry with that `clientMessageId` existed.
    pub fn remove_outbox_entry(&self, client_message_id: &str) -> bool {
        let existed = self.inner.outbox_entry(client_message_id).is_some();
        if existed {
            self.inner.remove_outbox(client_message_id);
        }
        existed
    }

    /// Drop every outbox entry. Returns the number of entries removed.
    pub fn clear_outbox(&self) -> usize {
        let removed = self.inner.clear_outbox();
        if removed > 0 {
            self.inner.persist_outbox();
        }
        removed
    }

    /// Retry one outbox entry by `clientMessageId`. Re-sends the original
    /// prompt (and its attachments) with the same `clientMessageId`
    /// (hub-idempotent). On success the entry is removed, the local user
    /// message is appended and persisted, and `StateChanges` is notified.
    /// Fails with [`ClientError::Protocol`] when no outbox entry carries that
    /// id (e.g. it was already delivered).
    pub async fn retry_prompt(&self, client_message_id: &str) -> Result<PromptAck, ClientError> {
        let Some(entry) = self.inner.outbox_entry(client_message_id) else {
            return Err(ClientError::Protocol(format!(
                "no outbox entry for clientMessageId {client_message_id}"
            )));
        };
        let attachments = (!entry.attachments.is_empty()).then_some(entry.attachments.as_slice());
        match self
            .send_prompt_once(
                &entry.session_id,
                &entry.prompt,
                &entry.client_message_id,
                entry.command_id.as_deref(),
                attachments,
            )
            .await
        {
            Ok(ack) => {
                self.inner.remove_outbox(client_message_id);
                Ok(ack)
            }
            Err(err) => {
                self.inner
                    .record_outbox_failure(client_message_id, &err.to_string());
                Err(err)
            }
        }
    }

    /// Attempt delivery of every outbox entry once, in insertion order.
    pub async fn retry_outbox(&self) -> OutboxRetryReport {
        let entries = self.outbox();
        let mut report = OutboxRetryReport {
            attempted: entries.len(),
            ..Default::default()
        };
        for entry in entries {
            match self.retry_prompt(&entry.client_message_id).await {
                Ok(_) => report.delivered.push(entry.client_message_id),
                Err(err) => report.failed.push(OutboxFailure {
                    client_message_id: entry.client_message_id,
                    error: err.to_string(),
                }),
            }
        }
        report
    }

    /// Answer a pending permission request:
    /// `POST /api/v1/sessions/:id/permissions/:requestId` with body
    /// `{commandId?, optionId?, payload?}`. HTTP 409 maps to
    /// [`ClientError::RunnerUnavailable`].
    pub async fn respond_permission(
        &self,
        session_id: &str,
        request_id: &str,
        option_id: Option<&str>,
        payload: Option<Value>,
        command_id: Option<&str>,
    ) -> Result<CommandResponse, ClientError> {
        self.inner
            .rest
            .respond_permission(session_id, request_id, option_id, payload, command_id)
            .await
    }

    /// Answer (or decline) a pending question:
    /// `POST /api/v1/sessions/:id/questions/:requestId` with body
    /// `{commandId?, answers?}`. HTTP 409 maps to
    /// [`ClientError::RunnerUnavailable`].
    pub async fn respond_question(
        &self,
        session_id: &str,
        request_id: &str,
        answers: Option<Value>,
        command_id: Option<&str>,
    ) -> Result<CommandResponse, ClientError> {
        self.inner
            .rest
            .respond_question(session_id, request_id, answers, command_id)
            .await
    }

    /// Cancel the current turn (`POST /api/v1/sessions/:id/cancel`).
    pub async fn cancel(
        &self,
        session_id: &str,
        reason: Option<&str>,
    ) -> Result<CommandResponse, ClientError> {
        self.inner.rest.cancel(session_id, reason).await
    }

    /// Set session permission / interaction mode
    /// (`POST /api/v1/sessions/:id/mode`). Hub errors (400
    /// `invalid_permission_mode` / `invalid_interaction_mode`, 401
    /// `unauthorized`, 404 `session_not_found`, 409
    /// `machine_capability_mismatch`) pass through as [`ClientError::Http`];
    /// the hub also appends a `session.mode.changed` event.
    pub async fn set_session_mode(
        &self,
        session_id: &str,
        request: SetSessionModeRequest,
    ) -> Result<SetSessionModeResponse, ClientError> {
        self.inner.rest.set_session_mode(session_id, request).await
    }

    /// Issue a goal command (`POST /api/v1/sessions/:id/goal`).
    /// `command` is `set` | `show` | `clear` | `pause` | `resume`. Hub errors
    /// pass through: 409 `runner_unavailable` maps to
    /// [`ClientError::RunnerUnavailable`], 409 `turn_active` / `goal_conflict`
    /// / `goal_not_found` and 400 `invalid_request` stay [`ClientError::Http`].
    pub async fn goal_command(
        &self,
        session_id: &str,
        request: GoalCommandRequest,
    ) -> Result<GoalCommandResponse, ClientError> {
        self.inner.rest.goal_command(session_id, request).await
    }

    /// Approve or reject the proposed plan
    /// (`POST /api/v1/sessions/:id/plan/approve`). Hub errors pass through:
    /// 409 `runner_unavailable` maps to [`ClientError::RunnerUnavailable`],
    /// 409 `plan_not_proposed` / `stale_plan` / `plan_resolved` and 400
    /// `invalid_request` stay [`ClientError::Http`].
    pub async fn respond_plan(
        &self,
        session_id: &str,
        request: PlanResponseRequest,
    ) -> Result<PlanResponseResponse, ClientError> {
        self.inner.rest.respond_plan(session_id, request).await
    }

    // -- search / catalog / devices / queue / snapshot ----------------------

    /// `GET /api/v1/search?q=&limit=&sessionId=`
    pub async fn search(
        &self,
        q: &str,
        limit: Option<u32>,
        session_id: Option<&str>,
    ) -> Result<SearchResponse, ClientError> {
        self.inner.rest.search(q, limit, session_id).await
    }

    /// `GET /api/v1/sessions/:id/messages/search?q=&limit=`
    pub async fn search_session_messages(
        &self,
        session_id: &str,
        q: &str,
        limit: Option<u32>,
    ) -> Result<SearchResponse, ClientError> {
        self.inner
            .rest
            .search_session_messages(session_id, q, limit)
            .await
    }

    /// `GET /api/v1/usage?sessionId=&from=&to=&namespace=`
    pub async fn usage_summary(
        &self,
        session_id: Option<&str>,
        from_ms: Option<i64>,
        to_ms: Option<i64>,
        namespace: Option<&str>,
    ) -> Result<UsageSummaryResponse, ClientError> {
        self.inner
            .rest
            .usage_summary(session_id, from_ms, to_ms, namespace)
            .await
    }

    /// `GET /api/v1/models?agent=`
    pub async fn list_models(
        &self,
        agent: Option<&str>,
    ) -> Result<ModelCatalogResponse, ClientError> {
        self.inner.rest.list_models(agent).await
    }

    /// `GET /api/v1/devices`
    pub async fn list_devices(&self) -> Result<DeviceListResponse, ClientError> {
        self.inner.rest.list_devices().await
    }

    /// `POST /api/v1/devices`
    pub async fn register_device(
        &self,
        platform: &str,
        push_token: &str,
        device_id: Option<&str>,
    ) -> Result<DeviceDto, ClientError> {
        self.inner
            .rest
            .register_device(platform, push_token, device_id)
            .await
    }

    /// `POST /api/v1/devices` with the native push key (`berry-push-v1` E2E)
    /// and an optional namespace: the hub encrypts every native notification
    /// for this device with `push_key`.
    pub async fn register_device_with(
        &self,
        platform: &str,
        push_token: &str,
        device_id: Option<&str>,
        push_key: Option<&str>,
        namespace: Option<&str>,
    ) -> Result<DeviceDto, ClientError> {
        self.inner
            .rest
            .register_device_with(platform, push_token, device_id, push_key, namespace)
            .await
    }

    /// `DELETE /api/v1/devices/:id`
    pub async fn delete_device(&self, id: &str) -> Result<(), ClientError> {
        self.inner.rest.delete_device(id).await
    }

    /// `GET /api/v1/sessions/:id/queue`
    pub async fn get_queue(&self, session_id: &str) -> Result<SessionQueueResponse, ClientError> {
        self.inner.rest.get_queue(session_id).await
    }

    /// `POST /api/v1/sessions/:id/queue/:clientMessageId/cancel`
    pub async fn cancel_queued(
        &self,
        session_id: &str,
        client_message_id: &str,
    ) -> Result<QueuedPromptActionResponse, ClientError> {
        self.inner
            .rest
            .cancel_queued(session_id, client_message_id)
            .await
    }

    /// `POST /api/v1/sessions/:id/queue/:clientMessageId/steer`
    pub async fn steer_queued(
        &self,
        session_id: &str,
        client_message_id: &str,
    ) -> Result<QueuedPromptActionResponse, ClientError> {
        self.inner
            .rest
            .steer_queued(session_id, client_message_id)
            .await
    }

    /// `GET /api/v1/sessions/:id/snapshot?limit=`
    /// Wave 2/5 light snapshot sync (`GET /api/v1/sessions/{id}/snapshot?light=1`,
    /// < 50 KB state header; transcript history is loaded via `/timeline`).
    pub async fn sync_from_snapshot_light(
        &self,
        session_id: &str,
    ) -> Result<SnapshotSyncOutcome, ClientError> {
        let snapshot = self.inner.rest.fetch_snapshot_light(session_id).await?;
        let (changes, applied) = {
            let mut state = self.inner.state_write();
            apply_remote_snapshot(&mut state, session_id, &snapshot)
                .map_err(|err| ClientError::Protocol(err.to_string()))?
        };
        if self.inner.has_storage() {
            let session = self.inner.state_read().sessions.get(session_id).cloned();
            if let Some(session) = session {
                self.inner.persist_session(&session);
            }
        }
        self.inner.notify_changes(changes.clone());
        Ok(SnapshotSyncOutcome {
            session: snapshot.session,
            cursor: snapshot.cursor,
            recent_events: snapshot.recent_events,
            state: snapshot.state,
            changes,
            applied,
        })
    }

    pub async fn fetch_snapshot(
        &self,
        session_id: &str,
        limit: Option<u32>,
    ) -> Result<RemoteSnapshot, ClientError> {
        self.inner.rest.fetch_snapshot(session_id, limit).await
    }

    /// Re-sync one session from the hub's authoritative snapshot:
    /// `GET /api/v1/sessions/:id/snapshot` → reset the session's derived
    /// state (clears old events, cursor, `needs_resync` is re-flagged during
    /// the reset) → apply each `recentEvents` entry through the state machine
    /// → overlay the snapshot's `state` projection (hub `session_state`, B6h)
    /// when present — it is the authoritative folded baseline at the snapshot
    /// cursor (goal/plan/mode/workflows/background/subagents/turns/usage/
    /// errors/notices/compactions/prompts/tools/artifacts); timeline fields
    /// derived from `recentEvents` (`messages`, `streams`) are kept → re-seat
    /// cursor/epoch/lastSeq at `snapshot.cursor` (also when `recentEvents` is
    /// empty, e.g. `{epoch, seq: 0}`) and clear `needsResync`. The session
    /// title from the snapshot's `session` DTO is applied when present.
    /// Subsequent live events (seq > snapshot.cursor) apply on top of the
    /// overlaid state. Returns the number of recent events applied.
    ///
    /// The whole reset + replay + overlay + cursor seating happens under one
    /// state lock, so observers never see a half-rebuilt session; one
    /// `StateChanges` notification carries the reset, every applied event's
    /// changes and a final `SnapshotApplied` with the snapshot cursor.
    pub async fn sync_from_snapshot(&self, session_id: &str) -> Result<usize, ClientError> {
        Ok(self
            .sync_from_snapshot_with_limit(session_id, None)
            .await?
            .applied)
    }

    /// [`BerryClient::sync_from_snapshot`] with an explicit `limit` (clamped
    /// to `1..=MAX_SNAPSHOT_EVENT_LIMIT`; `None` sends no limit, so the hub
    /// uses its default) returning the full outcome: the snapshot applied,
    /// its changes and the replayed count.
    pub async fn sync_from_snapshot_with_limit(
        &self,
        session_id: &str,
        limit: Option<u32>,
    ) -> Result<SnapshotSyncOutcome, ClientError> {
        self.inner
            .fetch_and_apply_snapshot(
                session_id,
                limit.map(|limit| limit.clamp(1, MAX_SNAPSHOT_EVENT_LIMIT)),
            )
            .await
    }

    /// Subscribe to the list-change scope (`scope: "namespace"`): the hub
    /// then pushes `hub.sessions.changed` / `hub.bots.changed` as
    /// [`ClientNotification::SessionsChanged`] / `BotsChanged`, acknowledged
    /// by [`ClientNotification::ScopeSubscribed`]. Remembered across reconnects.
    pub async fn subscribe_namespace(&self, namespace: Option<&str>) -> Result<(), ClientError> {
        let params = crate::frame::to_json_value(&ClientSubscribeScopeParams {
            scope: "namespace".to_string(),
            namespace: namespace.filter(|s| !s.is_empty()).map(str::to_string),
        })
        .map_err(|err| ClientError::Protocol(format!("failed to encode scope subscribe: {err}")))?;
        {
            *self
                .inner
                .namespace_subscription
                .lock()
                .unwrap_or_else(|poison| poison.into_inner()) =
                Some(namespace.filter(|s| !s.is_empty()).map(str::to_string));
        }
        self.inner
            .send_notification_if_connected(methods::CLIENT_SUBSCRIBE, params)
            .await
    }

    /// Leave the list-change scope subscription (`client.unsubscribe {scope:"namespace"}`).
    pub async fn unsubscribe_namespace(&self) -> Result<(), ClientError> {
        *self
            .inner
            .namespace_subscription
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = None;
        self.inner
            .send_notification_if_connected(
                methods::CLIENT_UNSUBSCRIBE,
                serde_json::json!({ "scope": "namespace" }),
            )
            .await
    }

    /// Tell the hub whether the page is on screen (`client.visibility`); a
    /// visible page gets its events itself, a hidden one is woken by Web Push.
    /// Remembered and re-sent after every reconnect.
    pub async fn set_visibility(&self, visible: bool) -> Result<(), ClientError> {
        *self
            .inner
            .page_visible
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(visible);
        let params = crate::frame::to_json_value(&ClientVisibilityParams { visible })
            .map_err(|err| ClientError::Protocol(format!("failed to encode visibility: {err}")))?;
        self.inner
            .send_notification_if_connected(methods::CLIENT_VISIBILITY, params)
            .await
    }

    // -- WebSocket ----------------------------------------------------------
}

mod loops;
mod realtime;
use loops::*;
