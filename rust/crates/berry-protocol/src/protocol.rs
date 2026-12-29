//! New protocol v1: transport versions, RPC frames, method names and DTOs.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::records::{GoalRecord, PlanRecord, SessionDto};

/// Version of the wire protocol defined by `docs/protocol-v1.md`.
pub const PROTOCOL_VERSION: u16 = 1;
/// Version of the REST/WS API surface (renamed from the legacy API_VERSION).
pub const API_VERSION: u16 = 1;

/// Well-known WS method names (v1).
pub mod methods {
    // runner -> hub
    pub const RUNNER_HELLO: &str = "runner.hello";
    pub const RUNNER_HEARTBEAT: &str = "runner.heartbeat";
    pub const RUNNER_EVENT: &str = "runner.event";
    pub const RUNNER_COMMAND_RECEIPT: &str = "runner.command.receipt";
    pub const RUNNER_SESSION_STATE: &str = "runner.session.state";
    /// Sent once after `runner.hello` and the offline spool replay: the
    /// runner has no older events left to deliver, so the hub can settle the
    /// turns it did not report immediately.
    pub const RUNNER_SPOOL_DRAINED: &str = "runner.spool_drained";

    // hub -> runner
    pub const HUB_COMMAND_PROMPT: &str = "hub.command.prompt";
    pub const HUB_COMMAND_CANCEL: &str = "hub.command.cancel";
    pub const HUB_COMMAND_RESPOND_PERMISSION: &str = "hub.command.respond_permission";
    pub const HUB_COMMAND_RESPOND_QUESTION: &str = "hub.command.respond_question";
    pub const HUB_COMMAND_SESSION: &str = "hub.command.session";
    /// Session mode change (D-03): `SessionConfigCommandParams`.
    pub const HUB_COMMAND_SESSION_CONFIG: &str = "hub.command.session_config";
    /// Goal command (D-05): `GoalCommandParams`.
    pub const HUB_COMMAND_GOAL: &str = "hub.command.goal";
    /// Plan approval decision (D-06): `PlanResponseCommandParams`.
    pub const HUB_COMMAND_PLAN_RESPONSE: &str = "hub.command.plan_response";
    /// hub -> runner request: read the machine's agent setup and keys
    /// (`CollectModelSetupRequest` → `CollectModelSetupResponse`).
    pub const HUB_COLLECT: &str = "hub.collect";
    /// hub -> runner request: put a prompt into the running turn's inbox so
    /// the agent takes it at its next step instead of cancelling the turn
    /// (`SteerParams` → `{ok:true}`). The runner answers an error when its
    /// adapter has no live steer channel; the hub then falls back to
    /// cancel-and-prompt.
    pub const HUB_STEER: &str = "hub.steer";
    pub const HUB_PROBE: &str = "hub.probe";
    /// hub -> runner request: make a model call to a gateway on the hub's
    /// behalf, from this machine — for a gateway the hub itself cannot reach
    /// (`RunnerRelayOpenParams` → `RunnerRelayHead`). The answer follows in
    /// `runner.relay_chunk` frames, up to `runner.relay_end`.
    pub const HUB_RELAY_OPEN: &str = "hub.relay_open";
    /// hub -> runner notification: the caller is gone or the hub will read no
    /// further; the call is dropped on the machine (`RunnerRelayAbortParams`).
    pub const HUB_RELAY_ABORT: &str = "hub.relay_abort";
    /// hub -> runner notification: the hub holds enough of this call's answer
    /// for its caller (`RunnerRelayAbortParams`); the machine stops reading
    /// the gateway until `hub.relay_resume`, and the gateway waits in turn.
    /// A runner of a build that does not know it reads on — the hub then
    /// holds the answer up to its own limit.
    pub const HUB_RELAY_PAUSE: &str = "hub.relay_pause";
    /// hub -> runner notification: read the gateway again
    /// (`RunnerRelayAbortParams`).
    pub const HUB_RELAY_RESUME: &str = "hub.relay_resume";
    /// hub -> runner request: something done on the machine for a session and
    /// answered there and then (`LocalRequest` → `LocalResponse`) — the
    /// skills and slash commands its directory offers, a directory listed, a
    /// file read, the working tree's Git state.
    pub const HUB_LOCAL: &str = "hub.local";
    /// hub -> runner request: bring this runner to a build the hub keeps
    /// (`RunnerUpgradeParams` → `RunnerUpgradeResult`). The runner fetches the
    /// executable with the grant the hub gives it, checks it against the
    /// hash the hub states, puts it in place of its own, and starts again
    /// when nothing is running.
    pub const RUNNER_UPGRADE: &str = "runner.upgrade";
    pub const HUB_PING: &str = "hub.ping";

    // client -> hub
    pub const CLIENT_HELLO: &str = "client.hello";
    pub const CLIENT_SUBSCRIBE: &str = "client.subscribe";
    pub const CLIENT_UNSUBSCRIBE: &str = "client.unsubscribe";
    pub const CLIENT_PING: &str = "client.ping";
    /// client -> hub notification: the page of this connection is on screen
    /// or hidden (`ClientVisibilityParams`). The hub sends no Web Push for
    /// what a visible page is already told.
    pub const CLIENT_VISIBILITY: &str = "client.visibility";

    // hub -> client
    pub const HUB_WELCOME: &str = "hub.welcome";
    pub const HUB_EVENT: &str = "hub.event";
    pub const HUB_SUBSCRIBED: &str = "hub.subscribed";
    pub const HUB_SNAPSHOT_REQUIRED: &str = "hub.snapshot-required";
    pub const HUB_SESSIONS_CHANGED: &str = "hub.sessions.changed";
    pub const HUB_BOTS_CHANGED: &str = "hub.bots.changed";
    pub const HUB_EVENT_GAP: &str = "hub.event-gap";
    pub const HUB_PONG: &str = "hub.pong";
    pub const HUB_ERROR: &str = "hub.error";

    // client -> hub (terminal channel, `/ws/v1/terminal`)
    pub const TERMINAL_OPEN: &str = "terminal.open";
    pub const TERMINAL_INPUT: &str = "terminal.input";
    pub const TERMINAL_RESIZE: &str = "terminal.resize";
    pub const TERMINAL_CLOSE: &str = "terminal.close";

    // hub -> client (terminal channel)
    pub const TERMINAL_OPENED: &str = "terminal.opened";
    pub const TERMINAL_OUTPUT: &str = "terminal.output";
    pub const TERMINAL_EXIT: &str = "terminal.exit";
    pub const TERMINAL_ERROR: &str = "terminal.error";

    // hub -> runner (terminal commands)
    pub const HUB_COMMAND_TERMINAL_OPEN: &str = "hub.command.terminal_open";
    pub const HUB_COMMAND_TERMINAL_INPUT: &str = "hub.command.terminal_input";
    pub const HUB_COMMAND_TERMINAL_RESIZE: &str = "hub.command.terminal_resize";
    pub const HUB_COMMAND_TERMINAL_CLOSE: &str = "hub.command.terminal_close";

    // runner -> hub (terminal notifications)
    pub const RUNNER_TERMINAL_OUTPUT: &str = "runner.terminal_output";
    pub const RUNNER_TERMINAL_EXIT: &str = "runner.terminal_exit";
    pub const RUNNER_TERMINAL_ERROR: &str = "runner.terminal_error";

    // runner -> hub (the answer to a `hub.relay_open` call)
    pub const RUNNER_RELAY_CHUNK: &str = "runner.relay_chunk";
    pub const RUNNER_RELAY_END: &str = "runner.relay_end";
    pub const RUNNER_RELAY_FAILED: &str = "runner.relay_failed";
}

// ---------------------------------------------------------------------------
// Generic RPC framing (JSON text frames over WS)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RpcError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
}

impl RpcError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            detail: None,
            retryable: None,
        }
    }
}

/// Request frame: `{id, method, params}`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RpcRequest {
    pub id: String,
    pub method: String,
    #[serde(default)]
    pub params: Option<Value>,
}

/// Response frame: exactly one of `result` / `error`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RpcResponse {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

/// Notification frame (no id): `{method, params}`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RpcNotification {
    pub method: String,
    #[serde(default)]
    pub params: Option<Value>,
}

/// Any incoming WS frame; callers match on which fields are present.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AnyFrame {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub params: Option<Value>,
    #[serde(default)]
    pub result: Option<Value>,
    #[serde(default)]
    pub error: Option<RpcError>,
}

// ---------------------------------------------------------------------------
// Handshake
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubHello {
    pub protocol_version: u16,
    pub api_version: u16,
    /// `client` | `runner`
    pub client_kind: String,
    #[serde(default)]
    pub client_version: Option<String>,
    #[serde(default)]
    pub capabilities: Option<Value>,
    /// Bearer token; may also come from the Authorization header.
    #[serde(default)]
    pub token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubWelcome {
    pub hub_version: String,
    pub protocol_version: u16,
    pub api_version: u16,
    #[serde(default)]
    pub limits: Option<Value>,
    #[serde(default)]
    pub capabilities: Option<Value>,
}

// ---------------------------------------------------------------------------
// REST DTOs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub status: String,
    pub version: String,
    pub protocol_version: u16,
    pub api_version: u16,
    pub db_ok: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionRequest {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub namespace: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub metadata: Option<Value>,
    #[serde(default)]
    pub idempotency_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionResponse {
    pub session: SessionDto,
}

/// `POST /api/v1/sessions/{id}/fork` body.
///
/// - `uptoSeq`: boundary event seq (inclusive, current epoch). Defaults to the
///   source's `lastSeq`; validated to `0 <= uptoSeq <= lastSeq` (400
///   `invalid_request` otherwise).
/// - `tag`: overrides the copied source tag when present.
/// - `newId`: id for the forked session; generated (`sess_...`) when omitted
///   or blank. An existing id yields 409 `conflict`.
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForkSessionRequest {
    #[serde(default)]
    pub upto_seq: Option<i64>,
    /// Fork with what came before this message (by id or by local id): the
    /// message itself and everything after it are left out, as is a prompt
    /// that has not run. The events kept are those before the turn the
    /// message is part of. When given, `uptoSeq` is not read; a message the
    /// session does not have is 404 `message_not_found`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_message_id: Option<String>,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub new_id: Option<String>,
}

/// `POST /api/v1/sessions/{id}/fork` 200 response (`{session: SessionDto}`):
/// the newly created forked session.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForkSessionResponse {
    pub session: SessionDto,
}

/// `POST /api/v1/sessions/{id}/rewind` body. `toSeq` must satisfy
/// `0 <= toSeq <= lastSeq` (current epoch; 400 `invalid_request` otherwise).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RewindSessionRequest {
    /// The event the session is taken back to: the new epoch holds the
    /// events up to it again (`lastSeq` becomes `toSeq`); `0` empties it.
    /// Not read when `beforeMessageId` is given; one of the two is required
    /// (400 `invalid_request`), so a request that says neither takes nothing
    /// back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_seq: Option<i64>,
    /// Take the session back to a message instead of to an event: it and
    /// everything after it go from the conversation, the rows from it on and
    /// the events of its turn on, and what came before stays. The message may
    /// be given by id or by local id; one the session does not have is 404
    /// `message_not_found`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_message_id: Option<String>,
}

/// `POST /api/v1/sessions/{id}/rewind` 200 response (`{session: SessionDto}`):
/// the session row after the epoch advance (`epoch + 1`, `lastSeq: 0`).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RewindSessionResponse {
    pub session: SessionDto,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionListResponse {
    pub sessions: Vec<SessionDto>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

/// One full-text message hit (`GET /api/v1/search`, `GET
/// /api/v1/sessions/{id}/messages/search`). `snippet` is a plain-text excerpt
/// around the matched term, generated server-side; `sessionTag` /
/// `sessionTitle` carry the owning session's display hints.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageSearchHit {
    pub session_id: String,
    pub message_id: String,
    pub seq: i64,
    pub role: Option<String>,
    pub snippet: String,
    pub created_at: i64,
    #[serde(default)]
    pub session_tag: Option<String>,
    #[serde(default)]
    pub session_title: Option<String>,
}

/// `GET /api/v1/search` / `GET /api/v1/sessions/{id}/messages/search`
/// response. `sessions` are session-metadata matches (tag / title substring);
/// `messages` are full-text message matches.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub sessions: Vec<SessionDto>,
    pub messages: Vec<MessageSearchHit>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PatchSessionRequest {
    /// New title. Trimmed; at most 200 characters (`400 invalid_title`
    /// otherwise). Non-empty sets the title and locks it (`titleLocked=true`);
    /// empty/whitespace clears the title (`null`) and releases the lock so
    /// automatic title generation may run again.
    #[serde(default)]
    pub title: Option<String>,
    /// Lock or release the title on its own, after `title` was applied: a
    /// locked title is kept as automatic title generation would otherwise
    /// replace it; a released one lets the next generation run.
    #[serde(default)]
    pub title_locked: Option<bool>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub epoch: Option<i64>,
    /// A JSON merge patch (RFC 7396) of the session's metadata, merged in the
    /// store: each named key takes the value sent and every other key stays as
    /// it is; `null` removes a key, and an object is merged into the one held
    /// under its name. A writer that names one key never takes the others.
    #[serde(default)]
    pub metadata: Option<Value>,
    /// The same merge under its own name, for a caller that says it is
    /// patching; applied after `metadata` when both are sent.
    #[serde(default)]
    pub metadata_patch: Option<Value>,
    /// Pin or unpin the session (B-10). Pinning stamps `pinnedAt`; unpining
    /// clears it.
    #[serde(default)]
    pub pinned: Option<bool>,
}

/// `POST /api/v1/sessions/{id}/read` body (B-09). `lastReadSeq` omitted/null
/// marks the session read up to its current `lastSeq`. Must satisfy
/// `0 <= lastReadSeq <= session.lastSeq` (400 `invalid_request` otherwise).
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MarkSessionReadRequest {
    #[serde(default)]
    pub last_read_seq: Option<i64>,
}

/// `PUT /api/v1/sessions/{id}/read-state` body: the old Web's read/unread
/// choice with optimistic concurrency. `expectedVersion` is optional; when it
/// does not match the stored version the hub answers 409 with the current
/// `readState` in the error details.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetSessionReadStateRequest {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, alias = "lastReadSeq")]
    pub read_revision: Option<i64>,
    #[serde(default)]
    pub expected_version: Option<i64>,
}

/// `POST /api/v1/sessions/{id}/read` and `GET/PUT /api/v1/sessions/{id}/read-state`
/// 200 response (B-09). `unreadCount = max(0, transcriptSeq - lastReadSeq)`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionReadStateResponse {
    pub last_read_seq: i64,
    /// `null` when the caller has never marked this session read.
    #[serde(default)]
    pub last_read_at: Option<i64>,
    pub unread_count: i64,
    /// "Mark unread" choice: the session is unread until marked read.
    #[serde(default)]
    pub manual_unread: bool,
    /// Monotonic read-state version for this caller.
    #[serde(default)]
    pub version: i64,
}

