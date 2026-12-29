//! UniFFI bindings for the shared Berry Core client (Kotlin / Swift).
//!
//! Thin FFI shell over [`berry_client_core::BerryClient`]:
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
//! `berry-client-core` wire shapes, so adding events does not require
//! regenerating the binding surface.

use std::future::Future;
use std::sync::Arc;
use std::task::{Context, Poll, Wake, Waker};

use berry_client_core::{
    BerryClient, BerryClientConfig, ClientError, ClientNotification, SnapshotState,
};
use berry_protocol::{
    BerryEvent, EventCursor, GoalCommandRequest, PlanResponseRequest, SetSessionModeRequest,
};
use serde_json::json;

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
        let mut client_config = BerryClientConfig::new(
            config.http_url,
            config.ws_url,
            empty_to_none(config.client_token),
        );
        client_config.client_version = empty_to_none(config.client_version);
        Ok(Arc::new(Self {
            inner: BerryClient::new(client_config),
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
        let changes = block_on(
            self.inner
                .apply_snapshot_state(&session_id, &snapshot_state),
        );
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
        let changes = block_on(self.inner.apply_event(&event));
        Ok(serde_json::to_string(&changes)?)
    }

    /// Full `ClientSnapshot` JSON (`{connection, sessions}`).
    ///
    /// Synchronous: reads the in-memory state.
    pub fn snapshot_json(&self) -> String {
        let snapshot = block_on(self.inner.snapshot());
        serde_json::to_string(&snapshot).unwrap_or_else(|_| {
            r#"{"connection":{"status":"disconnected"},"sessions":[]}"#.to_string()
        })
    }

    /// One session's `SessionView` JSON, or `None` when the session is
    /// unknown.
    pub fn session_view_json(&self, session_id: String) -> Option<String> {
        block_on(self.inner.session_view(&session_id))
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
}

fn empty_to_none(value: String) -> Option<String> {
    if value.is_empty() { None } else { Some(value) }
}

fn cursor_from(
    after_epoch: Option<i64>,
    after_seq: Option<i64>,
) -> Result<Option<EventCursor>, ClientFfiError> {
    match (after_epoch, after_seq) {
        (Some(epoch), Some(seq)) => Ok(Some(EventCursor::new(epoch, seq))),
        (None, None) => Ok(None),
        _ => Err(ClientFfiError::message(
            "after_epoch and after_seq must be provided together",
        )),
    }
}

/// Map a core [`ClientNotification`] to the `(kind, payload_json)` pair
/// handed to [`ClientListener::on_notification`].
fn notification_parts(notification: &ClientNotification) -> (String, String) {
    match notification {
        ClientNotification::StateChanges { changes } => (
            "state_changes".to_string(),
            serde_json::to_string(changes).unwrap_or_else(|_| "[]".to_string()),
        ),
        ClientNotification::HubFrame { frame } => (
            "hub_frame".to_string(),
            serde_json::to_string(frame).unwrap_or_else(|_| "null".to_string()),
        ),
        ClientNotification::Connected {
            hub_version,
            protocol_version,
            api_version,
        } => (
            "connected".to_string(),
            json!({
                "hubVersion": hub_version,
                "protocolVersion": protocol_version,
                "apiVersion": api_version,
            })
            .to_string(),
        ),
        ClientNotification::Disconnected { message } => (
            "disconnected".to_string(),
            json!({ "message": message }).to_string(),
        ),
        ClientNotification::Error { message } => (
            "error".to_string(),
            json!({ "message": message }).to_string(),
        ),
        ClientNotification::Event { .. } => (
            "event".to_string(),
            serde_json::to_string(notification).unwrap_or_else(|_| "null".to_string()),
        ),
        ClientNotification::SessionsChanged { .. } => (
            "sessions_changed".to_string(),
            serde_json::to_string(notification).unwrap_or_else(|_| "null".to_string()),
        ),
        ClientNotification::BotsChanged { .. } => (
            "bots_changed".to_string(),
            serde_json::to_string(notification).unwrap_or_else(|_| "null".to_string()),
        ),
        ClientNotification::ScopeSubscribed { .. } => (
            "scope_subscribed".to_string(),
            serde_json::to_string(notification).unwrap_or_else(|_| "null".to_string()),
        ),
    }
}

/// Minimal `block_on` for the synchronous state-machine helpers. The futures
/// passed here (`apply_event` / `snapshot` / `session_view`) only acquire
/// `tokio::sync` locks and never touch the tokio reactor, so polling them on
/// the calling thread works from any context (including inside foreign async
/// runtimes and re-entrant listener callbacks).
fn block_on<F: Future>(future: F) -> F::Output {
    struct ThreadWaker(std::thread::Thread);
    impl Wake for ThreadWaker {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
        fn wake_by_ref(self: &Arc<Self>) {
            self.0.unpark();
        }
    }

    let mut future = std::pin::pin!(future);
    let waker = Waker::from(Arc::new(ThreadWaker(std::thread::current())));
    let mut cx = Context::from_waker(&waker);
    loop {
        match future.as_mut().poll(&mut cx) {
            Poll::Ready(output) => return output,
            Poll::Pending => std::thread::park(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
}
