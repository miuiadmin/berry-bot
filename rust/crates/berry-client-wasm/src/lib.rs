//! Web (wasm-bindgen) bindings for the shared Berry Core client.
//!
//! `BerryCoreWasm` is a thin handle over [`core::BerryCore`]: it holds the
//! pure `ClientState` state machine and exposes JSON-in / JSON-out methods to
//! JavaScript/TypeScript. **Transport is owned by the JS host in this phase**:
//! the browser layer opens `fetch` / `WebSocket` connections to the hub and
//! feeds raw hub frame JSON into [`BerryCoreWasm::ingest_hub_frame_json`];
//! `hub.event`, `hub.snapshot-required` and `hub.event-gap` are classified
//! and applied by the shared Rust core. REST commands (`list_sessions`,
//! `send_prompt`, `cancel`, ...) are likewise issued by the JS host via
//! `fetch`, or by a future wasm transport backend.
//!
//! Build + generate the `pkg/` artifacts (see `README.md`):
//!
//! ```text
//! cargo build -p berry-client-wasm --target wasm32-unknown-unknown --release
//! wasm-bindgen --target web --out-dir crates/berry-client-wasm/pkg \
//!   <target-dir>/wasm32-unknown-unknown/release/berry_client_wasm.wasm
//! ```
//!
//! The wasm-bindgen exports are compiled on `wasm32` only; on native targets
//! the crate still compiles as a plain `rlib` exporting [`core::BerryCore`]
//! so its logic can be unit-tested with `cargo test -p berry-client-wasm`.

pub mod core;
pub mod read_state;
pub mod semantics;

#[cfg(target_arch = "wasm32")]
mod client;
#[cfg(target_arch = "wasm32")]
mod storage;

pub use core::{BerryCore, CoreError};

/// Core crate version reported by the binding.
pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(target_arch = "wasm32")]
mod web {
    use wasm_bindgen::prelude::*;

    use crate::core::BerryCore;

    fn to_js(err: crate::CoreError) -> JsValue {
        JsValue::from_str(&err.to_string())
    }

    /// Web handle over the Berry Core state machine.
    ///
    /// `new BerryCoreWasm()` creates an empty state. Feed it hub frames with
    /// `ingestHubFrameJson(frameJson)` or events directly with
    /// `applyEventJson(eventJson)`; both return a JSON array of
    /// `StateChange`. Call `setListener(cb)` to receive
    /// `(kind, payloadJson)` notifications on every change.
    #[wasm_bindgen]
    pub struct BerryCoreWasm {
        core: BerryCore,
    }

    impl Default for BerryCoreWasm {
        fn default() -> Self {
            Self::new()
        }
    }

    #[wasm_bindgen]
    impl BerryCoreWasm {
        /// Create an empty core handle.
        #[wasm_bindgen(constructor)]
        pub fn new() -> BerryCoreWasm {
            BerryCoreWasm {
                core: BerryCore::new(),
            }
        }

        /// Deserialize a `BerryEvent` JSON object, apply it and return the
        /// resulting `StateChange[]` JSON (or `"[]"`).
        #[wasm_bindgen(js_name = applyEventJson)]
        pub fn apply_event_json(&mut self, event_json: &str) -> Result<String, JsValue> {
            self.core.apply_event_json(event_json).map_err(to_js)
        }

        /// Ingest a raw hub WebSocket frame JSON string. Handles `hub.event`,
        /// `hub.snapshot-required` and `hub.event-gap`; other frames return
        /// `"[]"`.
        #[wasm_bindgen(js_name = ingestHubFrameJson)]
        pub fn ingest_hub_frame_json(&mut self, frame_json: &str) -> Result<String, JsValue> {
            self.core.ingest_hub_frame_json(frame_json).map_err(to_js)
        }

        /// Flag a session as needing resync. Returns the `StateChange[]` JSON.
        #[wasm_bindgen(js_name = handleSnapshotRequired)]
        pub fn handle_snapshot_required(&mut self, session_id: &str, reason: &str) -> String {
            self.core.handle_snapshot_required(session_id, reason)
        }