/// `DELETE /api/v1/sessions/{id}/messages/{messageId}` and
/// `POST /api/v1/sessions/{id}/messages/truncate` 200 response (B-04).
/// `deletedMessageIds` lists the projection rows removed (the closure may
/// include associated rows); `deletedCount` is their count.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageDeleteResponse {
    #[serde(default)]
    pub deleted_message_ids: Vec<String>,
    pub deleted_count: u64,
    /// Why the deletion expanded beyond the target row, if it did.
    #[serde(default)]
    pub expanded_reason: Option<String>,
}

/// `POST /api/v1/sessions/{id}/messages/truncate` body (B-04): deletes all
/// projected messages whose `seq >= fromSeq` (0 <= fromSeq).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TruncateMessagesRequest {
    pub from_seq: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CommandRequest {
    pub command_id: String,
    /// `prompt` | `cancel` | `steer` | `respond_permission` | `set_model` | ...
    #[serde(rename = "type")]
    pub command_type: String,
    #[serde(default)]
    pub client_message_id: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub option_id: Option<String>,
    #[serde(default)]
    pub payload: Option<Value>,
}

/// One prompt waiting in a session's queue (`GET /api/v1/sessions/{id}/queue`).
/// `clientMessageId` is the queue key (the user message projection id; a
/// generated `msg_...` id when the client omitted one at enqueue time).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct QueuedPromptDto {
    pub client_message_id: String,
    #[serde(default)]
    pub command_id: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
    pub enqueued_at: i64,
}

/// `GET /api/v1/sessions/{id}/queue` 200 response (`{items: [QueuedPromptDto]}`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionQueueResponse {
    pub items: Vec<QueuedPromptDto>,
}

/// `POST /api/v1/sessions/{id}/queue/{clientMessageId}/cancel|steer` 200
/// response: `{clientMessageId, state: "cancelled" | "steered"}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct QueuedPromptActionResponse {
    pub client_message_id: String,
    pub state: String,
}

/// `POST /api/v1/sessions/{id}/messages/states` body: the client message ids
/// of prompts a page still holds as unconfirmed (at most 1000 are answered).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageStatesRequest {
    #[serde(default)]
    pub local_ids: Vec<String>,
}

/// What became of one prompt, for a page to settle a message it still holds.
/// `invokedAt` is the fact that the agent took it; `deliveryState` is the
/// hub's word for how far it got (`queued`, `dispatched`, `cancelled`, `lost`,
/// or an imported row's own, `invoked`…). `createdAt` is when the prompt was
/// made, the place a page shows a handed-over prompt at.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageStateDto {
    pub local_id: String,
    pub created_at: i64,
    pub invoked_at: Option<i64>,
    pub delivery_state: String,
}

/// `POST /api/v1/sessions/{id}/messages/states` 200 response. An id with no
/// row is not in `states`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageStatesResponse {
    pub states: Vec<MessageStateDto>,
}

/// `POST /api/v1/sessions/{id}/mode` body (D-03). At least one of
/// `permissionMode` / `interactionMode` must be present. Both use the legacy
/// `shared/src/modes.ts` canonical vocabulary; `permissionMode` is additionally
/// constrained to the session agent/flavor's allowed modes (and any explicit
/// machine capability list).
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetSessionModeRequest {
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub interaction_mode: Option<String>,
    /// Optional idempotency command id (<=128 chars); generated when omitted.
    #[serde(default)]
    pub command_id: Option<String>,
}

/// Session mode snapshot (same shape as the client-core `SessionModeInfo`).
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionModeDto {
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub interaction_mode: Option<String>,
}

/// `POST /api/v1/sessions/{id}/mode` 200 response: the session row after the
/// mode update, the effective mode, and whether a live runner was handed the
/// `hub.command.session_config` frame.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetSessionModeResponse {
    pub session: SessionDto,
    pub mode: SessionModeDto,
    pub dispatched: bool,
    pub command_id: String,
}

/// `hub.command.session_config` params (hub -> runner, D-03).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionConfigCommandParams {
    pub command_id: String,
    pub session_id: String,
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub interaction_mode: Option<String>,
    /// Hub -> runner model change, applied to the next turn (spawn-per-turn).
    #[serde(default)]
    pub model: Option<String>,
    /// Hub -> runner reasoning effort, applied to the next turn.
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

/// `POST /api/v1/sessions/{id}/goal` body (D-05): `command` is one of
/// `set` | `show` | `clear` | `pause` | `resume`. `objective` is required for
/// `set` (<=4000 chars); `tokenBudget` (alias `budget`) is optional for `set`
/// (>=0). `show` is local-only and needs no runner.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GoalCommandRequest {
    pub command: String,
    #[serde(default)]
    pub objective: Option<String>,
    #[serde(default, alias = "budget")]
    pub token_budget: Option<i64>,
    #[serde(default)]
    pub command_id: Option<String>,
}

/// `hub.command.goal` params (hub -> runner, D-05).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GoalCommandParams {
    pub command_id: String,
    pub session_id: String,
    /// `set` | `show` | `clear` | `pause` | `resume`
    pub command: String,
    #[serde(default)]
    pub objective: Option<String>,
    #[serde(default)]
    pub token_budget: Option<i64>,
}

/// `POST /api/v1/sessions/{id}/goal` 200 response.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GoalCommandResponse {
    pub command_id: String,
    pub command: String,
    /// `dispatched` (routed to runner) | `locally_executed` (`show`)
    pub state: String,
    #[serde(default)]
    pub goal: Option<GoalRecord>,
    #[serde(default)]
    pub event_ids: Vec<String>,
}

/// `POST /api/v1/sessions/{id}/plan/approve` body (D-06). `decision` is
/// `approve` | `reject`; `feedback` is optional (<=4000 chars).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PlanResponseRequest {
    pub plan_id: String,
    /// `approve` | `reject`
    pub decision: String,
    #[serde(default)]
    pub feedback: Option<String>,
    #[serde(default)]
    pub command_id: Option<String>,
}

/// `hub.command.plan_response` params (hub -> runner, D-06).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PlanResponseCommandParams {
    pub command_id: String,
    pub session_id: String,
    pub plan_id: String,
    /// `approve` | `reject`
    pub decision: String,
    #[serde(default)]
    pub feedback: Option<String>,
}

/// `POST /api/v1/sessions/{id}/plan/approve` 202 response: the decision was
/// applied to the plan projection (`plan.updated{status:"approved"|"rejected"}`)
/// and routed to the runner.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PlanResponseResponse {
    pub command_id: String,
    pub plan_id: String,
    pub decision: String,
    /// `dispatched`
    pub state: String,
    #[serde(default)]
    pub plan: Option<PlanRecord>,
    #[serde(default)]
    pub event_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CommandResponse {
    pub command_id: String,
    /// `accepted` | `queued` | `dispatched` | `applied` | `rejected`
    pub state: String,
    #[serde(default)]
    pub error: Option<RpcError>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PromptCommandParams {
    pub command_id: String,
    pub session_id: String,
    pub prompt: String,
    #[serde(default)]
    pub client_message_id: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    /// Validated attachments referenced by this prompt (F-05). `None` (omitted
    /// on the wire) when the prompt has no attachments. Each entry carries the
    /// authoritative metadata from the hub's `files` record.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<AttachmentRef>>,
    /// The session as the hub has it stored, so a runner that connected after
    /// the session was configured still runs it with the right agent, model,
    /// reasoning effort and modes. Absent fields leave what the runner already
    /// has for the session; an older hub sends none of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<PromptSession>,
    /// The number the hub gives this turn, past every turn the session ever
    /// had. A runner that numbers a session's turns again from 1 at every
    /// start makes the id of a turn's answer and of its thinking from that
    /// number, so two lives of the runner gave two answers one id and the
    /// second wrote over the first. A runner that is told a number uses it;
    /// an older hub sends none, and the runner keeps its own count.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_number: Option<u64>,
    /// The hub-assigned identity of this turn (`turn_<n>`), unique across the
    /// session's whole log and every runner life. The runner uses it for its
    /// turn id, answer/stream ids and event ids; `turn_number` remains for
    /// older runners.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
}

/// `hub.steer`: one prompt to put into the current turn's inbox.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SteerParams {
    pub session_id: String,
    pub prompt: String,
}

/// What the hub states about a session with a prompt.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PromptSession {
    /// The agent the session runs on (`claude`, `codex`, `pi`, a flavor key).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interaction_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    /// How the agent reaches the session's model for this turn, built by the
    /// hub from the model catalog (H-12, E-08). It carries no key: a gateway
    /// the machine cannot reach itself is reached through the hub's relay
    /// with `relay`. Absent when the catalog says nothing for the session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_launch: Option<crate::model_launch::ModelLaunchPlan>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<crate::model_launch::RelayGrant>,
    /// The agent's own session id the hub keeps for this session (H-08), as a
    /// runner handed it up ([`RunnerSessionStateParams`]). Stated so that any
    /// runner of the machine resumes the session where it left off, and so
    /// that the runner need not bind it again. Absent when the hub keeps none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_session_id: Option<String>,
    /// The conversation so far, oldest first, when the agent is to begin a
    /// native session of its own in the middle of one — after a fork or a
    /// rewind back to a message: the turns the session kept before this
    /// prompt, bounded by the hub. The runner puts it before the prompt, as
    /// context and not as a request. Absent when the agent resumes its own
    /// session (then it knows the conversation itself).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<Vec<PromptHistory>>,
    /// The bot this session is (G-05): a home chat gets the bot's tools, and
    /// the token they call the hub with. Absent for every other session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot: Option<BotLaunch>,
    /// The session's own tools (B-07): what an agent that has no title of its
    /// own — Claude — is given through the runner's MCP bridge (`change_title`),
    /// and the token they call the hub with. Absent for a bot's home chat (its
    /// token in `bot` serves) and for an agent that renames itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<SessionTools>,
}

/// What a runner needs to give an ordinary session its tools.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionTools {
    /// A token of the session itself (`auth_tokens` subject kind `session`,
    /// scopes `session-tools`): with it the hub lets a session rename itself
    /// and nothing else. It ends with the session.
    pub tool_token: String,
    /// Whether the agent is to rename the session at the end of every turn
    /// (`BERRY_HUB_AUTO_TITLE_PER_TURN`, on by default), or only when the
    /// goal changes substantially.
    pub title_per_turn: bool,
    /// Whether this agent renames through the `change_title` tool (Claude) —
    /// the others hand their own title up as `session.title.changed`, so the
    /// bridge does not advertise `change_title` to them. The peer / self tools
    /// (list_peers, ping_peer, session_job, notify, ...) are served regardless.
    /// Defaults to `true` for a hub that predates the field (it minted the
    /// token for Claude alone).
    #[serde(default = "default_title_tool")]
    pub title_tool: bool,
}

fn default_title_tool() -> bool {
    true
}

/// The token is never printed.
impl std::fmt::Debug for SessionTools {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionTools")
            .field("tool_token", &"<redacted>")
            .field("title_per_turn", &self.title_per_turn)
            .field("title_tool", &self.title_tool)
            .finish()
    }
}

/// What a runner needs to give a bot's home chat its powers.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotLaunch {
    pub id: String,
    pub name: String,
    /// A token of the session itself (`auth_tokens` subject kind `session`,
    /// scopes `bot-tools`): what the bot's tools call the hub with, so the hub
    /// tells the bot's writes from its owner's. It ends with the session.
    pub tool_token: String,
}

/// The token is never printed.
impl std::fmt::Debug for BotLaunch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BotLaunch")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("tool_token", &"<redacted>")
            .finish()
    }
}

/// One message of the conversation a prompt carries for the agent's context
/// ([`PromptSession::history`]): `user` or `assistant`, and what was said.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PromptHistory {
    pub role: String,
    pub text: String,
}

/// The key a session's native session id is kept under in its metadata: the
/// one the old hub wrote for `agent` (`dshSessionId`, `claudeSessionId`, …),
/// so that a session brought over from it resumes; `nativeSessionId` for an
/// agent whose name is not a plain word.
pub fn native_session_metadata_key(agent: &str) -> String {
    let agent = agent.trim();
    if !agent.is_empty()
        && agent.len() <= 32
        && agent
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        format!("{agent}SessionId")
    } else {
        "nativeSessionId".to_string()
    }
}

/// `runner.session.state`: a runner hands up the agent's own session id it
/// runs a session on. The hub keeps it in the session's metadata and answers;
/// a runner that asked with an id waits for that answer before it sends the
/// session's first message (H-08: a message is never sent on a native session
/// the hub could not record). `nativeSessionId: null` clears it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerSessionStateParams {
    pub session_id: String,
    /// The agent's own session id the session runs on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_session_id: Option<String>,
    /// The reasoning effort a turn ran with, when it was not the one the
    /// session asked for (the agent clamped it): the hub keeps it as the
    /// session's effort (H-12). Either field may come alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

/// `hub.local`: the hub asks a runner to do something on its machine and to
/// answer. `op` says what, and each op reads the fields it needs from the
/// rest — a session's own directory comes from its `sessionId` unless `cwd`
/// is stated. Every op is read-only on the machine but `session.drop`, which
/// forgets what the runner cached for a session.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocalRequest {
    /// One of `session.drop`, `skills`, `slashCommands`, `listDirectory`,
    /// `pathExists`, `readFile`, `searchFiles`, `gitStatus`,
    /// `gitDiffNumstat`, `gitDiffFile`, `agentSessions`,
    /// `agentSessionTranscript`, `runner.restart`.
    pub op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// The agent whose conventions an op follows (`skills`, `slashCommands`):
    /// where the user's and the project's are kept. Absent means `claude`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// The directory an op works from; when absent, the session's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// `listDirectory` (the directory), `pathExists` and `readFile` (the file),
    /// `gitDiffFile` (the file in the working tree).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// `searchFiles`: a fragment of the path, case-insensitively.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    /// `searchFiles`: the most entries to answer (the runner clamps it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    /// `gitDiffNumstat` and `gitDiffFile`: `true` for what is staged against
    /// the last commit, `false` (or absent) for what is changed in the working
    /// tree alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staged: Option<bool>,
    /// `agentSessionTranscript`: the agent's own session to read, as
    /// `agentSessions` named it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_session_id: Option<String>,
    /// `prepareBotHome`: the bot's name, written into its rules file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// One entry of a directory listed by `hub.local` (`listDirectory`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocalDirectoryEntry {
    pub name: String,
    /// Absolute.
    pub path: String,
    pub is_dir: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<i64>,
    /// A symlink: `path` is the link, not what it points to.
    #[serde(default)]
    pub is_symlink: bool,
    /// A directory that holds a repository (it has a `.git`), for a client
    /// that shows where one may work.
    #[serde(default)]
    pub is_git_repo: bool,
}

/// A skill the session's directory offers (`hub.local` `skills`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocalSkill {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// The skill's `SKILL.md`, absolute.
    pub path: String,
    /// Where it was found: `project` (under the working directory or one of
    /// its ancestors up to the repository root), `user` (the user's skills
    /// directories), `plugin` (an installed plugin's) or `admin`
    /// (`/etc/codex/skills`).
    pub source: String,
    /// What `SKILL.md` says under its frontmatter: the skill's instructions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

