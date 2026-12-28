//! Shared record types used by the unified event payloads, the REST DTOs and
//! the client core view models. Everything here is plain data.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Monotonic position inside a session's event log: (epoch, seq).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EventCursor {
    pub epoch: i64,
    pub seq: i64,
}

impl EventCursor {
    pub fn new(epoch: i64, seq: i64) -> Self {
        Self { epoch, seq }
    }

    /// Parse the wire form `epoch:seq`.
    pub fn parse(s: &str) -> Option<Self> {
        let (epoch, seq) = s.split_once(':')?;
        Some(Self {
            epoch: epoch.parse().ok()?,
            seq: seq.parse().ok()?,
        })
    }

    /// Serialize to the wire form `epoch:seq`.
    pub fn to_wire(&self) -> String {
        format!("{}:{}", self.epoch, self.seq)
    }
}

impl std::fmt::Display for EventCursor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{}", self.epoch, self.seq)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum StreamKind {
    Text,
    Reasoning,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StreamRef {
    pub stream_id: String,
    pub kind: StreamKind,
}

impl StreamRef {
    pub fn text(stream_id: impl Into<String>) -> Self {
        Self {
            stream_id: stream_id.into(),
            kind: StreamKind::Text,
        }
    }
    pub fn reasoning(stream_id: impl Into<String>) -> Self {
        Self {
            stream_id: stream_id.into(),
            kind: StreamKind::Reasoning,
        }
    }
}

// ---------------------------------------------------------------------------
// Tool calls
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ToolKind {
    Read,
    Edit,
    Write,
    Delete,
    Move,
    Search,
    Execute,
    Fetch,
    Think,
    SwitchMode,
    Subagent,
    #[default]
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    #[default]
    Pending,
    InProgress,
    AwaitingApproval,
    Completed,
    Failed,
    Cancelled,
    Interrupted,
    Unverifiable,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    #[serde(default)]
    pub operation: Option<String>,
    #[serde(default)]
    pub old_text: Option<String>,
    #[serde(default)]
    pub new_text: Option<String>,
    #[serde(default)]
    pub diff: Option<String>,
}