        /// Apply an authoritative `SessionSnapshot` JSON for `session_id`.
        /// Errors when the JSON is invalid or the embedded `sessionId` does
        /// not match `session_id`.
        #[wasm_bindgen(js_name = applySnapshotJson)]
        pub fn apply_snapshot_json(
            &mut self,
            session_id: &str,
            snapshot_json: &str,
        ) -> Result<String, JsValue> {
            self.core
                .apply_snapshot_json(session_id, snapshot_json)
                .map_err(to_js)
        }

        /// Apply a hub snapshot `state` projection JSON (the `state` field of
        /// `GET /api/v1/sessions/{id}/snapshot`) onto `session_id`. Timeline
        /// state already fed from `recentEvents` is preserved; derived fields
        /// (mode/goal/plan/workflows/background/subagents/...) are replaced by
        /// the projection.
        #[wasm_bindgen(js_name = applySnapshotStateJson)]
        pub fn apply_snapshot_state_json(
            &mut self,
            session_id: &str,
            state_json: &str,
        ) -> Result<String, JsValue> {
            self.core
                .apply_snapshot_state_json(session_id, state_json)
                .map_err(to_js)
        }

        /// Apply a REST snapshot response (`GET /api/v1/sessions/{id}/snapshot`:
        /// `{session, cursor, recentEvents, state?}`) in one atomic call.
        ///
        /// Resets the session's derived state, replays `recentEvents`, overlays
        /// `state` when present (older hubs may omit it; mode is then seeded
        /// from the session DTO's `permissionMode`/`interactionMode`), seats the
        /// title and cursor/epoch/lastSeq, and returns the ordered
        /// `StateChange[]` JSON. Throws (without touching state) when the JSON
        /// is invalid or `snapshot.session.id` does not match `session_id`.
        #[wasm_bindgen(js_name = applyRemoteSnapshotJson)]
        pub fn apply_remote_snapshot_json(
            &mut self,
            session_id: &str,
            snapshot_json: &str,
        ) -> Result<String, JsValue> {
            self.core
                .apply_remote_snapshot_json(session_id, snapshot_json)
                .map_err(to_js)
        }

        /// Append (or update) an optimistic locally-known user message in the
        /// session timeline and return the `StateChange[]` JSON (`"[]"` when
        /// no change). Pass the same `local_id` (`clientMessageId`) sent to
        /// `POST /api/v1/sessions/{id}/prompt` so a later `prompt.queued`
        /// event dedupes/updates the same row. When `local_id` is omitted/null
        /// a client-only `local-<ms>-<n>` id is generated.
        #[wasm_bindgen(js_name = appendLocalUserMessage)]
        pub fn append_local_user_message(
            &mut self,
            session_id: &str,
            text: &str,
            local_id: Option<String>,
        ) -> String {
            self.core
                .append_local_user_message(session_id, local_id.as_deref(), text)
        }

        /// Replace the connection state from a `ConnectionState` JSON object
        /// (camelCase `{status, hubVersion?, protocolVersion?, apiVersion?,
        /// lastError?, lastConnectedAt?, reconnectAttempt?}`). Returns the
        /// stored `ConnectionState` JSON and emits a `"connection"`
        /// notification when the state changed. Throws (without touching
        /// state) on invalid JSON.
        #[wasm_bindgen(js_name = setConnectionJson)]
        pub fn set_connection_json(&mut self, connection_json: &str) -> Result<String, JsValue> {
            self.core
                .set_connection_json(connection_json)
                .map_err(to_js)
        }

        /// Full `ClientSnapshot` JSON (`{connection, sessions}`).
        #[wasm_bindgen(js_name = snapshotJson)]
        pub fn snapshot_json(&self) -> String {
            self.core.snapshot_json()
        }