/// A slash command the session's directory offers (`hub.local`
/// `slashCommands`): one the user, a plugin or the project defined. The
/// commands an agent has built in are not among them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocalSlashCommand {
    /// Without the leading slash, and as the agent names it: `fix` for
    /// `/fix`, `review:swift` for `review/swift.md` in a directory of
    /// commands, `plugin:name` for a plugin's.
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// The command's markdown file, absolute.
    pub path: String,
    /// `user`, `plugin` or `project`.
    pub source: String,
    /// The plugin's name, for a plugin's command.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_name: Option<String>,
    /// What the file says under its frontmatter: what the command sends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

/// A file read on the machine (`hub.local` `readFile`). Text is UTF-8 when it
/// can be, and base64 under `encoding: "base64"` when it cannot; a file past
/// the runner's size cap is cut and `truncated` is set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocalFile {
    /// Absolute.
    pub path: String,
    /// The file's whole size in bytes.
    pub size: u64,
    pub truncated: bool,
    pub encoding: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<i64>,
}

/// One file of the working tree's Git state (`hub.local` `gitStatus`,
/// `gitDiffNumstat`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocalGitFile {
    pub path: String,
    /// The two-letter `git status --porcelain` code, or one letter for an
    /// untracked file (`??`).
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<i64>,
}

/// The working tree's Git state as one answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocalGit {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub files: Vec<LocalGitFile>,
    /// `gitDiffFile`: the unified diff of the one file asked for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff: Option<String>,
    /// What `git` printed for the op, as it printed it: `git status
    /// --porcelain=v2 --branch` for `gitStatus`, `git diff --numstat` (with
    /// `--cached` when staged) for `gitDiffNumstat` — for a client that reads
    /// Git's own text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
}

/// One session an agent keeps on the machine (`hub.local` `agentSessions`):
/// what the agent itself recorded, for a client that offers to take it into
/// a session of its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentSession {
    /// As the agent names it — what resumes it.
    pub native_session_id: String,
    /// The agent's own title for it, else the start of what was first said.
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_user_message: Option<String>,
    /// The directory the session worked in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// The agent's own file, absolute.
    pub file: String,
    pub modified_at: i64,
    /// When the whole file was read to count.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_count: Option<i64>,
}

/// One message of a session an agent keeps on the machine (`hub.local`
/// `agentSessionTranscript`): what was said, by which side, and when.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentMessage {
    /// `user` or `assistant`.
    pub role: String,
    pub text: String,
    /// When it was said; 0 when the agent did not record it.
    pub at: i64,
}

/// The answer to a `hub.local` request: the field of the op that was asked,
/// the rest absent. A failure is the RPC error of the frame instead.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocalResponse {
    /// `session.drop`: the runner no longer holds anything for the session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dropped: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entries: Option<Vec<LocalDirectoryEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<LocalSkill>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commands: Option<Vec<LocalSlashCommand>>,
    /// `pathExists`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exists: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<LocalFile>,
    /// `searchFiles`: absolute paths, the closest matches first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git: Option<LocalGit>,
    /// `runner.restart`: the runner answered, and is about to start again
    /// (it ends its process; whatever runs it — launchd does — starts it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restarted: Option<bool>,
    /// `agentSessions`: the newest first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_sessions: Option<Vec<LocalAgentSession>>,
    /// `agentSessionTranscript`: in the order it was said.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_messages: Option<Vec<LocalAgentMessage>>,
    /// `prepareBotHome`: the absolute, resolved path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// `prepareBotHome`: the rules file did not exist and was written by the call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seeded: Option<bool>,
}

/// The hub's answer to [`RunnerSessionStateParams`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerSessionStateResponse {
    pub ok: bool,
    /// The key the id was kept under, so the runner can say what it bound.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CancelCommandParams {
    pub command_id: String,
    pub session_id: String,
    #[serde(default)]
    pub reason: Option<String>,
    /// The turn this cancel was aimed at. The runner cancels only that turn:
    /// a late cancel for a turn that already ended must not stop the turn
    /// that started after it.
    #[serde(default)]
    pub turn_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RespondPermissionParams {
    pub command_id: String,
    pub session_id: String,
    pub request_id: String,
    #[serde(default)]
    pub option_id: Option<String>,
    #[serde(default)]
    pub payload: Option<Value>,
}

/// `hub.command.respond_question` params: a client's answer to a pending
/// question raised by an agent (`question.requested`). `answers` is the
/// question/elicitation payload supplied by the client; `None` declines the
/// question (the runner answers the agent with a decline/cancel).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RespondQuestionParams {
    pub command_id: String,
    pub session_id: String,
    pub request_id: String,
    #[serde(default)]
    pub answers: Option<Value>,
}

// ---------------------------------------------------------------------------
// File / attachment / scratchlist DTOs (F-01..F-05)
// ---------------------------------------------------------------------------

/// Reference to an uploaded file attached to a prompt, queued prompt or
/// scratchlist entry. Only `fileId` is client-supplied: the hub validates the
/// file (same namespace, same or unbound session) and fills `filename` /
/// `mime` / `size` from the authoritative `files` record.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentRef {
    pub file_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<i64>,
    /// Set by the hub in the prompt it sends a runner, and nowhere else: a
    /// short-lived bearer token with which that runner fetches the file's
    /// content (`GET /api/v1/files/{fileId}/content`). Never stored, never
    /// shown to a client.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub download_token: Option<String>,
}

/// Stored file record returned by `POST /api/v1/files`,
/// `GET /api/v1/files`, `GET /api/v1/files/{id}` and the chunked upload
/// complete endpoint. `url` is the relative content URL
/// (`/api/v1/files/{fileId}/content`).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileDto {
    pub file_id: String,
    pub namespace: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub filename: String,
    pub mime: String,
    pub size: i64,
    pub sha256: String,
    /// `complete` (the only status persisted in `files`).
    pub status: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    pub created_at: i64,
}

/// `GET /api/v1/files` response.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileListResponse {
    pub files: Vec<FileDto>,
}

/// `POST /api/v1/files/uploads` body: initialize a chunked upload. `size` is
/// optional (unknown size uploads accept chunks until `complete`); `sha256`
/// optionally pins the expected whole-file checksum; `sessionId` optionally
/// binds the resulting file to a session.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InitFileUploadRequest {
    pub filename: String,
    #[serde(default, alias = "mimeType")]
    pub mime: Option<String>,
    #[serde(default)]
    pub size: Option<i64>,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
}

/// `POST /api/v1/files/uploads` 201 response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InitFileUploadResponse {
    pub upload_id: String,
    pub chunk_size: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_chunks: Option<i64>,
    pub max_upload_bytes: i64,
    pub status: String,
}

/// `PUT /api/v1/files/uploads/{id}/chunks/{index}` 200 response. `size` is
/// the byte length of the chunk just accepted; `receivedChunks` /
/// `receivedBytes` are cumulative counters over distinct chunk indexes.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UploadChunkResponse {
    pub upload_id: String,
    pub chunk_index: i64,
    pub size: i64,
    pub received_chunks: i64,
    pub received_bytes: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_chunks: Option<i64>,
}

/// `POST /api/v1/files/uploads/{id}/complete` optional body (an empty body is
/// accepted). `sha256` pins the expected whole-file checksum when the init
/// request did not supply one (both, when present, must agree).
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompleteFileUploadRequest {
    #[serde(default)]
    pub sha256: Option<String>,
}

/// `DELETE /api/v1/files/uploads/{id}` (abort) 200 response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AbortFileUploadResponse {
    pub upload_id: String,
    /// Always `"aborted"`.
    pub state: String,
}

/// Per-session scratchlist draft (F-03).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScratchlistDto {
    pub session_id: String,
    pub namespace: String,
    pub content: String,
    #[serde(default)]
    pub attachments: Vec<AttachmentRef>,
    pub updated_at: i64,
}

/// `GET /api/v1/sessions/{id}/scratchlist` response (`scratchlist: null` when
/// the session has no saved draft yet).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScratchlistResponse {
    #[serde(default)]
    pub scratchlist: Option<ScratchlistDto>,
}

/// `PUT /api/v1/sessions/{id}/scratchlist` body (singleton upsert).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PutScratchlistRequest {
    pub content: String,
    #[serde(default)]
    pub attachments: Vec<AttachmentRef>,
}

/// A session's draft: what the page's composer keeps for it before it is sent.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DraftDto {
    pub id: String,
    pub session_id: String,
    pub text: String,
    #[serde(default)]
    pub attachments: Vec<AttachmentRef>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// `GET /api/v1/sessions/{id}/drafts` -> `{drafts}`, oldest first.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DraftsResponse {
    pub drafts: Vec<DraftDto>,
}

/// `POST /api/v1/sessions/{id}/drafts` -> 201, and
/// `PATCH /api/v1/sessions/{id}/drafts/{draftId}` -> 200.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DraftResponse {
    pub draft: DraftDto,
}

/// `POST /api/v1/sessions/{id}/drafts` body. `id` is the caller's own id for
/// the draft (1-64 characters of `[A-Za-z0-9_.:-]`; generated when absent). A
/// draft of the same session that already has it is the answer, 200, so a
/// repeated write changes nothing twice; one of another session -> 409
/// `conflict`. `createdAt` is when the caller wrote
/// it — not after now. `text` at most 256 KiB; `attachments` as a prompt's.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateDraftRequest {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub created_at: Option<i64>,
    #[serde(default)]
    pub attachments: Vec<AttachmentRef>,
}

/// `PATCH /api/v1/sessions/{id}/drafts/{draftId}` body: what to change.
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PatchDraftRequest {
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub attachments: Option<Vec<AttachmentRef>>,
}

// ---------------------------------------------------------------------------
// Bots (G-05): a long-running agent its owner talks to
// ---------------------------------------------------------------------------

/// A field a request may leave out, null, or give: `None` = left as it was.
fn double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// A bot, as the owner's page shows it. The shape is the old Web's `Bot`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotDto {
    pub id: String,
    pub name: String,
    /// One or two sentences of what the bot is for; seeded into its first run.
    pub purpose: String,
    pub machine_id: String,
    /// Absolute path on `machineId`: the home chat's working directory.
    pub home_dir: String,
    pub agent: String,
    pub model: Option<String>,
    pub permission_mode: Option<String>,
    /// The session that is the bot.
    pub home_chat_session_id: Option<String>,
    /// `creating` | `active` | `paused` | `archived` | `failed`.
    pub state: String,
    /// Why the bot is `failed`.
    pub last_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotCountsDto {
    /// Items waiting on the owner, plus unanswered requests in the home chat
    /// and its workers.
    pub needs_you: i64,
    pub working: i64,
    /// Sessions working for the bot (workers of open items, awaited children).
    pub workers: i64,
}

/// `GET /api/v1/bots…` — a bot with what the page's list shows beside it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotSummaryDto {
    #[serde(flatten)]
    pub bot: BotDto,
    pub machine_online: bool,
    pub home_chat_active: bool,
    pub counts: BotCountsDto,
}

/// `POST /api/v1/bots` body.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateBotRequest {
    pub name: String,
    #[serde(default)]
    pub purpose: Option<String>,
    pub machine_id: String,
    /// Defaults to `~/.berry-bot/bots/<slug>`; `~` is resolved on the machine.
    #[serde(default)]
    pub home_dir: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
}

/// `PATCH /api/v1/bots/{botId}` body: what may change after creation.
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBotRequest {
    #[serde(default)]
    pub purpose: Option<String>,
    #[serde(default)]
    pub paused: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotListResponse {
    pub bots: Vec<BotSummaryDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotResponse {
    pub bot: BotSummaryDto,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotDeletedResponse {
    pub ok: bool,
}

/// A structured question the bot puts to its owner.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotAskOptionDto {
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemAskDto {
    pub question: String,
    /// Absent: the owner answers in their own words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<BotAskOptionDto>>,
    /// Index into `options` the bot recommends, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended: Option<i64>,
}

/// One item of a bot's ledger, as the owner's page shows it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemDto {
    pub id: String,
    pub bot_id: String,
    /// The bot chat that owns the item (today: always the home chat).
    pub session_id: String,
    /// What owner and bot refer to the item by, unique within the bot.
    pub number: i32,
    pub title: String,
    /// `planned` | `working` | `waiting` | `needs_you` | `done` | `canceled`.
    pub status: String,
    pub detail: String,
    /// Present while the item is a question for the owner.
    pub ask: Option<BotItemAskDto>,
    /// Hide the item until then.
    pub snoozed_until: Option<i64>,
    /// The worker session doing this item, if any.
    pub worker_session_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// `POST /api/v1/bots/{botId}/items` body. A bot's call names the session it
/// runs in (`fromSessionId`), so the hub can check it is the home chat; the
/// owner's page does not send it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateBotItemRequest {
    pub title: String,
    #[serde(default)]
    pub detail: Option<String>,
    /// `planned` | `working` | `waiting`: asking the owner is the ask route.
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub worker_session_id: Option<String>,
    #[serde(default)]
    pub from_session_id: Option<String>,
}

/// `PATCH /api/v1/bots/{botId}/items/{itemId}` body.
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBotItemRequest {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub snoozed_until: Option<Option<i64>>,
    #[serde(default, deserialize_with = "double_option")]
    pub worker_session_id: Option<Option<String>>,
    #[serde(default)]
    pub from_session_id: Option<String>,
}

/// `POST /api/v1/bots/{botId}/items/{itemId}/ask` body: puts the item to the
/// owner. Bot only.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemAskRequest {
    pub question: String,
    #[serde(default)]
    pub options: Option<Vec<BotAskOptionDto>>,
    #[serde(default)]
    pub recommended: Option<i64>,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub from_session_id: Option<String>,
}

/// `POST /api/v1/bots/{botId}/items/{itemId}/comments` body. An owner's
/// answer moves the item back to `working` and is relayed into the home chat.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemCommentRequest {
    pub text: String,
    #[serde(default)]
    pub from_session_id: Option<String>,
}