/// The single canonical tool-call record. All `tool.*` events carry one of
/// these; consumers merge by `callId` (latest record wins for a given event).
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallRecord {
    pub call_id: String,
    #[serde(default)]
    pub native_call_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub native_name: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub kind: ToolKind,
    #[serde(default)]
    pub status: ToolStatus,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub input: Option<Value>,
    #[serde(default)]
    pub output: Option<Value>,
    #[serde(default)]
    pub changes: Option<Vec<FileChange>>,
    #[serde(default)]
    pub progress: Option<Value>,
    #[serde(default)]
    pub exit_code: Option<i64>,
    #[serde(default)]
    pub error: Option<String>,
}

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PlanEntry {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub priority: Option<String>,
    #[serde(default)]
    pub active_form: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PlanRecord {
    pub plan_id: String,
    /// `proposed_plan` | `todo_list`
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub entries: Option<Vec<PlanEntry>>,
    #[serde(default)]
    pub markdown: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
}

// ---------------------------------------------------------------------------
// Goals
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum GoalStatus {
    #[default]
    Active,
    Paused,
    Blocked,
    UsageLimited,
    BudgetLimited,
    Complete,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GoalRecord {
    pub goal_id: String,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub objective: String,
    #[serde(default)]
    pub status: GoalStatus,
    /// `provider_native` | `synthesized` | `tool_result`
    #[serde(default)]
    pub origin: Option<String>,
    /// `strong` | `weak` | `none`
    #[serde(default)]
    pub confidence: Option<String>,
    #[serde(default)]
    pub token_budget: Option<i64>,
    /// Real usage only. Never `tokens_at_start`.
    #[serde(default)]
    pub tokens_used: Option<i64>,
    #[serde(default)]
    pub time_used_seconds: Option<i64>,
    #[serde(default)]
    pub iterations: Option<i64>,
    #[serde(default)]
    pub last_reason: Option<String>,
    #[serde(default)]
    pub checks: Option<i64>,
    #[serde(default)]
    pub last_check: Option<Value>,
    #[serde(default)]
    pub created_at: Option<i64>,
    #[serde(default)]
    pub updated_at: Option<i64>,
}

// ---------------------------------------------------------------------------
// Workflows and subagents
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowPhase {
    pub index: u32,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowAgent {
    pub index: u32,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub phase_index: Option<u32>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub tokens: Option<i64>,
    #[serde(default)]
    pub tool_calls: Option<i64>,
    #[serde(default)]
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub attempt: Option<u32>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub result: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRecord {
    pub workflow_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    /// `running` | `waiting` | `paused` | `completed` | `failed` | `cancelled` | `backgrounded` | `unknown`
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub background: Option<bool>,
    #[serde(default)]
    pub job_id: Option<String>,
    #[serde(default)]
    pub phases: Vec<WorkflowPhase>,
    #[serde(default)]
    pub agents: Vec<WorkflowAgent>,
    #[serde(default)]
    pub return_value: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    /// Script body never rides in events; only its path/flag.
    #[serde(default)]
    pub script_path: Option<String>,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub updated_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SubagentRecord {
    pub agent_id: String,
    #[serde(default)]
    pub parent_agent_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub driver: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub agent_type: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub workflow_id: Option<String>,
    #[serde(default)]
    pub result: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub tokens: Option<i64>,
}

// ---------------------------------------------------------------------------
// Background tasks
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTaskRecord {
    pub task_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    /// `command` | `monitor` | `background_task` | `subagent` | `workflow` | `heartbeat` | `unknown`
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
    /// `running` | `monitoring` | `waiting` | `blocked` | `completed` | `failed` | `cancelled` | `lost` | `unknown`
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub awaited: Option<bool>,
    #[serde(default)]
    pub needs_user_action: Option<bool>,
    #[serde(default)]
    pub parent_task_id: Option<String>,
    #[serde(default)]
    pub native_item_id: Option<String>,
    #[serde(default)]
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub exit_code: Option<i64>,
    #[serde(default)]
    pub output_path: Option<String>,
    #[serde(default)]
    pub stoppable: Option<bool>,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub settled_at: Option<i64>,
    #[serde(default)]
    pub provenance: Option<String>,
    #[serde(default)]
    pub confidence: Option<String>,
}

// ---------------------------------------------------------------------------
// Permissions and questions
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub option_id: String,
    #[serde(default)]
    pub name: String,
    /// `allow_once` | `allow_always` | `reject_once` | `reject_always`
    #[serde(default)]
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequestRecord {
    pub request_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    /// Lifetime tool-call id so the approval merges with the real tool card.
    #[serde(default)]
    pub tool_call_id: Option<String>,
    /// `approval` | `question` | `plan` | `mode` | `elicitation`
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub input: Option<Value>,
    #[serde(default)]
    pub options: Vec<PermissionOption>,
    #[serde(default)]
    pub outlives_turn: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct QuestionRecord {
    pub request_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub fields: Option<Value>,
}

// ---------------------------------------------------------------------------
// Usage / errors
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageRecord {
    #[serde(default)]
    pub input_tokens: i64,
    #[serde(default)]
    pub output_tokens: i64,
    #[serde(default)]
    pub total_tokens: Option<i64>,
    #[serde(default)]
    pub thought_tokens: Option<i64>,
    #[serde(default)]
    pub cache_read_tokens: Option<i64>,
    #[serde(default)]
    pub cache_creation_tokens: Option<i64>,
    #[serde(default)]
    pub context_tokens: Option<i64>,
    #[serde(default)]
    pub context_window: Option<i64>,
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ErrorRecord {
    #[serde(default)]
    pub id: String,
    /// `usage_limit` | `rate_limit` | `provider_error` | `transport_error` | ...
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub retryable: Option<bool>,
    #[serde(default)]
    pub attempt: Option<u32>,
    #[serde(default)]
    pub max_attempts: Option<u32>,
    #[serde(default)]
    pub source: Option<String>,
}

// ---------------------------------------------------------------------------
// Batch envelope for REST / WS replay
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EventBatchKind {
    Events,
    SnapshotRequired,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EventBatchResponse {
    pub kind: EventBatchKind,
    pub events: Vec<crate::event::BerryEvent>,
    #[serde(default)]
    pub next_cursor: Option<EventCursor>,
    #[serde(default)]
    pub has_more: bool,
    #[serde(default)]
    pub reason: Option<String>,
}

/// A stored session summary (REST).
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionDto {
    pub id: String,
    #[serde(default)]
    pub namespace: String,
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
    pub status: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    /// `true` after a manual rename (`PATCH` with a non-empty `title`): the
    /// automatic title suggestion never overwrites a locked title. Clearing
    /// the title (empty string) releases the lock (B-07).
    #[serde(default)]
    pub title_locked: bool,
    /// Pinned sessions sort first in `GET /api/v1/sessions` (B-10).
    #[serde(default)]
    pub pinned: bool,
    /// Epoch ms when the session was last pinned (`null` when unpinned).
    #[serde(default)]
    pub pinned_at: Option<i64>,
    /// Per-caller unread count (`max(0, lastSeq - lastReadSeq)`), populated on
    /// session list / detail reads (B-09). `null` when not computed.
    #[serde(default)]
    pub unread_count: Option<i64>,
    /// Per-caller read watermark (`0` when the caller has no read record).
    #[serde(default)]
    pub last_read_seq: Option<i64>,
    /// Per-caller "mark unread" flag; cleared by marking read.
    #[serde(default)]
    pub manual_unread: Option<bool>,
    /// Monotonic version of the caller's read state; clients send it back as
    /// `expectedVersion` on legacy read-state writes.
    #[serde(default)]
    pub read_state_version: Option<i64>,
    /// Session-level permission mode (DB-03). Canonical values mirror the legacy
    /// `shared/src/modes.ts` vocabulary (`default`, `acceptEdits`, `auto`,
    /// `bypassPermissions`, `plan`, `ask`, `debug`, `autoReview`, `read-only`,
    /// `safe-yolo`, `yolo`, `request-review`, `always-proceed`).
    #[serde(default)]
    pub permission_mode: Option<String>,
    /// Session-level interaction mode (same canonical vocabulary; e.g.
    /// `default`, `plan`, `ask`).
    #[serde(default)]
    pub interaction_mode: Option<String>,
    #[serde(default)]
    pub epoch: i64,
    #[serde(default)]
    pub last_seq: i64,
    /// Seq of the latest event that changed the visible transcript (message
    /// rows, plan/goal/error notices, permission/question cards), in the same
    /// seq space as `last_seq` and the read watermark. Drives the old Web's
    /// unread mark: streaming-only events (thinking/tool/usage) leave it.
    #[serde(default)]
    pub transcript_seq: i64,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub last_event_at: Option<i64>,
    /// The old hub's `lastUserMessageAt`: when the user last sent a message in
    /// this session — the list's ordering clock. Agent output, liveness and
    /// read state never move it; absent before any user input.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_user_message_at: Option<i64>,
    #[serde(default)]
    pub metadata: Option<Value>,
    /// Whether the hub can route a prompt to this session right now, and when
    /// not, why. Filled on session list and detail reads; absent elsewhere.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub availability: Option<SessionAvailability>,
    /// The session's active tasks (its loop and queue prompts) and when the
    /// earliest is next due. Filled on session list and detail reads (C-06).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_task_count: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_task_run_at: Option<i64>,
    /// Whether a turn is running (or a dispatched prompt is waiting for the
    /// runner to take it). Set on session list/detail reads so the list can
    /// show the working spinner without opening the session.
    #[serde(default)]
    pub thinking: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_turn_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_turn_started_at: Option<i64>,
}

/// A session's task, as the old hub's clients knew it (C-06, H-14): a prompt
/// the session sends itself, repeating every `intervalMs`, or a queue of
/// prompts sent one after another.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionTaskDto {
    pub id: String,
    pub session_id: String,
    /// `repeat` or `queue`.
    pub kind: String,
    /// `active` or `paused`.
    pub state: String,
    /// The prompts, in the order a `queue` task sends them; a `repeat` task
    /// has one.
    pub items: Vec<String>,
    pub interval_ms: Option<i64>,
    /// A `repeat` task stops after this many sends; `None` for no limit.
    pub max_runs: Option<i64>,
    pub run_count: i64,
    pub next_run_at: Option<i64>,
    pub start_at: Option<i64>,
    /// The prompt the task sent that the session has not settled yet.
    pub pending_local_id: Option<String>,
    pub pending_since: Option<i64>,
    pub last_run_at: Option<i64>,
    pub last_consumed_at: Option<i64>,
    /// The last thing that went wrong, as a code a client can word
    /// (`machine_offline`, `prompt_not_taken`, `session_archived`, …);
    /// `None` after a run that went well.
    pub last_error: Option<String>,
    /// Why an active task is not running, when only a person can clear it
    /// (`prompt_not_taken`, `cancel_unconfirmed`, `delivery_unresolved`).
    pub waiting_reason: Option<String>,
    pub deadline_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    /// The session's title, for a list of tasks across sessions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_title: Option<String>,
}

/// One run of a task: a prompt's dispatch and how it ended.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionTaskRunDto {
    pub id: String,
    pub task_id: String,
    pub task_kind: String,
    /// 1-based when a prompt was sent for this run; `None` when nothing was.
    pub run_number: Option<i64>,
    pub local_id: Option<String>,
    /// `sent`, `taken`, `cancelled`, `skipped` or `failed`.
    pub outcome: String,
    pub scheduled_for: Option<i64>,
    pub recorded_at: i64,
    pub taken_at: Option<i64>,
    /// For `skipped` and `failed`: the reason (`previous_prompt_waiting`, an
    /// error code).
    pub detail: Option<String>,
    pub preview: Option<String>,
}

/// `POST /api/v1/sessions/{id}/tasks`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionTaskBody {
    /// `repeat` or `queue`.
    #[serde(default = "default_task_kind")]
    pub kind: String,
    /// The `repeat` task's prompt.
    #[serde(default)]
    pub text: Option<String>,
    /// The `queue` task's prompts, in send order.
    #[serde(default)]
    pub items: Option<Vec<String>>,
    pub interval_ms: i64,
    /// When the task is first meant to run (default now).
    #[serde(default)]
    pub start_at: Option<i64>,
    /// A `repeat` task's run limit.
    #[serde(default)]
    pub max_runs: Option<i64>,
}

fn default_task_kind() -> String {
    "repeat".to_string()
}

/// `PATCH /api/v1/sessions/{id}/tasks/{taskId}`: any of these.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSessionTaskBody {
    /// `active` or `paused`.
    #[serde(default)]
    pub state: Option<String>,
    /// The old web's way of saying it: `true` pauses, `false` resumes.
    #[serde(default)]
    pub paused: Option<bool>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub items: Option<Vec<String>>,
    #[serde(default)]
    pub interval_ms: Option<i64>,
    /// `Some(None)` (`"maxRuns": null`) lifts the limit.
    #[serde(default, deserialize_with = "deserialize_present")]
    pub max_runs: Option<Option<i64>>,
}

/// Deserialize `null` as `Some(None)` and absence as `None`.
fn deserialize_present<'de, D>(deserializer: D) -> Result<Option<Option<i64>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<i64>::deserialize(deserializer)?;
    Ok(Some(value))
}

/// `DELETE /api/v1/sessions/{id}/tasks/{taskId}`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionTaskDeleteResponse {
    pub ok: bool,
    /// What became of the task's unsettled prompt: `none`, `cancelled`
    /// (taken back before the agent ran it), `taken` (the agent got there
    /// first), `unconfirmed`.
    pub prompt: String,
}

/// What stands between a session and its next prompt.
///
/// A prompt reaches a session through the runner of the machine it belongs to,
/// so a session is `ready` when that runner is connected and can run the
/// session's agent. Everything else is `unavailable`, with the first reason
/// that applies:
///
/// - `session_archived` — the session is archived;
/// - `no_machine` — the session belongs to no machine;
/// - `machine_offline` — no runner is connected for its machine;
/// - `agent_unsupported` — the runner is connected but does not offer the
///   session's agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionAvailability {
    /// `ready` or `unavailable`.
    pub state: String,
    /// Why the session is unavailable; `None` when it is ready.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl SessionAvailability {
    pub const READY: &'static str = "ready";
    pub const UNAVAILABLE: &'static str = "unavailable";

    pub fn ready() -> Self {
        Self {
            state: Self::READY.to_string(),
            reason: None,
        }
    }

    pub fn unavailable(reason: &str) -> Self {
        Self {
            state: Self::UNAVAILABLE.to_string(),
            reason: Some(reason.to_string()),
        }
    }

    pub fn is_ready(&self) -> bool {
        self.state == Self::READY
    }
}