        /// One session's `SessionView` JSON, or `null`/`undefined` when unknown.
        #[wasm_bindgen(js_name = sessionViewJson)]
        pub fn session_view_json(&self, session_id: &str) -> Option<String> {
            self.core.session_view_json(session_id)
        }

        /// Clear derived state for a session and mark it for resync.
        /// `reason` defaults to `"manual_resync"`.
        #[wasm_bindgen(js_name = resetSessionForResync)]
        pub fn reset_session_for_resync(
            &mut self,
            session_id: &str,
            reason: Option<String>,
        ) -> String {
            self.core
                .reset_session_for_resync(session_id, reason.as_deref().unwrap_or("manual_resync"))
        }

        /// Register a listener callback `cb(kind: string, payloadJson: string)`.
        /// Emitted kinds: `"state_changes"` (JSON array of `StateChange`,
        /// fired only when a call produced non-empty changes) and
        /// `"connection"` (updated `ConnectionState` JSON, fired by
        /// `setConnectionJson` when the connection state changed). Passing
        /// `null`/`undefined` clears it.
        #[wasm_bindgen(js_name = setListener)]
        pub fn set_listener(&mut self, listener: Option<js_sys::Function>) {
            match listener {
                Some(func) => {
                    self.core.set_notifier(Some(Box::new(move |kind, payload| {
                        let _ = func.call2(
                            &JsValue::NULL,
                            &JsValue::from_str(&kind),
                            &JsValue::from_str(&payload),
                        );
                    })));
                }
                None => self.core.clear_notifier(),
            }
        }

        /// Remove the listener callback.
        #[wasm_bindgen(js_name = clearListener)]
        pub fn clear_listener(&mut self) {
            self.core.clear_notifier();
        }
    }

    /// Berry protocol version (`berry-protocol::PROTOCOL_VERSION`).
    #[wasm_bindgen(js_name = protocolVersion)]
    pub fn protocol_version() -> u16 {
        berry_protocol::PROTOCOL_VERSION
    }

    /// Berry API version (`berry-protocol::API_VERSION`).
    #[wasm_bindgen(js_name = apiVersion)]
    pub fn api_version() -> u16 {
        berry_protocol::API_VERSION
    }

    /// Core crate version string.
    #[wasm_bindgen(js_name = coreVersion)]
    pub fn core_version() -> String {
        crate::CORE_VERSION.to_string()
    }

    fn to_js_msg(err: String) -> JsValue {
        JsValue::from_str(&err)
    }

    /// Shared list ordering over a session row JSON array (K1-1/K1-2).
    #[wasm_bindgen(js_name = sortSessionsJson)]
    pub fn sort_sessions_json(
        sessions_json: &str,
        mode: &str,
        active_first: bool,
    ) -> Result<String, JsValue> {
        crate::semantics::sort_sessions_json(sessions_json, mode, active_first).map_err(to_js_msg)
    }

    /// `{unread, attention}` for one session summary (K1-1/K1-2).
    #[wasm_bindgen(js_name = sessionAttentionJson)]
    pub fn session_attention_json(
        summary_json: &str,
        last_seen_at: f64,
        manual_unread_given: bool,
        manual_unread_at: Option<f64>,
        tail_followed: bool,
    ) -> Result<String, JsValue> {
        crate::semantics::session_attention_json(
            summary_json,
            last_seen_at as i64,
            manual_unread_given,
            manual_unread_at.map(|value| value as i64),
            tail_followed,
        )
        .map_err(to_js_msg)
    }

    /// The row's job verdict (`live` / `stale` / `none` / null without a clock).
    #[wasm_bindgen(js_name = sessionJobStateJson)]
    pub fn session_job_state_json(
        summary_json: &str,
        now: Option<f64>,
    ) -> Result<Option<String>, JsValue> {
        crate::semantics::session_job_state_json(summary_json, now.map(|value| value as i64))
            .map(|state| state.map(str::to_string))
            .map_err(to_js_msg)
    }

