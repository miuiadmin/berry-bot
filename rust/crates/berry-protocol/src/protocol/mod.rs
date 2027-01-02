//! New protocol v1: transport versions, RPC frames, method names and DTOs.

use std::borrow::Cow;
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
    /// hub -> runner request: replace the routes of this runtime's embedded
    /// model gateway with the channels bound to it (`GatewayConfigureParams`
    /// → `GatewayConfigureResponse`). Keys travel only in this frame, sealed
    /// at rest in the hub.
    pub const HUB_GATEWAY_CONFIGURE: &str = "hub.gateway.configure";
    /// hub -> runner request: make a model call to a gateway on the hub's
    /// behalf, from this machine — for a gateway the hub itself cannot reach
    /// (`RunnerRelayOpenParams` → `RunnerRelayHead`). The answer follows in
    /// `runner.relay_chunk` frames, up to `runner.relay_end`.
    pub const HUB_RELAY_OPEN: &str = "hub.relay_open";
    /// hub -> runner notification (Berry 2.1 `2.1-W2-02`): one chunk of an
    /// oversized (`> 6 MiB`) multimodal request body (`RunnerRelayReqChunkParams`),
    /// reassembled by `call_id` before `hub.relay_open` dispatches the upstream call.
    pub const HUB_RELAY_REQ_CHUNK: &str = "hub.relay_req_chunk";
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
    /// hub -> candidate runner request (`HubCutoverParams` →
    /// `HubCutoverResponse`): the candidate has been picked as the machine's
    /// new active runtime; switch `current` to its A/B slot, record the new
    /// active generation and start the health confirmation window.
    pub const HUB_CUTOVER: &str = "hub.cutover";
    /// hub -> retiring runner notification (`HubDrainParams`): no new session
    /// or prompt is routed to this generation any more; keep finishing the
    /// turns already in flight at your own pace, then exit cleanly.
    pub const HUB_DRAIN: &str = "hub.drain";
    /// hub -> retiring runner notification: a failed cutover returned this
    /// generation to active service; clear the local drain flag and keep
    /// accepting traffic (`P12` automatic rollback).
    pub const HUB_RESUME: &str = "hub.resume";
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

/// Normalize an incoming runtime WebSocket method name (`2.2-W0-12`).
///
/// The protocol still emits the legacy `runner.*` spellings so an upgraded
/// hub/runner can talk to a peer that predates the rename; canonical
/// `runtime.*` aliases from newer peers are accepted on input by mapping them
/// onto the internal `runner.*` method names.
pub fn normalize_runtime_method(method: &str) -> Cow<'_, str> {
    match method.strip_prefix("runtime.") {
        Some(rest) => Cow::Owned(format!("runner.{rest}")),
        None => Cow::Borrowed(method),
    }
}

