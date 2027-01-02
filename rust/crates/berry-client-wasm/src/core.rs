//! Transport-free Berry Core state wrapper shared by the `wasm32` binding
//! export and native tests.
//!
//! This module never touches the network: it wraps [`berry_client_kernel::ClientState`]
//! plus the pure state-machine functions (`apply_event`,
//! `handle_snapshot_required`, `apply_snapshot`, `reset_session_for_resync`)
//! and the transport-free frame classifier (`parse_hub_frame`). On the web
//! the JS host owns the transport: it opens `fetch` / `WebSocket` against the
//! hub and feeds raw hub frame JSON strings into [`BerryCore::ingest_hub_frame_json`].
//! `send_prompt` / `cancel` / `list_sessions` likewise go through `fetch` on
//! the JS side (or a later wasm transport backend); this layer only owns the
//! shared deterministic core logic.

use std::collections::HashMap;
use std::fmt;

use berry_client_kernel::presenters::api as presenter_api;
use berry_client_kernel::{
    ClientState, ConnectionState, HubFrame, RemoteSnapshot, SessionSnapshot, SnapshotState,
    StateChange, TimelineRenderModel, append_local_user_message_at, apply_event,
    apply_remote_snapshot, apply_snapshot, apply_snapshot_state, handle_snapshot_required,
    parse_hub_frame, reset_session_for_resync,
};
use berry_protocol::BerryEvent;
use serde_json::Value;

/// Error raised by the pure core wrapper (bad JSON / mismatched arguments).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoreError(String);

