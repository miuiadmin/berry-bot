//! UniFFI bindings for the shared Berry Core client (Kotlin / Swift).
//!
//! Thin FFI shell over [`berry_client_kernel::BerryClient`]:
//!
//! - [`BerryClientConfigFfi`] (record) → `BerryClientConfig`.
//! - [`BerryClientFfi`] (object handle) → async commands (`connect_ws`,
//!   `disconnect_ws`, `list_sessions_json`, `open_session`,
//!   `send_prompt`, `respond_permission`, `respond_question`, `fork_session`,
//!   `rewind_session`, `cancel`, ...) plus synchronous state-machine helpers
//!   (`apply_event_json`, `snapshot_json`, `session_view_json`).
//! - [`ClientListener`] (callback interface) → `set_listener`, delivering
//!   `(kind, payload_json)` notifications; kinds are `"state_changes"`,
//!   `"hub_frame"`, `"connected"`, `"disconnected"`, `"error"`.
//! - [`ClientFfiError`] (error enum) wraps `ClientError` as a message string.
//!
//! JSON payloads are plain `serde_json` strings matching `berry-protocol` /
//! `berry-client-kernel` wire shapes, so adding events does not require
//! regenerating the binding surface.

use std::sync::Arc;

use berry_client_kernel::rest::SessionListQuery;
use berry_client_kernel::{
    BerryClient, BerryClientConfig, ClientError, SessionSnapshot, SnapshotState,
};
use berry_client_native::{SqliteStorage, TerminalClient, TerminalConfig, TerminalEvent};
use berry_protocol::{
    AttachmentRef, BerryEvent, GoalCommandRequest, PatchSessionRequest, PlanResponseRequest,
    SetSessionModeRequest,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

uniffi::setup_scaffolding!();

/// Configuration passed from Kotlin/Swift to construct a [`BerryClientFfi`].
#[derive(Debug, Clone, uniffi::Record)]
pub struct BerryClientConfigFfi {
    /// REST base URL, e.g. `https://berry.ucyy.cn`.
    pub http_url: String,
    /// WebSocket URL without token, e.g. `wss://berry.ucyy.cn/ws/v1/client`.
    pub ws_url: String,
    /// Client bearer token (empty string = no token).
    pub client_token: String,
    /// Client version string sent in `client.hello` (empty = default).
    pub client_version: String,
}

/// Error type crossing the FFI boundary (`ClientError` flattened to a
/// message string).
#[derive(Debug, Clone, thiserror::Error, uniffi::Error)]
pub enum ClientFfiError {
    #[error("{message}")]
    Client { message: String },
}

impl ClientFfiError {
    fn message(message: impl Into<String>) -> Self {
        Self::Client {
            message: message.into(),
        }
    }
}

impl From<ClientError> for ClientFfiError {
    fn from(err: ClientError) -> Self {
        Self::Client {
            message: err.to_string(),
        }
    }
}

impl From<serde_json::Error> for ClientFfiError {
    fn from(err: serde_json::Error) -> Self {
        Self::Client {
            message: err.to_string(),
        }
    }
}

/// Notification listener implemented by Kotlin/Swift.
///
/// `kind` is one of `"state_changes"`, `"hub_frame"`, `"connected"`,
/// `"disconnected"`, `"error"`; `payload_json` is the JSON payload for that
/// kind (see crate README / `notification_parts`).
#[uniffi::export(callback_interface)]
pub trait ClientListener: Send + Sync {
    fn on_notification(&self, kind: String, payload_json: String);
}

/// Opaque client handle.
#[derive(uniffi::Object)]
pub struct BerryClientFfi {
    inner: BerryClient,
}

#[uniffi::export(async_runtime = "tokio")]
impl BerryClientFfi {
    /// Create a client handle from config (no persistent storage, no
    /// connection yet).
    #[uniffi::constructor]
    pub fn new(config: BerryClientConfigFfi) -> Result<Arc<Self>, ClientFfiError> {
        Ok(Arc::new(Self {
            inner: BerryClient::new(client_config_from(config)),
        }))
    }

    /// Create a client backed by the bundled SQLite store at `db_path`
    /// (creating the file/schema when missing): the whole client state,
    /// per-session rows and the outbox (attachments included) survive a
    /// process restart. Call [`Self::load_persisted_state`] after creating to
    /// restore what the previous process left; state changes are persisted
    /// as they are applied.
    #[uniffi::constructor]
    pub fn open(
        config: BerryClientConfigFfi,
        db_path: String,
    ) -> Result<Arc<Self>, ClientFfiError> {
        let storage = SqliteStorage::open(&db_path)?;
        Ok(Arc::new(Self {
            inner: BerryClient::with_storage(client_config_from(config), Arc::new(storage)),
        }))
    }

    /// Connect the client WebSocket, send `client.hello`, and start the
    /// background read loop applying `hub.event` frames.
    pub async fn connect_ws(&self) -> Result<(), ClientFfiError> {
        self.inner.connect_ws().await?;
        Ok(())
    }

    /// Like [`Self::connect_ws`] but keeps the connection alive: after a
    /// drop, reconnects with exponential backoff, re-sends `client.hello` and
    /// re-subscribes remembered sessions from their local cursors.
    pub async fn connect_ws_with_reconnect(&self) -> Result<(), ClientFfiError> {
        self.inner.connect_ws_with_reconnect().await?;
        Ok(())
    }

    /// Close the WebSocket and stop the read loop (and any reconnect loop).
    pub async fn disconnect_ws(&self) {
        self.inner.disconnect_ws().await;
    }

    /// Stop all background activity: WebSocket + reconnect loop and every
    /// background SSE task.
    pub async fn shutdown(&self) {
        self.inner.shutdown().await;
    }

    /// Open the SSE fallback stream for a session and consume it in the
    /// background (events applied to state, `snapshot-required` flags
    /// `needsResync`). `after_epoch`/`after_seq` must be given together (or
    /// both omitted to resume from the known local cursor).
    pub async fn connect_sse(
        &self,
        session_id: String,
        after_epoch: Option<i64>,
        after_seq: Option<i64>,
    ) -> Result<(), ClientFfiError> {
        let after = cursor_from(after_epoch, after_seq)?;
        self.inner.connect_sse(&session_id, after).await?;
        Ok(())
    }

    /// Stop the background SSE task for `session_id`, if any.
    pub async fn disconnect_sse(&self, session_id: String) {
        self.inner.disconnect_sse(&session_id).await;
    }

    /// Like [`Self::connect_sse`] but keeps the SSE fallback stream alive:
    /// when the stream ends unexpectedly the background task reconnects with
    /// exponential backoff, resuming after the last applied cursor
    /// (`after` / `Last-Event-ID`). A `snapshot-required` frame flags
    /// `needsResync` and stops the reconnect loop (call
    /// [`Self::sync_from_snapshot`] and re-open the stream afterwards if live
    /// streaming is still wanted). `after_epoch`/`after_seq` must be given
    /// together (or both omitted to resume from the known local cursor).
    /// The initial connection is opened synchronously; errors return here.
    pub async fn connect_sse_with_reconnect(
        &self,
        session_id: String,
        after_epoch: Option<i64>,
        after_seq: Option<i64>,
    ) -> Result<(), ClientFfiError> {
        let after = cursor_from(after_epoch, after_seq)?;
        self.inner
            .connect_sse_with_reconnect(&session_id, after)
            .await?;
        Ok(())
    }

    /// `GET /api/v1/sessions` — returns `SessionListResponse` JSON.
    pub async fn list_sessions_json(&self, limit: Option<u32>) -> Result<String, ClientFfiError> {
        let response = self.inner.list_sessions(None, limit.map(i64::from)).await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// `GET /api/v1/machines` — runner machines visible to the caller, as
    /// `MachineListResponse` JSON (`{machines: [{id, namespace, name,
    /// runnerVersion, capabilities, onlineState, lastSeenAt, createdAt,
    /// updatedAt}]}`). Requires client auth (the handle's bearer token); an
    /// unauthenticated call maps to 401 `unauthorized`.
    pub async fn list_machines_json(&self) -> Result<String, ClientFfiError> {
        let response = self.inner.list_machines(None).await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// Create a session (`POST /api/v1/sessions`) with body
    /// `{machineId, agent, cwd?, tag?, model?}`; blank optionals are omitted.
    /// Returns the created `SessionDto` JSON (`{id, namespace, machineId,
    /// agent, model, cwd, tag, ...}`). Hub errors pass through in the error
    /// message: 400 `invalid_request`, 401 `unauthorized`, 403
    /// `namespace_forbidden` / `machine_namespace_mismatch`, 409
    /// `runner_unavailable` (message keeps the hub `code`). Local state is
    /// untouched; refresh with [`Self::list_sessions_json`] and open the new
    /// session via `sync_from_snapshot` + `open_session`.
    pub async fn create_session_json(
        &self,
        machine_id: String,
        agent: String,
        cwd: Option<String>,
        tag: Option<String>,
        model: Option<String>,
    ) -> Result<String, ClientFfiError> {
        let session = self
            .inner
            .create_session_for_machine(
                &machine_id,
                &agent,
                model.as_deref(),
                cwd.as_deref(),
                tag.as_deref(),
            )
            .await?;
        Ok(serde_json::to_string(&session)?)
    }

    /// Open (subscribe to) a session over the WebSocket.
    ///
    /// `after_epoch` + `after_seq` must be provided together (or both
    /// omitted to resume from the known local cursor). Returns JSON
    /// `{"requestId": "..."}`.
    pub async fn open_session(
        &self,
        session_id: String,
        after_epoch: Option<i64>,
        after_seq: Option<i64>,
    ) -> Result<String, ClientFfiError> {
        let after = cursor_from(after_epoch, after_seq)?;
        let request_id = self.inner.open_session(&session_id, after).await?;
        Ok(json!({ "requestId": request_id }).to_string())
    }

    /// Optional REST catch-up pass (`GET /api/v1/sessions/:id/events`).
    /// Returns `ReplayReport` JSON (`applied`, `pages`, `cursor`,
    /// `snapshotRequired`).
    pub async fn replay_session_json(
        &self,
        session_id: String,
        after_epoch: Option<i64>,
        after_seq: Option<i64>,
        max_pages: Option<u32>,
    ) -> Result<String, ClientFfiError> {
        let after = cursor_from(after_epoch, after_seq)?;
        let report = self
            .inner
            .replay_session(&session_id, after, max_pages.unwrap_or(32) as usize)
            .await?;
        Ok(serde_json::to_string(&report)?)
    }

    /// Send a prompt via REST; returns `PromptAck` JSON. A failed prompt is
    /// retained in the in-memory outbox (see [`Self::outbox_json`] /
    /// [`Self::retry_prompt`]).
    pub async fn send_prompt(
        &self,
        session_id: String,
        prompt: String,
        client_message_id: Option<String>,
    ) -> Result<String, ClientFfiError> {
        let ack = self
            .inner
            .send_prompt(&session_id, &prompt, client_message_id.as_deref())
            .await?;
        Ok(serde_json::to_string(&ack)?)
    }

    /// `GET /api/v1/search?q=&limit=&sessionId=` — full-text search over
    /// sessions and messages; returns `SearchResponse` JSON (`{sessions,
    /// messages}`). Pass `session_id` to scope hits to one session.
    pub async fn search_json(
        &self,
        q: String,
        limit: Option<u32>,
        session_id: Option<String>,
    ) -> Result<String, ClientFfiError> {
        let response = self.inner.search(&q, limit, session_id.as_deref()).await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// `GET /api/v1/models?agent=` — model catalog (`ModelCatalogResponse`
    /// JSON: `{models, source, updatedAt?}`).
    pub async fn list_models_json(&self, agent: Option<String>) -> Result<String, ClientFfiError> {
        let response = self.inner.list_models(agent.as_deref()).await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// `GET /api/v1/sessions/{id}/queue` — queued prompts in FIFO order
    /// (`SessionQueueResponse` JSON: `{items: [QueuedPromptDto]}`).
    pub async fn get_queue_json(&self, session_id: String) -> Result<String, ClientFfiError> {
        let response = self.inner.get_queue(&session_id).await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// `POST /api/v1/sessions/{id}/queue/{clientMessageId}/cancel` — returns
    /// `QueuedPromptActionResponse` JSON (`{clientMessageId, state:
    /// "cancelled"}`). Not-queued maps to a client error (`not_queued` on
    /// 409 / `queued_prompt_not_found` on 404).
    pub async fn cancel_queued(
        &self,
        session_id: String,
        client_message_id: String,
    ) -> Result<String, ClientFfiError> {
        let response = self
            .inner
            .cancel_queued(&session_id, &client_message_id)
            .await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// `POST /api/v1/sessions/{id}/queue/{clientMessageId}/steer` — returns
    /// `QueuedPromptActionResponse` JSON (`{clientMessageId, state:
    /// "steered"}`). 409 `runner_unavailable` maps to a client error.
    pub async fn steer_queued(
        &self,
        session_id: String,
        client_message_id: String,
    ) -> Result<String, ClientFfiError> {
        let response = self
            .inner
            .steer_queued(&session_id, &client_message_id)
            .await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// `POST /api/v1/devices` — register (upsert) a push device; returns
    /// `DeviceDto` JSON. 400 `invalid_device` maps to a client error.
    pub async fn register_device(
        &self,
        platform: String,
        push_token: String,
        device_id: Option<String>,
    ) -> Result<String, ClientFfiError> {
        let device = self
            .inner
            .register_device(&platform, &push_token, device_id.as_deref())
            .await?;
        Ok(serde_json::to_string(&device)?)
    }

    /// `POST /api/v1/devices` with the native push key (`push_key` = base64
    /// of the device's 32-byte `berry-push-v1` E2E key) and an optional
    /// namespace → `DeviceDto` JSON. The hub encrypts every native
    /// notification for this device with that key.
    pub async fn register_native_device(
        &self,
        platform: String,
        push_token: String,
        device_id: Option<String>,
        push_key: String,
        namespace: Option<String>,
    ) -> Result<String, ClientFfiError> {
        let device = self
            .inner
            .register_device_with(
                &platform,
                &push_token,
                device_id.as_deref(),
                Some(&push_key),
                namespace.as_deref(),
            )
            .await?;
        Ok(serde_json::to_string(&device)?)
    }

    /// `GET /api/v1/devices` — registered push devices
    /// (`DeviceListResponse` JSON: `{devices: [DeviceDto]}`).
    pub async fn list_devices_json(&self) -> Result<String, ClientFfiError> {
        let response = self.inner.list_devices().await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// `DELETE /api/v1/devices/{id}` — 204 No Content; 404 `device_not_found`
    /// maps to a client error.
    pub async fn delete_device(&self, id: String) -> Result<(), ClientFfiError> {
        self.inner.delete_device(&id).await?;
        Ok(())
    }

    /// Re-sync a session from `GET /api/v1/sessions/{id}/snapshot`: reset the
    /// session's derived state, apply `recentEvents`, overlay the snapshot's
    /// `state` projection (B6h, when present), and seat the cursor at the
    /// snapshot cursor. Returns the number of recent events applied.
    pub async fn sync_from_snapshot(&self, session_id: String) -> Result<u32, ClientFfiError> {
        let applied = self.inner.sync_from_snapshot(&session_id).await?;
        Ok(u32::try_from(applied).unwrap_or(u32::MAX))
    }

    /// Overlay a hub snapshot `state` projection JSON (the `state` field of
    /// `GET /api/v1/sessions/{id}/snapshot`) onto a session's local state.
    /// Timeline state (`messages`, `streams`) already derived from
    /// `recentEvents` is preserved; derived fields (mode/goal/plan/workflows/
    /// background/subagents/turns/usage/errors/notices/compactions/prompts/
    /// tools/artifacts) are replaced. Synchronous (in-memory state only);
    /// returns `StateChange[]` JSON. Invalid JSON returns an FFI error without
    /// touching state.
    pub fn apply_snapshot_state_json(
        &self,
        session_id: String,
        state_json: String,
    ) -> Result<String, ClientFfiError> {
        let snapshot_state: SnapshotState = serde_json::from_str(&state_json)
            .map_err(|err| ClientFfiError::message(format!("invalid SnapshotState JSON: {err}")))?;
        let changes = self
            .inner
            .apply_snapshot_state_sync(&session_id, &snapshot_state);
        Ok(serde_json::to_string(&changes)?)
    }

    /// Set session permission / interaction mode
    /// (`POST /api/v1/sessions/{id}/mode`): at least one of
    /// `permission_mode` / `interaction_mode` must be present. Returns
    /// `SetSessionModeResponse` JSON (`{session, mode, dispatched,
    /// commandId}`); 400 `invalid_permission_mode` /
    /// `invalid_interaction_mode`, 401, 404, 409 `machine_capability_mismatch`
    /// map to a client error (message keeps the hub `code`).
    pub async fn set_session_mode(
        &self,
        session_id: String,
        permission_mode: Option<String>,
        interaction_mode: Option<String>,
        command_id: Option<String>,
    ) -> Result<String, ClientFfiError> {
        let request = SetSessionModeRequest {
            permission_mode,
            interaction_mode,
            command_id,
        };
        let response = self.inner.set_session_mode(&session_id, request).await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// Issue a goal command (`POST /api/v1/sessions/{id}/goal`). `command` is
    /// `set` | `show` | `clear` | `pause` | `resume`; `objective` is required
    /// for `set`, `token_budget` optional. Returns `GoalCommandResponse` JSON
    /// (`{commandId, command, state, goal?, eventIds}`); 409 `runner_unavailable`
    /// / `turn_active` / `goal_conflict` / `goal_not_found` and 400 map to a
    /// client error.
    pub async fn goal_command(
        &self,
        session_id: String,
        command: String,
        objective: Option<String>,
        token_budget: Option<i64>,
        command_id: Option<String>,
    ) -> Result<String, ClientFfiError> {
        let request = GoalCommandRequest {
            command,
            objective,
            token_budget,
            command_id,
        };
        let response = self.inner.goal_command(&session_id, request).await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// Approve or reject the proposed plan
    /// (`POST /api/v1/sessions/{id}/plan/approve`): `decision` is `approve` |
    /// `reject`; `feedback` optional. Returns `PlanResponseResponse` JSON
    /// (`{commandId, planId, decision, state, plan?, eventIds}`); 409
    /// `runner_unavailable` / `plan_not_proposed` / `stale_plan` /
    /// `plan_resolved` and 400 map to a client error.
    pub async fn respond_plan(
        &self,
        session_id: String,
        plan_id: String,
        decision: String,
        feedback: Option<String>,
        command_id: Option<String>,
    ) -> Result<String, ClientFfiError> {
        let request = PlanResponseRequest {
            plan_id,
            decision,
            feedback,
            command_id,
        };
        let response = self.inner.respond_plan(&session_id, request).await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// Answer a pending permission request
    /// (`POST /api/v1/sessions/{id}/permissions/{requestId}`). `payload_json`
    /// is optional JSON for the request body's `payload` field. Returns
    /// `CommandResponse` JSON (`{commandId, state, error?}`).
    pub async fn respond_permission(
        &self,
        session_id: String,
        request_id: String,
        option_id: Option<String>,
        payload_json: Option<String>,
    ) -> Result<String, ClientFfiError> {
        let payload = match payload_json {
            Some(raw) if !raw.trim().is_empty() => Some(
                serde_json::from_str::<serde_json::Value>(&raw).map_err(|err| {
                    ClientFfiError::message(format!("invalid payload_json: {err}"))
                })?,
            ),
            _ => None,
        };
        let response = self
            .inner
            .respond_permission(
                &session_id,
                &request_id,
                option_id.as_deref(),
                payload,
                None,
            )
            .await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// Answer (or decline) a pending question
    /// (`POST /api/v1/sessions/{id}/questions/{requestId}`). `answers_json`
    /// is optional JSON for the request body's `answers` field; `None` or an
    /// empty/blank string declines the question. `command_id` is optional.
    /// Returns `CommandResponse` JSON (`{commandId, state, error?}`). Invalid
    /// JSON is rejected before any network call; HTTP 409 `runner_unavailable`
    /// maps to a client error.
    pub async fn respond_question(
        &self,
        session_id: String,
        request_id: String,
        answers_json: Option<String>,
        command_id: Option<String>,
    ) -> Result<String, ClientFfiError> {
        let answers = match answers_json {
            Some(raw) if !raw.trim().is_empty() => Some(
                serde_json::from_str::<serde_json::Value>(&raw).map_err(|err| {
                    ClientFfiError::message(format!("invalid answers_json: {err}"))
                })?,
            ),
            _ => None,
        };
        let response = self
            .inner
            .respond_question(&session_id, &request_id, answers, command_id.as_deref())
            .await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// Fork a session (`POST /api/v1/sessions/{id}/fork`): returns the new
    /// forked `SessionDto` JSON (same namespace as the source, epoch 0,
    /// events/messages copied up to `upto_seq`). `upto_seq = None` forks the
    /// whole session; `tag` overrides the copied tag; `new_id` requests a
    /// specific id (`None` = hub-generated). 400 `invalid_request` / 404
    /// `session_not_found` / 409 `conflict` map to a client error. Local
    /// state is left untouched (the caller should add/fetch the new session).
    pub async fn fork_session(
        &self,
        session_id: String,
        upto_seq: Option<i64>,
        tag: Option<String>,
        new_id: Option<String>,
    ) -> Result<String, ClientFfiError> {
        let session = self
            .inner
            .fork_session(&session_id, upto_seq, tag.as_deref(), new_id.as_deref())
            .await?;
        Ok(serde_json::to_string(&session)?)
    }

    /// Rewind a session (`POST /api/v1/sessions/{id}/rewind`): advances the
    /// session epoch and resets `lastSeq` to 0; returns the updated
    /// `SessionDto` JSON. 400 `invalid_request` (out-of-range `toSeq`) / 404
    /// `session_not_found` / 409 `turn_active` map to a client error (the
    /// error message keeps the hub `code`). Local state is not mutated: live
    /// subscribers receive `hub.snapshot-required` (`epoch_changed`), which
    /// flags `needsResync`; call [`Self::sync_from_snapshot`] to re-sync.
    pub async fn rewind_session(
        &self,
        session_id: String,
        to_seq: i64,
    ) -> Result<String, ClientFfiError> {
        let session = self.inner.rewind_session(&session_id, to_seq).await?;
        Ok(serde_json::to_string(&session)?)
    }

    /// Outbox entries (failed prompts awaiting retry) as JSON (`OutboxEntry[]`).
    pub fn outbox_json(&self) -> String {
        serde_json::to_string(&self.inner.outbox()).unwrap_or_else(|_| "[]".to_string())
    }

    /// Retry one outbox entry by `clientMessageId` (same id, hub-idempotent);
    /// returns `PromptAck` JSON on success.
    pub async fn retry_prompt(&self, client_message_id: String) -> Result<String, ClientFfiError> {
        let ack = self.inner.retry_prompt(&client_message_id).await?;
        Ok(serde_json::to_string(&ack)?)
    }

    /// Retry every outbox entry once; returns `OutboxRetryReport` JSON.
    pub async fn retry_outbox_json(&self) -> Result<String, ClientFfiError> {
        let report = self.inner.retry_outbox().await;
        Ok(serde_json::to_string(&report)?)
    }

    /// Cancel the current turn (`POST /api/v1/sessions/:id/cancel`).
    pub async fn cancel(
        &self,
        session_id: String,
        reason: Option<String>,
    ) -> Result<(), ClientFfiError> {
        self.inner.cancel(&session_id, reason.as_deref()).await?;
        Ok(())
    }

    /// Deserialize a `BerryEvent` JSON string, apply it to the state machine
    /// and return the resulting `StateChange[]` JSON (`"[]"` when none).
    ///
    /// Synchronous: only touches the in-memory state machine (no network).
    pub fn apply_event_json(&self, event_json: String) -> Result<String, ClientFfiError> {
        let event: BerryEvent = serde_json::from_str(&event_json)
            .map_err(|err| ClientFfiError::message(format!("invalid BerryEvent JSON: {err}")))?;
        let changes = self.inner.apply_event_sync(&event);
        Ok(serde_json::to_string(&changes)?)
    }

    /// Full `ClientSnapshot` JSON (`{connection, sessions}`).
    ///
    /// Synchronous: reads the in-memory state through the core's short-lived
    /// `std::sync::RwLock` (never parks a tokio runtime worker).
    pub fn snapshot_json(&self) -> String {
        let snapshot = self.inner.snapshot_sync();
        serde_json::to_string(&snapshot).unwrap_or_else(|_| {
            r#"{"connection":{"status":"disconnected"},"sessions":[]}"#.to_string()
        })
    }

    /// One session's `SessionView` JSON, or `None` when the session is
    /// unknown. Synchronous, same lock semantics as [`Self::snapshot_json`].
    pub fn session_view_json(&self, session_id: String) -> Option<String> {
        self.inner
            .session_view_sync(&session_id)
            .and_then(|view| serde_json::to_string(&view).ok())
    }

    /// Register (or replace) the notification listener.
    pub fn set_listener(&self, listener: Box<dyn ClientListener>) {
        self.inner.set_listener(move |notification| {
            let (kind, payload_json) = notification_parts(&notification);
            listener.on_notification(kind, payload_json);
        });
    }

    /// Remove the notification listener.
    pub fn clear_listener(&self) {
        self.inner.clear_listener();
    }

    // -- persistence --------------------------------------------------------

    /// Load persisted state from the configured storage (when the client was
    /// created with [`Self::open`]). Returns `true` when stored state existed;
    /// connection status is reset to `disconnected`. Without storage: `false`.
    pub async fn load_persisted_state(&self) -> Result<bool, ClientFfiError> {
        Ok(self.inner.load_persisted_state().await?)
    }

    /// Persist the whole client state to the configured storage (no-op
    /// without one).
    pub async fn save_persisted_state(&self) -> Result<(), ClientFfiError> {
        self.inner.save_persisted_state().await?;
        Ok(())
    }

    // -- remaining REST surface --------------------------------------------

    /// `GET /health` → `HealthResponse` JSON (`{status, version, build, ...}`).
    pub async fn health_json(&self) -> Result<String, ClientFfiError> {
        let response = self.inner.health().await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// `GET /api/v1/sessions/{id}` → `SessionDto` JSON.
    pub async fn get_session_json(&self, id: String) -> Result<String, ClientFfiError> {
        let session = self.inner.get_session(&id).await?;
        Ok(serde_json::to_string(&session)?)
    }

    /// `PATCH /api/v1/sessions/{id}` with a `PatchSessionRequest` JSON body
    /// (`{title?, titleLocked?, model?, agent?, status?, pinned?, archived?,
    /// metadata?}`) → updated `SessionDto` JSON.
    pub async fn patch_session_json(
        &self,
        id: String,
        patch_json: String,
    ) -> Result<String, ClientFfiError> {
        let patch: PatchSessionRequest = parse_json(&patch_json, "PatchSessionRequest")?;
        let session = self.inner.patch_session(&id, patch).await?;
        Ok(serde_json::to_string(&session)?)
    }

    /// `DELETE /api/v1/sessions/{id}` (204). Only archived sessions can be
    /// deleted: an active one maps to a client error carrying
    /// `session_not_archived` (archive first with a `{"status":"archived"}`
    /// patch).
    pub async fn delete_session(&self, id: String) -> Result<(), ClientFfiError> {
        self.inner.delete_session(&id).await?;
        Ok(())
    }

    /// `GET /api/v1/sessions/{id}/messages` — takes a
    /// `MessageListQuery` JSON (`{limit?, before?, after?, order?,
    /// beforeAt?, afterAt?, until?, untilAt?}`) → raw
    /// `{messages: [MessageDto]}` JSON (`{id, sessionId, seq, localId?,
    /// role?, content, createdAt, invokedAt?, deliveryState}` rows).
    pub async fn list_messages_json(
        &self,
        session_id: String,
        query_json: String,
    ) -> Result<String, ClientFfiError> {
        let query: berry_client_kernel::rest::MessageListQuery =
            parse_json(&query_json, "MessageListQuery")?;
        let value = self.inner.list_messages_raw(&session_id, query).await?;
        Ok(value.to_string())
    }

    /// `GET /api/v1/sessions/{id}/messages/{messageId}/context` — raw
    /// `{sessionId, targetMessageId, targetSeq, targetIndex, beforeSeq,
    /// afterSeq, messages}` JSON.
    pub async fn message_context_json(
        &self,
        session_id: String,
        message_id: String,
        before: Option<i64>,
        after: Option<i64>,
    ) -> Result<String, ClientFfiError> {
        let value = self
            .inner
            .message_context(&session_id, &message_id, before, after)
            .await?;
        Ok(value.to_string())
    }

    /// `DELETE /api/v1/sessions/{id}/messages/{messageId}` — raw
    /// `MessageDeleteResponse` JSON (`{deletedMessageIds, deletedCount,
    /// expandedReason?}`).
    pub async fn delete_message_json(
        &self,
        session_id: String,
        message_id: String,
    ) -> Result<String, ClientFfiError> {
        let value = self.inner.delete_message(&session_id, &message_id).await?;
        Ok(value.to_string())
    }

    /// `POST /api/v1/sessions/{id}/messages/states` — takes a JSON array of
    /// local ids → raw `{states: [{localId, createdAt, invokedAt,
    /// deliveryState}]}` JSON.
    pub async fn message_states_json(
        &self,
        session_id: String,
        local_ids_json: String,
    ) -> Result<String, ClientFfiError> {
        let local_ids: Vec<String> = parse_json(&local_ids_json, "localIds")?;
        let value = self.inner.message_states(&session_id, &local_ids).await?;
        Ok(value.to_string())
    }

    /// `POST /api/v1/sessions/{id}/title-suggestion` → the suggested title.
    pub async fn suggest_session_title(&self, id: String) -> Result<String, ClientFfiError> {
        Ok(self.inner.suggest_session_title(&id).await?)
    }

    /// `POST /api/v1/sessions` with a full `CreateSessionRequest` JSON body
    /// → `CreateSessionResponse` JSON (`{session, ...}`).
    pub async fn create_session_request_json(
        &self,
        request_json: String,
    ) -> Result<String, ClientFfiError> {
        let request = parse_json(&request_json, "CreateSessionRequest")?;
        let response = self.inner.create_session(request).await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// `GET /api/v1/sessions/{id}/events?after=&limit=` → `EventBatchResponse`
    /// JSON. `after_epoch`/`after_seq` must be given together (or both
    /// omitted).
    pub async fn list_events_json(
        &self,
        id: String,
        after_epoch: Option<i64>,
        after_seq: Option<i64>,
        limit: Option<u32>,
    ) -> Result<String, ClientFfiError> {
        let after = cursor_from(after_epoch, after_seq)?;
        let response = self
            .inner
            .list_events(&id, after, limit.map(i64::from))
            .await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// Like [`Self::send_prompt`] with an optional `command_id` (idempotency
    /// key) and `attachments_json` (an `AttachmentRef[]` JSON array:
    /// `[{fileId, filename?, mime?, size?}]`). A failed send is kept in the
    /// outbox with its attachments so a retry re-sends them too.
    pub async fn send_prompt_with(
        &self,
        session_id: String,
        prompt: String,
        client_message_id: Option<String>,
        command_id: Option<String>,
        attachments_json: Option<String>,
    ) -> Result<String, ClientFfiError> {
        let attachments: Option<Vec<AttachmentRef>> = match attachments_json
            .as_deref()
            .map(str::trim)
            .filter(|raw| !raw.is_empty())
        {
            Some(raw) => Some(parse_json(raw, "AttachmentRef[]")?),
            None => None,
        };
        let ack = self
            .inner
            .send_prompt_with(
                &session_id,
                &prompt,
                client_message_id.as_deref(),
                command_id.as_deref(),
                attachments,
            )
            .await?;
        Ok(serde_json::to_string(&ack)?)
    }

    /// `GET /api/v1/sessions/{id}/messages/search?q=&limit=` →
    /// `SearchResponse` JSON (hits scoped to one session).
    pub async fn search_session_messages_json(
        &self,
        session_id: String,
        q: String,
        limit: Option<u32>,
    ) -> Result<String, ClientFfiError> {
        let response = self
            .inner
            .search_session_messages(&session_id, &q, limit)
            .await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// `GET /api/v1/usage?sessionId=&from=&to=&namespace=` →
    /// `UsageSummaryResponse` JSON.
    pub async fn usage_summary_json(
        &self,
        session_id: Option<String>,
        from_ms: Option<i64>,
        to_ms: Option<i64>,
        namespace: Option<String>,
    ) -> Result<String, ClientFfiError> {
        let response = self
            .inner
            .usage_summary(session_id.as_deref(), from_ms, to_ms, namespace.as_deref())
            .await?;
        Ok(serde_json::to_string(&response)?)
    }

    /// `GET /api/v1/sessions` with filters and conditional ETag read. Takes a
    /// `SessionListQuery` JSON (`{namespace?, limit?, archived?, pinned?,
    /// ifNoneMatch?}`) → `SessionListPage` JSON (`{notModified, etag?, data?}`).
    pub async fn list_sessions_filtered_json(
        &self,
        query_json: String,
    ) -> Result<String, ClientFfiError> {
        let query: SessionListQuery = parse_json(&query_json, "SessionListQuery")?;
        let page = self.inner.list_sessions_filtered(query).await?;
        Ok(serde_json::to_string(&page)?)
    }

    /// Light snapshot sync (`GET .../snapshot?light=1`, < 50 KB state header;
    /// transcript history comes from `/timeline`) → `SnapshotSyncOutcome`
    /// JSON (`{session, cursor, recentEvents, state?, changes, applied}`).
    pub async fn sync_from_snapshot_light_json(
        &self,
        session_id: String,
    ) -> Result<String, ClientFfiError> {
        let outcome = self.inner.sync_from_snapshot_light(&session_id).await?;
        Ok(serde_json::to_string(&outcome)?)
    }

    /// Like [`Self::sync_from_snapshot`] with an explicit recent-events
    /// `limit` (clamped 1..=500) → `SnapshotSyncOutcome` JSON.
    pub async fn sync_from_snapshot_with_limit_json(
        &self,
        session_id: String,
        limit: Option<u32>,
    ) -> Result<String, ClientFfiError> {
        let outcome = self
            .inner
            .sync_from_snapshot_with_limit(&session_id, limit)
            .await?;
        Ok(serde_json::to_string(&outcome)?)
    }

    /// `GET .../snapshot?limit=` → `RemoteSnapshot` JSON without touching
    /// local state.
    pub async fn fetch_snapshot_json(
        &self,
        session_id: String,
        limit: Option<u32>,
    ) -> Result<String, ClientFfiError> {
        let snapshot = self.inner.fetch_snapshot(&session_id, limit).await?;
        Ok(serde_json::to_string(&snapshot)?)
    }

    // -- WS commands / list scope / visibility -----------------------------

    /// Like [`Self::connect_ws_with_reconnect`] but tolerates a failed first
    /// attempt: the supervisor keeps retrying with backoff and reports
    /// `disconnected` / `connected` notifications. Use when the process
    /// starts before the network is up.
    pub async fn connect_ws_persistent(&self) -> Result<(), ClientFfiError> {
        self.inner.connect_ws_persistent().await?;
        Ok(())
    }

    /// Send `client.subscribe` (`{sessionId, after?}`) over the WebSocket and
    /// remember the session so reconnects re-subscribe it. Returns
    /// `{"requestId": "..."}` JSON. `after_epoch`/`after_seq` must be given
    /// together (or both omitted to replay from the epoch start).
    pub async fn ws_subscribe(
        &self,
        session_id: String,
        after_epoch: Option<i64>,
        after_seq: Option<i64>,
    ) -> Result<String, ClientFfiError> {
        let after = cursor_from(after_epoch, after_seq)?;
        let request_id = self.inner.ws_subscribe(&session_id, after).await?;
        Ok(json!({ "requestId": request_id }).to_string())
    }

    /// Send `client.unsubscribe` (`{sessionId}`) and forget the remembered
    /// subscription → `{"requestId": "..."}` JSON.
    pub async fn ws_unsubscribe(&self, session_id: String) -> Result<String, ClientFfiError> {
        let request_id = self.inner.ws_unsubscribe(&session_id).await?;
        Ok(json!({ "requestId": request_id }).to_string())
    }

    /// Send `client.ping` → `{"requestId": "..."}` JSON.
    pub async fn ws_ping(&self) -> Result<String, ClientFfiError> {
        let request_id = self.inner.ws_ping().await?;
        Ok(json!({ "requestId": request_id }).to_string())
    }

    /// Send an arbitrary notification frame over the WebSocket. `params_json`
    /// is the `params` value (blank = `{}`).
    pub async fn ws_send_notification(
        &self,
        method: String,
        params_json: String,
    ) -> Result<(), ClientFfiError> {
        let params = if params_json.trim().is_empty() {
            json!({})
        } else {
            parse_json::<Value>(&params_json, "params")?
        };
        self.inner.ws_send_notification(&method, params).await?;
        Ok(())
    }

    /// Subscribe to the list-change scope (`scope: "namespace"`): the hub
    /// then pushes `sessions_changed` / `bots_changed` notifications.
    /// Remembered across reconnects.
    pub async fn subscribe_namespace(
        &self,
        namespace: Option<String>,
    ) -> Result<(), ClientFfiError> {
        self.inner.subscribe_namespace(namespace.as_deref()).await?;
        Ok(())
    }

    /// Leave the list-change scope subscription.
    pub async fn unsubscribe_namespace(&self) -> Result<(), ClientFfiError> {
        self.inner.unsubscribe_namespace().await?;
        Ok(())
    }

    /// Tell the hub whether the app is on screen (`client.visibility`); a
    /// visible client gets its events itself, a hidden one is woken by push.
    /// Remembered and re-sent after every reconnect.
    pub async fn set_visibility(&self, visible: bool) -> Result<(), ClientFfiError> {
        self.inner.set_visibility(visible).await?;
        Ok(())
    }

    // -- state-machine helpers (non-live paths) -----------------------------

    /// Flag a session as needing a resync snapshot (e.g. from
    /// `hub.snapshot-required`) → `StateChange[]` JSON.
    pub fn handle_snapshot_required_json(
        &self,
        session_id: String,
        reason: String,
    ) -> Result<String, ClientFfiError> {
        let changes = self
            .inner
            .handle_snapshot_required_sync(&session_id, &reason);
        Ok(serde_json::to_string(&changes)?)
    }

    /// Replace a session with an authoritative `SessionSnapshot` JSON
    /// (clears `needsResync`) → `StateChange[]` JSON.
    pub fn apply_snapshot_json(&self, snapshot_json: String) -> Result<String, ClientFfiError> {
        let snapshot: SessionSnapshot = parse_json(&snapshot_json, "SessionSnapshot")?;
        let changes = self.inner.apply_snapshot_sync(&snapshot);
        Ok(serde_json::to_string(&changes)?)
    }

    // -- outbox management --------------------------------------------------

    /// Drop one outbox entry without sending it. Returns `true` when an entry
    /// with that `clientMessageId` existed.
    pub fn remove_outbox_entry(&self, client_message_id: String) -> bool {
        self.inner.remove_outbox_entry(&client_message_id)
    }

    /// Drop every outbox entry. Returns the number of entries removed.
    pub fn clear_outbox(&self) -> u32 {
        u32::try_from(self.inner.clear_outbox()).unwrap_or(u32::MAX)
    }
}

/// Configuration for a [`TerminalClientFfi`] handle.
#[derive(Debug, Clone, uniffi::Record)]
pub struct TerminalConfigFfi {
    /// REST base URL, e.g. `https://berry.ucyy.cn` (mints stream tickets).
    pub http_url: String,
    /// Terminal WebSocket URL, e.g. `wss://berry.ucyy.cn/ws/v1/terminal`.
    pub ws_url: String,
    /// Client bearer token (empty = no token).
    pub client_token: String,
    /// Session whose terminals this channel opens.
    pub session_id: String,
}

/// Terminal event listener implemented by Kotlin/Swift. `kind` is one of
/// `"opening"`, `"ready"`, `"output"`, `"exit"`, `"error"`, `"disconnected"`;
/// `payload_json` is the [`TerminalEvent`] JSON for that event.
#[uniffi::export(callback_interface)]
pub trait TerminalListener: Send + Sync {
    fn on_event(&self, kind: String, payload_json: String);
}

/// Opaque terminal / PTY channel handle (`/ws/v1/terminal`).
#[derive(uniffi::Object)]
pub struct TerminalClientFfi {
    inner: TerminalClient,
}

#[uniffi::export(async_runtime = "tokio")]
impl TerminalClientFfi {
    #[uniffi::constructor]
    pub fn new(config: TerminalConfigFfi) -> Arc<Self> {
        Arc::new(Self {
            inner: TerminalClient::new(TerminalConfig {
                http_url: config.http_url,
                ws_url: config.ws_url,
                client_token: empty_to_none(config.client_token),
                session_id: config.session_id,
            }),
        })
    }

    /// Open (or re-open) a terminal of `cols × rows`, asking the hub to
    /// reattach a detached terminal on this session when one exists. Returns
    /// immediately; progress arrives through the listener (`opening`,
    /// `ready`, `output`, `exit`, `error`, `disconnected`) and the connection
    /// reconnects with backoff after an unexpected drop.
    pub async fn connect(&self, cols: u16, rows: u16) -> Result<(), ClientFfiError> {
        self.inner.connect(cols, rows).await?;
        Ok(())
    }

    /// Write raw text input to the PTY (UTF-8, base64 on the wire). Fails
    /// with a client error when no terminal is ready.
    pub async fn write(&self, data: String) -> Result<(), ClientFfiError> {
        self.inner.write(&data).await?;
        Ok(())
    }

    /// Resize the PTY (remembered for the next open when none is live yet).
    pub async fn resize(&self, cols: u16, rows: u16) -> Result<(), ClientFfiError> {
        self.inner.resize(cols, rows).await?;
        Ok(())
    }

    /// Close the terminal: tell the hub to kill the PTY (best effort) and
    /// stop the channel. No events are emitted. (Named `close_terminal`
    /// because UniFFI objects already get an `AutoCloseable.close()` that
    /// only releases the handle.)
    pub async fn close_terminal(&self) {
        self.inner.close().await;
    }

    /// The live terminal id (`None` until `terminal.opened`).
    pub fn terminal_id(&self) -> Option<String> {
        self.inner.terminal_id()
    }

    /// Whether the terminal socket is open.
    pub fn is_connected(&self) -> bool {
        self.inner.is_connected()
    }

    /// Register (or replace) the event listener.
    pub fn set_listener(&self, listener: Box<dyn TerminalListener>) {
        self.inner.set_listener(move |event: TerminalEvent| {
            let (kind, payload_json) = event.parts();
            listener.on_event(kind, payload_json);
        });
    }

    /// Remove the event listener.
    pub fn clear_listener(&self) {
        self.inner.clear_listener();
    }
}

fn client_config_from(config: BerryClientConfigFfi) -> BerryClientConfig {
    let mut client_config = BerryClientConfig::new(
        config.http_url,
        config.ws_url,
        empty_to_none(config.client_token),
    );
    client_config.client_version = empty_to_none(config.client_version);
    client_config
}

fn parse_json<T: DeserializeOwned>(raw: &str, what: &str) -> Result<T, ClientFfiError> {
    serde_json::from_str(raw)
        .map_err(|err| ClientFfiError::message(format!("invalid {what} JSON: {err}")))
}

fn semantic_error(err: String) -> ClientFfiError {
    ClientFfiError::message(err)
}

// -- shared Berry Core / berry-domain helpers (parity with berry-client-wasm)

/// Berry protocol version (`berry_protocol::PROTOCOL_VERSION`).
#[uniffi::export]
pub fn protocol_version() -> u16 {
    berry_protocol::PROTOCOL_VERSION
}

/// Berry API version (`berry_protocol::API_VERSION`).
#[uniffi::export]
pub fn api_version() -> u16 {
    berry_protocol::API_VERSION
}

/// Core crate version string.
#[uniffi::export]
pub fn core_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Shared list ordering over a session row JSON array.
#[uniffi::export]
pub fn sort_sessions_json(
    sessions_json: String,
    mode: String,
    active_first: bool,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::semantics::sort_sessions_json(&sessions_json, &mode, active_first)
        .map_err(semantic_error)
}

/// `{unread, attention}` for one session summary.
#[uniffi::export]
pub fn session_attention_json(
    summary_json: String,
    last_seen_at: i64,
    manual_unread_given: bool,
    manual_unread_at: Option<i64>,
    tail_followed: bool,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::semantics::session_attention_json(
        &summary_json,
        last_seen_at,
        manual_unread_given,
        manual_unread_at,
        tail_followed,
    )
    .map_err(semantic_error)
}

/// The row's job verdict (`live` / `stale` / `none` / null without a clock).
#[uniffi::export]
pub fn session_job_state_json(
    summary_json: String,
    now: Option<i64>,
) -> Result<Option<String>, ClientFfiError> {
    berry_client_kernel::semantics::session_job_state_json(&summary_json, now)
        .map(|state| state.map(str::to_string))
        .map_err(semantic_error)
}

/// `attachedJobClaim` for a bare job row.
#[uniffi::export]
pub fn attached_job_claim_json(
    job_json: String,
    now: Option<i64>,
) -> Result<Option<String>, ClientFfiError> {
    berry_client_kernel::semantics::attached_job_claim_json(&job_json, now)
        .map(|state| state.map(str::to_string))
        .map_err(semantic_error)
}

/// Every "in progress" flag of a row at `now`.
#[uniffi::export]
pub fn session_in_progress_json(summary_json: String, now: i64) -> Result<String, ClientFfiError> {
    berry_client_kernel::semantics::session_in_progress_json(&summary_json, now)
        .map_err(semantic_error)
}

/// Row ids kept by `deduplicateSessionsByAgentId`.
#[uniffi::export]
pub fn deduplicate_sessions_json(
    rows_json: String,
    selected: Option<String>,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::semantics::deduplicate_sessions_json(&rows_json, selected.as_deref())
        .map_err(semantic_error)
}

/// Row ids kept by `prepareSidebarSessions`.
#[uniffi::export]
pub fn prepare_sidebar_sessions_json(
    rows_json: String,
    selected: Option<String>,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::semantics::prepare_sidebar_sessions_json(&rows_json, selected.as_deref())
        .map_err(semantic_error)
}

/// Row ids kept by `filterSessionsForListStatus`.
#[uniffi::export]
pub fn filter_sessions_status_json(
    rows_json: String,
    status: String,
    selected: Option<String>,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::semantics::filter_sessions_status_json(
        &rows_json,
        &status,
        selected.as_deref(),
    )
    .map_err(semantic_error)
}

/// Row ids kept by `filterWorkingSessionsOnly`.
#[uniffi::export]
pub fn filter_working_sessions_json(
    rows_json: String,
    selected: Option<String>,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::semantics::filter_working_sessions_json(&rows_json, selected.as_deref())
        .map_err(semantic_error)
}

/// A row's duplicate key (`None` when it has none).
#[uniffi::export]
pub fn session_dedup_key_json(row_json: String) -> Result<Option<String>, ClientFfiError> {
    berry_client_kernel::semantics::session_dedup_key_json(&row_json).map_err(semantic_error)
}

/// Whether the sidebar shows the row.
#[uniffi::export]
pub fn session_should_show_json(
    row_json: String,
    selected: Option<String>,
) -> Result<bool, ClientFfiError> {
    berry_client_kernel::semantics::session_should_show_json(&row_json, selected.as_deref())
        .map_err(semantic_error)
}

/// Whether the row is an inactive empty draft stub.
#[uniffi::export]
pub fn session_is_stub_json(row_json: String) -> Result<bool, ClientFfiError> {
    berry_client_kernel::semantics::session_is_stub_json(&row_json).map_err(semantic_error)
}

/// Session-list search relevance index (`{matchedIds, scores}`) as JSON.
#[uniffi::export]
pub fn session_search_index_json(
    rows_json: String,
    query: String,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::semantics::session_search_index_json(&rows_json, &query)
        .map_err(semantic_error)
}

/// Whether a row matches a search query.
#[uniffi::export]
pub fn session_search_matches_json(
    row_json: String,
    query: String,
) -> Result<bool, ClientFfiError> {
    berry_client_kernel::semantics::session_search_matches_json(&row_json, &query)
        .map_err(semantic_error)
}

/// Directory groups (`{key, directory, machineId, sessionIds, ...}`) as JSON.
#[uniffi::export]
pub fn group_sessions_json(
    rows_json: String,
    sort: String,
    active_first: bool,
    archiving_json: String,
    reopening_json: String,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::semantics::group_sessions_json(
        &rows_json,
        &sort,
        active_first,
        &archiving_json,
        &reopening_json,
    )
    .map_err(semantic_error)
}

/// Machine groups (in order) from directory groups as JSON.
#[uniffi::export]
pub fn group_session_machines_json(groups_json: String) -> Result<String, ClientFfiError> {
    berry_client_kernel::semantics::group_session_machines_json(&groups_json)
        .map_err(semantic_error)
}

/// The In progress buckets (`jobs` / `working` / `pending`) as JSON id arrays.
#[uniffi::export]
pub fn bucket_running_sessions_json(
    rows_json: String,
    mode: String,
    now: i64,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::semantics::bucket_running_sessions_json(&rows_json, &mode, now)
        .map_err(semantic_error)
}

/// Merge an authoritative read state into the held one (highest version wins).
#[uniffi::export]
pub fn merge_read_state_json(
    current_json: Option<String>,
    incoming_json: String,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::read_state::merge_read_state_json(current_json.as_deref(), &incoming_json)
        .map_err(semantic_error)
}

/// The state a page shows: authoritative state + a queued intent applied.
#[uniffi::export]
pub fn read_state_effective_json(
    server_json: String,
    pending_json: Option<String>,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::read_state::read_state_effective_json(
        &server_json,
        pending_json.as_deref(),
    )
    .map_err(semantic_error)
}

/// A queued read-state intent rebased on an acknowledged state of an
/// in-flight request.
#[uniffi::export]
pub fn rebase_queued_read_intent_json(
    queued_json: String,
    in_flight_json: String,
    response_json: String,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::read_state::rebase_queued_intent_json(
        &queued_json,
        &in_flight_json,
        &response_json,
    )
    .map_err(semantic_error)
}

/// What to do after a conflict (409) carrying the authoritative state:
/// `None` drops the intent, otherwise `{intent, attempts}` JSON.
#[uniffi::export]
pub fn read_intent_after_conflict_json(
    rejected_json: String,
    authoritative_json: String,
    restore_json: Option<String>,
    attempts: u32,
) -> Result<Option<String>, ClientFfiError> {
    berry_client_kernel::read_state::read_intent_after_conflict_json(
        &rejected_json,
        &authoritative_json,
        restore_json.as_deref(),
        f64::from(attempts),
    )
    .map_err(semantic_error)
}

/// The hub's `read` acknowledgement transition: `{state, changed}`.
#[uniffi::export]
pub fn ack_read_state_json(
    current_json: String,
    read_revision: i64,
    expected_version: Option<i64>,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::read_state::ack_read_state_json(
        &current_json,
        read_revision as f64,
        expected_version.map(|value| value as f64),
    )
    .map_err(semantic_error)
}

mod presenters;
pub use presenters::*;

mod helpers;
use helpers::{cursor_from, empty_to_none, notification_parts};

#[cfg(test)]
mod tests {
    use super::*;
    use berry_client_kernel::ClientNotification;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Default)]
    struct RecordingListener {
        messages: Mutex<Vec<(String, String)>>,
        calls: AtomicUsize,
    }

    impl ClientListener for RecordingListener {
        fn on_notification(&self, kind: String, payload_json: String) {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.messages.lock().unwrap().push((kind, payload_json));
        }
    }

    fn client() -> Arc<BerryClientFfi> {
        BerryClientFfi::new(BerryClientConfigFfi {
            http_url: "https://example.invalid".to_string(),
            ws_url: "wss://example.invalid/ws/v1/client".to_string(),
            client_token: "test-token".to_string(),
            client_version: "test-1.0".to_string(),
        })
        .unwrap()
    }

    fn sample_event_json(session: &str, event_id: &str, seq: i64, delta: &str) -> String {
        json!({
            "schemaVersion": 1,
            "eventId": event_id,
            "sessionId": session,
            "epoch": 1,
            "seq": seq,
            "timestamp": 100 + seq,
            "source": {"kind": "agent", "agent": "claude"},
            "channel": "transcript",
            "payload": {
                "type": "message.delta",
                "stream": {"streamId": "st1", "kind": "text"},
                "offset": 0,
                "delta": delta
            }
        })
        .to_string()
    }

    #[test]
    fn constructs_and_applies_events_without_network() {
        let ffi = client();
        let changes = ffi
            .apply_event_json(sample_event_json("s1", "evt_1", 1, "hi"))
            .unwrap();
        let parsed: Vec<serde_json::Value> = serde_json::from_str(&changes).unwrap();
        assert!(!parsed.is_empty());

        let snapshot: serde_json::Value = serde_json::from_str(&ffi.snapshot_json()).unwrap();
        assert_eq!(snapshot["sessions"][0]["sessionId"], "s1");
        assert_eq!(snapshot["sessions"][0]["streams"][0]["text"], "hi");

        let view: serde_json::Value =
            serde_json::from_str(&ffi.session_view_json("s1".to_string()).unwrap()).unwrap();
        assert_eq!(view["sessionId"], "s1");
        assert!(ffi.session_view_json("missing".to_string()).is_none());
    }

    #[test]
    fn invalid_event_json_returns_ffi_error() {
        let ffi = client();
        let err = ffi.apply_event_json("not json".to_string()).unwrap_err();
        assert!(err.to_string().contains("invalid BerryEvent JSON"));
    }

    #[test]
    fn listener_receives_state_change_notifications() {
        let ffi = client();
        let listener = Arc::new(RecordingListener::default());
        struct Forward(Arc<RecordingListener>);
        impl ClientListener for Forward {
            fn on_notification(&self, kind: String, payload_json: String) {
                self.0.on_notification(kind, payload_json);
            }
        }
        ffi.set_listener(Box::new(Forward(listener.clone())));
        ffi.apply_event_json(sample_event_json("s1", "evt_1", 1, "hi"))
            .unwrap();
        assert!(listener.calls.load(Ordering::SeqCst) > 0);
        let messages = listener.messages.lock().unwrap();
        assert!(messages.iter().any(|(kind, _)| kind == "state_changes"));
    }

    #[test]
    fn cursor_parts_must_be_provided_together() {
        assert!(cursor_from(None, None).unwrap().is_none());
        assert_eq!(
            cursor_from(Some(1), Some(2)).unwrap().unwrap().to_wire(),
            "1:2"
        );
        assert!(cursor_from(Some(1), None).is_err());
    }

    #[test]
    fn notification_kinds_map_to_json_payloads() {
        let (kind, payload) = notification_parts(&ClientNotification::Connected {
            hub_version: "0.1.0".to_string(),
            protocol_version: 1,
            api_version: 1,
        });
        assert_eq!(kind, "connected");
        let parsed: serde_json::Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(parsed["hubVersion"], "0.1.0");
        assert_eq!(parsed["protocolVersion"], 1);

        let (kind, payload) = notification_parts(&ClientNotification::Disconnected {
            message: "gone".into(),
        });
        assert_eq!(kind, "disconnected");
        assert!(payload.contains("gone"));
    }

    #[test]
    fn outbox_json_defaults_to_empty_array() {
        let ffi = client();
        assert_eq!(ffi.outbox_json(), "[]");
    }

    #[tokio::test]
    async fn respond_permission_rejects_invalid_payload_json() {
        let ffi = client();
        let err = ffi
            .respond_permission(
                "s1".to_string(),
                "perm-1".to_string(),
                Some("allow_once".to_string()),
                Some("not json".to_string()),
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("invalid payload_json"));
    }

    #[tokio::test]
    async fn respond_permission_surfaces_transport_error_without_hub() {
        let ffi = BerryClientFfi::new(BerryClientConfigFfi {
            http_url: "http://127.0.0.1:1".to_string(),
            ws_url: "ws://127.0.0.1:1/ws/v1/client".to_string(),
            client_token: "test-token".to_string(),
            client_version: String::new(),
        })
        .unwrap();
        let err = ffi
            .respond_permission(
                "s1".to_string(),
                "perm-1".to_string(),
                Some("allow_once".to_string()),
                None,
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        assert_eq!(ffi.outbox_json(), "[]");
    }

    #[tokio::test]
    async fn b9b_new_rest_methods_surface_transport_errors_without_hub() {
        let ffi = BerryClientFfi::new(BerryClientConfigFfi {
            http_url: "http://127.0.0.1:1".to_string(),
            ws_url: "ws://127.0.0.1:1/ws/v1/client".to_string(),
            client_token: "test-token".to_string(),
            client_version: String::new(),
        })
        .unwrap();

        let err = ffi
            .search_json("q".to_string(), Some(5), Some("s1".to_string()))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        let err = ffi
            .list_models_json(Some("claude".to_string()))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        let err = ffi.get_queue_json("s1".to_string()).await.unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        let err = ffi
            .cancel_queued("s1".to_string(), "cm1".to_string())
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        let err = ffi
            .steer_queued("s1".to_string(), "cm1".to_string())
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        let err = ffi
            .register_device("ios".to_string(), "tok".to_string(), None)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        let err = ffi.list_devices_json().await.unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        let err = ffi.delete_device("dev_1".to_string()).await.unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        let err = ffi.sync_from_snapshot("s1".to_string()).await.unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        // A failed snapshot sync leaves the session untouched.
        assert!(ffi.session_view_json("s1".to_string()).is_none());
        assert_eq!(ffi.outbox_json(), "[]");
    }

    #[tokio::test]
    async fn b10c_list_machines_and_create_session_surface_transport_errors_without_hub() {
        let ffi = BerryClientFfi::new(BerryClientConfigFfi {
            http_url: "http://127.0.0.1:1".to_string(),
            ws_url: "ws://127.0.0.1:1/ws/v1/client".to_string(),
            client_token: "test-token".to_string(),
            client_version: String::new(),
        })
        .unwrap();

        let err = ffi.list_machines_json().await.unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");

        // create_session_json: full args, and blank optionals omitted.
        let err = ffi
            .create_session_json(
                "machine-1".to_string(),
                "claude".to_string(),
                Some("/tmp/work".to_string()),
                Some("tag-1".to_string()),
                Some("glm-5.4".to_string()),
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        let err = ffi
            .create_session_json(
                "machine-1".to_string(),
                "claude".to_string(),
                None,
                None,
                None,
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");

        // Failed calls leave local state untouched.
        assert!(ffi.session_view_json("s1".to_string()).is_none());
        assert_eq!(ffi.outbox_json(), "[]");
    }

    #[tokio::test]
    async fn respond_question_rejects_invalid_answers_json() {
        let ffi = client();
        let err = ffi
            .respond_question(
                "s1".to_string(),
                "q-1".to_string(),
                Some("not json".to_string()),
                Some("cmd-1".to_string()),
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("invalid answers_json"));
    }

    #[tokio::test]
    async fn connect_sse_with_reconnect_validates_cursor_and_surfaces_transport_errors() {
        let ffi = BerryClientFfi::new(BerryClientConfigFfi {
            http_url: "http://127.0.0.1:1".to_string(),
            ws_url: "ws://127.0.0.1:1/ws/v1/client".to_string(),
            client_token: "test-token".to_string(),
            client_version: String::new(),
        })
        .unwrap();

        // Cursor parts must be provided together, before any network call.
        let err = ffi
            .connect_sse_with_reconnect("s1".to_string(), Some(1), None)
            .await
            .unwrap_err();
        assert!(
            err.to_string()
                .contains("after_epoch and after_seq must be provided together"),
            "got: {err}"
        );
        let err = ffi
            .connect_sse_with_reconnect("s1".to_string(), None, Some(2))
            .await
            .unwrap_err();
        assert!(
            err.to_string()
                .contains("after_epoch and after_seq must be provided together"),
            "got: {err}"
        );

        // Without a hub the initial open fails synchronously with a transport
        // error (no background reconnect task is started).
        let err = ffi
            .connect_sse_with_reconnect("s1".to_string(), None, None)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        let err = ffi
            .connect_sse_with_reconnect("s1".to_string(), Some(1), Some(2))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        assert!(ffi.session_view_json("s1".to_string()).is_none());
    }

    #[tokio::test]
    async fn b9c_question_fork_rewind_surface_transport_errors_without_hub() {
        let ffi = BerryClientFfi::new(BerryClientConfigFfi {
            http_url: "http://127.0.0.1:1".to_string(),
            ws_url: "ws://127.0.0.1:1/ws/v1/client".to_string(),
            client_token: "test-token".to_string(),
            client_version: String::new(),
        })
        .unwrap();

        // respond_question: JSON answers, omitted answers (decline), blank answers.
        for answers in [
            Some(r#"{"choice":"A"}"#.to_string()),
            None,
            Some("   ".to_string()),
        ] {
            let err = ffi
                .respond_question(
                    "s1".to_string(),
                    "q-1".to_string(),
                    answers,
                    Some("cmd-1".to_string()),
                )
                .await
                .unwrap_err();
            assert!(err.to_string().contains("transport error"), "got: {err}");
        }

        let err = ffi
            .fork_session(
                "s1".to_string(),
                Some(2),
                Some("branch".to_string()),
                Some("sess_fork".to_string()),
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        let err = ffi
            .fork_session("s1".to_string(), None, None, None)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");

        let err = ffi.rewind_session("s1".to_string(), 1).await.unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");

        // Failed calls leave local state untouched.
        assert!(ffi.session_view_json("s1".to_string()).is_none());
        assert_eq!(ffi.outbox_json(), "[]");
    }

    #[tokio::test]
    async fn b6f_snapshot_state_and_mode_goal_plan_methods() {
        let ffi = client();

        // apply_snapshot_state_json: invalid JSON rejected before touching state.
        let err = ffi
            .apply_snapshot_state_json("s1".to_string(), "not json".to_string())
            .unwrap_err();
        assert!(err.to_string().contains("invalid SnapshotState JSON"));
        assert!(ffi.session_view_json("s1".to_string()).is_none());

        // Valid projection JSON overlays derived fields (session created).
        let state_json = json!({
            "state": "running",
            "mode": {"mode": null, "permissionMode": "acceptEdits", "interactionMode": "default"},
            "goal": {"goalId": "g1", "objective": "ship B6f", "status": "active"},
            "goalCommands": [{"action": "set", "objective": "ship B6f"}],
            "plan": {"planId": "p1", "kind": "proposed_plan", "status": "proposed"},
            "workflows": [{"workflowId": "wf1", "status": "running"}],
            "background": [{"taskId": "bt1", "status": "waiting"}],
            "subagents": [{"agentId": "sa1", "status": "running"}]
        })
        .to_string();
        let changes = ffi
            .apply_snapshot_state_json("s1".to_string(), state_json)
            .unwrap();
        let parsed: Vec<serde_json::Value> = serde_json::from_str(&changes).unwrap();
        assert_eq!(parsed[0]["type"], "snapshot_applied");
        let view: serde_json::Value =
            serde_json::from_str(&ffi.session_view_json("s1".to_string()).unwrap()).unwrap();
        assert_eq!(view["state"], "running");
        assert_eq!(view["mode"]["permissionMode"], "acceptEdits");
        assert_eq!(view["mode"]["interactionMode"], "default");
        assert_eq!(view["goal"]["objective"], "ship B6f");
        assert_eq!(view["goalCommands"][0]["action"], "set");
        assert_eq!(view["plan"]["planId"], "p1");
        assert_eq!(view["workflows"][0]["workflowId"], "wf1");
        assert_eq!(view["background"][0]["taskId"], "bt1");
        assert_eq!(view["subagents"][0]["agentId"], "sa1");

        // New REST wrappers surface transport errors without a hub.
        let offline = BerryClientFfi::new(BerryClientConfigFfi {
            http_url: "http://127.0.0.1:1".to_string(),
            ws_url: "ws://127.0.0.1:1/ws/v1/client".to_string(),
            client_token: "test-token".to_string(),
            client_version: String::new(),
        })
        .unwrap();
        let err = offline
            .set_session_mode(
                "s1".to_string(),
                Some("acceptEdits".to_string()),
                Some("default".to_string()),
                Some("cmd-1".to_string()),
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        let err = offline
            .goal_command(
                "s1".to_string(),
                "set".to_string(),
                Some("ship B6f".to_string()),
                Some(500),
                Some("cmd-2".to_string()),
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        let err = offline
            .respond_plan(
                "s1".to_string(),
                "p1".to_string(),
                "approve".to_string(),
                Some("lgtm".to_string()),
                Some("cmd-3".to_string()),
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        assert!(
            offline.session_view_json("s1".to_string()).is_none(),
            "failed REST calls leave local state untouched"
        );
    }

    fn offline_config() -> BerryClientConfigFfi {
        BerryClientConfigFfi {
            http_url: "http://127.0.0.1:1".to_string(),
            ws_url: "ws://127.0.0.1:1/ws/v1/client".to_string(),
            client_token: "test-token".to_string(),
            client_version: String::new(),
        }
    }

    fn temp_db(label: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let mut path = std::env::temp_dir();
        path.push(format!(
            "berry_uniffi_{label}_{}_{nanos}.sqlite3",
            std::process::id()
        ));
        path
    }

    fn cleanup_db(path: &std::path::Path) {
        let _ = std::fs::remove_file(path);
        for suffix in ["-wal", "-shm"] {
            let mut sidecar = path.as_os_str().to_os_string();
            sidecar.push(suffix);
            let _ = std::fs::remove_file(std::path::PathBuf::from(sidecar));
        }
    }

    #[tokio::test]
    async fn open_with_sqlite_persists_state_and_outbox_attachments_across_restart() {
        let db = temp_db("restart");
        let db_path = db.to_string_lossy().to_string();
        {
            let ffi = BerryClientFfi::open(offline_config(), db_path.clone()).unwrap();
            ffi.apply_event_json(sample_event_json("s1", "evt_1", 1, "hi"))
                .unwrap();
            ffi.save_persisted_state().await.unwrap();
            let attachments = json!([{
                "fileId": "file_1",
                "filename": "a.txt",
                "mime": "text/plain",
                "size": 3
            }])
            .to_string();
            let err = ffi
                .send_prompt_with(
                    "s1".to_string(),
                    "hello".to_string(),
                    Some("cm_1".to_string()),
                    Some("cmd_1".to_string()),
                    Some(attachments),
                )
                .await
                .unwrap_err();
            assert!(err.to_string().contains("transport error"), "got: {err}");
            let outbox: Vec<serde_json::Value> = serde_json::from_str(&ffi.outbox_json()).unwrap();
            assert_eq!(outbox.len(), 1);
            assert_eq!(outbox[0]["attachments"][0]["fileId"], "file_1");
            assert_eq!(outbox[0]["commandId"], "cmd_1");
        }
        // Reopen the same SQLite file: outbox + attachments survive, and the
        // persisted state loads back.
        let reopened = BerryClientFfi::open(offline_config(), db_path.clone()).unwrap();
        let outbox: Vec<serde_json::Value> = serde_json::from_str(&reopened.outbox_json()).unwrap();
        assert_eq!(outbox.len(), 1);
        assert_eq!(outbox[0]["attachments"][0]["fileId"], "file_1");
        assert!(reopened.load_persisted_state().await.unwrap());
        let snapshot: serde_json::Value = serde_json::from_str(&reopened.snapshot_json()).unwrap();
        assert_eq!(snapshot["sessions"][0]["sessionId"], "s1");

        // Removing one entry persists the empty outbox.
        assert!(reopened.remove_outbox_entry("cm_1".to_string()));
        assert!(!reopened.remove_outbox_entry("cm_1".to_string()));
        let again = BerryClientFfi::open(offline_config(), db_path).unwrap();
        assert_eq!(again.outbox_json(), "[]");
        cleanup_db(&db);
    }

    /// Child half of [`kill_process_restart_recovers_sqlite_state_outbox_and_attachments`]:
    /// only runs when the parent re-executes this test binary with the env
    /// vars set, writes through SQLite, signals readiness and then spins until
    /// the parent sends SIGKILL (no graceful close, no WAL checkpoint).
    #[tokio::test]
    async fn child_process_restart_writer() {
        let Ok(db_path) = std::env::var("BERRY_UNIFFI_RESTART_CHILD_DB") else {
            return;
        };
        let marker = std::env::var("BERRY_UNIFFI_RESTART_CHILD_MARKER").expect("marker path");
        let ffi = BerryClientFfi::open(offline_config(), db_path).expect("open sqlite db");
        ffi.apply_event_json(sample_event_json("s_kill_a", "evt_k1", 1, "before-kill"))
            .expect("apply first event");
        ffi.apply_event_json(sample_event_json("s_kill_b", "evt_k2", 1, "second-session"))
            .expect("apply second event");
        ffi.save_persisted_state().await.expect("save state");
        let attachments = json!([{
            "fileId": "file_kill",
            "filename": "report.pdf",
            "mime": "application/pdf",
            "size": 7
        }])
        .to_string();
        let err = ffi
            .send_prompt_with(
                "s_kill_a".to_string(),
                "survive kill".to_string(),
                Some("cm_kill".to_string()),
                Some("cmd_kill".to_string()),
                Some(attachments),
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"), "got: {err}");
        std::fs::write(&marker, "ready").expect("write ready marker");
        // Wait to be SIGKILLed: keeping every handle open without any close
        // or checkpoint is the crash we want to recover from.
        loop {
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
    }

    #[tokio::test]
    async fn kill_process_restart_recovers_sqlite_state_outbox_and_attachments() {
        let db = temp_db("kill_restart");
        let db_path = db.to_string_lossy().to_string();
        let marker = format!("{db_path}.ready");
        let _ = std::fs::remove_file(&marker);

        let exe = std::env::current_exe().expect("current test binary");
        let mut child = std::process::Command::new(exe)
            .args([
                "--exact",
                "tests::child_process_restart_writer",
                "--nocapture",
            ])
            .env("BERRY_UNIFFI_RESTART_CHILD_DB", &db_path)
            .env("BERRY_UNIFFI_RESTART_CHILD_MARKER", &marker)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn child writer process");

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
        while !std::path::Path::new(&marker).exists() {
            if let Some(status) = child.try_wait().expect("poll child writer") {
                panic!("child writer exited before signalling readiness: {status}");
            }
            if std::time::Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                cleanup_db(&db);
                panic!("child writer did not become ready within 60s");
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        // Hard kill: the child never closes the SQLite connection, so the WAL
        // stays un-checkpointed and recovery relies on SQLite crash safety.
        child.kill().expect("SIGKILL child writer");
        let status = child.wait().expect("reap child writer");
        assert!(!status.success(), "child must die from the kill signal");

        // A fresh process (this one) opens the same database file.
        let reopened =
            BerryClientFfi::open(offline_config(), db_path.clone()).expect("reopen sqlite db");
        let outbox: Vec<serde_json::Value> =
            serde_json::from_str(&reopened.outbox_json()).expect("outbox json");
        assert_eq!(outbox.len(), 1, "outbox row survived SIGKILL");
        assert_eq!(outbox[0]["clientMessageId"], "cm_kill");
        assert_eq!(outbox[0]["sessionId"], "s_kill_a");
        assert_eq!(outbox[0]["prompt"], "survive kill");
        assert_eq!(outbox[0]["commandId"], "cmd_kill");
        assert_eq!(outbox[0]["attachments"][0]["fileId"], "file_kill");
        assert_eq!(outbox[0]["attachments"][0]["filename"], "report.pdf");
        assert_eq!(outbox[0]["attachments"][0]["mime"], "application/pdf");
        assert_eq!(outbox[0]["attachments"][0]["size"], 7);

        assert!(
            reopened.load_persisted_state().await.unwrap(),
            "whole client state survived SIGKILL"
        );
        let snapshot: serde_json::Value =
            serde_json::from_str(&reopened.snapshot_json()).expect("snapshot json");
        let sessions = snapshot["sessions"].as_array().expect("sessions array");
        assert!(sessions.iter().any(|s| s["sessionId"] == "s_kill_a"));
        assert!(sessions.iter().any(|s| s["sessionId"] == "s_kill_b"));
        let view: serde_json::Value = serde_json::from_str(
            &reopened
                .session_view_json("s_kill_a".to_string())
                .expect("session view"),
        )
        .expect("view json");
        assert_eq!(view["streams"][0]["text"], "before-kill");

        // Removing the restored outbox entry persists across another reopen.
        assert!(reopened.remove_outbox_entry("cm_kill".to_string()));
        let again = BerryClientFfi::open(offline_config(), db_path).unwrap();
        assert_eq!(again.outbox_json(), "[]");
        cleanup_db(&db);
        let _ = std::fs::remove_file(&marker);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sync_state_methods_are_thread_safe_inside_tokio() {
        let ffi = client();
        let mut handles = Vec::new();
        for index in 0..8 {
            let ffi = ffi.clone();
            handles.push(std::thread::spawn(move || {
                let session_id = format!("s_concurrent_{index}");
                let event = sample_event_json(&session_id, &format!("evt_c{index}"), 1, "ok");
                ffi.apply_event_json(event).expect("apply from worker");
                let view = ffi
                    .session_view_json(session_id.clone())
                    .expect("view from worker");
                assert!(view.contains(&session_id));
                assert!(!ffi.snapshot_json().is_empty());
            }));
        }
        for handle in handles {
            handle.join().expect("worker thread panicked");
        }
        let snapshot: serde_json::Value =
            serde_json::from_str(&ffi.snapshot_json()).expect("snapshot json");
        let sessions = snapshot["sessions"].as_array().expect("sessions array");
        assert_eq!(sessions.len(), 8);
    }

    #[test]
    fn sync_methods_can_reenter_from_listener_callback() {
        let ffi = client();
        let nested = Arc::new(std::sync::atomic::AtomicBool::new(false));
        struct Reentrant(Arc<BerryClientFfi>, Arc<std::sync::atomic::AtomicBool>);
        impl ClientListener for Reentrant {
            fn on_notification(&self, _kind: String, _payload: String) {
                if !self.1.swap(true, Ordering::SeqCst) {
                    // Re-entrant sync call while the outer call is unwinding its
                    // notification: must not deadlock on a non-reentrant lock.
                    let _ = self
                        .0
                        .apply_event_json(sample_event_json("nested", "evt_n", 1, "inner"));
                }
            }
        }
        ffi.set_listener(Box::new(Reentrant(ffi.clone(), nested.clone())));
        ffi.apply_event_json(sample_event_json("outer", "evt_o", 1, "outer"))
            .expect("outer apply");
        assert!(nested.load(Ordering::SeqCst));
        let view = ffi
            .session_view_json("nested".to_string())
            .expect("nested session created from callback");
        assert!(view.contains("nested"));
    }

    #[tokio::test]
    async fn outbox_clear_and_remove_on_memory_client() {
        let ffi = BerryClientFfi::new(offline_config()).unwrap();
        let err = ffi
            .send_prompt("s1".to_string(), "a".to_string(), Some("cm_a".to_string()))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"));
        let err = ffi
            .send_prompt("s1".to_string(), "b".to_string(), Some("cm_b".to_string()))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transport error"));
        assert_eq!(ffi.clear_outbox(), 2);
        assert_eq!(ffi.outbox_json(), "[]");
        assert_eq!(ffi.clear_outbox(), 0);
    }

    #[tokio::test]
    async fn new_rest_and_ws_wrappers_validate_json_and_surface_transport_errors() {
        let ffi = BerryClientFfi::new(offline_config()).unwrap();

        let err = ffi
            .patch_session_json("s1".to_string(), "not json".to_string())
            .await
            .unwrap_err();
        assert!(err.to_string().contains("invalid PatchSessionRequest JSON"));
        let err = ffi
            .send_prompt_with(
                "s1".to_string(),
                "hi".to_string(),
                None,
                None,
                Some("not json".to_string()),
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("invalid AttachmentRef[] JSON"));
        let err = ffi
            .list_sessions_filtered_json("nope".to_string())
            .await
            .unwrap_err();
        assert!(err.to_string().contains("invalid SessionListQuery JSON"));
        let err = ffi
            .ws_send_notification("x".to_string(), "not json".to_string())
            .await
            .unwrap_err();
        assert!(err.to_string().contains("invalid params JSON"));
        let err = ffi.apply_snapshot_json("not json".to_string()).unwrap_err();
        assert!(err.to_string().contains("invalid SessionSnapshot JSON"));

        // Cursor parts must be provided together before any network call.
        let err = ffi
            .list_events_json("s1".to_string(), Some(1), None, None)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("after_epoch and after_seq"));

        // Valid calls surface transport errors without a hub.
        for result in [
            ffi.health_json().await.map(|_| ()),
            ffi.get_session_json("s1".to_string()).await.map(|_| ()),
            ffi.patch_session_json("s1".to_string(), "{}".to_string())
                .await
                .map(|_| ()),
            ffi.create_session_request_json("{}".to_string())
                .await
                .map(|_| ()),
            ffi.list_events_json("s1".to_string(), None, None, Some(10))
                .await
                .map(|_| ()),
            ffi.send_prompt_with("s1".to_string(), "hi".to_string(), None, None, None)
                .await
                .map(|_| ()),
            ffi.search_session_messages_json("s1".to_string(), "q".to_string(), None)
                .await
                .map(|_| ()),
            ffi.usage_summary_json(Some("s1".to_string()), None, None, None)
                .await
                .map(|_| ()),
            ffi.list_sessions_filtered_json("{}".to_string())
                .await
                .map(|_| ()),
            ffi.sync_from_snapshot_light_json("s1".to_string())
                .await
                .map(|_| ()),
            ffi.sync_from_snapshot_with_limit_json("s1".to_string(), Some(10))
                .await
                .map(|_| ()),
            ffi.fetch_snapshot_json("s1".to_string(), None)
                .await
                .map(|_| ()),
            ffi.ws_subscribe("s1".to_string(), None, None)
                .await
                .map(|_| ()),
            ffi.ws_unsubscribe("s1".to_string()).await.map(|_| ()),
            ffi.ws_ping().await.map(|_| ()),
        ] {
            let err = result.unwrap_err();
            assert!(
                err.to_string().contains("transport error")
                    || err.to_string().contains("not connected"),
                "got: {err}"
            );
        }
        // send_prompt_with without attachments still lands in the outbox on failure.
        let outbox: Vec<serde_json::Value> = serde_json::from_str(&ffi.outbox_json()).unwrap();
        assert_eq!(outbox.len(), 1);
        assert!(outbox[0].get("attachments").is_none());
    }

    #[test]
    fn domain_helpers_and_versions_are_exported() {
        assert!(protocol_version() >= 1);
        assert!(api_version() >= 1);
        assert!(!core_version().is_empty());

        let rows = json!([
            {"id": "old", "createdAt": 100},
            {"id": "new", "createdAt": 500}
        ])
        .to_string();
        let sorted: serde_json::Value =
            serde_json::from_str(&sort_sessions_json(rows, "created".to_string(), false).unwrap())
                .unwrap();
        assert_eq!(sorted[0]["id"], "new");

        let groups = group_sessions_json(
            "[]".to_string(),
            "created".to_string(),
            false,
            "[]".to_string(),
            "[]".to_string(),
        )
        .unwrap();
        assert!(serde_json::from_str::<serde_json::Value>(&groups).is_ok());
        assert_eq!(group_session_machines_json("[]".to_string()).unwrap(), "[]");
        assert_eq!(
            session_search_index_json("[]".to_string(), "x".to_string()).unwrap(),
            r#"{"matchedIds":[],"scores":[]}"#
        );
        assert!(!session_should_show_json("{}".to_string(), None).unwrap());
        let merged = merge_read_state_json(None, "{}".to_string()).unwrap();
        assert!(serde_json::from_str::<serde_json::Value>(&merged).is_ok());
        assert!(merge_read_state_json(None, "not json".to_string()).is_err());
        assert!(ack_read_state_json("not json".to_string(), 1, None).is_err());
    }

    #[tokio::test]
    async fn terminal_ffi_constructs_and_requires_ready_terminal_for_write() {
        let ffi = TerminalClientFfi::new(TerminalConfigFfi {
            http_url: "http://127.0.0.1:1".to_string(),
            ws_url: "ws://127.0.0.1:1/ws/v1/terminal".to_string(),
            client_token: "test-token".to_string(),
            session_id: "s1".to_string(),
        });
        assert!(ffi.terminal_id().is_none());
        assert!(!ffi.is_connected());
        let err = ffi.write("ls\n".to_string()).await.unwrap_err();
        assert!(err.to_string().contains("not connected"), "got: {err}");
        ffi.close_terminal().await;
    }
}