    /// `attachedJobClaim` for a bare job row.
    #[wasm_bindgen(js_name = attachedJobClaimJson)]
    pub fn attached_job_claim_json(
        job_json: &str,
        now: Option<f64>,
    ) -> Result<Option<String>, JsValue> {
        crate::semantics::attached_job_claim_json(job_json, now.map(|value| value as i64))
            .map(|state| state.map(str::to_string))
            .map_err(to_js_msg)
    }

    /// Every "in progress" flag of a row at `now`.
    #[wasm_bindgen(js_name = sessionInProgressJson)]
    pub fn session_in_progress_json(summary_json: &str, now: f64) -> Result<String, JsValue> {
        crate::semantics::session_in_progress_json(summary_json, now as i64).map_err(to_js_msg)
    }

    /// Row ids kept by `deduplicateSessionsByAgentId` (K1-2).
    #[wasm_bindgen(js_name = deduplicateSessionsJson)]
    pub fn deduplicate_sessions_json(
        rows_json: &str,
        selected: Option<String>,
    ) -> Result<String, JsValue> {
        crate::semantics::deduplicate_sessions_json(rows_json, selected.as_deref())
            .map_err(to_js_msg)
    }

    /// Row ids kept by `prepareSidebarSessions`.
    #[wasm_bindgen(js_name = prepareSidebarSessionsJson)]
    pub fn prepare_sidebar_sessions_json(
        rows_json: &str,
        selected: Option<String>,
    ) -> Result<String, JsValue> {
        crate::semantics::prepare_sidebar_sessions_json(rows_json, selected.as_deref())
            .map_err(to_js_msg)
    }

    /// Row ids kept by `filterSessionsForListStatus`.
    #[wasm_bindgen(js_name = filterSessionsStatusJson)]
    pub fn filter_sessions_status_json(
        rows_json: &str,
        status: &str,
        selected: Option<String>,
    ) -> Result<String, JsValue> {
        crate::semantics::filter_sessions_status_json(rows_json, status, selected.as_deref())
            .map_err(to_js_msg)
    }

    /// Row ids kept by `filterWorkingSessionsOnly`.
    #[wasm_bindgen(js_name = filterWorkingSessionsJson)]
    pub fn filter_working_sessions_json(
        rows_json: &str,
        selected: Option<String>,
    ) -> Result<String, JsValue> {
        crate::semantics::filter_working_sessions_json(rows_json, selected.as_deref())
            .map_err(to_js_msg)
    }

    /// A row's duplicate key (`null` when it has none).
    #[wasm_bindgen(js_name = sessionDedupKeyJson)]
    pub fn session_dedup_key_json(row_json: &str) -> Result<Option<String>, JsValue> {
        crate::semantics::session_dedup_key_json(row_json).map_err(to_js_msg)
    }

    /// Whether the sidebar shows the row.
    #[wasm_bindgen(js_name = sessionShouldShowJson)]
    pub fn session_should_show_json(
        row_json: &str,
        selected: Option<String>,
    ) -> Result<bool, JsValue> {
        crate::semantics::session_should_show_json(row_json, selected.as_deref()).map_err(to_js_msg)
    }

    /// Whether the row is an inactive empty draft stub.
    #[wasm_bindgen(js_name = sessionIsStubJson)]
    pub fn session_is_stub_json(row_json: &str) -> Result<bool, JsValue> {
        crate::semantics::session_is_stub_json(row_json).map_err(to_js_msg)
    }

    /// Session-list search relevance index (`{matchedIds, scores}`) as JSON.
    #[wasm_bindgen(js_name = sessionSearchIndexJson)]
    pub fn session_search_index_json(rows_json: &str, query: &str) -> Result<String, JsValue> {
        crate::semantics::session_search_index_json(rows_json, query).map_err(to_js_msg)
    }