impl CoreError {
    pub fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }

    pub fn message(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for CoreError {}

/// Wall-clock milliseconds since the Unix epoch.
///
/// `berry_client_kernel::now_ms()` has no system clock on
/// `wasm32-unknown-unknown`, so the wasm build reads JavaScript's `Date.now()`.
fn current_time_ms() -> i64 {
    #[cfg(target_arch = "wasm32")]
    {
        js_sys::Date::now() as i64
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        berry_client_kernel::now_ms()
    }
}

/// Notification callback: `(kind, payload_json)`.
///
/// Kinds emitted by [`BerryCore`]:
/// - `"state_changes"` — payload is a JSON array of `StateChange` (only
///   emitted when at least one change was produced).
/// - `"connection"` — payload is the updated `ConnectionState` JSON (only
///   emitted by [`BerryCore::set_connection_json`] when it actually changes
///   the connection state).
type Notifier = Box<dyn FnMut(String, String)>;

/// Pure state-machine wrapper around `ClientState`.
pub struct BerryCore {
    state: ClientState,
    notifier: Option<Notifier>,
    local_message_counter: u64,
    /// Per-session incremental timeline models (W1-07 `TimelinePatch`).
    timelines: HashMap<String, TimelineRenderModel>,
}

impl Default for BerryCore {
    fn default() -> Self {
        Self::new()
    }
}

impl BerryCore {
    pub fn new() -> Self {
        Self {
            state: ClientState::default(),
            notifier: None,
            local_message_counter: 0,
            timelines: HashMap::new(),
        }
    }

    /// Register (or replace) the notification callback.
    pub fn set_notifier(&mut self, notifier: Option<Notifier>) {
        self.notifier = notifier;
    }

    /// Remove the notification callback.
    pub fn clear_notifier(&mut self) {
        self.notifier = None;
    }

    /// Borrow the underlying client state (tests / diagnostics).
    pub fn state(&self) -> &ClientState {
        &self.state
    }

    /// Borrow the underlying client state mutably.
    pub fn state_mut(&mut self) -> &mut ClientState {
        &mut self.state
    }

    fn notify(&mut self, kind: &str, payload: String) {
        let Some(notifier) = self.notifier.as_mut() else {
            return;
        };
        notifier(kind.to_string(), payload);
    }

    /// Serialize `changes` and emit a `"state_changes"` notification when
    /// there is at least one change. Infallible in practice (`StateChange`
    /// is plain serde data); falls back to `"[]"` on the impossible error.
    fn emit_changes(&mut self, changes: Vec<StateChange>) -> String {
        let json = serde_json::to_string(&changes).unwrap_or_else(|_| "[]".to_string());
        if !changes.is_empty() {
            self.notify("state_changes", json.clone());
        }
        json
    }

    /// Deserialize a `BerryEvent` JSON object and apply it to the state
    /// machine. Returns the resulting `StateChange` array JSON (`"[]"` when
    /// nothing changed).
    pub fn apply_event_json(&mut self, event_json: &str) -> Result<String, CoreError> {
        let event: BerryEvent = serde_json::from_str(event_json)
            .map_err(|err| CoreError::new(format!("invalid BerryEvent JSON: {err}")))?;
        let changes = apply_event(&mut self.state, &event);
        Ok(self.emit_changes(changes))
    }

    /// Ingest one raw hub WebSocket frame (JSON text).
    ///
    /// - `hub.event` → applies `params.event` via `apply_event`.
    /// - `hub.snapshot-required` → `handle_snapshot_required(sessionId, reason)`.
    /// - `hub.event-gap` with a `sessionId` → `handle_snapshot_required(sessionId, "event_gap")`.
    /// - anything else → `Ok("[]")` (no state change).
    ///
    /// Emits `"state_changes"` when changes were produced.
    pub fn ingest_hub_frame_json(&mut self, frame_json: &str) -> Result<String, CoreError> {
        let value: Value = serde_json::from_str(frame_json)
            .map_err(|err| CoreError::new(format!("invalid hub frame JSON: {err}")))?;
        let changes = match parse_hub_frame(&value) {
            HubFrame::Event(notification) => apply_event(&mut self.state, &notification.event),
            HubFrame::SnapshotRequired(required) => {
                handle_snapshot_required(&mut self.state, &required.session_id, &required.reason)
            }
            HubFrame::EventGap {
                session_id: Some(session_id),
                ..
            } => handle_snapshot_required(&mut self.state, &session_id, "event_gap"),
            _ => Vec::new(),
        };
        Ok(self.emit_changes(changes))
    }

    /// Flag a session as needing resync (`needs_resync = true`). Returns the
    /// `StateChange` array JSON.
    pub fn handle_snapshot_required(&mut self, session_id: &str, reason: &str) -> String {
        let changes = handle_snapshot_required(&mut self.state, session_id, reason);
        self.emit_changes(changes)
    }

    /// Apply an authoritative `SessionSnapshot` JSON for `session_id`.
    ///
    /// The snapshot's own `sessionId` must match `session_id`; a mismatch (or
    /// malformed JSON) is reported as an error without touching state.
    pub fn apply_snapshot_json(
        &mut self,
        session_id: &str,
        snapshot_json: &str,
    ) -> Result<String, CoreError> {
        let snapshot: SessionSnapshot = serde_json::from_str(snapshot_json)
            .map_err(|err| CoreError::new(format!("invalid SessionSnapshot JSON: {err}")))?;
        if snapshot.session_id != session_id {
            return Err(CoreError::new(format!(
                "snapshot sessionId '{}' does not match session_id '{}'",
                snapshot.session_id, session_id
            )));
        }
        let changes = apply_snapshot(&mut self.state, &snapshot);
        Ok(self.emit_changes(changes))
    }

    /// Apply a hub snapshot `state` projection JSON (the `state` field of
    /// `GET /api/v1/sessions/{id}/snapshot`, i.e. the store
    /// `SessionStateProjection` camelCase shape) onto `session_id`.
    ///
    /// Timeline fields already derived from `recentEvents` (`messages`,
    /// `streams`) are preserved; the projection replaces the derived fields
    /// (mode, goal, goalCommands, plan, workflows, background, subagents,
    /// pendingPermissions, questions, usage, usageRoundSummaries, rateLimit,
    /// activeTurn, turns, errors, notices, compactions, prompts, waiting,
    /// tools, images, diffs). Creates the session entry when unknown.
    pub fn apply_snapshot_state_json(
        &mut self,
        session_id: &str,
        state_json: &str,
    ) -> Result<String, CoreError> {
        let snapshot_state: SnapshotState = serde_json::from_str(state_json)
            .map_err(|err| CoreError::new(format!("invalid SnapshotState JSON: {err}")))?;
        let changes = apply_snapshot_state(&mut self.state, session_id, &snapshot_state);
        Ok(self.emit_changes(changes))
    }

    /// Apply a REST snapshot response (`GET /api/v1/sessions/{id}/snapshot`:
    /// `{session, cursor, recentEvents, state?}`) in one atomic call.
    ///
    /// Equivalent to the native `BerryClient::sync_from_snapshot`: validates
    /// `snapshot.session.id == session_id`, resets the session's derived
    /// state, replays `recentEvents`, overlays `state` when present (older
    /// hubs may omit it; the mode is then seeded from the session DTO),
    /// seats the title and cursor/epoch/lastSeq, and returns the ordered
    /// `StateChange` array as JSON. Invalid JSON or a session mismatch is an
    /// error and leaves the state untouched.
    pub fn apply_remote_snapshot_json(
        &mut self,
        session_id: &str,
        snapshot_json: &str,
    ) -> Result<String, CoreError> {
        let snapshot: RemoteSnapshot = serde_json::from_str(snapshot_json)
            .map_err(|err| CoreError::new(format!("invalid RemoteSnapshot JSON: {err}")))?;
        let (changes, _applied) = apply_remote_snapshot(&mut self.state, session_id, &snapshot)
            .map_err(|err| CoreError::new(err.to_string()))?;
        Ok(self.emit_changes(changes))
    }

    /// Append (or update) an optimistic locally-known user message in the
    /// session timeline and return the resulting `StateChange[]` JSON
    /// (`"[]"` when the same local id already holds the same text).
    ///
    /// Pass the same `local_id` (`clientMessageId`) that was sent to
    /// `POST /api/v1/sessions/{id}/prompt`: a later `prompt.queued` event or a
    /// repeated call with the same id dedupes/updates the same row instead of
    /// adding another message. When `local_id` is `None`/empty, a `local-…`
    /// id is generated (it only exists client-side).
    pub fn append_local_user_message(
        &mut self,
        session_id: &str,
        local_id: Option<&str>,
        text: &str,
    ) -> String {
        let now = current_time_ms();
        let generated;
        let local_id = match local_id.map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => id,
            None => {
                generated = format!("local-{}-{}", now, self.local_message_counter);
                self.local_message_counter = self.local_message_counter.wrapping_add(1);
                generated.as_str()
            }
        };
        let timestamp = (now != 0).then_some(now);
        let changes =
            append_local_user_message_at(&mut self.state, session_id, local_id, text, timestamp);
        self.emit_changes(changes)
    }

    /// Replace the connection state from a `ConnectionState` JSON object
    /// (camelCase: `{status, hubVersion?, protocolVersion?, apiVersion?,
    /// lastError?, lastConnectedAt?, reconnectAttempt?}`; missing fields take
    /// defaults, unknown fields are ignored).
    ///
    /// Returns the stored `ConnectionState` JSON. Emits a `"connection"`
    /// notification with that JSON when the state actually changed. Invalid
    /// JSON is an error and leaves the previous connection state untouched.
    pub fn set_connection_json(&mut self, connection_json: &str) -> Result<String, CoreError> {
        let connection: ConnectionState = serde_json::from_str(connection_json)
            .map_err(|err| CoreError::new(format!("invalid ConnectionState JSON: {err}")))?;
        let previous = serde_json::to_string(&self.state.connection).ok();
        self.state.connection = connection;
        let json =
            serde_json::to_string(&self.state.connection).unwrap_or_else(|_| "null".to_string());
        if previous.as_deref() != Some(json.as_str()) {
            self.notify("connection", json.clone());
        }
        Ok(json)
    }

    /// Clear derived session state and reset it for resync.
    pub fn reset_session_for_resync(&mut self, session_id: &str, reason: &str) -> String {
        let changes = reset_session_for_resync(&mut self.state, session_id, reason);
        self.emit_changes(changes)
    }

    /// Full `ClientSnapshot` JSON (`{connection, sessions}`).
    pub fn snapshot_json(&self) -> String {
        serde_json::to_string(&self.state.snapshot()).unwrap_or_else(|_| {
            r#"{"connection":{"status":"disconnected"},"sessions":[]}"#.to_string()
        })
    }

    /// One session's `SessionView` JSON, or `None` when unknown.
    pub fn session_view_json(&self, session_id: &str) -> Option<String> {
        let view = self.state.session_view(session_id)?;
        Some(serde_json::to_string(&view).unwrap_or_else(|_| "null".to_string()))
    }

    // -- W1-07 presenters ---------------------------------------------------

    /// Full `TimelineRenderModel` JSON for one session, seeding (or replacing)
    /// the cached incremental model used by [`Self::apply_event_timeline_json`]
    /// and [`Self::timeline_patch_json`].
    pub fn timeline_model_json(
        &mut self,
        session_id: &str,
        max_rows: Option<usize>,
    ) -> Result<Option<String>, CoreError> {
        let Some(view) = self.state.session_view(session_id) else {
            return Ok(None);
        };
        let model = TimelineRenderModel::from_view(&view, max_rows);
        let json = model
            .snapshot_json()
            .map_err(|err| CoreError::new(format!("timeline encode: {err}")))?;
        self.timelines.insert(session_id.to_string(), model);
        Ok(Some(json))
    }

    /// Apply a `StateChange[]` JSON produced by an earlier `apply_event_json`
    /// to the cached timeline model and return the incremental `TimelinePatch`
    /// JSON. The model is seeded from the current view when absent.
    pub fn timeline_patch_json(
        &mut self,
        session_id: &str,
        changes_json: &str,
    ) -> Result<String, CoreError> {
        let changes = presenter_api::parse_changes(changes_json)
            .map_err(|err| CoreError::new(format!("invalid StateChange[] JSON: {err}")))?;
        let Some(view) = self.state.session_view(session_id) else {
            return Err(CoreError::new(format!("unknown session: {session_id}")));
        };
        let model = self
            .timelines
            .entry(session_id.to_string())
            .or_insert_with(|| TimelineRenderModel::from_view(&view, None));
        let patch = model.apply_changes(&view, &changes);
        serde_json::to_string(&patch)
            .map_err(|err| CoreError::new(format!("timeline patch encode: {err}")))
    }

    /// Apply one event, notify `"state_changes"` and `"timeline_patch"`, and
    /// return the incremental `TimelinePatch` JSON for the event's session.
    /// The timeline model is auto-seeded from the pre-event view.
    pub fn apply_event_timeline_json(&mut self, event_json: &str) -> Result<String, CoreError> {
        let event: BerryEvent = serde_json::from_str(event_json)
            .map_err(|err| CoreError::new(format!("invalid BerryEvent JSON: {err}")))?;
        let session_id = event.session_id.clone();
        if !self.timelines.contains_key(&session_id) {
            let model = match self.state.session_view(&session_id) {
                Some(view) => TimelineRenderModel::from_view(&view, None),
                None => TimelineRenderModel::empty(&session_id, None),
            };
            self.timelines.insert(session_id.clone(), model);
        }
        let changes = apply_event(&mut self.state, &event);
        let changes_json = serde_json::to_string(&changes).unwrap_or_else(|_| "[]".to_string());
        if !changes.is_empty() {
            self.notify("state_changes", changes_json);
        }
        let Some(view) = self.state.session_view(&session_id) else {
            return Ok(String::new());
        };
        let patch = match self.timelines.get_mut(&session_id) {
            Some(model) => model.apply_changes(&view, &changes),
            None => return Ok(String::new()),
        };
        let patch_json = serde_json::to_string(&patch)
            .map_err(|err| CoreError::new(format!("timeline patch encode: {err}")))?;
        if !patch.is_empty() {
            self.notify("timeline_patch", patch_json.clone());
        }
        Ok(patch_json)
    }

    /// `InteractionPresenter` JSON for one session.
    pub fn interaction_json(&self, session_id: &str) -> Result<Option<String>, CoreError> {
        let Some(view) = self.state.session_view(session_id) else {
            return Ok(None);
        };
        let presenter = berry_client_kernel::InteractionPresenter::from_view(&view);
        serde_json::to_string(&presenter)
            .map(Some)
            .map_err(|err| CoreError::new(format!("interaction encode: {err}")))
    }

    /// `ComposerCapabilityModel` JSON for one session.
    pub fn composer_json(
        &self,
        session_id: &str,
        models_json: Option<&str>,
        capabilities_json: Option<&str>,
    ) -> Result<Option<String>, CoreError> {
        let Some(view) = self.state.session_view(session_id) else {
            return Ok(None);
        };
        let view_json = serde_json::to_string(&view)
            .map_err(|err| CoreError::new(format!("view encode: {err}")))?;
        presenter_api::composer_view_json(&view_json, models_json, capabilities_json)
            .map(Some)
            .map_err(CoreError::new)
    }

    /// `DraftsOutboxPresenter` JSON for one session.
    pub fn drafts_outbox_json(
        &self,
        session_id: &str,
        drafts_json: Option<&str>,
        outbox_json: Option<&str>,
        now: Option<i64>,
    ) -> Result<Option<String>, CoreError> {
        let Some(view) = self.state.session_view(session_id) else {
            return Ok(None);
        };
        let view_json = serde_json::to_string(&view)
            .map_err(|err| CoreError::new(format!("view encode: {err}")))?;
        presenter_api::drafts_outbox_json(&view_json, drafts_json, outbox_json, now)
            .map(Some)
            .map_err(CoreError::new)
    }

    /// `TurnView` / `PromptWaitView` JSON for one session.
    pub fn turn_view_json(
        &self,
        session_id: &str,
        now: Option<i64>,
    ) -> Result<Option<String>, CoreError> {
        let Some(view) = self.state.session_view(session_id) else {
            return Ok(None);
        };
        let view_json = serde_json::to_string(&view)
            .map_err(|err| CoreError::new(format!("view encode: {err}")))?;
        presenter_api::turn_view_json(&view_json, now)
            .map(Some)
            .map_err(CoreError::new)
    }
}