/// One line of an item's log.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemEventDto {
    pub id: i64,
    pub item_id: String,
    pub seq: i32,
    /// `created` | `status` | `comment` | `ask` | `answered` | `linked` | `unlinked` | `updated`.
    pub kind: String,
    /// `bot` | `user` | `system`.
    pub actor: String,
    pub text: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemResponse {
    pub item: BotItemDto,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event: Option<BotItemEventDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemListResponse {
    pub items: Vec<BotItemDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemEventsResponse {
    pub events: Vec<BotItemEventDto>,
}

/// Everything waiting on the owner: approvals and other pending requests
/// first, then the bot's questions.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum NeedsYouEntryDto {
    /// A worker's unanswered permission or question request.
    Request {
        session_id: String,
        request_id: String,
        tool: String,
        created_at: Option<i64>,
    },
    /// An item the bot put to the owner.
    Question {
        item_id: String,
        number: i32,
        title: String,
        ask: BotItemAskDto,
        worker_session_id: Option<String>,
        updated_at: i64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NeedsYouResponse {
    pub entries: Vec<NeedsYouEntryDto>,
}

/// A session working for the bot: attached to an item, or awaited by a receipt.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotWorkerDto {
    pub session_id: String,
    pub name: Option<String>,
    pub active: bool,
    pub thinking: bool,
    pub pending_requests: i64,
    /// Number of the item the worker is attached to, if any.
    pub item_number: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotWorkersResponse {
    pub workers: Vec<BotWorkerDto>,
}

/// `POST /api/v1/sessions/{childId}/receipts`: tell `parentSessionId` when
/// this session ends the turn its message `taskLocalId` started.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisterSessionReceiptRequest {
    pub parent_session_id: String,
    pub task_local_id: String,
    /// `turn_end`.
    pub kind: String,
}

/// A receipt. `state` is `pending` | `delivering` | `delivered` | `failed` | `expired`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionReceiptDto {
    pub id: String,
    pub child_session_id: String,
    pub parent_session_id: String,
    pub task_local_id: String,
    pub kind: String,
    pub state: String,
    pub created_at: i64,
    pub delivered_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisterSessionReceiptResponse {
    pub receipt: SessionReceiptDto,
}

/// What a runner said it can do, from `runner.hello`'s `capabilities`.
/// Unknown fields (from a newer runner) are kept in `extra` and go out again
/// unchanged, so mixed versions tolerate each other.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", default)]
pub struct RunnerCapabilities {
    /// The agents this runner can run; `None` when it did not say.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agents: Option<Vec<String>>,
    #[serde(skip_serializing_if = "is_false")]
    pub streaming: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub terminal: bool,
    /// This runner can have its agent setups and keys read (`hub.collect`).
    #[serde(skip_serializing_if = "is_false")]
    pub model_setup: bool,
    /// This runner answers `hub.local`.
    #[serde(skip_serializing_if = "is_false")]
    pub local_reads: bool,
    /// This runner can take a prompt into a running turn (`hub.steer`).
    #[serde(skip_serializing_if = "is_false")]
    pub steer: bool,
    /// Model calls handed to this runner may carry a zstd-packed body.
    #[serde(skip_serializing_if = "is_false")]
    pub relay_body_zstd: bool,
    /// This runner sends an `accepted` receipt when it takes a prompt and
    /// keeps the message `sent` until then.
    #[serde(skip_serializing_if = "is_false")]
    pub accepted_receipt: bool,
    /// This runner sends `runner.spool_drained` once its offline spool has
    /// been replayed after `runner.hello`, so the hub settles the turns it no
    /// longer runs without waiting a fixed delay.
    #[serde(skip_serializing_if = "is_false")]
    pub spool_drained: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_platform: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    /// Capabilities this build of the hub does not know.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerHello {
    pub machine_id: String,
    #[serde(default)]
    pub runner_version: Option<String>,
    #[serde(default)]
    pub capabilities: Option<RunnerCapabilities>,
    #[serde(default)]
    pub namespace: Option<String>,
    /// The turns this runner is running right now, for a hub that lost track
    /// of them (it restarted) or that cleared them when the connection
    /// dropped: a turn outlives the connection it was dispatched on, and the
    /// hub must keep queuing prompts behind it. Absent on a runner that
    /// cancels its turns when the connection drops, and ignored by a hub
    /// that knows nothing of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_turns: Option<Vec<RunnerActiveTurn>>,
    /// Sessions that still have a background task running on this runner even
    /// with no turn on them: a warm agent process keeps its jobs across turns,
    /// so a hub must not tombstone them just because a reconnect does not name
    /// a turn for them. Absent on a runner that keeps no such work, and
    /// ignored by a hub that knows nothing of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background_sessions: Option<Vec<String>>,
    /// This runner makes model calls for the hub (`hub.relay_open`): the ones
    /// to a gateway the hub itself cannot reach. Absent on a runner that
    /// cannot, and ignored by a hub that knows nothing of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relays_model_calls: Option<bool>,
}

/// One turn a runner reports in [`RunnerHello::active_turns`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerActiveTurn {
    pub session_id: String,
    pub turn_id: String,
    /// Wall-clock ms when the turn started on the runner.
    pub started_at_ms: i64,
    /// The hub's message the turn runs, when it runs a prompt: so that a hub
    /// which hears of the turn only now still notes when the agent took it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_message_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerEventBatch {
    pub events: Vec<crate::event::BerryEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerCommandReceipt {
    pub command_id: String,
    /// `accepted` | `applied` | `rejected` | `failed`
    pub state: String,
    #[serde(default)]
    pub error: Option<RpcError>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClientSubscribeParams {
    pub session_id: String,
    #[serde(default)]
    pub after: Option<crate::records::EventCursor>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubEventNotification {
    pub session_id: String,
    pub event: crate::event::BerryEvent,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubSnapshotRequired {
    pub session_id: String,
    pub reason: String,
}

/// `client.subscribe` for a scope rather than for one session: the sessions
/// of a namespace (`scope: "namespace"`). An administrator that names no
/// namespace is told of every namespace's; another caller is told only of its
/// own, whichever it names.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClientSubscribeScopeParams {
    pub scope: String,
    #[serde(default)]
    pub namespace: Option<String>,
}

/// `hub.sessions.changed`: the sessions of the subscriber's scope whose row
/// in a session list changed since the last such notice, and how — a turn
/// began or ended, a title, a pin, a prompt, the session itself made or
/// removed. The client reads their rows again.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubSessionsChanged {
    pub sessions: Vec<SessionListChange>,
}

/// `hub.bots.changed` (hub -> client): the bots a scope's pages show changed.
/// Sent to the pages subscribed to the bots' namespace a moment after the
/// changes, each bot once, with the items of its ledger that changed (none
/// named when the bot itself changed — made, paused, archived, its counts).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubBotsChanged {
    pub changes: Vec<BotChange>,
}

/// One bot's change.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotChange {
    pub bot_id: String,
    /// The bot's home chat.
    pub session_id: String,
    pub item_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionListChange {
    pub session_id: String,
    pub reasons: Vec<String>,
}

// ---------------------------------------------------------------------------
// Terminal / PTY channel (client WS `/ws/v1/terminal` + runner terminal cmds)
// ---------------------------------------------------------------------------

/// `terminal.open` params (client -> hub). `terminalId` is generated by the
/// hub (`term_...`) when omitted; `cols`/`rows` must be >= 1. `cwd` falls back
/// to the session's `cwd`, then the runner's configured cwd; `shell` falls
/// back to the runner's `$SHELL`, then `/bin/sh`.
///
/// Binary payloads on the terminal channel (`data` on input/output frames)
/// are standard base64 (RFC 4648 alphabet, padded, no line breaks).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOpenParams {
    #[serde(default)]
    pub terminal_id: Option<String>,
    pub session_id: String,
    pub cols: u16,
    pub rows: u16,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub shell: Option<String>,
    /// Come back to the terminal this caller left on the session — one no
    /// page is attached to now — instead of opening a new one; its recent
    /// output follows `terminal.opened`. Nothing to come back to: a new one.
    #[serde(default)]
    pub reattach: bool,
}

/// `terminal.input` params (client -> hub). `data` is base64-encoded raw
/// bytes to write to the PTY master.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInputParams {
    pub terminal_id: String,
    /// Base64-encoded raw input bytes.
    pub data: String,
}

/// `terminal.resize` params (client -> hub).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalResizeParams {
    pub terminal_id: String,
    pub cols: u16,
    pub rows: u16,
}

/// `terminal.close` params (client -> hub).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCloseParams {
    pub terminal_id: String,
}

/// `terminal.opened` notification (hub -> client). Sent as soon as the open
/// command is queued to the runner; `shell` echoes the requested shell (null
/// when the runner default is used).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOpened {
    pub terminal_id: String,
    pub session_id: String,
    pub cols: u16,
    pub rows: u16,
    #[serde(default)]
    pub shell: Option<String>,
    /// An existing terminal was reattached; what it wrote while nobody
    /// watched follows as `terminal.output`, oldest first.
    #[serde(default)]
    pub reattached: bool,
}

/// `terminal.output` notification (hub -> client). `data` is base64-encoded
/// raw PTY bytes (standard alphabet, padded, no line breaks; the runner
/// chunks output at <= 16 KiB raw bytes per frame).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOutput {
    pub terminal_id: String,
    /// Base64-encoded raw output bytes.
    pub data: String,
}

/// `terminal.exit` notification (hub -> client). `exitCode` / `signal` are
/// null when unknown (e.g. the hub synthesizes an exit for `terminal.close`
/// or a runner disconnect).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalExit {
    pub terminal_id: String,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub signal: Option<String>,
}

/// `terminal.error` notification (hub -> client). `code` is one of
/// `invalid_frame`, `session_not_found`, `runner_unavailable`,
/// `terminal_exists`, `terminal_not_found`, `terminal_failed` (runner
/// reported a spawn/write/resize failure) or `internal_error`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalError {
    #[serde(default)]
    pub terminal_id: Option<String>,
    pub code: String,
    pub message: String,
}

/// `hub.command.terminal_open` params (hub -> runner).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerTerminalOpenParams {
    pub terminal_id: String,
    pub session_id: String,
    pub cols: u16,
    pub rows: u16,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub shell: Option<String>,
}

/// `runner.terminal_output` notification params (runner -> hub).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerTerminalOutput {
    pub terminal_id: String,
    /// Base64-encoded raw output bytes.
    pub data: String,
}

/// `runner.terminal_exit` notification params (runner -> hub).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerTerminalExit {
    pub terminal_id: String,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub signal: Option<String>,
}

/// `runner.terminal_error` notification params (runner -> hub).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerTerminalError {
    pub terminal_id: String,
    pub message: String,
}

/// `hub.relay_open` params (hub -> runner): a model call to make on the
/// hub's behalf, to a gateway the hub itself cannot reach — sent exactly as
/// the hub would have sent it, the gateway's key already where the gateway
/// reads it. The runner answers `RunnerRelayHead`, then the gateway's bytes
/// in `runner.relay_chunk` frames and `runner.relay_end`; a call that
/// cannot be made is answered with an error. The body is text (`body`) when
/// it is valid UTF-8, else base64 (`bodyB64`); neither for a bodyless call.
/// To a runner that said so in its capabilities (`relayBodyZstd`) a large
/// body comes compressed instead, alone: zstd, base64 (`bodyZstdB64`). A
/// model call's body is megabytes of text that packs many times over, and
/// the hop to the machine is the slow one.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRelayOpenParams {
    pub call_id: String,
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_zstd_b64: Option<String>,
}

/// From how large a body on the hop to a machine is worth compressing.
pub const RELAY_COMPRESS_ABOVE_BYTES: usize = 32 * 1024;

/// The answer to `hub.relay_open` (runner -> hub): the head of what the
/// gateway answered. The headers are those the hub may pass back (the runner
/// leaves out what belongs to its own hop).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRelayHead {
    pub status: u16,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

/// `hub.relay_abort` params (hub -> runner).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRelayAbortParams {
    pub call_id: String,
}

/// `runner.upgrade` params (hub -> runner): the build of the runner this
/// machine is brought to.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerUpgradeParams {
    /// The hub's id of the build — also what it is fetched under.
    pub build_id: String,
    /// What the one who put the build on the hub called it.
    #[serde(default)]
    pub version: Option<String>,
    /// The executable's SHA-256, hex: what the fetched bytes must hash to.
    pub sha256: String,
    /// The executable's size in bytes: what is fetched may not be larger.
    pub size: i64,
    /// A bearer token the runner fetches the build with, good for a while.
    pub download_token: String,
}

/// `runner.upgrade` result (runner -> hub).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerUpgradeResult {
    /// `restarting`: the build is in place of the runner's own and the runner
    /// is about to end so that what runs it starts the new one; `staged`: in
    /// place beside it, put to use when nothing is running; `current`: the
    /// runner already is this build.
    pub state: String,
    /// The SHA-256 of the build the runner ran before, hex.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_sha256: Option<String>,
    /// The SHA-256 of the build in place now, hex.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

/// `runner.relay_chunk` notification params (runner -> hub): base64 bytes of
/// the gateway's answer, in order.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRelayChunk {
    pub call_id: String,
    pub data: String,
}

/// `runner.relay_end` notification params (runner -> hub): the gateway's
/// answer is over, whole.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRelayEnd {
    pub call_id: String,
}

/// `runner.relay_failed` notification params (runner -> hub): the answer
/// broke before it was over.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRelayFailed {
    pub call_id: String,
    pub message: String,
}

// ---------------------------------------------------------------------------
// Auth DTOs (`/api/v1/auth/*`)
// ---------------------------------------------------------------------------

/// `POST /api/v1/auth/register` body. `namespace` defaults to `"default"`
/// when omitted.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisterRequest {
    pub username: String,
    pub password: String,
    #[serde(default)]
    pub namespace: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UserDto {
    pub id: String,
    pub username: String,
    pub namespace: String,
    pub created_at: i64,
}

/// `POST /api/v1/auth/register` 201 response (`{user}`).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisterResponse {
    pub user: UserDto,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoginRequest {
    pub username: String,
    pub password: String,
}

/// `POST /api/v1/auth/login` 200 response. `expiresAt` is epoch milliseconds.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoginResponse {
    pub access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    pub user: UserDto,
}

/// `GET /api/v1/auth/me` 200 response. Static admin tokens yield
/// `{user: null, scopes: "admin"}` (no `namespace`); user tokens yield their
/// user, `scopes: "client"` and their `namespace`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MeResponse {
    pub user: Option<UserDto>,
    pub scopes: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
}

// ---------------------------------------------------------------------------
// Device DTOs (`/api/v1/devices`)
// ---------------------------------------------------------------------------

/// `POST /api/v1/devices` body. `platform` 1-32 chars, `pushToken` 1-512
/// chars, `deviceId` optional up to 128 chars.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisterDeviceRequest {
    pub platform: String,
    pub push_token: String,
    #[serde(default)]
    pub device_id: Option<String>,
}

/// One registered push device. `userId` is `null` for admin-registered rows
/// and the owning user's id for user-registered rows. `updatedAt` is epoch
/// milliseconds (`null` only for legacy rows written before migration 0004).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeviceDto {
    pub id: String,
    #[serde(default)]
    pub user_id: Option<String>,
    pub platform: String,
    pub push_token: String,
    #[serde(default)]
    pub device_id: Option<String>,
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: Option<i64>,
}

/// `GET /api/v1/devices` 200 response (`{devices: [DeviceDto]}`).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeviceListResponse {
    pub devices: Vec<DeviceDto>,
}

// ---------------------------------------------------------------------------
// Web Push (`/api/v1/push`, `client.visibility`)
// ---------------------------------------------------------------------------

/// `GET /api/v1/push/key` 200 response: the hub's VAPID public key
/// (base64url, unpadded) a browser subscribes with. 404 `push_not_configured`
/// when the hub has no VAPID key and sends no Web Push.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushKeyResponse {
    pub public_key: String,
}

/// `PUT /api/v1/push/subscriptions` body: a browser's push subscription — the
/// push service's endpoint and the keys the hub encrypts to (base64url, as
/// the browser's `PushSubscription.toJSON()` gives them).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PutPushSubscriptionRequest {
    pub endpoint: String,
    pub keys: PushSubscriptionKeys,
}

/// The encryption keys of one Web Push subscription.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushSubscriptionKeys {
    pub p256dh: String,
    pub auth: String,
}

/// `DELETE /api/v1/push/subscriptions` body: the subscription to forget.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeletePushSubscriptionRequest {
    pub endpoint: String,
}