    /// Whether a row matches a search query (`sessionMatchesQuery`).
    #[wasm_bindgen(js_name = sessionSearchMatchesJson)]
    pub fn session_search_matches_json(row_json: &str, query: &str) -> Result<bool, JsValue> {
        crate::semantics::session_search_matches_json(row_json, query).map_err(to_js_msg)
    }

    /// Directory groups (`{key, directory, machineId, sessionIds, ...}`) as JSON.
    #[wasm_bindgen(js_name = groupSessionsJson)]
    pub fn group_sessions_json(
        rows_json: &str,
        sort: &str,
        active_first: bool,
        archiving_json: &str,
        reopening_json: &str,
    ) -> Result<String, JsValue> {
        crate::semantics::group_sessions_json(
            rows_json,
            sort,
            active_first,
            archiving_json,
            reopening_json,
        )
        .map_err(to_js_msg)
    }

    /// Machine groups (in order) from directory groups as JSON.
    #[wasm_bindgen(js_name = groupSessionMachinesJson)]
    pub fn group_session_machines_json(groups_json: &str) -> Result<String, JsValue> {
        crate::semantics::group_session_machines_json(groups_json).map_err(to_js_msg)
    }

    /// The In progress buckets (`jobs` / `working` / `pending`) as JSON id arrays.
    #[wasm_bindgen(js_name = bucketRunningSessionsJson)]
    pub fn bucket_running_sessions_json(
        rows_json: &str,
        mode: &str,
        now: f64,
    ) -> Result<String, JsValue> {
        crate::semantics::bucket_running_sessions_json(rows_json, mode, now as i64)
            .map_err(to_js_msg)
    }

    /// Merge an authoritative read state into the held one (highest version wins).
    #[wasm_bindgen(js_name = mergeReadStateJson)]
    pub fn merge_read_state_json(
        current_json: Option<String>,
        incoming_json: &str,
    ) -> Result<String, JsValue> {
        crate::read_state::merge_read_state_json(current_json.as_deref(), incoming_json)
            .map_err(to_js_msg)
    }

    /// The state a page shows: authoritative state + a queued intent applied.
    #[wasm_bindgen(js_name = readStateEffectiveJson)]
    pub fn read_state_effective_json(
        server_json: &str,
        pending_json: Option<String>,
    ) -> Result<String, JsValue> {
        crate::read_state::read_state_effective_json(server_json, pending_json.as_deref())
            .map_err(to_js_msg)
    }

    /// A queued read-state intent rebased on an acknowledged state of an
    /// in-flight request.
    #[wasm_bindgen(js_name = rebaseQueuedReadIntentJson)]
    pub fn rebase_queued_read_intent_json(
        queued_json: &str,
        in_flight_json: &str,
        response_json: &str,
    ) -> Result<String, JsValue> {
        crate::read_state::rebase_queued_intent_json(queued_json, in_flight_json, response_json)
            .map_err(to_js_msg)
    }

    /// What to do after a conflict (409) carrying the authoritative state:
    /// `null` drops the intent, otherwise `{intent, attempts}`.
    #[wasm_bindgen(js_name = readIntentAfterConflictJson)]
    pub fn read_intent_after_conflict_json(
        rejected_json: &str,
        authoritative_json: &str,
        restore_json: Option<String>,
        attempts: f64,
    ) -> Result<Option<String>, JsValue> {
        crate::read_state::read_intent_after_conflict_json(
            rejected_json,
            authoritative_json,
            restore_json.as_deref(),
            attempts,
        )
        .map_err(to_js_msg)
    }

    /// The hub's `read` acknowledgement transition: `{state, changed}`.
    #[wasm_bindgen(js_name = ackReadStateJson)]
    pub fn ack_read_state_json(
        current_json: &str,
        read_revision: f64,
        expected_version: Option<f64>,
    ) -> Result<String, JsValue> {
        crate::read_state::ack_read_state_json(current_json, read_revision, expected_version)
            .map_err(to_js_msg)
    }
}

#[cfg(target_arch = "wasm32")]
pub use web::{BerryCoreWasm, api_version, core_version, protocol_version};
