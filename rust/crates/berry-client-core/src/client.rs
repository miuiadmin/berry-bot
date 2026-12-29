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
use std::sync::{Arc, Mutex};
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
use crate::ws::{WsReceiver, WsSender, connect_split, ws_url_with_token};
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
    /// Client bearer token (sent as `Authorization: Bearer` and `?token=`).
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
    state: tokio::sync::RwLock<ClientState>,
    listener: Mutex<Option<Listener>>,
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
                state: tokio::sync::RwLock::new(ClientState::default()),
                listener: Mutex::new(None),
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
    pub fn subscribe_notifications(&self) -> tokio::sync::broadcast::Receiver<ClientNotification> {
        self.inner.broadcast.subscribe()
    }

    // -- state access -------------------------------------------------------

    /// Clone of the full client state (for debugging / persistence).
    pub async fn state(&self) -> ClientState {
        self.inner.state.read().await.clone()
    }

    /// Read-only UI snapshot of all sessions + connection state.
    pub async fn snapshot(&self) -> ClientSnapshot {
        self.inner.state.read().await.snapshot()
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
        self.inner.state.read().await.session_view(session_id)
    }

    /// Apply one event to the state machine, persist the affected session,
    /// and notify `StateChanges`. Returns the changes.
    pub async fn apply_event(&self, event: &BerryEvent) -> Vec<StateChange> {
        self.inner.apply_event(event).await
    }

    /// Flag a session as needing a resync snapshot (e.g. from
    /// `hub.snapshot-required`); notifies `NeedsResync`.
    pub async fn handle_snapshot_required(
        &self,
        session_id: &str,
        reason: &str,
    ) -> Vec<StateChange> {
        self.inner.mark_snapshot_required(session_id, reason).await
    }

    /// Replace a session with an authoritative snapshot (clears `needs_resync`).
    pub async fn apply_snapshot(&self, snapshot: &SessionSnapshot) -> Vec<StateChange> {
        let changes = {
            let mut state = self.inner.state.write().await;
            state_apply_snapshot(&mut state, snapshot)
        };
        if self.inner.has_storage() {
            let session = {
                self.inner
                    .state
                    .read()
                    .await
                    .sessions
                    .get(&snapshot.session_id)
                    .cloned()
            };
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
        let changes = {
            let mut state = self.inner.state.write().await;
            crate::snapshot_state::apply_snapshot_state(&mut state, session_id, snapshot_state)
        };
        if self.inner.has_storage() {
            let session = {
                self.inner
                    .state
                    .read()
                    .await
                    .sessions
                    .get(session_id)
                    .cloned()
            };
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
    /// in the outbox like `send_prompt` (without the attachments).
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

    /// Retry one outbox entry by `clientMessageId`. Re-sends the original
    /// prompt with the same `clientMessageId` (hub-idempotent). On success the
    /// entry is removed, the local user message is appended and persisted,
    /// and `StateChanges` is notified. Fails with [`ClientError::Protocol`]
    /// when no outbox entry carries that id (e.g. it was already delivered).
    pub async fn retry_prompt(&self, client_message_id: &str) -> Result<PromptAck, ClientError> {
        let Some(entry) = self.inner.outbox_entry(client_message_id) else {
            return Err(ClientError::Protocol(format!(
                "no outbox entry for clientMessageId {client_message_id}"
            )));
        };
        match self
            .send_prompt_once(
                &entry.session_id,
                &entry.prompt,
                &entry.client_message_id,
                entry.command_id.as_deref(),
                None,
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
            let mut state = self.inner.state.write().await;
            apply_remote_snapshot(&mut state, session_id, &snapshot)
                .map_err(|err| ClientError::Protocol(err.to_string()))?
        };
        if self.inner.has_storage() {
            let session = {
                self.inner
                    .state
                    .read()
                    .await
                    .sessions
                    .get(session_id)
                    .cloned()
            };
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
        let params = serde_json::to_value(ClientSubscribeScopeParams {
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
        let params = serde_json::to_value(ClientVisibilityParams { visible })
            .map_err(|err| ClientError::Protocol(format!("failed to encode visibility: {err}")))?;
        self.inner
            .send_notification_if_connected(methods::CLIENT_VISIBILITY, params)
            .await
    }

    // -- WebSocket ----------------------------------------------------------

    /// Connect the client WebSocket (`?token=` appended when needed), send
    /// `client.hello`, and spawn the background read loop that applies
    /// `hub.event` frames to the state machine and emits notifications.
    pub async fn connect_ws(&self) -> Result<(), ClientError> {
        self.stop_socket().await;
        {
            let mut state = self.inner.state.write().await;
            state.connection.status = ConnectionStatus::Connecting;
            state.connection.last_error = None;
        }
        let receiver = match self.inner.open_ws_socket().await {
            Ok(receiver) => receiver,
            Err(err) => {
                self.inner.set_disconnected(err.to_string()).await;
                return Err(err);
            }
        };
        {
            let mut state = self.inner.state.write().await;
            state.connection.status = ConnectionStatus::Connected;
            state.connection.last_connected_at = Some(now_ms());
            state.connection.reconnect_attempt = 0;
        }
        let inner = self.inner.clone();
        let handle = runtime::spawn(async move {
            let message = run_read_loop(inner.clone(), receiver).await;
            inner.set_disconnected(message).await;
        });
        {
            let mut task = self
                .inner
                .ws_task
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            *task = Some(handle);
        }
        self.inner.send_client_state().await;
        Ok(())
    }

    /// Like [`BerryClient::connect_ws`] but keeps the connection alive: a
    /// background supervisor reconnects with exponential backoff
    /// ([`crate::frame::reconnect_delay`], base overridable via
    /// [`BerryClientConfig::reconnect_base_delay_ms`]) after the socket drops
    /// or fails, re-sends `client.hello`, and automatically re-subscribes
    /// every session this client subscribed to (via `ws_subscribe` /
    /// `open_session`) using each session's local cursor. `Disconnected` /
    /// `Connected` notifications are emitted around each outage.
    ///
    /// The initial connection is attempted synchronously: an error here means
    /// no supervisor was started. Call [`BerryClient::disconnect_ws`] (or
    /// `connect_ws`) to stop reconnecting.
    ///
    /// Heartbeat: once connected (socket open + `client.hello` sent), the read
    /// loop sends `client.ping` every [`BerryClientConfig::ws_ping_interval_ms`]
    /// (default [`DEFAULT_WS_PING_INTERVAL_MS`], 15 s; `Some(0)` disables).
    /// Any inbound frame (`hub.pong`, `hub.event`, `hub.welcome`, ...) is
    /// treated as proof of life and clears the outstanding ping. If no frame
    /// arrives within `2 * interval` of a ping, the connection is considered
    /// dead: the read loop ends with an error and the supervisor drops the
    /// stale socket and reconnects (never reusing the dead connection).
    ///
    /// Notes: reconnect attempts never give up while enabled; subscriptions
    /// remembered across a reconnect are the sessions most recently subscribed
    /// through this client (unsubscribe removes them).
    pub async fn connect_ws_with_reconnect(&self) -> Result<(), ClientError> {
        self.stop_socket().await;
        {
            let mut state = self.inner.state.write().await;
            state.connection.status = ConnectionStatus::Connecting;
            state.connection.last_error = None;
            state.connection.reconnect_attempt = 0;
        }
        let receiver = match self.inner.open_ws_socket().await {
            Ok(receiver) => receiver,
            Err(err) => {
                self.inner.set_disconnected(err.to_string()).await;
                return Err(err);
            }
        };
        {
            let mut state = self.inner.state.write().await;
            state.connection.status = ConnectionStatus::Connected;
            state.connection.last_connected_at = Some(now_ms());
            state.connection.reconnect_attempt = 0;
        }
        self.inner.reconnect_enabled.store(true, Ordering::SeqCst);
        let inner = self.inner.clone();
        let handle = runtime::spawn(async move {
            run_reconnect_supervisor(inner, Some(receiver)).await;
        });
        {
            let mut task = self
                .inner
                .ws_task
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            *task = Some(handle);
        }
        self.inner.send_client_state().await;
        Ok(())
    }

    /// Like [`BerryClient::connect_ws_with_reconnect`] but tolerates a failed
    /// first attempt: the same supervisor keeps retrying with backoff and
    /// reports progress through `Disconnected` / `Connected` notifications
    /// (`Reconnecting` is the connection status in between). Use this when the
    /// process starts before the network is up (e.g. a browser page opening
    /// while the hub is unreachable).
    pub async fn connect_ws_persistent(&self) -> Result<(), ClientError> {
        self.stop_socket().await;
        {
            let mut state = self.inner.state.write().await;
            state.connection.status = ConnectionStatus::Connecting;
            state.connection.last_error = None;
            state.connection.reconnect_attempt = 0;
        }
        match self.inner.open_ws_socket().await {
            Ok(receiver) => {
                {
                    let mut state = self.inner.state.write().await;
                    state.connection.status = ConnectionStatus::Connected;
                    state.connection.last_connected_at = Some(now_ms());
                    state.connection.reconnect_attempt = 0;
                }
                self.inner.reconnect_enabled.store(true, Ordering::SeqCst);
                let inner = self.inner.clone();
                let handle = runtime::spawn(async move {
                    run_reconnect_supervisor(inner, Some(receiver)).await;
                });
                {
                    let mut task = self
                        .inner
                        .ws_task
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner());
                    *task = Some(handle);
                }
                self.inner.send_client_state().await;
                Ok(())
            }
            Err(err) => {
                // Same state a dropped connection leaves: retrying in the
                // background, the error reported once as `Disconnected` and
                // `Error` so a first failure is visible, not hidden as
                // "reconnecting".
                let message = err.to_string();
                self.inner.set_disconnected(message.clone()).await;
                self.inner.notify(ClientNotification::Error { message });
                self.inner.reconnect_enabled.store(true, Ordering::SeqCst);
                let inner = self.inner.clone();
                let handle = runtime::spawn(async move {
                    run_reconnect_supervisor(inner, None).await;
                });
                {
                    let mut task = self
                        .inner
                        .ws_task
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner());
                    *task = Some(handle);
                }
                Ok(())
            }
        }
    }

    /// Close the WebSocket, stop the read loop (and any reconnect supervisor),
    /// and keep it closed.
    pub async fn disconnect_ws(&self) {
        self.stop_socket().await;
        {
            let mut state = self.inner.state.write().await;
            state.connection.status = ConnectionStatus::Disconnected;
        }
        self.inner.notify(ClientNotification::Disconnected {
            message: "disconnected".to_string(),
        });
    }

    /// Stop all background activity: disconnect the WebSocket (ending the
    /// reconnect supervisor) and abort every background SSE task. Emits the
    /// same `Disconnected` notification as [`BerryClient::disconnect_ws`].
    pub async fn shutdown(&self) {
        self.disconnect_ws().await;
        let tasks: Vec<SseTask> = {
            let mut tasks = self
                .inner
                .sse_tasks
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            tasks.drain().map(|(_, task)| task).collect()
        };
        for task in tasks {
            task.cancel();
        }
    }

    /// Send a `client.subscribe` request (`{sessionId, after?}`) and remember
    /// the session so `connect_ws_with_reconnect` re-subscribes it after a
    /// reconnect.
    pub async fn ws_subscribe(
        &self,
        session_id: &str,
        after: Option<EventCursor>,
    ) -> Result<String, ClientError> {
        let params = serde_json::to_value(ClientSubscribeParams {
            session_id: session_id.to_string(),
            after,
        })
        .map_err(|err| ClientError::Protocol(format!("failed to encode subscribe: {err}")))?;
        let request_id = {
            let mut guard = self.inner.ws_sender.lock().await;
            let sender = guard.as_mut().ok_or(ClientError::NotConnected)?;
            sender
                .send_request(methods::CLIENT_SUBSCRIBE, params)
                .await?
        };
        self.inner.track_subscription(session_id);
        Ok(request_id)
    }

    /// Send a `client.unsubscribe` request (`{sessionId}`) and forget the
    /// remembered subscription.
    pub async fn ws_unsubscribe(&self, session_id: &str) -> Result<String, ClientError> {
        let request_id = {
            let mut guard = self.inner.ws_sender.lock().await;
            let sender = guard.as_mut().ok_or(ClientError::NotConnected)?;
            sender
                .send_request(
                    methods::CLIENT_UNSUBSCRIBE,
                    serde_json::json!({ "sessionId": session_id }),
                )
                .await?
        };
        self.inner.untrack_subscription(session_id);
        Ok(request_id)
    }

    /// Send a `client.ping` request.
    pub async fn ws_ping(&self) -> Result<String, ClientError> {
        let mut guard = self.inner.ws_sender.lock().await;
        let sender = guard.as_mut().ok_or(ClientError::NotConnected)?;
        sender
            .send_request(methods::CLIENT_PING, serde_json::json!({}))
            .await
    }

    /// Send an arbitrary notification frame over the WebSocket.
    pub async fn ws_send_notification(
        &self,
        method: &str,
        params: Value,
    ) -> Result<(), ClientError> {
        let mut guard = self.inner.ws_sender.lock().await;
        let sender = guard.as_mut().ok_or(ClientError::NotConnected)?;
        sender.send_notification(method, params).await
    }

    /// Open a session: sends `client.subscribe`. When `after` is `None` and a
    /// cursor for the session is already known locally, that cursor is used
    /// (resume from where we are); otherwise the hub replays from the start of
    /// the epoch (its `client.subscribe` handler performs the paginated
    /// replay itself). Returns the request id.
    pub async fn open_session(
        &self,
        session_id: &str,
        after: Option<EventCursor>,
    ) -> Result<String, ClientError> {
        let effective_after = match after {
            Some(cursor) => Some(cursor),
            None => {
                let state = self.inner.state.read().await;
                state.sessions.get(session_id).and_then(|s| s.cursor)
            }
        };
        self.ws_subscribe(session_id, effective_after).await
    }

    /// Optional REST catch-up: page through `GET /sessions/:id/events` from
    /// `after` and feed each event through the state machine. Use this when
    /// WS replay is unavailable or before subscribing. On
    /// `snapshot_required`, flags `needs_resync` and reports the reason.
    pub async fn replay_session(
        &self,
        session_id: &str,
        after: Option<EventCursor>,
        max_pages: usize,
    ) -> Result<ReplayReport, ClientError> {
        let mut cursor = after;
        let mut applied = 0usize;
        let mut pages = 0usize;
        let mut snapshot_required = None;
        while pages < max_pages {
            let page = self
                .inner
                .rest
                .list_events(session_id, cursor, Some(500))
                .await?;
            pages += 1;
            if page.kind == EventBatchKind::SnapshotRequired {
                let reason = page
                    .reason
                    .unwrap_or_else(|| "snapshot_required".to_string());
                let _ = self.inner.mark_snapshot_required(session_id, &reason).await;
                snapshot_required = Some(reason);
                break;
            }
            applied += page.events.len();
            for event in &page.events {
                let _ = self.inner.apply_event(event).await;
            }
            if let Some(next) = page.next_cursor {
                cursor = Some(next);
            }
            if !page.has_more {
                break;
            }
        }
        Ok(ReplayReport {
            applied,
            pages,
            cursor,
            snapshot_required,
        })
    }

    // -- SSE fallback channel -----------------------------------------------

    /// Open the SSE event stream for `session_id` and hand back the raw
    /// [`SseStream`] (caller drives frames manually). When `after` is `None`
    /// and a local cursor is known for the session, that cursor is used.
    #[cfg(not(target_arch = "wasm32"))]
    pub async fn open_session_sse(
        &self,
        session_id: &str,
        after: Option<EventCursor>,
    ) -> Result<SseStream, ClientError> {
        let effective_after = match after {
            Some(cursor) => Some(cursor),
            None => {
                let state = self.inner.state.read().await;
                state.sessions.get(session_id).and_then(|s| s.cursor)
            }
        };
        SseClient::connect(
            &self.inner.config.http_url,
            self.inner.config.client_token.as_deref(),
            session_id,
            effective_after,
        )
        .await
    }

    /// Open an SSE stream for `session_id` and consume it in a background task
    /// (the SSE fallback equivalent of `connect_ws` + `open_session`):
    /// `berry-event` frames are applied to the state machine and emit
    /// `StateChanges`; `snapshot-required` marks the session `needs_resync`.
    /// A previous SSE task for the same session is stopped. The task ends when
    /// the stream ends; stop it early with [`BerryClient::disconnect_sse`].
    ///
    /// Note: unlike the WS channel, SSE does not emit `Connected` /
    /// `Disconnected` notifications or touch `connection.status`, and does not
    /// reconnect automatically (re-open the stream on demand). Use
    /// [`BerryClient::connect_sse_with_reconnect`] for the reconnecting
    /// variant.
    #[cfg(not(target_arch = "wasm32"))]
    pub async fn connect_sse(
        &self,
        session_id: &str,
        after: Option<EventCursor>,
    ) -> Result<(), ClientError> {
        let mut stream = self.open_session_sse(session_id, after).await?;
        let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
        let inner = self.inner.clone();
        let handle = runtime::spawn(async move {
            loop {
                let frame = tokio::select! {
                    _ = wait_sse_stop(&mut stop_rx) => return,
                    frame = stream.next() => frame,
                };
                let Some(frame) = frame else { return };
                match frame {
                    SseFrame::Event(event) => {
                        let _ = inner.apply_event(&event).await;
                    }
                    SseFrame::SnapshotRequired { session_id, reason } => {
                        let _ = inner.mark_snapshot_required(&session_id, &reason).await;
                    }
                }
            }
        });
        self.replace_sse_task(session_id, handle, stop_tx);
        Ok(())
    }

    /// Like [`BerryClient::connect_sse`], but keeps the SSE fallback stream
    /// alive across drops: the background task consumes `berry-event` frames
    /// into the state machine, and when the stream ends (EOF or read error)
    /// it waits [`BerryClientConfig::reconnect_base_delay_ms`]-based
    /// exponential backoff and re-opens the stream **resuming after the last
    /// applied cursor** (the session's local cursor; when no event was ever
    /// applied yet, the original `after`, or the known local cursor when
    /// `after` was `None`). The resume cursor is sent as `?after=` and
    /// `Last-Event-ID` by [`SseClient::connect`].
    ///
    /// A `snapshot-required` frame flags `needsResync` and stops the task:
    /// reconnecting with the stale cursor would just loop, so the caller is
    /// expected to pull a snapshot (`sync_from_snapshot` / `apply_snapshot`)
    /// and call `connect_sse_with_reconnect` again if live streaming is still
    /// wanted.
    ///
    /// The initial connection is opened synchronously (errors return here, like
    /// `connect_sse`). A previous SSE task for the same session is stopped and
    /// replaced. Stop the task with [`BerryClient::disconnect_sse`] or
    /// [`BerryClient::shutdown`]; both are cooperative (`select!` on a stop
    /// signal) with task abort as a backstop. Like `connect_sse`, SSE does not
    /// touch `connection.status` or emit `Connected` / `Disconnected`
    /// notifications.
    #[cfg(not(target_arch = "wasm32"))]
    pub async fn connect_sse_with_reconnect(
        &self,
        session_id: &str,
        after: Option<EventCursor>,
    ) -> Result<(), ClientError> {
        self.disconnect_sse(session_id).await;
        let effective_after = match after {
            Some(cursor) => Some(cursor),
            None => {
                let state = self.inner.state.read().await;
                state.sessions.get(session_id).and_then(|s| s.cursor)
            }
        };
        let stream = SseClient::connect(
            &self.inner.config.http_url,
            self.inner.config.client_token.as_deref(),
            session_id,
            effective_after,
        )
        .await?;
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        let inner = self.inner.clone();
        let sid = session_id.to_string();
        let handle = runtime::spawn(async move {
            run_sse_reconnect(inner, sid, stream, effective_after, stop_rx).await;
        });
        self.replace_sse_task(session_id, handle, stop_tx);
        Ok(())
    }

    /// Stop the background SSE task for `session_id`, if any.
    pub async fn disconnect_sse(&self, session_id: &str) {
        let task = self
            .inner
            .sse_tasks
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(session_id);
        if let Some(task) = task {
            task.cancel();
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn replace_sse_task(
        &self,
        session_id: &str,
        handle: TaskHandle,
        stop: tokio::sync::watch::Sender<bool>,
    ) {
        let previous = self
            .inner
            .sse_tasks
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(session_id.to_string(), SseTask { handle, stop });
        if let Some(previous) = previous {
            previous.cancel();
        }
    }

    // -- persistence --------------------------------------------------------

    /// Load persisted state from the configured storage backend, if any.
    /// Returns `true` when state existed. Connection status is reset to
    /// `disconnected` (no socket is open yet).
    pub async fn load_persisted_state(&self) -> Result<bool, ClientError> {
        let Some(storage) = self.inner.storage() else {
            return Ok(false);
        };
        let Some(mut loaded) = storage.load_state()? else {
            return Ok(false);
        };
        loaded.connection.status = ConnectionStatus::Disconnected;
        let mut state = self.inner.state.write().await;
        *state = loaded;
        Ok(true)
    }

    /// Persist the whole client state to the configured storage backend.
    pub async fn save_persisted_state(&self) -> Result<(), ClientError> {
        let Some(storage) = self.inner.storage() else {
            return Ok(());
        };
        let state = self.inner.state.read().await.clone();
        storage.save_state(&state)
    }

    // -- internals ----------------------------------------------------------

    fn next_client_message_id(&self) -> String {
        let counter = self.inner.local_counter.fetch_add(1, Ordering::SeqCst);
        format!("cm_{}_{}", now_ms(), counter)
    }

    /// One REST prompt attempt; on success records the optimistic user
    /// message in the local timeline (upserted by `clientMessageId`),
    /// persists it and notifies changes.
    ///
    /// Works for both `dispatched` and `queued` acks: when the hub queues the
    /// prompt it also emits `prompt.queued` carrying the same
    /// `clientMessageId` + text, which runs through `ensure_user_message`
    /// (`localId`/`id` upsert), so the optimistic row is not duplicated
    /// regardless of whether the event lands before or after this response.
    async fn send_prompt_once(
        &self,
        session_id: &str,
        prompt: &str,
        client_message_id: &str,
        command_id: Option<&str>,
        attachments: Option<&[AttachmentRef]>,
    ) -> Result<PromptAck, ClientError> {
        let ack = self
            .inner
            .rest
            .prompt(
                session_id,
                prompt,
                Some(client_message_id),
                command_id,
                attachments,
            )
            .await?;
        if ack.is_queued() {
            tracing::debug!(
                session_id,
                client_message_id,
                "prompt queued behind active turn; prompt.queued will upsert the same row"
            );
        }
        let changes = {
            let mut state = self.inner.state.write().await;
            append_local_user_message(&mut state, session_id, client_message_id, prompt)
        };
        if self.inner.has_storage() {
            let session = {
                self.inner
                    .state
                    .read()
                    .await
                    .sessions
                    .get(session_id)
                    .cloned()
            };
            if let Some(session) = session {
                self.inner.persist_session(&session);
            }
        }
        self.inner.notify_changes(changes);
        Ok(ack)
    }

    async fn stop_socket(&self) {
        self.inner.reconnect_enabled.store(false, Ordering::SeqCst);
        self.inner.reconnect_stop.notify_waiters();
        let handle = {
            let mut task = self
                .inner
                .ws_task
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            task.take()
        };
        if let Some(handle) = handle {
            handle.abort();
        }
        let sender = {
            let mut guard = self.inner.ws_sender.lock().await;
            guard.take()
        };
        if let Some(mut sender) = sender {
            let _ = sender.close().await;
        }
    }
}

// ---------------------------------------------------------------------------
// Read loop + WS application-level heartbeat
// ---------------------------------------------------------------------------

/// Application-level heartbeat state for one WS connection.
#[derive(Debug)]
struct WsPingState {
    interval: Duration,
    /// Time allowed between sending `client.ping` and receiving any frame
    /// (`2 * interval`).
    timeout: Duration,
    next_ping_at: runtime::Instant,
    ping_sent_at: Option<runtime::Instant>,
}

enum PingTick {
    SendPing,
    TimedOut,
    Idle,
}

impl WsPingState {
    fn new(interval: Duration) -> Self {
        let now = runtime::Instant::now();
        Self {
            interval,
            timeout: interval.saturating_mul(2),
            next_ping_at: now + interval,
            ping_sent_at: None,
        }
    }

    fn next_deadline(&self) -> runtime::Instant {
        match self.ping_sent_at {
            Some(sent) => sent + self.timeout,
            None => self.next_ping_at,
        }
    }

    fn on_deadline(&mut self) -> PingTick {
        let now = runtime::Instant::now();
        if let Some(sent) = self.ping_sent_at {
            if now >= sent + self.timeout {
                PingTick::TimedOut
            } else {
                PingTick::Idle
            }
        } else if now >= self.next_ping_at {
            self.ping_sent_at = Some(now);
            self.next_ping_at = now + self.interval;
            PingTick::SendPing
        } else {
            PingTick::Idle
        }
    }

    fn on_frame(&mut self) {
        // Any inbound frame (`hub.pong`, `hub.event`, `hub.welcome`, ...)
        // proves the link is alive and clears the outstanding ping.
        self.ping_sent_at = None;
    }
}

/// The first resync reason a live event's changes ask for, if any. A stream
/// whose deltas did not line up (`stream_desync` / `stream_offset_mismatch`)
/// is caught up by the stream tail itself, not by a full snapshot reload.
fn resync_reason_from_changes(changes: &[StateChange], session_id: &str) -> Option<String> {
    for change in changes {
        match change {
            StateChange::StreamDesync { .. } => continue,
            StateChange::NeedsResync {
                session_id: changed,
                reason,
            } if changed == session_id => {
                if reason.starts_with("stream_offset_mismatch") {
                    continue;
                }
                return Some(if reason.is_empty() {
                    "needs_resync".to_string()
                } else {
                    reason.clone()
                });
            }
            _ => {}
        }
    }
    None
}

async fn run_read_loop(inner: Arc<BerryClientInner>, receiver: WsReceiver) -> String {
    run_read_loop_with_ping(inner, receiver, None).await
}

async fn run_read_loop_with_ping(
    inner: Arc<BerryClientInner>,
    mut receiver: WsReceiver,
    mut ping: Option<WsPingState>,
) -> String {
    // A socket that opens but never says `hub.welcome` is not a live hub:
    // bound the handshake so the page learns instead of waiting forever.
    let mut welcomed = false;
    let welcome_deadline = runtime::Instant::now() + crate::frame::WS_WELCOME_TIMEOUT;
    loop {
        let frame_result = if let Some(state) = ping.as_ref() {
            let deadline = if welcomed {
                state.next_deadline()
            } else {
                state.next_deadline().min(welcome_deadline)
            };
            tokio::select! {
                biased;
                frame = receiver.recv_frame() => Some(frame),
                _ = runtime::sleep_until(deadline) => None,
            }
        } else if !welcomed {
            match runtime::timeout(
                welcome_deadline.saturating_duration_since(runtime::Instant::now()),
                receiver.recv_frame(),
            )
            .await
            {
                Ok(frame) => Some(frame),
                Err(()) => return "websocket welcome timed out".to_string(),
            }
        } else {
            Some(receiver.recv_frame().await)
        };
        let Some(frame_result) = frame_result else {
            if !welcomed && runtime::Instant::now() >= welcome_deadline {
                return "websocket welcome timed out".to_string();
            }
            let state = ping
                .as_mut()
                .expect("deadline tick only occurs while heartbeat is enabled");
            match state.on_deadline() {
                PingTick::SendPing => {
                    if let Err(err) = inner.send_ws_ping().await {
                        return format!("heartbeat ping failed: {err}");
                    }
                }
                PingTick::TimedOut => {
                    return format!(
                        "websocket heartbeat timed out: no frame within {}ms after client.ping",
                        state.timeout.as_millis()
                    );
                }
                PingTick::Idle => {}
            }
            continue;
        };
        match frame_result {
            Ok(Some(frame)) => {
                if let Some(state) = ping.as_mut() {
                    state.on_frame();
                }
                inner.notify(ClientNotification::HubFrame {
                    frame: frame.clone(),
                });
                match frame {
                    HubFrame::Welcome(welcome) => {
                        welcomed = true;
                        inner.set_welcome(&welcome).await
                    }
                    HubFrame::Event(notification) => {
                        let changes = inner.apply_live_event(&notification.event).await;
                        let session_id = &notification.event.session_id;
                        if let Some(reason) = resync_reason_from_changes(&changes, session_id)
                            && inner.is_subscribed(session_id)
                        {
                            inner.resync_subscribed(session_id, &reason).await;
                        }
                    }
                    HubFrame::SnapshotRequired(required) => {
                        let _ = inner
                            .mark_snapshot_required(&required.session_id, &required.reason)
                            .await;
                        if inner.is_subscribed(&required.session_id) {
                            inner
                                .resync_subscribed(&required.session_id, &required.reason)
                                .await;
                        }
                    }
                    HubFrame::EventGap {
                        session_id: Some(session_id),
                        ..
                    } => {
                        let _ = inner.mark_snapshot_required(&session_id, "event_gap").await;
                        if inner.is_subscribed(&session_id) {
                            inner.resync_subscribed(&session_id, "event_gap").await;
                        }
                    }
                    HubFrame::ScopeSubscribed { namespace } => {
                        inner.notify(ClientNotification::ScopeSubscribed { namespace });
                    }
                    HubFrame::SessionsChanged(notice) => {
                        inner.notify(ClientNotification::SessionsChanged {
                            sessions: notice.sessions,
                        });
                    }
                    HubFrame::BotsChanged(notice) => {
                        inner.notify(ClientNotification::BotsChanged {
                            changes: notice.changes,
                        });
                    }
                    HubFrame::Error(err) => {
                        inner.notify(ClientNotification::Error {
                            message: format!("{}: {}", err.code, err.message),
                        });
                    }
                    _ => {}
                }
            }
            Ok(None) => return "websocket closed".to_string(),
            Err(err) => return err.to_string(),
        }
    }
}

// ---------------------------------------------------------------------------
// SSE reconnect loop
// ---------------------------------------------------------------------------

/// Resolve when the SSE task's stop flag flips to `true` (returns immediately
/// when it already is `true`).
#[cfg(not(target_arch = "wasm32"))]
async fn wait_sse_stop(stop: &mut tokio::sync::watch::Receiver<bool>) {
    let _ = stop.wait_for(|stopped| *stopped).await;
}

/// Background task behind [`BerryClient::connect_sse_with_reconnect`].
///
/// Consumes `stream` (the already-opened initial connection) until it ends,
/// reconnects with exponential backoff resuming after the last applied cursor,
/// and stops on `snapshot-required` or the stop signal.
#[cfg(not(target_arch = "wasm32"))]
async fn run_sse_reconnect(
    inner: Arc<BerryClientInner>,
    session_id: String,
    mut stream: SseStream,
    initial_after: Option<EventCursor>,
    mut stop_rx: tokio::sync::watch::Receiver<bool>,
) {
    let mut resume_after = initial_after;
    let mut attempt: u32 = 0;
    loop {
        let mut snapshot_required = false;
        loop {
            let frame = tokio::select! {
                biased;
                _ = wait_sse_stop(&mut stop_rx) => return,
                frame = stream.next() => frame,
            };
            let Some(frame) = frame else { break };
            match frame {
                SseFrame::Event(event) => {
                    let _ = inner.apply_event(&event).await;
                    if let Some(cursor) = inner.session_cursor(&session_id).await {
                        resume_after = Some(cursor);
                    }
                    attempt = 0;
                }
                SseFrame::SnapshotRequired {
                    session_id: required_session_id,
                    reason,
                } => {
                    let _ = inner
                        .mark_snapshot_required(&required_session_id, &reason)
                        .await;
                    snapshot_required = true;
                    break;
                }
            }
        }
        if snapshot_required {
            // Reconnecting with the stale cursor would just trigger another
            // `snapshot-required`; wait for the caller to resync and re-open.
            tracing::debug!(
                session_id = %session_id,
                "SSE snapshot-required stops the reconnect loop until resynced"
            );
            return;
        }
        if *stop_rx.borrow() {
            return;
        }
        // Stream ended (EOF or read error): reconnect with backoff, resuming
        // after the last applied cursor (or the original `after`).
        loop {
            let delay = inner.reconnect_delay(attempt);
            tokio::select! {
                biased;
                _ = wait_sse_stop(&mut stop_rx) => return,
                _ = runtime::sleep(delay) => {}
            }
            if *stop_rx.borrow() {
                return;
            }
            match SseClient::connect(
                &inner.config.http_url,
                inner.config.client_token.as_deref(),
                &session_id,
                resume_after,
            )
            .await
            {
                Ok(next) => {
                    attempt = 0;
                    stream = next;
                    break;
                }
                Err(err) => {
                    tracing::warn!(
                        error = %err,
                        session_id = %session_id,
                        attempt,
                        "SSE reconnect attempt failed"
                    );
                    attempt = attempt.saturating_add(1);
                }
            }
        }
    }
}

/// Background supervisor used by [`BerryClient::connect_ws_with_reconnect`]:
/// runs the WS read loop (with application-level heartbeat), and whenever it
/// ends while reconnecting is enabled, backs off exponentially, reconnects
/// (re-sending `client.hello`) and re-subscribes all remembered sessions with
/// their local cursors.
async fn run_reconnect_supervisor(inner: Arc<BerryClientInner>, mut receiver: Option<WsReceiver>) {
    let mut attempt: u32 = 0;
    let ping_interval = inner.config.ws_ping_interval();
    loop {
        if let Some(connected) = receiver.take() {
            let message = {
                let read = run_read_loop_with_ping(
                    inner.clone(),
                    connected,
                    ping_interval.map(WsPingState::new),
                );
                tokio::pin!(read);
                tokio::select! {
                    _ = inner.reconnect_stop.notified() => return,
                    message = &mut read => message,
                }
            };
            inner.set_disconnected(message).await;
            if !inner.reconnect_enabled.load(Ordering::SeqCst) {
                return;
            }
        }
        loop {
            let delay = inner.reconnect_delay(attempt);
            {
                let mut state = inner.state.write().await;
                state.connection.status = ConnectionStatus::Reconnecting;
                state.connection.reconnect_attempt = attempt.saturating_add(1);
            }
            tokio::select! {
                _ = inner.reconnect_stop.notified() => return,
                _ = runtime::sleep(delay) => {}
            }
            if !inner.reconnect_enabled.load(Ordering::SeqCst) {
                return;
            }
            match inner.open_ws_socket().await {
                Ok(next_receiver) => {
                    attempt = 0;
                    {
                        let mut state = inner.state.write().await;
                        state.connection.status = ConnectionStatus::Connected;
                        state.connection.last_connected_at = Some(now_ms());
                        state.connection.reconnect_attempt = 0;
                        state.connection.last_error = None;
                    }
                    inner.resubscribe_all().await;
                    receiver = Some(next_receiver);
                    break;
                }
                Err(err) => {
                    tracing::warn!(error = %err, attempt, "ws reconnect attempt failed");
                    {
                        let mut state = inner.state.write().await;
                        state.connection.last_error = Some(err.to_string());
                    }
                    attempt = attempt.saturating_add(1);
                }
            }
        }
    }
}

impl BerryClientInner {
    /// Open a fresh WS connection and send `client.hello` (storing the
    /// sender in `ws_sender`). Connection status bookkeeping is left to the
    /// caller.
    async fn open_ws_socket(&self) -> Result<WsReceiver, ClientError> {
        let url = ws_url_with_token(&self.config.ws_url, self.config.client_token.as_deref());
        let (mut sender, receiver) = connect_split(&url).await?;
        let hello = HubHello {
            protocol_version: PROTOCOL_VERSION,
            api_version: API_VERSION,
            client_kind: "client".to_string(),
            client_version: self.config.client_version.clone(),
            capabilities: None,
            token: self.config.client_token.clone(),
        };
        let params = serde_json::to_value(&hello)
            .map_err(|err| ClientError::Protocol(format!("failed to encode hello: {err}")))?;
        sender.send_request(methods::CLIENT_HELLO, params).await?;
        {
            let mut guard = self.ws_sender.lock().await;
            *guard = Some(sender);
        }
        Ok(receiver)
    }

    /// Re-send `client.subscribe` for every remembered session, resuming from
    /// each session's local cursor, then the scope subscription and
    /// visibility (connection-scoped notifications).
    async fn resubscribe_all(&self) {
        let sessions: Vec<String> = {
            let guard = self
                .ws_subscriptions
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            guard.iter().cloned().collect()
        };
        if !sessions.is_empty() {
            let requests: Vec<(String, Option<EventCursor>)> = {
                let state = self.state.read().await;
                sessions
                    .into_iter()
                    .map(|session_id| {
                        let after = state.sessions.get(&session_id).and_then(|s| s.cursor);
                        (session_id, after)
                    })
                    .collect()
            };
            let mut guard = self.ws_sender.lock().await;
            if let Some(sender) = guard.as_mut() {
                for (session_id, after) in requests {
                    let params = match serde_json::to_value(ClientSubscribeParams {
                        session_id: session_id.clone(),
                        after,
                    }) {
                        Ok(params) => params,
                        Err(err) => {
                            tracing::warn!(
                                error = %err,
                                session_id = %session_id,
                                "failed to encode resubscribe"
                            );
                            continue;
                        }
                    };
                    if let Err(err) = sender.send_request(methods::CLIENT_SUBSCRIBE, params).await {
                        tracing::warn!(
                            error = %err,
                            session_id = %session_id,
                            "failed to resubscribe after reconnect"
                        );
                        break;
                    }
                }
            }
        }
        self.send_client_state().await;
    }

    /// Send an application-level `client.ping` request over the current WS
    /// connection (used by the heartbeat read loop).
    async fn send_ws_ping(&self) -> Result<(), ClientError> {
        let mut guard = self.ws_sender.lock().await;
        let sender = guard.as_mut().ok_or(ClientError::NotConnected)?;
        sender
            .send_request(methods::CLIENT_PING, serde_json::json!({}))
            .await?;
        Ok(())
    }

    /// Cursor of the last applied event for `session_id`, if known.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    async fn session_cursor(&self, session_id: &str) -> Option<EventCursor> {
        let state = self.state.read().await;
        state
            .sessions
            .get(session_id)
            .and_then(|session| session.cursor)
    }

    fn reconnect_delay(&self, attempt: u32) -> Duration {
        match self.config.reconnect_base_delay_ms {
            Some(base) => {
                let factor = 1u64 << attempt.min(16);
                Duration::from_millis(
                    base.saturating_mul(factor)
                        .min(crate::frame::RECONNECT_MAX_DELAY_MS),
                )
            }
            None => crate::frame::reconnect_delay(attempt),
        }
    }

    fn track_subscription(&self, session_id: &str) {
        self.ws_subscriptions
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(session_id.to_string());
    }

    fn untrack_subscription(&self, session_id: &str) {
        self.ws_subscriptions
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(session_id);
    }

    fn outbox_entry(&self, client_message_id: &str) -> Option<OutboxEntry> {
        self.outbox
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .iter()
            .find(|entry| entry.client_message_id == client_message_id)
            .cloned()
    }

    fn enqueue_outbox(&self, entry: OutboxEntry) {
        {
            let mut outbox = self
                .outbox
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            if let Some(existing) = outbox
                .iter_mut()
                .find(|item| item.client_message_id == entry.client_message_id)
            {
                existing.session_id = entry.session_id;
                existing.prompt = entry.prompt;
                existing.last_error = entry.last_error;
                existing.attempts = existing.attempts.saturating_add(1);
            } else {
                outbox.push(entry);
            }
        }
        self.persist_outbox();
    }

    fn remove_outbox(&self, client_message_id: &str) {
        {
            let mut outbox = self
                .outbox
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            outbox.retain(|entry| entry.client_message_id != client_message_id);
        }
        self.persist_outbox();
    }

    fn record_outbox_failure(&self, client_message_id: &str, error: &str) {
        {
            let mut outbox = self
                .outbox
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            if let Some(entry) = outbox
                .iter_mut()
                .find(|entry| entry.client_message_id == client_message_id)
            {
                entry.attempts = entry.attempts.saturating_add(1);
                entry.last_error = Some(error.to_string());
            }
        }
        self.persist_outbox();
    }

    /// Write the current outbox snapshot to the configured storage backend,
    /// if any. Best-effort: backends log their own failures and the in-memory
    /// outbox is never rolled back because of a storage error.
    fn persist_outbox(&self) {
        let Some(storage) = self.storage() else {
            return;
        };
        let entries = self
            .outbox
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        storage.save_outbox(&entries);
    }

    fn storage(&self) -> Option<Arc<dyn ClientStorage>> {
        self.storage
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone()
    }

    fn has_storage(&self) -> bool {
        self.storage
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_some()
    }

    fn persist_session(&self, session: &SessionState) {
        if let Some(storage) = self.storage()
            && let Err(err) = storage.save_session(session)
        {
            tracing::warn!(
                error = %err,
                session_id = %session.session_id,
                "failed to persist session state"
            );
        }
    }

    fn notify(&self, notification: ClientNotification) {
        // Broadcast first (cheap clone), then hand the owned value to the
        // listener callback outside any lock so callbacks may re-enter.
        let _ = self.broadcast.send(notification.clone());
        let listener = self
            .listener
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        if let Some(listener) = listener {
            listener(notification);
        }
    }

    fn notify_changes(&self, changes: Vec<StateChange>) {
        if !changes.is_empty() {
            self.notify(ClientNotification::StateChanges { changes });
        }
    }

    /// Apply one event on a non-live path (direct API / REST replay):
    /// notifies the resulting `StateChanges`.
    async fn apply_event(&self, event: &BerryEvent) -> Vec<StateChange> {
        let should_persist = self.has_storage();
        let (changes, session) = {
            let mut state = self.state.write().await;
            let changes = apply_event(&mut state, event);
            let session = if should_persist {
                state.sessions.get(&event.session_id).cloned()
            } else {
                None
            };
            (changes, session)
        };
        if let Some(session) = session {
            self.persist_session(&session);
        }
        self.notify_changes(changes.clone());
        changes
    }

    /// Apply one live `hub.event`: state machine + persistence, then notify
    /// `ClientNotification::Event` (event + its changes) — live events do not
    /// also emit `StateChanges`, so subscribers see each change once.
    ///
    /// Wave 5 (`k2k3-1`): avoid deep-cloning the entire `SessionState` when no
    /// storage backend is configured or on high-frequency ephemeral streaming
    /// deltas (`MessageDelta` / `ThinkingDelta` / `UsageThinking`); settled,
    /// tool, and terminal events still persist durably.
    async fn apply_live_event(&self, event: &BerryEvent) -> Vec<StateChange> {
        let is_ephemeral_delta = matches!(
            event.payload,
            berry_protocol::BerryEventPayload::MessageDelta { .. }
                | berry_protocol::BerryEventPayload::ThinkingDelta { .. }
                | berry_protocol::BerryEventPayload::UsageThinking { .. }
        );
        let should_persist = self.has_storage() && !is_ephemeral_delta;
        let (changes, session) = {
            let mut state = self.state.write().await;
            let changes = apply_event(&mut state, event);
            let session = if should_persist {
                state.sessions.get(&event.session_id).cloned()
            } else {
                None
            };
            (changes, session)
        };
        if let Some(session) = session {
            self.persist_session(&session);
        }
        self.notify(ClientNotification::Event {
            session_id: event.session_id.clone(),
            event: Box::new(event.clone()),
            changes: changes.clone(),
        });
        changes
    }

    fn is_subscribed(&self, session_id: &str) -> bool {
        self.ws_subscriptions
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .contains(session_id)
    }

    /// Fetch the hub snapshot for `session_id` with `limit` and apply it to
    /// the state machine under one state lock; persists and notifies changes.
    async fn fetch_and_apply_snapshot(
        &self,
        session_id: &str,
        limit: Option<u32>,
    ) -> Result<SnapshotSyncOutcome, ClientError> {
        let snapshot = self.rest.fetch_snapshot(session_id, limit).await?;
        let (changes, applied) = {
            let mut state = self.state.write().await;
            apply_remote_snapshot(&mut state, session_id, &snapshot)
                .map_err(|err| ClientError::Protocol(err.to_string()))?
        };
        if self.has_storage() {
            let session = { self.state.read().await.sessions.get(session_id).cloned() };
            if let Some(session) = session {
                self.persist_session(&session);
            }
        }
        self.notify_changes(changes.clone());
        Ok(SnapshotSyncOutcome {
            session: snapshot.session,
            cursor: snapshot.cursor,
            recent_events: snapshot.recent_events,
            state: snapshot.state,
            changes,
            applied,
        })
    }

    /// Automatic resync of a subscribed session: apply a fresh snapshot, then
    /// re-subscribe from the new cursor. Failures are logged and leave the
    /// session flagged `needs_resync` for the next trigger.
    async fn resync_subscribed(&self, session_id: &str, reason: &str) {
        let limit = self.config.snapshot_event_limit();
        if let Err(err) = self.fetch_and_apply_snapshot(session_id, Some(limit)).await {
            tracing::warn!(
                error = %err,
                session_id,
                reason,
                "automatic snapshot resync failed"
            );
            return;
        }
        self.resubscribe_session(session_id).await;
    }

    /// Re-send `client.subscribe` for one session from its current local cursor.
    async fn resubscribe_session(&self, session_id: &str) {
        let after = {
            let state = self.state.read().await;
            state.sessions.get(session_id).and_then(|s| s.cursor)
        };
        let params = match serde_json::to_value(ClientSubscribeParams {
            session_id: session_id.to_string(),
            after,
        }) {
            Ok(params) => params,
            Err(err) => {
                tracing::warn!(error = %err, session_id, "failed to encode resubscribe");
                return;
            }
        };
        let mut guard = self.ws_sender.lock().await;
        if let Some(sender) = guard.as_mut()
            && let Err(err) = sender.send_request(methods::CLIENT_SUBSCRIBE, params).await
        {
            tracing::warn!(error = %err, session_id, "failed to resubscribe after resync");
        }
    }

    /// Send a notification frame when a socket is open (no-op otherwise).
    async fn send_notification_if_connected(
        &self,
        method: &str,
        params: Value,
    ) -> Result<(), ClientError> {
        let mut guard = self.ws_sender.lock().await;
        if let Some(sender) = guard.as_mut() {
            sender.send_notification(method, params).await?;
        }
        Ok(())
    }

    /// Re-send the connection-scoped notifications (`client.subscribe` scope
    /// namespace + `client.visibility`) after a connect / reconnect.
    async fn send_client_state(&self) {
        let scope = self
            .namespace_subscription
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        let visible = *self
            .page_visible
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let mut guard = self.ws_sender.lock().await;
        let Some(sender) = guard.as_mut() else {
            return;
        };
        if let Some(namespace) = scope {
            if let Ok(params) = serde_json::to_value(ClientSubscribeScopeParams {
                scope: "namespace".to_string(),
                namespace,
            }) {
                let _ = sender
                    .send_notification(methods::CLIENT_SUBSCRIBE, params)
                    .await;
            }
        }
        if let Some(visible) = visible
            && let Ok(params) = serde_json::to_value(ClientVisibilityParams { visible })
        {
            let _ = sender
                .send_notification(methods::CLIENT_VISIBILITY, params)
                .await;
        }
    }

    async fn mark_snapshot_required(&self, session_id: &str, reason: &str) -> Vec<StateChange> {
        let (changes, session) = {
            let mut state = self.state.write().await;
            let changes = handle_snapshot_required(&mut state, session_id, reason);
            let session = state.sessions.get(session_id).cloned();
            (changes, session)
        };
        if let Some(session) = session {
            self.persist_session(&session);
        }
        self.notify_changes(changes.clone());
        changes
    }

    async fn set_welcome(&self, welcome: &HubWelcome) {
        {
            let mut state = self.state.write().await;
            state.connection.status = ConnectionStatus::Connected;
            state.connection.hub_version = Some(welcome.hub_version.clone());
            state.connection.protocol_version = Some(welcome.protocol_version);
            state.connection.api_version = Some(welcome.api_version);
            state.connection.last_error = None;
            state.connection.last_connected_at = Some(now_ms());
        }
        self.notify(ClientNotification::Connected {
            hub_version: welcome.hub_version.clone(),
            protocol_version: welcome.protocol_version,
            api_version: welcome.api_version,
        });
    }

    async fn set_disconnected(&self, message: String) {
        {
            let mut state = self.state.write().await;
            state.connection.status = ConnectionStatus::Disconnected;
            state.connection.last_error = Some(message.clone());
        }
        {
            let mut guard = self.ws_sender.lock().await;
            *guard = None;
        }
        self.notify(ClientNotification::Disconnected { message });
    }
}