/// What became of a push to every subscription it was sent to.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct PushSendResult {
    /// Subscriptions the push service accepted the message for.
    pub sent: u32,
    /// Subscriptions it refused the message for, other than by saying the
    /// subscription is gone (those are removed and not counted here).
    pub failed: u32,
    /// Subscriptions the message was for.
    pub subscriptions: u32,
}

/// `client.visibility`: whether the page of this connection is on screen. A
/// page that is visible gets its sessions' events itself and needs no Web
/// Push; a hidden one is woken by one.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClientVisibilityParams {
    pub visible: bool,
}

// ---------------------------------------------------------------------------
// Model catalog DTOs (`GET /api/v1/models`)
// ---------------------------------------------------------------------------

/// One model shown by `GET /api/v1/models`.
///
/// Only `id` is required; every other field is optional and missing fields
/// decode to `None` / empty lists (forward-compatible catalog files).
/// `agents: None` means the model is generic (usable by any agent); when
/// `Some`, it lists the agents that may use the model. `reasoningEffortOptions`
/// holds the effort levels the model accepts (e.g. `low`..`max`), and
/// `defaultReasoningEffort` the preferred level when unset. `tags` and
/// `deprecated` are free-form metadata.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub context_window: Option<i64>,
    #[serde(default)]
    pub max_output_tokens: Option<i64>,
    #[serde(default)]
    pub reasoning_effort_options: Vec<String>,
    #[serde(default)]
    pub default_reasoning_effort: Option<String>,
    #[serde(default)]
    pub supports_vision: Option<bool>,
    #[serde(default)]
    pub agents: Option<Vec<String>>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub deprecated: Option<bool>,
    /// The catalog gateway a model is on (`src_…`), when it is one of the
    /// model catalog's (E-07); `id` is then the picker's value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_name: Option<String>,
    /// Whether the machine the list was asked for can use the model just now
    /// (`false` carries `unavailable_reason`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available: Option<bool>,
    /// Why not: `no-key`, `machine-offline`, `machine-local`, `not-mounted`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
    /// Whether the session the list was asked for runs on this model now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_current: Option<bool>,
}

/// `GET /api/v1/models` response. `source` is `"builtin"` for the built-in
/// catalog or `"file:<path>"` when loaded from `BERRY_MODEL_CATALOG_FILE`.
/// `updatedAt` is the catalog file's mtime in epoch milliseconds (`null` for
/// the built-in list).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogResponse {
    pub models: Vec<ModelInfo>,
    pub source: String,
    #[serde(default)]
    pub updated_at: Option<i64>,
    /// The effort the session the list was asked for runs with now, when it
    /// says one (the picker opens on it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_effort_id: Option<String>,
}

/// Per-model slice of a usage summary (`GET /api/v1/usage`). `model` is the
/// `UsageRecord.model` observed on `usage.updated` events (`"unknown"` when
/// the event carried no model); `events` counts the contributing events.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageSummary {
    pub model: String,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_creation_tokens: i64,
    pub thought_tokens: i64,
    pub total_tokens: i64,
    pub events: i64,
}

/// `GET /api/v1/usage?sessionId=&from=&to=&namespace=` 200 response: the
/// aggregate of `usage.updated` events in `session_events` matching the
/// filter (inclusive `from`/`to` epoch milliseconds).
///
/// `totalTokens` falls back to `inputTokens + outputTokens` for events that
/// omit `totalTokens`; missing cache/thought fields count as 0. Optional
/// fields (`firstTimestamp`, `lastTimestamp`, `byModel`) may be absent on the
/// wire; `byModel` is sorted by `model` ascending.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryResponse {
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_creation_tokens: i64,
    pub thought_tokens: i64,
    pub total_tokens: i64,
    pub events: i64,
    #[serde(default)]
    pub first_timestamp: Option<i64>,
    #[serde(default)]
    pub last_timestamp: Option<i64>,
    #[serde(default)]
    pub by_model: Vec<ModelUsageSummary>,
}

// ---------------------------------------------------------------------------
// Auxiliary routes (G-10..G-15): bootstrap / features / hub settings /
// directory / bind / maintenance / activity / telemetry
// ---------------------------------------------------------------------------

/// One boolean capability / feature flag entry (`GET /api/v1/features` and
/// the `features` array on `GET /api/v1/bootstrap`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FeatureFlagDto {
    pub name: String,
    pub enabled: bool,
}

/// `GET /api/v1/features` 200 response (`{features: [FeatureFlagDto]}`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FeaturesResponse {
    pub features: Vec<FeatureFlagDto>,
}

/// Public (non-secret) hub settings subset returned by `GET /api/v1/bootstrap`
/// and to non-admin callers of `GET /api/v1/hub/settings`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct PublicHubSettingsDto {
    #[serde(default)]
    pub site_name: Option<String>,
    pub registration_enabled: bool,
    #[serde(default)]
    pub default_model: Option<String>,
    pub telemetry_enabled: bool,
}

/// `GET /api/v1/bootstrap` 200 response. No secrets are ever included
/// (`loginMethods` only names the available login mechanisms:
/// `"password"` and optionally `"adminToken"`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapResponse {
    pub hub_version: String,
    pub protocol_version: u16,
    pub api_version: u16,
    /// `true` when no user exists yet (anonymous first-user registration is
    /// open).
    pub needs_bootstrap: bool,
    pub login_methods: Vec<String>,
    pub features: Vec<FeatureFlagDto>,
    pub settings: PublicHubSettingsDto,
}

/// What a session starts with when its creator says nothing else — the
/// old hub's "peer spawn defaults": the agent, the permission mode, and the
/// model per agent. One hub setting (`peerSpawnDefaults`), read by the old
/// Web's New Session form and its Settings page.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PeerSpawnDefaults {
    pub agent: String,
    pub permission_mode: String,
    #[serde(default)]
    pub models: BTreeMap<String, String>,
}

/// Whitelisted hub settings (stored in `hub_settings` as JSON; never holds
/// credentials).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct HubSettingsDto {
    #[serde(default)]
    pub site_name: Option<String>,
    pub registration_enabled: bool,
    #[serde(default)]
    pub default_model: Option<String>,
    pub telemetry_enabled: bool,
    #[serde(default)]
    pub feature_flags: BTreeMap<String, bool>,
    /// Kept by administrators only (absent in the restricted view).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_spawn_defaults: Option<PeerSpawnDefaults>,
}

/// `GET/PUT /api/v1/hub/settings` 200 response. `restricted: true` marks the
/// non-admin view (`featureFlags` omitted: empty, other fields only the
/// public subset). `updatedAt` is the newest settings row mtime (epoch ms).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubSettingsResponse {
    pub settings: HubSettingsDto,
    #[serde(default)]
    pub updated_at: Option<i64>,
    pub restricted: bool,
}

/// `PUT /api/v1/hub/settings` body shape (typed form; unknown keys are
/// rejected with 400 `unknown_setting`). At least one field must be present.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateHubSettingsRequest {
    #[serde(default)]
    pub site_name: Option<String>,
    #[serde(default)]
    pub registration_enabled: Option<bool>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub telemetry_enabled: Option<bool>,
    #[serde(default)]
    pub feature_flags: Option<BTreeMap<String, bool>>,
}

/// One `hub_audit` row (`GET /api/v1/hub/audit`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubAuditDto {
    pub id: String,
    pub actor: String,
    pub action: String,
    pub target: String,
    #[serde(default)]
    pub detail: Option<Value>,
    pub created_at: i64,
}

/// `GET /api/v1/hub/audit` 200 response (`{entries: [HubAuditDto]}`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubAuditResponse {
    pub entries: Vec<HubAuditDto>,
}

/// One directory entry returned by `GET /api/v1/agent/directory`.
/// `isSymlink` is `true` for symlinked entries; symlinks whose target escapes
/// the configured roots are omitted from the listing.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryEntryDto {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub hidden: bool,
    #[serde(default)]
    pub size: Option<i64>,
}

/// `GET /api/v1/agent/directory?path=&machineId=` 200 response. `parent` is
/// `null` when the listed directory is (one of) the configured root(s) or its
/// parent lies outside every allowed root. `truncated` is `true` when more
/// than `maxEntries` entries existed (sorted: directories first, then name).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentDirectoryResponse {
    pub path: String,
    #[serde(default)]
    pub parent: Option<String>,
    pub entries: Vec<DirectoryEntryDto>,
    pub truncated: bool,
    pub max_entries: u64,
}

/// `POST /api/v1/bind/codes` 201 response: one-time code (plaintext returned
/// once), its expiry (epoch ms) and a `berry://bind?hub=...&code=...` URI for
/// the client to render as a QR code.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BindCodeResponse {
    pub code: String,
    pub expires_at: i64,
    pub bind_uri: String,
}

/// `POST /api/v1/bind/complete` body.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompleteBindRequest {
    pub code: String,
}

/// `POST /api/v1/bind/complete` 200 response: a fresh user access token bound
/// to the code owner's account.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompleteBindResponse {
    pub access_token: String,
    #[serde(default)]
    pub expires_at: Option<i64>,
    pub user: UserDto,
    pub namespace: String,
}

/// `GET /api/v1/bind/codes/{code}` 200 response. `status` is one of
/// `"valid" | "used" | "expired"`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BindCodeStatusResponse {
    pub status: String,
    pub expires_at: i64,
    #[serde(default)]
    pub used_at: Option<i64>,
}

/// `POST /api/v1/maintenance/prune` body (all optional). `olderThanMs` is an
/// age in milliseconds (`cutoff = now - olderThanMs`); `days` is an age in
/// days (`cutoff = now - days*86400000`). Supplying both is 400
/// `invalid_request`; neither uses the configured default days.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MaintenancePruneRequest {
    #[serde(default)]
    pub older_than_ms: Option<u64>,
    #[serde(default)]
    pub days: Option<u64>,
}

/// `POST /api/v1/maintenance/prune` 200 response: rows/files removed per
/// category and the effective cutoff (epoch ms).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct MaintenancePruneResponse {
    pub cutoff_ms: i64,
    pub events: u64,
    pub commands: u64,
    pub auth_tokens: u64,
    pub bind_codes: u64,
    pub telemetry_events: u64,
    /// Archived sessions older than the cutoff purged (with their cascaded
    /// rows: events/messages/search/state/queue/read-state/...).
    #[serde(default)]
    pub archived_sessions: u64,
    /// `session_events` rows removed with purged archived sessions.
    #[serde(default)]
    pub archived_session_events: u64,
    /// `messages` rows removed with purged archived sessions.
    #[serde(default)]
    pub archived_session_messages: u64,
    pub expired_uploads: u64,
    pub expired_upload_chunks: u64,
    pub expired_upload_dirs: u64,
    pub orphan_blobs: u64,
    pub orphan_upload_dirs: u64,
    pub tmp_files: u64,
}

/// `GET /api/v1/maintenance/status` 200 response: row counts plus blob store
/// file count / total bytes under the configured blob root.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct MaintenanceStatusResponse {
    pub sessions: i64,
    pub events: i64,
    pub messages: i64,
    pub machines: i64,
    pub devices: i64,
    pub files: i64,
    pub file_uploads: i64,
    pub auth_tokens: i64,
    pub bind_codes: i64,
    pub observations: i64,
    pub telemetry_events: i64,
    pub hub_settings: i64,
    pub blob_files: u64,
    pub blob_bytes: u64,
}

/// One observation/activity item (`GET /api/v1/activity` and
/// `GET /api/v1/sessions/{id}/observations`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ObservationDto {
    pub seq: i64,
    pub id: String,
    pub namespace: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
    pub kind: String,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub payload: Option<Value>,
    pub created_at: i64,
}

/// `GET /api/v1/activity` 200 response: newest-first observations plus a
/// `nextCursor` (last `seq` as decimal string) when a full page was returned.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ActivityResponse {
    pub items: Vec<ObservationDto>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

/// One client-reported telemetry event in `POST /api/v1/telemetry/events`.
/// Wire key for `eventType` is `type` (`"type": "perf"`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryEventInput {
    #[serde(rename = "type")]
    pub event_type: String,
    pub name: String,
    #[serde(default)]
    pub value: Option<f64>,
    #[serde(default)]
    pub ts: Option<i64>,
    #[serde(default)]
    pub attributes: Option<Value>,
}

/// `POST /api/v1/telemetry/events` body (`events` 1..=configured batch max,
/// default 100).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryIngestRequest {
    pub events: Vec<TelemetryEventInput>,
}

/// `POST /api/v1/telemetry/events` 202 response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryIngestResponse {
    pub accepted: u64,
}

/// One aggregate bucket of `GET /api/v1/telemetry/summary` (`key` is the
/// `type` or `name` value; `sum`/`avg`/`min`/`max` are `null` when no event
/// carried a numeric `value`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryBucketDto {
    pub key: String,
    pub count: i64,
    #[serde(default)]
    pub sum: Option<f64>,
    #[serde(default)]
    pub avg: Option<f64>,
    #[serde(default)]
    pub min: Option<f64>,
    #[serde(default)]
    pub max: Option<f64>,
}

/// `GET /api/v1/telemetry/summary?from=&to=&namespace=` 200 response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySummaryResponse {
    #[serde(default)]
    pub from: Option<i64>,
    #[serde(default)]
    pub to: Option<i64>,
    pub total: i64,
    pub by_type: Vec<TelemetryBucketDto>,
    pub by_name: Vec<TelemetryBucketDto>,
}

/// One stored telemetry event (`GET /api/v1/telemetry/events`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryEventDto {
    pub id: String,
    pub namespace: String,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(rename = "type")]
    pub event_type: String,
    pub name: String,
    #[serde(default)]
    pub value: Option<f64>,
    pub ts: i64,
    #[serde(default)]
    pub attributes: Option<Value>,
    pub received_at: i64,
}

