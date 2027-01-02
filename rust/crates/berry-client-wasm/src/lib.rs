//! Web (wasm-bindgen) bindings for the shared Berry Core client (`BerryClientWasm`).
//!
//! The browser runtime uses `BerryClientWasm` (from `client.rs`) plus the shared
//! `semantics` and `read_state` helpers. On native targets the crate also exposes
//! `core::BerryCore` for pure-Rust unit tests.

#[cfg(not(target_arch = "wasm32"))]
pub mod core;
pub use berry_client_kernel::{read_state, semantics};

#[cfg(target_arch = "wasm32")]
mod client;
#[cfg(target_arch = "wasm32")]
mod presenters;
#[cfg(target_arch = "wasm32")]
mod storage;

#[cfg(not(target_arch = "wasm32"))]
pub use core::{BerryCore, CoreError};
#[cfg(target_arch = "wasm32")]
pub use presenters::TimelinePresenterWasm;

/// Core crate version reported by the binding.
pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(target_arch = "wasm32")]
mod web {
    use wasm_bindgen::prelude::*;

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
pub use web::{api_version, core_version, protocol_version};