/// The canonical `runtime.*` spelling for a legacy `runner.*` method, if any.
pub fn canonical_runtime_method(method: &str) -> Option<String> {
    method
        .strip_prefix("runner.")
        .map(|rest| format!("runtime.{rest}"))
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

/// A session's workspace choice on `POST /api/v1/sessions` (Berry 2.1
/// `RC-M7`): `simple` (the session's `cwd` itself) or a git worktree the
/// hub asks the machine's runner to create beside the repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[non_exhaustive]
pub enum SessionWorkspace {
    Simple,
    Worktree {
        /// Optional label for the worktree / branch name.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name_hint: Option<String>,
    },
}

/// A git worktree created for a session: its paths, branch, name and when it
/// was made (`createdAt`, epoch ms). Returned by `POST
/// /api/v1/machines/{id}/worktree` and `hub.local gitWorktreeCreate`, stored
/// on the session's metadata, and stated to the runner with every prompt
/// (`PromptSession.worktree`) for its `BERRY_WORKTREE_*` environment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub worktree_path: String,
    pub branch: String,
    pub base_path: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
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
    /// `worktree`: the hub asks the machine's runner to create a sibling Git
    /// worktree (`cwd` names the repository directory), then stores the
    /// worktree path as the session's `cwd` and the information under
    /// `metadata.worktree`. Absent / `simple`: `cwd` as given.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<SessionWorkspace>,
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
    /// Unified write fence (`2.1-W2-03` / `RC-M2`): the source session's
    /// epoch the caller observed; a mismatch is 409 `session_changed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_epoch: Option<i64>,
    /// The source session's `lastSeq` the caller observed; a mismatch is
    /// 409 `session_changed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_last_seq: Option<i64>,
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
    /// Unified write fence (`2.1-W2-03` / `RC-M2`): expected `(epoch, lastSeq)`;
    /// a mismatch is 409 `session_changed` with the current values in details.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_epoch: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_last_seq: Option<i64>,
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
    /// Unified write fence (`2.1-W2-03` / `RC-M2`): expected `(epoch, lastSeq)`;
    /// a mismatch is 409 `session_changed` with the current values in details.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_epoch: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_last_seq: Option<i64>,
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
    /// The session's git worktree (Berry 2.1 `RC-M7`), when it runs in one.
    /// The runner exports its five `BERRY_WORKTREE_*` variables into the
    /// agent's environment for the turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<WorktreeInfo>,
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
    /// `gitDiffNumstat`, `gitDiffFile`, `gitWorktreeCreate`,
    /// `gitWorktreeRemove`, `cursorChatStore`, `agentSessions`,
    /// `agentSessionTranscript`, `prepareBotHome`, `runner.restart`.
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
    /// `cursorChatStore`: whether the Cursor native data is on disk, and which
    /// store holds it (legacy `CursorChatStoreStatus`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor_store: Option<crate::cursor_store::CursorChatStoreStatus>,
    /// `gitWorktreeCreate`: the worktree made (Berry 2.1 `RC-M7`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<WorktreeInfo>,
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

mod commands;
mod wire;
pub use commands::*;
pub use wire::*;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ab_hello_and_control_dtos_roundtrip() {
        let hello: RunnerHello = serde_json::from_value(json!({
            "machineId": "m-1",
            "slot": "b",
            "generation": 2,
            "role": "candidate"
        }))
        .unwrap();
        assert_eq!(hello.slot.as_deref(), Some("b"));
        assert_eq!(hello.generation, Some(2));
        assert_eq!(hello.role.as_deref(), Some("candidate"));
        let legacy: RunnerHello = serde_json::from_value(json!({"machineId": "m-1"})).unwrap();
        assert!(legacy.slot.is_none());
        assert!(legacy.generation.is_none());
        assert!(legacy.role.is_none());

        let cutover = HubCutoverParams {
            slot: "b".to_string(),
            generation: 2,
        };
        let v = serde_json::to_value(&cutover).unwrap();
        assert_eq!(v["slot"], "b");
        assert_eq!(v["generation"], 2);
        let back: HubCutoverParams = serde_json::from_value(v).unwrap();
        assert_eq!(back, cutover);
        let response = HubCutoverResponse {
            ok: true,
            active_slot: "b".to_string(),
            active_generation: 2,
        };
        assert_eq!(
            serde_json::to_value(&response).unwrap()["activeGeneration"],
            2
        );
        let drain = HubDrainParams {
            reason: Some("runtime_upgraded".to_string()),
            successor_generation: Some(2),
        };
        assert_eq!(
            serde_json::to_value(&drain).unwrap()["successorGeneration"],
            2
        );
        assert_eq!(methods::HUB_CUTOVER, "hub.cutover");
        assert_eq!(methods::HUB_DRAIN, "hub.drain");
    }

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
            source_runtime: None,
            source_protocol: None,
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
            reason: Some("runtime_upgraded".into()),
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
            chunk_count: None,
            body_sha256: None,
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
        // A runner that keeps relay frames on their own WebSocket says so in
        // its capabilities; an older runner omits the field and reads false.
        let separate = crate::RunnerCapabilities {
            separate_relay_ws: true,
            ..Default::default()
        };
        let value = serde_json::to_value(&separate).unwrap();
        assert_eq!(value["separateRelayWs"], true);
        assert!(
            serde_json::from_value::<crate::RunnerCapabilities>(value)
                .unwrap()
                .separate_relay_ws
        );
        let old_caps: crate::RunnerCapabilities =
            serde_json::from_value(json!({"agents": ["claude"]})).unwrap();
        assert!(!old_caps.separate_relay_ws);
        assert!(
            serde_json::to_value(&old_caps)
                .unwrap()
                .get("separateRelayWs")
                .is_none(),
            "a runner that does not ask for a separate relay socket stays quiet"
        );
        // `otaPubkeys` (2.2-W2-02 dual-key rotation): a runner declares the
        // fingerprints it can verify; an old runner omits it and stays quiet.
        let fingerprints =
            vec!["4f88cac75aa94d5b65019643b6583831e5ca8007e981c7c5b1bb1bb2c0938ec4".to_string()];
        let dual = crate::RunnerCapabilities {
            ota_pubkeys: Some(fingerprints.clone()),
            ..Default::default()
        };
        let value = serde_json::to_value(&dual).unwrap();
        assert_eq!(value["otaPubkeys"], json!(fingerprints));
        assert_eq!(
            serde_json::from_value::<crate::RunnerCapabilities>(value)
                .unwrap()
                .ota_pubkeys,
            Some(fingerprints)
        );
        assert!(old_caps.ota_pubkeys.is_none());
        assert!(
            serde_json::to_value(&old_caps)
                .unwrap()
                .get("otaPubkeys")
                .is_none(),
            "a runner without declared OTA keys omits otaPubkeys"
        );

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
            expected_epoch: Some(1),
            expected_last_seq: Some(9),
        };
        let v = serde_json::to_value(&req).unwrap();
        assert_eq!(v["uptoSeq"], 3);
        assert_eq!(v["tag"], "branch");
        assert_eq!(v["newId"], "fork-1");
        assert_eq!(v["beforeMessageId"], "local-1");
        assert_eq!(v["expectedEpoch"], 1);
        assert_eq!(v["expectedLastSeq"], 9);
        let round: ForkSessionRequest = serde_json::from_value(v).unwrap();
        assert_eq!(round.before_message_id.as_deref(), Some("local-1"));
        assert_eq!(round.upto_seq, Some(3));
        assert_eq!(round.tag.as_deref(), Some("branch"));
        assert_eq!(round.new_id.as_deref(), Some("fork-1"));
        assert_eq!(round.expected_epoch, Some(1));
        assert_eq!(round.expected_last_seq, Some(9));

        // Every fork field is optional on the wire (`{}` = full fork).
        let empty: ForkSessionRequest = serde_json::from_value(serde_json::json!({})).unwrap();
        assert!(empty.upto_seq.is_none());
        assert!(empty.tag.is_none());
        assert!(empty.new_id.is_none());

        let rewind = RewindSessionRequest {
            to_seq: Some(2),
            before_message_id: None,
            expected_epoch: None,
            expected_last_seq: None,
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
                worktree: None,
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
            purpose: None,
            source_machine_id: None,
            title: None,
            expires_at: None,
            pinned: false,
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
            purpose: None,
            title: None,
            ttl_seconds: None,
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
            client_capabilities: None,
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

#[cfg(test)]
mod runtime_method_alias_tests {
    use super::*;

    #[test]
    fn canonical_runtime_methods_map_onto_legacy_internal_names() {
        assert_eq!(normalize_runtime_method("runtime.hello"), "runner.hello");
        assert_eq!(
            normalize_runtime_method("runtime.terminal_output"),
            "runner.terminal_output"
        );
        assert_eq!(
            normalize_runtime_method("hub.command.prompt"),
            "hub.command.prompt"
        );
        assert_eq!(
            canonical_runtime_method("runner.hello").as_deref(),
            Some("runtime.hello")
        );
        assert_eq!(canonical_runtime_method("hub.ping"), None);
    }
}