/// `GET /api/v1/telemetry/events` 200 response (newest first).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryEventsResponse {
    pub events: Vec<TelemetryEventDto>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn usage_summary_dtos_roundtrip_and_use_camel_case() {
        let by_model = vec![ModelUsageSummary {
            model: "glm-5.4".into(),
            input_tokens: 100,
            output_tokens: 20,
            cache_read_tokens: 5,
            cache_creation_tokens: 3,
            thought_tokens: 7,
            total_tokens: 120,
            events: 2,
        }];
        let resp = UsageSummaryResponse {
            input_tokens: 100,
            output_tokens: 20,
            cache_read_tokens: 5,
            cache_creation_tokens: 3,
            thought_tokens: 7,
            total_tokens: 120,
            events: 2,
            first_timestamp: Some(1_000),
            last_timestamp: Some(2_000),
            by_model: by_model.clone(),
        };
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(v["inputTokens"], 100);
        assert_eq!(v["outputTokens"], 20);
        assert_eq!(v["cacheReadTokens"], 5);
        assert_eq!(v["cacheCreationTokens"], 3);
        assert_eq!(v["thoughtTokens"], 7);
        assert_eq!(v["totalTokens"], 120);
        assert_eq!(v["events"], 2);
        assert_eq!(v["firstTimestamp"], 1_000);
        assert_eq!(v["lastTimestamp"], 2_000);
        assert_eq!(v["byModel"][0]["model"], "glm-5.4");
        assert_eq!(v["byModel"][0]["events"], 2);
        assert!(v.get("by_model").is_none(), "wire keys must be camelCase");
        let round: UsageSummaryResponse = serde_json::from_value(v).unwrap();
        assert_eq!(round, resp);

        let model_v = serde_json::to_value(&by_model[0]).unwrap();
        for key in [
            "model",
            "inputTokens",
            "outputTokens",
            "cacheReadTokens",
            "cacheCreationTokens",
            "thoughtTokens",
            "totalTokens",
            "events",
        ] {
            assert!(model_v.get(key).is_some(), "missing key `{key}`");
        }
        assert_eq!(
            serde_json::from_value::<ModelUsageSummary>(model_v).unwrap(),
            by_model[0]
        );

        // Optional fields may be absent on the wire and decode to defaults.
        let minimal: UsageSummaryResponse = serde_json::from_value(serde_json::json!({
            "inputTokens": 1,
            "outputTokens": 2,
            "cacheReadTokens": 0,
            "cacheCreationTokens": 0,
            "thoughtTokens": 0,
            "totalTokens": 3,
            "events": 1
        }))
        .unwrap();
        assert!(minimal.first_timestamp.is_none());
        assert!(minimal.last_timestamp.is_none());
        assert!(minimal.by_model.is_empty());
        assert_eq!(minimal.total_tokens, 3);
    }

    #[test]
    fn model_catalog_dtos_roundtrip_and_use_camel_case() {
        let full = ModelInfo {
            id: "opus".into(),
            name: Some("Opus".into()),
            provider: Some("anthropic".into()),
            group: Some("claude".into()),
            description: Some("Claude Opus alias".into()),
            context_window: Some(1_000_000),
            max_output_tokens: Some(64_000),
            reasoning_effort_options: vec!["low".into(), "medium".into()],
            default_reasoning_effort: Some("max".into()),
            supports_vision: Some(true),
            agents: Some(vec!["claude".into()]),
            tags: vec!["builtin".into()],
            deprecated: Some(false),
            source_id: None,
            source_name: None,
            available: None,
            unavailable_reason: None,
            is_current: None,
        };
        let v = serde_json::to_value(&full).unwrap();
        assert_eq!(v["id"], "opus");
        assert_eq!(v["contextWindow"], 1_000_000);
        assert_eq!(v["maxOutputTokens"], 64_000);
        assert_eq!(
            v["reasoningEffortOptions"],
            serde_json::json!(["low", "medium"])
        );
        assert_eq!(v["defaultReasoningEffort"], "max");
        assert_eq!(v["supportsVision"], true);
        assert_eq!(v["agents"], serde_json::json!(["claude"]));
        assert_eq!(v["tags"], serde_json::json!(["builtin"]));
        assert!(v["deprecated"].is_boolean());
        let round: ModelInfo = serde_json::from_value(v).unwrap();
        assert_eq!(round, full);

        // Minimal model: only `id` is needed; defaults fill the rest.
        let minimal: ModelInfo =
            serde_json::from_value(serde_json::json!({"id": "mini"})).expect("minimal ModelInfo");
        assert_eq!(minimal.id, "mini");
        assert!(minimal.name.is_none());
        assert!(minimal.agents.is_none());
        assert!(minimal.reasoning_effort_options.is_empty());
        assert!(minimal.tags.is_empty());

        let resp = ModelCatalogResponse {
            models: vec![minimal],
            source: "builtin".into(),
            updated_at: None,
            current_effort_id: None,
        };
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(v["source"], "builtin");
        assert!(v["updatedAt"].is_null());
        assert_eq!(v["models"][0]["id"], "mini");
        let round: ModelCatalogResponse = serde_json::from_value(v).unwrap();
        assert_eq!(round, resp);
    }

    #[test]
    fn auth_dtos_roundtrip_and_use_camel_case() {
        let reg = RegisterRequest {
            username: "alice".into(),
            password: "password123".into(),
            namespace: Some("ns-a".into()),
        };
        let v = serde_json::to_value(&reg).unwrap();
        assert_eq!(v["username"], "alice");
        assert_eq!(v["namespace"], "ns-a");

        let login = LoginRequest {
            username: "alice".into(),
            password: "password123".into(),
        };
        let round: LoginRequest =
            serde_json::from_value(serde_json::to_value(&login).unwrap()).unwrap();
        assert_eq!(round.username, "alice");

        let user = UserDto {
            id: "usr_1".into(),
            username: "alice".into(),
            namespace: "ns-a".into(),
            created_at: 123,
        };
        let resp = LoginResponse {
            access_token: "tok".into(),
            expires_at: None,
            user,
        };
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(v["accessToken"], "tok");
        assert!(v.get("expiresAt").is_none());
        assert_eq!(v["user"]["createdAt"], 123);

        let me = MeResponse {
            user: None,
            scopes: "admin".into(),
            namespace: None,
        };
        let v = serde_json::to_value(&me).unwrap();
        assert!(v["user"].is_null());
        assert_eq!(v["scopes"], "admin");
        assert!(v.get("namespace").is_none());
    }

    #[test]
    fn search_dtos_roundtrip_and_use_camel_case() {
        let hit = MessageSearchHit {
            session_id: "s1".into(),
            message_id: "m1".into(),
            seq: 7,
            role: Some("user".into()),
            snippet: "…北京路…".into(),
            created_at: 123,
            session_tag: Some("tag".into()),
            session_title: None,
        };
        let v = serde_json::to_value(&hit).unwrap();
        assert_eq!(v["sessionId"], "s1");
        assert_eq!(v["messageId"], "m1");
        assert_eq!(v["seq"], 7);
        assert_eq!(v["role"], "user");
        assert_eq!(v["snippet"], "…北京路…");
        assert_eq!(v["createdAt"], 123);
        assert_eq!(v["sessionTag"], "tag");
        assert!(v["sessionTitle"].is_null());
        let round: MessageSearchHit = serde_json::from_value(v).unwrap();
        assert_eq!(round, hit);

        // Optional fields may be absent on the wire.
        let minimal: MessageSearchHit = serde_json::from_value(serde_json::json!({
            "sessionId": "s1",
            "messageId": "m1",
            "seq": 1,
            "snippet": "x",
            "createdAt": 5
        }))
        .unwrap();
        assert!(minimal.role.is_none());
        assert!(minimal.session_tag.is_none());
        assert!(minimal.session_title.is_none());

        let resp = SearchResponse {
            sessions: Vec::new(),
            messages: vec![hit],
        };
        let v = serde_json::to_value(&resp).unwrap();
        assert!(v["sessions"].is_array());
        assert_eq!(v["messages"][0]["messageId"], "m1");
    }

    #[test]
    fn queue_dtos_roundtrip_and_use_camel_case() {
        let item = QueuedPromptDto {
            client_message_id: "cm-1".into(),
            command_id: Some("cmd-1".into()),
            prompt: Some("hello".into()),
            enqueued_at: 1_700_000_000_000,
        };
        let v = serde_json::to_value(&item).unwrap();
        assert_eq!(v["clientMessageId"], "cm-1");
        assert_eq!(v["commandId"], "cmd-1");
        assert_eq!(v["prompt"], "hello");
        assert_eq!(v["enqueuedAt"], 1_700_000_000_000i64);
        let round: QueuedPromptDto = serde_json::from_value(v).unwrap();
        assert_eq!(round, item);

        // Optional fields may be absent on the wire.
        let minimal: QueuedPromptDto = serde_json::from_value(serde_json::json!({
            "clientMessageId": "cm-2",
            "enqueuedAt": 5
        }))
        .unwrap();
        assert!(minimal.command_id.is_none());
        assert!(minimal.prompt.is_none());

        let resp = SessionQueueResponse { items: vec![item] };
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(v["items"][0]["clientMessageId"], "cm-1");
        let round: SessionQueueResponse = serde_json::from_value(v).unwrap();
        assert_eq!(round.items.len(), 1);

        let action = QueuedPromptActionResponse {
            client_message_id: "cm-1".into(),
            state: "steered".into(),
        };
        let v = serde_json::to_value(&action).unwrap();
        assert_eq!(v["clientMessageId"], "cm-1");
        assert_eq!(v["state"], "steered");
        let round: QueuedPromptActionResponse = serde_json::from_value(v).unwrap();
        assert_eq!(round, action);
    }

    #[test]
    fn terminal_dtos_roundtrip_and_use_camel_case() {
        let open = TerminalOpenParams {
            terminal_id: Some("term_1".into()),
            session_id: "s1".into(),
            cols: 120,
            rows: 40,
            cwd: Some("/tmp".into()),
            shell: Some("/bin/zsh".into()),
            reattach: false,
        };
        let v = serde_json::to_value(&open).unwrap();
        assert_eq!(v["terminalId"], "term_1");
        // A page that does not ask to reattach says so by leaving it out.
        assert!(v.get("reattach").is_none() || v["reattach"] == false);
        let back: TerminalOpenParams = serde_json::from_value(serde_json::json!({
            "sessionId": "s1", "cols": 2, "rows": 2, "reattach": true
        }))
        .unwrap();
        assert!(back.reattach);
        assert_eq!(v["sessionId"], "s1");
        assert_eq!(v["cols"], 120);
        assert_eq!(v["rows"], 40);
        assert_eq!(v["cwd"], "/tmp");
        assert_eq!(v["shell"], "/bin/zsh");
        let round: TerminalOpenParams = serde_json::from_value(v).unwrap();
        assert_eq!(round, open);
        // Terminal id / cwd / shell are optional on the wire.
        let minimal: TerminalOpenParams = serde_json::from_value(serde_json::json!({
            "sessionId": "s1",
            "cols": 80,
            "rows": 24
        }))
        .unwrap();
        assert!(minimal.terminal_id.is_none());
        assert!(minimal.cwd.is_none());
        assert!(minimal.shell.is_none());

        let input = TerminalInputParams {
            terminal_id: "term_1".into(),
            data: "aGk=".into(),
        };
        let v = serde_json::to_value(&input).unwrap();
        assert_eq!(v["terminalId"], "term_1");
        assert_eq!(v["data"], "aGk=");
        assert_eq!(
            serde_json::from_value::<TerminalInputParams>(v).unwrap(),
            input
        );

        let resize = TerminalResizeParams {
            terminal_id: "term_1".into(),
            cols: 100,
            rows: 30,
        };
        let v = serde_json::to_value(&resize).unwrap();
        assert_eq!(v["terminalId"], "term_1");
        assert_eq!(v["cols"], 100);
        assert_eq!(v["rows"], 30);

        let close = TerminalCloseParams {
            terminal_id: "term_1".into(),
        };
        assert_eq!(
            serde_json::to_value(&close).unwrap()["terminalId"],
            "term_1"
        );

        let opened = TerminalOpened {
            terminal_id: "term_1".into(),
            session_id: "s1".into(),
            cols: 120,
            rows: 40,
            shell: None,
            reattached: false,
        };
        let v = serde_json::to_value(&opened).unwrap();
        assert_eq!(v["terminalId"], "term_1");
        assert_eq!(v["sessionId"], "s1");
        assert_eq!(v["cols"], 120);
        assert_eq!(v["rows"], 40);
        assert!(v["shell"].is_null());
        assert_eq!(serde_json::from_value::<TerminalOpened>(v).unwrap(), opened);

        let output = TerminalOutput {
            terminal_id: "term_1".into(),
            data: "aGk=".into(),
        };
        assert_eq!(serde_json::to_value(&output).unwrap()["data"], "aGk=");

        let exit = TerminalExit {
            terminal_id: "term_1".into(),
            exit_code: Some(0),
            signal: None,
        };
        let v = serde_json::to_value(&exit).unwrap();
        assert_eq!(v["terminalId"], "term_1");
        assert_eq!(v["exitCode"], 0);
        assert!(v["signal"].is_null());
        // Optional exit fields may be omitted on the wire.
        let minimal: TerminalExit =
            serde_json::from_value(serde_json::json!({"terminalId": "term_1"})).unwrap();
        assert!(minimal.exit_code.is_none());
        assert!(minimal.signal.is_none());

        let err = TerminalError {
            terminal_id: None,
            code: "invalid_frame".into(),
            message: "bad frame".into(),
        };
        let v = serde_json::to_value(&err).unwrap();
        assert!(v["terminalId"].is_null());
        assert_eq!(v["code"], "invalid_frame");
        assert_eq!(v["message"], "bad frame");

        let ropen = RunnerTerminalOpenParams {
            terminal_id: "term_1".into(),
            session_id: "s1".into(),
            cols: 80,
            rows: 24,
            cwd: None,
            shell: Some("/bin/sh".into()),
        };
        let v = serde_json::to_value(&ropen).unwrap();
        assert_eq!(v["terminalId"], "term_1");
        assert_eq!(v["sessionId"], "s1");
        assert_eq!(v["cols"], 80);
        assert_eq!(v["rows"], 24);
        assert!(v["cwd"].is_null());
        assert_eq!(v["shell"], "/bin/sh");

        let rout = RunnerTerminalOutput {
            terminal_id: "term_1".into(),
            data: "aGk=".into(),
        };
        let v = serde_json::to_value(&rout).unwrap();
        assert_eq!(v["terminalId"], "term_1");
        assert_eq!(v["data"], "aGk=");

        let rexit = RunnerTerminalExit {
            terminal_id: "term_1".into(),
            exit_code: None,
            signal: Some("Killed".into()),
        };
        let v = serde_json::to_value(&rexit).unwrap();
        assert!(v["exitCode"].is_null());
        assert_eq!(v["signal"], "Killed");

        let rerr = RunnerTerminalError {
            terminal_id: "term_1".into(),
            message: "spawn failed".into(),
        };
        let v = serde_json::to_value(&rerr).unwrap();
        assert_eq!(v["terminalId"], "term_1");
        assert_eq!(v["message"], "spawn failed");

        for (name, method) in [
            (methods::TERMINAL_OPEN, "terminal.open"),
            (methods::TERMINAL_INPUT, "terminal.input"),
            (methods::TERMINAL_RESIZE, "terminal.resize"),
            (methods::TERMINAL_CLOSE, "terminal.close"),
            (methods::TERMINAL_OPENED, "terminal.opened"),
            (methods::TERMINAL_OUTPUT, "terminal.output"),
            (methods::TERMINAL_EXIT, "terminal.exit"),
            (methods::TERMINAL_ERROR, "terminal.error"),
            (
                methods::HUB_COMMAND_TERMINAL_OPEN,
                "hub.command.terminal_open",
            ),
            (
                methods::HUB_COMMAND_TERMINAL_INPUT,
                "hub.command.terminal_input",
            ),
            (
                methods::HUB_COMMAND_TERMINAL_RESIZE,
                "hub.command.terminal_resize",
            ),
            (
                methods::HUB_COMMAND_TERMINAL_CLOSE,
                "hub.command.terminal_close",
            ),
            (methods::RUNNER_TERMINAL_OUTPUT, "runner.terminal_output"),
            (methods::RUNNER_TERMINAL_EXIT, "runner.terminal_exit"),
            (methods::RUNNER_TERMINAL_ERROR, "runner.terminal_error"),
            (methods::HUB_RELAY_OPEN, "hub.relay_open"),
            (methods::HUB_RELAY_ABORT, "hub.relay_abort"),
            (methods::HUB_RELAY_PAUSE, "hub.relay_pause"),
            (methods::HUB_RELAY_RESUME, "hub.relay_resume"),
            (methods::RUNNER_RELAY_CHUNK, "runner.relay_chunk"),
            (methods::RUNNER_RELAY_END, "runner.relay_end"),
            (methods::RUNNER_RELAY_FAILED, "runner.relay_failed"),
            (methods::RUNNER_SPOOL_DRAINED, "runner.spool_drained"),
        ] {
            assert_eq!(name, method);
        }
    }

    #[test]
    fn relay_frames_roundtrip() {
        let open = RunnerRelayOpenParams {
            call_id: "rc_1".into(),
            method: "POST".into(),
            url: "https://gateway.test/v1/messages?beta=true".into(),
            headers: BTreeMap::from([
                ("authorization".to_string(), "Bearer k".to_string()),
                ("anthropic-version".to_string(), "2023-06-01".to_string()),
            ]),
            body: None,
            body_b64: Some("aGk=".into()),
            body_zstd_b64: None,
        };
        let v = serde_json::to_value(&open).unwrap();
        assert_eq!(v["callId"], "rc_1");
        assert_eq!(v["url"], "https://gateway.test/v1/messages?beta=true");
        assert_eq!(v["headers"]["authorization"], "Bearer k");
        assert_eq!(v["bodyB64"], "aGk=");
        assert!(
            v.get("body").is_none(),
            "a body that is not text is not sent as text"
        );
        assert!(
            v.get("bodyZstdB64").is_none(),
            "a body sent plain is not also sent compressed, and a hub that knows nothing of it says nothing"
        );
        let back: RunnerRelayOpenParams = serde_json::from_value(v).unwrap();
        assert_eq!(back, open);

        // The compressed form is a field of its own: a frame from a hub that
        // compresses reads back with it, and one from a hub that does not
        // reads back without it.
        let compressed = RunnerRelayOpenParams {
            body_zstd_b64: Some("KLUvSQE=".into()),
            ..open.clone()
        };
        let v = serde_json::to_value(&compressed).unwrap();
        assert_eq!(v["bodyZstdB64"], "KLUvSQE=");
        let back: RunnerRelayOpenParams = serde_json::from_value(v).unwrap();
        assert_eq!(back, compressed);
        let plain: RunnerRelayOpenParams = serde_json::from_value(json!({
            "callId": "rc_2", "method": "POST", "url": "https://g.test/", "body": "hi"
        }))
        .unwrap();
        assert_eq!(plain.body_zstd_b64, None);

        // A runner built before this call says nothing of it: the hub reads
        // that as "cannot".
        let old: RunnerHello = serde_json::from_value(json!({"machineId": "m"})).unwrap();
        assert_eq!(old.relays_model_calls, None);
        let new: RunnerHello =
            serde_json::from_value(json!({"machineId": "m", "relaysModelCalls": true})).unwrap();
        assert_eq!(new.relays_model_calls, Some(true));

        let head = RunnerRelayHead {
            status: 200,
            headers: BTreeMap::from([(
                "content-type".to_string(),
                "text/event-stream".to_string(),
            )]),
        };
        assert_eq!(
            serde_json::to_value(&head).unwrap(),
            serde_json::json!({"status": 200, "headers": {"content-type": "text/event-stream"}})
        );
        let chunk = RunnerRelayChunk {
            call_id: "rc_1".into(),
            data: "aGk=".into(),
        };
        assert_eq!(
            serde_json::to_value(&chunk).unwrap(),
            serde_json::json!({"callId": "rc_1", "data": "aGk="})
        );
        let failed = RunnerRelayFailed {
            call_id: "rc_1".into(),
            message: "the gateway's stream broke".into(),
        };
        assert_eq!(
            serde_json::to_value(&failed).unwrap(),
            serde_json::json!({"callId": "rc_1", "message": "the gateway's stream broke"})
        );
        let abort: RunnerRelayAbortParams =
            serde_json::from_value(json!({"callId": "rc_1"})).unwrap();
        assert_eq!(abort.call_id, "rc_1");
    }

    #[test]
    fn frame_roundtrips() {
        let req = RpcRequest {
            id: "c1".into(),
            method: methods::CLIENT_SUBSCRIBE.into(),
            params: Some(serde_json::json!({"sessionId":"s1","after":{"epoch":1,"seq":3}})),
        };
        let s = serde_json::to_string(&req).unwrap();
        let back: RpcRequest = serde_json::from_str(&s).unwrap();
        assert_eq!(back.method, "client.subscribe");
        assert_eq!(back.id, "c1");
    }

    #[test]
    fn hello_basics() {
        let h = HubHello {
            protocol_version: PROTOCOL_VERSION,
            api_version: API_VERSION,
            client_kind: "runner".into(),
            client_version: Some("0.1.0".into()),
            capabilities: None,
            token: None,
        };
        let v = serde_json::to_value(&h).unwrap();
        assert_eq!(v["protocolVersion"], 1);
        assert_eq!(v["clientKind"], "runner");
    }

    #[test]
    fn respond_question_dto_roundtrip_and_method() {
        assert_eq!(
            methods::HUB_COMMAND_RESPOND_QUESTION,
            "hub.command.respond_question"
        );
        assert_eq!(
            methods::HUB_COMMAND_RESPOND_PERMISSION,
            "hub.command.respond_permission"
        );
        let params = RespondQuestionParams {
            command_id: "cmd-1".into(),
            session_id: "sess-1".into(),
            request_id: "q-1".into(),
            answers: Some(serde_json::json!({"choice": "A"})),
        };
        let v = serde_json::to_value(&params).unwrap();
        assert_eq!(v["commandId"], "cmd-1");
        assert_eq!(v["sessionId"], "sess-1");
        assert_eq!(v["requestId"], "q-1");
        assert_eq!(v["answers"]["choice"], "A");
        let round: RespondQuestionParams = serde_json::from_value(v).unwrap();
        assert_eq!(round.command_id, "cmd-1");
        assert_eq!(round.session_id, "sess-1");
        assert_eq!(round.request_id, "q-1");
        assert_eq!(round.answers, Some(serde_json::json!({"choice": "A"})));

        // `answers` is optional on the wire (omitted = decline).
        let minimal: RespondQuestionParams = serde_json::from_value(serde_json::json!({
            "commandId": "c",
            "sessionId": "s",
            "requestId": "r"
        }))
        .unwrap();
        assert!(minimal.answers.is_none());
        let serialized = serde_json::to_value(&minimal).unwrap();
        assert!(serialized["answers"].is_null());
    }

    #[test]
    fn mode_goal_plan_dtos_roundtrip_and_methods() {
        assert_eq!(
            methods::HUB_COMMAND_SESSION_CONFIG,
            "hub.command.session_config"
        );
        assert_eq!(methods::HUB_COMMAND_GOAL, "hub.command.goal");
        assert_eq!(
            methods::HUB_COMMAND_PLAN_RESPONSE,
            "hub.command.plan_response"
        );

        // Mode request / response.
        let req: SetSessionModeRequest = serde_json::from_value(serde_json::json!({
            "permissionMode": "plan",
            "interactionMode": "default",
            "commandId": "cmd-1"
        }))
        .unwrap();
        assert_eq!(req.permission_mode.as_deref(), Some("plan"));
        assert_eq!(req.interaction_mode.as_deref(), Some("default"));
        assert_eq!(req.command_id.as_deref(), Some("cmd-1"));
        let empty: SetSessionModeRequest = serde_json::from_value(serde_json::json!({})).unwrap();
        assert!(empty.permission_mode.is_none());
        assert!(empty.interaction_mode.is_none());

        let mode = SessionModeDto {
            mode: None,
            permission_mode: Some("plan".into()),
            interaction_mode: Some("default".into()),
        };
        let v = serde_json::to_value(&mode).unwrap();
        assert_eq!(v["permissionMode"], "plan");
        assert_eq!(v["interactionMode"], "default");
        assert!(v["mode"].is_null());
        assert_eq!(serde_json::from_value::<SessionModeDto>(v).unwrap(), mode);

        let resp = SetSessionModeResponse {
            session: SessionDto::default(),
            mode: mode.clone(),
            dispatched: true,
            command_id: "cmd-1".into(),
        };
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(v["dispatched"], true);
        assert_eq!(v["commandId"], "cmd-1");
        assert_eq!(v["mode"]["permissionMode"], "plan");
        assert!(v["session"].is_object());

        let params = SessionConfigCommandParams {
            command_id: "cmd-1".into(),
            session_id: "s1".into(),
            permission_mode: Some("plan".into()),
            interaction_mode: None,
            model: None,
            reasoning_effort: None,
        };
        let v = serde_json::to_value(&params).unwrap();
        assert_eq!(v["commandId"], "cmd-1");
        assert_eq!(v["sessionId"], "s1");
        assert_eq!(v["permissionMode"], "plan");
        assert!(v["interactionMode"].is_null());

        // Goal request accepts `budget` as an alias for `tokenBudget`.
        let goal: GoalCommandRequest = serde_json::from_value(serde_json::json!({
            "command": "set",
            "objective": "ship it",
            "budget": 5000,
            "commandId": "cmd-g"
        }))
        .unwrap();
        assert_eq!(goal.command, "set");
        assert_eq!(goal.objective.as_deref(), Some("ship it"));
        assert_eq!(goal.token_budget, Some(5000));
        let v = serde_json::to_value(&goal).unwrap();
        assert_eq!(v["tokenBudget"], 5000);
        assert!(v.get("budget").is_none());

        let gparams = GoalCommandParams {
            command_id: "cmd-g".into(),
            session_id: "s1".into(),
            command: "set".into(),
            objective: Some("ship it".into()),
            token_budget: Some(5000),
        };
        let v = serde_json::to_value(&gparams).unwrap();
        assert_eq!(v["commandId"], "cmd-g");
        assert_eq!(v["sessionId"], "s1");
        assert_eq!(v["command"], "set");
        assert_eq!(v["tokenBudget"], 5000);
        let round: GoalCommandParams = serde_json::from_value(v).unwrap();
        assert_eq!(round.objective.as_deref(), Some("ship it"));

        let gresp = GoalCommandResponse {
            command_id: "cmd-g".into(),
            command: "set".into(),
            state: "dispatched".into(),
            goal: Some(GoalRecord::default()),
            event_ids: vec!["evt_1".into()],
        };
        let v = serde_json::to_value(&gresp).unwrap();
        assert_eq!(v["command"], "set");
        assert_eq!(v["state"], "dispatched");
        assert_eq!(v["eventIds"][0], "evt_1");
        assert!(v["goal"].is_object());

        // Plan response request / params / response.
        let preq: PlanResponseRequest = serde_json::from_value(serde_json::json!({
            "planId": "p1",
            "decision": "reject",
            "feedback": "try again",
            "commandId": "cmd-p"
        }))
        .unwrap();
        assert_eq!(preq.plan_id, "p1");
        assert_eq!(preq.decision, "reject");
        assert_eq!(preq.feedback.as_deref(), Some("try again"));
        let pparams = PlanResponseCommandParams {
            command_id: "cmd-p".into(),
            session_id: "s1".into(),
            plan_id: "p1".into(),
            decision: "approve".into(),
            feedback: None,
        };
        let v = serde_json::to_value(&pparams).unwrap();
        assert_eq!(v["planId"], "p1");
        assert_eq!(v["decision"], "approve");
        assert!(v["feedback"].is_null());
        let round: PlanResponseCommandParams = serde_json::from_value(v).unwrap();
        assert_eq!(round.session_id, "s1");

        let presp = PlanResponseResponse {
            command_id: "cmd-p".into(),
            plan_id: "p1".into(),
            decision: "reject".into(),
            state: "dispatched".into(),
            plan: Some(PlanRecord::default()),
            event_ids: vec!["evt_2".into()],
        };
        let v = serde_json::to_value(&presp).unwrap();
        assert_eq!(v["planId"], "p1");
        assert_eq!(v["decision"], "reject");
        assert_eq!(v["eventIds"][0], "evt_2");
        assert!(v["plan"].is_object());
    }

    #[test]
    fn fork_rewind_dtos_roundtrip_and_use_camel_case() {
        let req = ForkSessionRequest {
            upto_seq: Some(3),
            before_message_id: Some("local-1".into()),
            tag: Some("branch".into()),
            new_id: Some("fork-1".into()),
        };
        let v = serde_json::to_value(&req).unwrap();
        assert_eq!(v["uptoSeq"], 3);
        assert_eq!(v["tag"], "branch");
        assert_eq!(v["newId"], "fork-1");
        assert_eq!(v["beforeMessageId"], "local-1");
        let round: ForkSessionRequest = serde_json::from_value(v).unwrap();
        assert_eq!(round.before_message_id.as_deref(), Some("local-1"));
        assert_eq!(round.upto_seq, Some(3));
        assert_eq!(round.tag.as_deref(), Some("branch"));
        assert_eq!(round.new_id.as_deref(), Some("fork-1"));

        // Every fork field is optional on the wire (`{}` = full fork).
        let empty: ForkSessionRequest = serde_json::from_value(serde_json::json!({})).unwrap();
        assert!(empty.upto_seq.is_none());
        assert!(empty.tag.is_none());
        assert!(empty.new_id.is_none());

        let rewind = RewindSessionRequest {
            to_seq: Some(2),
            before_message_id: None,
        };
        let v = serde_json::to_value(&rewind).unwrap();
        assert_eq!(v["toSeq"], 2);
        assert!(v.get("beforeMessageId").is_none());
        let round: RewindSessionRequest = serde_json::from_value(v).unwrap();
        assert_eq!(round.to_seq, Some(2));
        let at_message: RewindSessionRequest =
            serde_json::from_value(serde_json::json!({"beforeMessageId": "m-9"})).unwrap();
        assert_eq!(at_message.before_message_id.as_deref(), Some("m-9"));
        assert!(at_message.to_seq.is_none());

        let session = crate::records::SessionDto::default();
        let fork_resp = ForkSessionResponse {
            session: session.clone(),
        };
        let v = serde_json::to_value(&fork_resp).unwrap();
        assert!(v["session"].is_object());
        let rewind_resp = RewindSessionResponse { session };
        let v = serde_json::to_value(&rewind_resp).unwrap();
        assert!(v["session"].is_object());
    }

    #[test]
    fn file_attachment_dtos_roundtrip_camel_case_and_optional_attachments() {
        let att = AttachmentRef {
            file_id: "file_abc".into(),
            filename: Some("pic.png".into()),
            mime: Some("image/png".into()),
            size: Some(42),
            download_token: None,
        };
        let v = serde_json::to_value(&att).unwrap();
        assert_eq!(v["fileId"], "file_abc");
        assert_eq!(v["filename"], "pic.png");
        assert_eq!(v["mime"], "image/png");
        assert_eq!(v["size"], 42);
        // Minimal ref only carries fileId.
        let minimal: AttachmentRef = serde_json::from_str(r#"{"fileId":"file_x"}"#).unwrap();
        assert!(minimal.filename.is_none());
        assert!(minimal.mime.is_none());
        assert!(minimal.size.is_none());

        let params = PromptCommandParams {
            command_id: "cmd_1".into(),
            session_id: "sess_1".into(),
            prompt: "see attached".into(),
            client_message_id: None,
            cwd: None,
            attachments: None,
            session: None,
            turn_number: None,
            turn_id: None,
        };
        let v = serde_json::to_value(&params).unwrap();
        assert!(
            v.get("attachments").is_none(),
            "attachments must be omitted when absent"
        );
        assert!(v.get("session").is_none(), "session omitted when absent");
        let with = PromptCommandParams {
            attachments: Some(vec![att.clone()]),
            session: Some(PromptSession {
                agent: Some("dsh".into()),
                model: None,
                permission_mode: Some("default".into()),
                interaction_mode: None,
                reasoning_effort: Some("max".into()),
                model_launch: None,
                relay: None,
                native_session_id: None,
                history: None,
                bot: None,
                tools: None,
            }),
            ..params
        };
        let v = serde_json::to_value(&with).unwrap();
        assert_eq!(v["attachments"][0]["fileId"], "file_abc");
        assert_eq!(
            v["session"],
            serde_json::json!({"agent": "dsh", "permissionMode": "default", "reasoningEffort": "max"}),
            "only what is stated is on the wire"
        );
        let round: PromptCommandParams = serde_json::from_value(v).unwrap();
        assert_eq!(round.attachments.unwrap().len(), 1);
        assert_eq!(round.session, with.session);
        // Older frames without attachments or session details still decode.
        let legacy: PromptCommandParams = serde_json::from_str(
            r#"{"commandId":"c","sessionId":"s","prompt":"hi","clientMessageId":null,"cwd":null}"#,
        )
        .unwrap();
        assert!(legacy.attachments.is_none());
        assert_eq!(legacy.session, None);

        let file = FileDto {
            file_id: "file_abc".into(),
            namespace: "default".into(),
            user_id: None,
            session_id: Some("sess_1".into()),
            filename: "pic.png".into(),
            mime: "image/png".into(),
            size: 42,
            sha256: "a".repeat(64),
            status: "complete".into(),
            url: "/api/v1/files/file_abc/content".into(),
            metadata: None,
            created_at: 1000,
        };
        let v = serde_json::to_value(&file).unwrap();
        assert_eq!(v["fileId"], "file_abc");
        assert_eq!(v["sessionId"], "sess_1");
        assert_eq!(v["createdAt"], 1000);
        let round: FileDto = serde_json::from_value(v).unwrap();
        assert_eq!(round.file_id, "file_abc");

        let init = InitFileUploadRequest {
            filename: "a.bin".into(),
            mime: Some("application/octet-stream".into()),
            size: Some(10),
            sha256: None,
            session_id: None,
        };
        let v = serde_json::to_value(&init).unwrap();
        assert_eq!(v["filename"], "a.bin");
        assert!(v["sessionId"].is_null());
        // `mimeType` legacy alias decodes into `mime`.
        let aliased: InitFileUploadRequest =
            serde_json::from_str(r#"{"filename":"a.bin","mimeType":"text/plain"}"#).unwrap();
        assert_eq!(aliased.mime.as_deref(), Some("text/plain"));
        assert!(aliased.size.is_none());
    }

    #[test]
    fn auxiliary_dtos_roundtrip_camel_case_and_type_rename() {
        let mut flags = BTreeMap::new();
        flags.insert("betaUi".to_string(), true);
        let settings = HubSettingsDto {
            peer_spawn_defaults: None,
            site_name: Some("Berry Hub".into()),
            registration_enabled: false,
            default_model: Some("glm-5.4".into()),
            telemetry_enabled: true,
            feature_flags: flags,
        };
        let v = serde_json::to_value(&settings).unwrap();
        assert_eq!(v["siteName"], "Berry Hub");
        assert_eq!(v["registrationEnabled"], false);
        assert_eq!(v["defaultModel"], "glm-5.4");
        assert_eq!(v["featureFlags"]["betaUi"], true);
        assert_eq!(
            serde_json::from_value::<HubSettingsDto>(v).unwrap(),
            settings
        );

        let req: UpdateHubSettingsRequest = serde_json::from_value(serde_json::json!({
            "siteName": "X",
            "telemetryEnabled": false
        }))
        .unwrap();
        assert_eq!(req.site_name.as_deref(), Some("X"));
        assert_eq!(req.telemetry_enabled, Some(false));
        assert!(
            serde_json::from_value::<UpdateHubSettingsRequest>(
                serde_json::json!({"unknown": true})
            )
            .is_err(),
            "unknown settings must not deserialize"
        );

        let boot = BootstrapResponse {
            hub_version: "1.2.3".into(),
            protocol_version: PROTOCOL_VERSION,
            api_version: API_VERSION,
            needs_bootstrap: true,
            login_methods: vec!["password".into()],
            features: vec![FeatureFlagDto {
                name: "files".into(),
                enabled: true,
            }],
            settings: PublicHubSettingsDto {
                site_name: None,
                registration_enabled: true,
                default_model: None,
                telemetry_enabled: true,
            },
        };
        let v = serde_json::to_value(&boot).unwrap();
        assert_eq!(v["hubVersion"], "1.2.3");
        assert_eq!(v["needsBootstrap"], true);
        assert_eq!(v["loginMethods"][0], "password");
        assert_eq!(v["features"][0]["name"], "files");
        assert_eq!(v["settings"]["registrationEnabled"], true);

        let input: TelemetryEventInput = serde_json::from_value(serde_json::json!({
            "type": "perf",
            "name": "session_open_ms",
            "value": 12.5,
            "attributes": {"platform": "ios"}
        }))
        .unwrap();
        assert_eq!(input.event_type, "perf");
        let v = serde_json::to_value(&input).unwrap();
        assert_eq!(v["type"], "perf");
        assert!(v.get("eventType").is_none(), "wire key is `type`");
        let dto = TelemetryEventDto {
            id: "tel_1".into(),
            namespace: "default".into(),
            user_id: None,
            event_type: "perf".into(),
            name: "n".into(),
            value: None,
            ts: 10,
            attributes: None,
            received_at: 20,
        };
        let v = serde_json::to_value(&dto).unwrap();
        assert_eq!(v["type"], "perf");
        assert_eq!(v["receivedAt"], 20);

        let activity = ActivityResponse {
            items: vec![ObservationDto {
                seq: 7,
                id: "obs_1".into(),
                namespace: "default".into(),
                session_id: Some("s1".into()),
                machine_id: None,
                kind: "turn.started".into(),
                summary: Some("turn-1".into()),
                payload: Some(serde_json::json!({"turnId": "turn-1"})),
                created_at: 100,
            }],
            next_cursor: Some("7".into()),
        };
        let v = serde_json::to_value(&activity).unwrap();
        assert_eq!(v["items"][0]["sessionId"], "s1");
        assert_eq!(v["items"][0]["createdAt"], 100);
        assert_eq!(v["nextCursor"], "7");

        let bind = BindCodeResponse {
            code: "ABCDEFGH".into(),
            expires_at: 50,
            bind_uri: "berry://bind?code=ABCDEFGH".into(),
        };
        let v = serde_json::to_value(&bind).unwrap();
        assert_eq!(v["expiresAt"], 50);
        assert_eq!(v["bindUri"], "berry://bind?code=ABCDEFGH");

        let prune = MaintenancePruneResponse {
            cutoff_ms: 1,
            events: 2,
            commands: 3,
            auth_tokens: 0,
            bind_codes: 0,
            telemetry_events: 0,
            archived_sessions: 0,
            archived_session_events: 0,
            archived_session_messages: 0,
            expired_uploads: 0,
            expired_upload_chunks: 0,
            expired_upload_dirs: 0,
            orphan_blobs: 0,
            orphan_upload_dirs: 0,
            tmp_files: 0,
        };
        let v = serde_json::to_value(&prune).unwrap();
        assert_eq!(v["cutoffMs"], 1);
        assert_eq!(v["authTokens"], 0);
        assert_eq!(v["orphanBlobs"], 0);

        let dir = AgentDirectoryResponse {
            path: "/srv".into(),
            parent: None,
            entries: vec![DirectoryEntryDto {
                name: "sub".into(),
                path: "/srv/sub".into(),
                is_dir: true,
                is_symlink: false,
                hidden: false,
                size: None,
            }],
            truncated: false,
            max_entries: 500,
        };
        let v = serde_json::to_value(&dir).unwrap();
        assert_eq!(v["entries"][0]["isDir"], true);
        assert_eq!(v["maxEntries"], 500);
    }

    #[test]
    fn bot_dtos_roundtrip_and_use_camel_case() {
        // A bot's ask, as its tool sends it.
        let ask: BotItemAskRequest = serde_json::from_value(json!({
            "question": "Which branch?",
            "options": [{"label": "main"}, {"label": "release"}],
            "recommended": 0,
            "fromSessionId": "sess-home"
        }))
        .unwrap();
        assert_eq!(ask.options.as_ref().unwrap()[1].label, "release");
        assert_eq!(ask.recommended, Some(0));
        assert_eq!(ask.from_session_id.as_deref(), Some("sess-home"));

        // On a patch, absent, null and a value are three different things.
        let absent: UpdateBotItemRequest = serde_json::from_value(json!({})).unwrap();
        assert!(absent.snoozed_until.is_none());
        let cleared: UpdateBotItemRequest =
            serde_json::from_value(json!({"snoozedUntil": null})).unwrap();
        assert_eq!(cleared.snoozed_until, Some(None));
        let set: UpdateBotItemRequest =
            serde_json::from_value(json!({"snoozedUntil": 123, "workerSessionId": "sess-w"}))
                .unwrap();
        assert_eq!(set.snoozed_until, Some(Some(123)));
        assert_eq!(set.worker_session_id, Some(Some("sess-w".into())));

        // What waits on the owner is told apart by `kind`.
        let request = NeedsYouEntryDto::Request {
            session_id: "sess-w".into(),
            request_id: "req-1".into(),
            tool: "Bash".into(),
            created_at: None,
        };
        let v = serde_json::to_value(&request).unwrap();
        assert_eq!(v["kind"], "request");
        assert_eq!(v["requestId"], "req-1");
        assert!(v["createdAt"].is_null());
        let question = NeedsYouEntryDto::Question {
            item_id: "item-1".into(),
            number: 3,
            title: "Pick a branch".into(),
            ask: BotItemAskDto {
                question: "Which branch?".into(),
                options: None,
                recommended: None,
            },
            worker_session_id: None,
            updated_at: 7,
        };
        let v = serde_json::to_value(&question).unwrap();
        assert_eq!(v["kind"], "question");
        assert_eq!(v["number"], 3);
        assert!(
            v["ask"].get("options").is_none(),
            "an absent option list stays absent"
        );

        // A summary is the bot's fields flat, with the page's additions.
        let summary = BotSummaryDto {
            bot: BotDto {
                id: "bot-1".into(),
                name: "Robin".into(),
                purpose: "Keeps the ledger.".into(),
                machine_id: "m-1".into(),
                home_dir: "/home/robin".into(),
                agent: "claude".into(),
                model: None,
                permission_mode: Some("bypassPermissions".into()),
                home_chat_session_id: Some("sess-home".into()),
                state: "active".into(),
                last_error: None,
                created_at: 1,
                updated_at: 2,
            },
            machine_online: true,
            home_chat_active: false,
            counts: BotCountsDto {
                needs_you: 1,
                working: 2,
                workers: 3,
            },
        };
        let v = serde_json::to_value(&summary).unwrap();
        assert!(v.get("bot").is_none(), "the bot's fields are not nested");
        assert_eq!(v["homeChatSessionId"], "sess-home");
        assert_eq!(v["permissionMode"], "bypassPermissions");
        assert_eq!(v["machineOnline"], true);
        assert_eq!(v["counts"]["needsYou"], 1);
        let back: BotSummaryDto = serde_json::from_value(v).unwrap();
        assert_eq!(back.bot.name, "Robin");
        assert_eq!(back.counts.workers, 3);
    }

    #[test]
    fn a_steer_request_carries_the_session_and_prompt_in_camel_case() {
        let params = SteerParams {
            session_id: "sess-1".into(),
            prompt: "stop and do this instead".into(),
        };
        let value = serde_json::to_value(&params).unwrap();
        assert_eq!(
            value,
            json!({"sessionId": "sess-1", "prompt": "stop and do this instead"})
        );
        assert_eq!(
            serde_json::from_value::<SteerParams>(value).unwrap(),
            params
        );
    }

    #[test]
    fn runner_capabilities_keep_unknown_fields_and_default_the_rest() {
        let parsed: RunnerCapabilities = serde_json::from_value(json!({
            "agents": ["claude"],
            "streaming": true,
            "localReads": true,
            "futureFlag": 7
        }))
        .unwrap();
        assert_eq!(parsed.agents, Some(vec!["claude".to_string()]));
        assert!(parsed.streaming && parsed.local_reads && !parsed.steer);
        assert_eq!(parsed.extra.get("futureFlag"), Some(&json!(7)));
        // An old runner that sent only what it knew stays valid.
        let old: RunnerCapabilities = serde_json::from_value(json!({"terminal": true})).unwrap();
        assert!(old.terminal && old.agents.is_none());
        // What a newer runner sent survives a roundtrip through an older hub.
        let value = serde_json::to_value(&parsed).unwrap();
        assert_eq!(value["futureFlag"], 7);
        assert_eq!(value["localReads"], true);
        let again: RunnerCapabilities = serde_json::from_value(value).unwrap();
        assert_eq!(again, parsed);
    }

    #[test]
    fn destructive_request_bodies_refuse_unknown_fields() {
        // A misspelled field must not silently become "the default": a
        // rewind with no toSeq, a truncate with no fromSeq or a delete with
        // no endpoint would otherwise lose data or do nothing.
        fn check<T: serde::de::DeserializeOwned>(name: &str, valid: Value) {
            serde_json::from_value::<T>(valid.clone())
                .unwrap_or_else(|err| panic!("{name}: valid body refused: {err}"));
            let mut extra = valid;
            extra["dryRun"] = json!(true);
            let err = match serde_json::from_value::<T>(extra) {
                Ok(_) => panic!("{name}: unknown field accepted"),
                Err(err) => err,
            };
            assert!(
                err.to_string().contains("dryRun") || err.to_string().contains("unknown field"),
                "{name}: unexpected error: {err}"
            );
        }
        check::<RewindSessionRequest>("rewind", json!({"toSeq": 0}));
        check::<TruncateMessagesRequest>("truncate", json!({"fromSeq": 0}));
        check::<ForkSessionRequest>("fork", json!({"uptoSeq": 0}));
        check::<DeletePushSubscriptionRequest>(
            "push delete",
            json!({"endpoint": "https://push.example.invalid/x"}),
        );

        // Required fields stay required: an empty body is not "all defaults".
        for (name, payload) in [("truncate", json!({})), ("push delete", json!({}))] {
            assert!(
                match name {
                    "truncate" =>
                        serde_json::from_value::<TruncateMessagesRequest>(payload).is_err(),
                    _ => serde_json::from_value::<DeletePushSubscriptionRequest>(payload).is_err(),
                },
                "{name}: an empty body must not parse"
            );
        }
    }
}
