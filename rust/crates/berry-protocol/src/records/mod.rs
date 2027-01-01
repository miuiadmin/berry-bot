//! Shared record types used by the unified event payloads, the REST DTOs and
//! the client core view models. Everything here is plain data.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use crate::model_records::*;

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
#[non_exhaustive]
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
#[non_exhaustive]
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
    Question,
    Mcp,
    #[default]
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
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
    /// Catch-all for unknown wire values (A1 / G8); never produced on the wire.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

impl ToolStatus {
    /// Single authoritative terminal-state predicate across store, hub,
    /// timeline, and clients (Constitution G2 / tools_timeline-6).
    pub const fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Completed
                | Self::Failed
                | Self::Cancelled
                | Self::Interrupted
                | Self::Unverifiable
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, JsonSchema)]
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
    /// Destination path when the change is a move/rename.
    #[serde(default)]
    pub move_path: Option<String>,
    /// Structured native change kind (`add` / `delete` / `update`, ...).
    #[serde(default)]
    pub kind: Option<String>,
    /// Native apply status (`completed` / `failed` / `declined`, ...).
    #[serde(default)]
    pub apply_status: Option<String>,
}

/// A file/line position touched by a tool call (ACP `locations`, Claude
/// `file_path`+offset, Codex `commandActions` paths, ...).
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToolLocation {
    pub path: String,
    #[serde(default)]
    pub line: Option<i64>,
    #[serde(default)]
    pub column: Option<i64>,
}

/// The single canonical tool-call record. All `tool.*` events carry one of
/// these; consumers merge by `callId` (latest record wins for a given event).
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, JsonSchema)]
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
    /// Raw native status when it carries meaning beyond the canonical
    /// `status` (Codex `declined`, ACP `interrupted`, ...).
    #[serde(default)]
    pub status_detail: Option<String>,
    /// Files/lines the call touched, when the agent reports them.
    #[serde(default)]
    pub locations: Option<Vec<ToolLocation>>,
    /// Native parent item id (a subagent/nested item, a plan item, ...).
    #[serde(default)]
    pub parent_item_id: Option<String>,
    /// Subagent id this tool call belongs to (`source.agentId` mirror).
    #[serde(default)]
    pub agent_id: Option<String>,
    /// Position inside a batch of parallel tool calls, when the native
    /// protocol carries one.
    #[serde(default)]
    pub ordinal: Option<u32>,
    /// OS process id for executed commands (Codex `commandExecution`).
    #[serde(default)]
    pub process_id: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub completed_at: Option<i64>,
    /// Structured command actions (Codex `CommandAction[]`).
    #[serde(default)]
    pub command_actions: Option<Value>,
    /// Native command source (`agent` / `userShell` / `compact` / ...).
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub plugin_id: Option<String>,
    #[serde(default)]
    pub script_path: Option<String>,
    /// MCP server / tool name when the call is an MCP tool.
    #[serde(default)]
    pub server: Option<String>,
    #[serde(default)]
    pub environment_id: Option<String>,
    /// Dynamic-tool namespace (Codex `dynamicToolCall`, `functionCallOutput`).
    #[serde(default)]
    pub namespace: Option<String>,
    #[serde(default)]
    pub read_only_hint: Option<bool>,
    /// Offset (characters) of streamed tool output already accumulated in
    /// `output`; lets clients append `tool.output` deltas uniformly.
    #[serde(default)]
    pub output_offset: Option<u64>,
    /// Structured result alongside the textual `output` (Claude
    /// `toolUseResult`, Codex MCP `structuredContent`, ACP `rawOutput`).
    #[serde(default)]
    pub structured_output: Option<Value>,
    /// Native tool metadata (DSH `tool/result.meta`, ACP `_meta`, ...).
    #[serde(default)]
    pub meta: Option<Value>,
}

impl ToolCallRecord {
    /// Fold a later reading of the same call into this one (MF-07).
    ///
    /// One rule for every field, shared by the store projection, the client
    /// state machine and the hub transcript: an optional field the later
    /// record carries replaces the one held; a field it leaves out (`None`)
    /// keeps what was known. `status` only moves forward — a lagging
    /// `in_progress` never reopens a settled call — and `kind` is only
    /// replaced when the later record names one.
    pub fn merge_from(&mut self, incoming: &ToolCallRecord) {
        if !incoming.call_id.is_empty() {
            self.call_id = incoming.call_id.clone();
        }
        macro_rules! take {
            ($($field:ident),+ $(,)?) => {
                $(if incoming.$field.is_some() { self.$field = incoming.$field.clone(); })+
            };
        }
        take!(
            native_call_id,
            native_name,
            name,
            title,
            scope,
            input,
            output,
            changes,
            progress,
            exit_code,
            error,
            status_detail,
            locations,
            parent_item_id,
            agent_id,
            ordinal,
            process_id,
            duration_ms,
            started_at,
            completed_at,
            command_actions,
            source,
            plugin_id,
            script_path,
            server,
            environment_id,
            namespace,
            read_only_hint,
            output_offset,
            structured_output,
            meta,
        );
        if incoming.kind != ToolKind::Other {
            self.kind = incoming.kind;
        }
        // State-machine transition guard (W5-1): a lagging `InProgress` must
        // never clobber `AwaitingApproval`, and once terminal a non-terminal
        // update is ignored.
        let allow_status = if self.status.is_terminal() {
            incoming.status.is_terminal()
                && status_rank(&incoming.status) >= status_rank(&self.status)
        } else if self.status == ToolStatus::AwaitingApproval
            && incoming.status == ToolStatus::InProgress
        {
            false
        } else {
            status_rank(&incoming.status) >= status_rank(&self.status)
                && incoming.status != ToolStatus::Pending
                && incoming.status != ToolStatus::Unknown
        };
        if allow_status {
            self.status = incoming.status;
        }
    }
}

/// How far along a tool call status is: a later reading at the same or a
/// higher rank replaces the held one.
fn status_rank(status: &ToolStatus) -> u8 {
    match status {
        ToolStatus::Pending => 0,
        ToolStatus::InProgress | ToolStatus::AwaitingApproval => 1,
        ToolStatus::Completed
        | ToolStatus::Failed
        | ToolStatus::Cancelled
        | ToolStatus::Interrupted
        | ToolStatus::Unverifiable => 2,
        // An unknown future status never replaces what is already known.
        ToolStatus::Unknown => 0,
    }
}

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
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
    /// Human-readable explanation attached to the plan (Codex
    /// `turn/plan/updated.explanation`).
    #[serde(default)]
    pub explanation: Option<String>,
    #[serde(default)]
    pub native_item_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub updated_at: Option<i64>,
}

// ---------------------------------------------------------------------------
// Goals
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum GoalStatus {
    #[default]
    Active,
    Paused,
    Blocked,
    UsageLimited,
    BudgetLimited,
    Complete,
    /// Catch-all for unknown wire values (A1 / G8); never produced on the wire.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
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
    /// Opaque native reference (`driver` + native id), when the goal came
    /// from a provider-native state machine.
    #[serde(default)]
    pub native_ref: Option<Value>,
    #[serde(default)]
    pub rounds_started: Option<i64>,
    #[serde(default)]
    pub max_rounds: Option<i64>,
    #[serde(default)]
    pub revision: Option<i64>,
    #[serde(default)]
    pub blocked_code: Option<String>,
}

impl GoalRecord {
    /// Fold a later goal reading into this one (MF-07): a provider's partial
    /// goal update no longer wipes the budget/checks a hub or an earlier
    /// reading set — fields the later record leaves out keep their value.
    pub fn merge_from(&mut self, incoming: &GoalRecord) {
        if !incoming.goal_id.is_empty() {
            self.goal_id = incoming.goal_id.clone();
        }
        if !incoming.objective.is_empty() {
            self.objective = incoming.objective.clone();
        }
        // Every reading names the goal's status (there is no absent value in
        // the wire shape): an explicit `active` is the resume of a paused
        // goal, not a default to drop.
        self.status = incoming.status;
        macro_rules! take {
            ($($field:ident),+ $(,)?) => {
                $(if incoming.$field.is_some() { self.$field = incoming.$field.clone(); })+
            };
        }
        take!(
            thread_id,
            turn_id,
            origin,
            confidence,
            token_budget,
            tokens_used,
            time_used_seconds,
            iterations,
            last_reason,
            checks,
            last_check,
            created_at,
            updated_at,
            native_ref,
            rounds_started,
            max_rounds,
            revision,
            blocked_code,
        );
    }
}

impl BackgroundTaskRecord {
    /// Fold a later reading of the task into this one (MF-07).
    pub fn merge_from(&mut self, incoming: &BackgroundTaskRecord) {
        if !incoming.task_id.is_empty() {
            self.task_id = incoming.task_id.clone();
        }
        if !incoming.kind.is_empty() {
            self.kind = incoming.kind.clone();
        }
        if !incoming.status.is_empty() {
            self.status = incoming.status.clone();
        }
        macro_rules! take {
            ($($field:ident),+ $(,)?) => {
                $(if incoming.$field.is_some() { self.$field = incoming.$field.clone(); })+
            };
        }
        take!(
            session_id,
            turn_id,
            label,
            description,
            command,
            cwd,
            awaited,
            needs_user_action,
            parent_task_id,
            native_item_id,
            tool_call_id,
            exit_code,
            output_path,
            stoppable,
            started_at,
            settled_at,
            provenance,
            confidence,
            run_id,
            tokens,
            last_output_at,
            native_kind,
            progress,
            result,
            cause,
        );
    }
}

// ---------------------------------------------------------------------------
// Workflows and subagents
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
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
    #[serde(default)]
    pub completed_at: Option<i64>,
    /// Where the record came from (`provider_native` / `tool_result` /
    /// `hub_projection`).
    #[serde(default)]
    pub provenance: Option<String>,
    /// `strong` | `weak` | `none`.
    #[serde(default)]
    pub confidence: Option<String>,
    #[serde(default)]
    pub script_truncated: Option<bool>,
}

impl WorkflowRecord {
    /// Fold a later reading of the workflow into this one (MF-07): optional
    /// fields the later record carries replace, those it leaves out keep
    /// their value; empty phase/agent lists never erase the ones held.
    pub fn merge_from(&mut self, incoming: &WorkflowRecord) {
        if !incoming.workflow_id.is_empty() {
            self.workflow_id = incoming.workflow_id.clone();
        }
        if !incoming.status.is_empty() {
            self.status = incoming.status.clone();
        }
        if !incoming.phases.is_empty() {
            self.phases = incoming.phases.clone();
        }
        if !incoming.agents.is_empty() {
            self.agents = incoming.agents.clone();
        }
        macro_rules! take {
            ($($field:ident),+ $(,)?) => {
                $(if incoming.$field.is_some() { self.$field = incoming.$field.clone(); })+
            };
        }
        take!(
            session_id,
            turn_id,
            name,
            description,
            background,
            job_id,
            return_value,
            error,
            script_path,
            started_at,
            updated_at,
            completed_at,
            provenance,
            confidence,
            script_truncated,
        );
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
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
    #[serde(default)]
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub child_thread_id: Option<String>,
    #[serde(default)]
    pub native_task_ref: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub agent_path: Option<String>,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub completed_at: Option<i64>,
    #[serde(default)]
    pub provenance: Option<String>,
    #[serde(default)]
    pub confidence: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub stop_reason: Option<String>,
    #[serde(default)]
    pub structured: Option<Value>,
    #[serde(default)]
    pub elapsed_ms: Option<i64>,
    #[serde(default)]
    pub progress: Option<String>,
    /// The child's answer text so far, while it is running (cumulative, as
    /// the agent's own live stream is). Cleared once the subagent is terminal
    /// and its text is kept as `result`.
    #[serde(default)]
    pub live_text: Option<String>,
    /// The child's reasoning so far, while it is running (cumulative).
    #[serde(default)]
    pub live_reasoning: Option<String>,
}

impl SubagentRecord {
    /// Fold a later event's record into the one already held.
    ///
    /// One rule for every field, shared by the hub's persisted projection and
    /// the client's state machine: an optional field the later record speaks
    /// of replaces the one held; a field it leaves out (`None`) keeps what was
    /// known. `status` follows the event family's implied value when the
    /// record names none. A terminal record no longer carries live text — its
    /// text is `result`.
    pub fn merge_from(&mut self, incoming: &SubagentRecord, implied_status: &str) {
        if !incoming.agent_id.is_empty() {
            self.agent_id = incoming.agent_id.clone();
        }
        macro_rules! take {
            ($($field:ident),+ $(,)?) => {
                $(if incoming.$field.is_some() { self.$field = incoming.$field.clone(); })+
            };
        }
        take!(
            parent_agent_id,
            session_id,
            turn_id,
            origin,
            driver,
            title,
            prompt,
            agent_type,
            model,
            workflow_id,
            result,
            error,
            tokens,
            tool_call_id,
            child_thread_id,
            native_task_ref,
            reasoning_effort,
            agent_path,
            started_at,
            completed_at,
            provenance,
            confidence,
            name,
            mode,
            stop_reason,
            structured,
            elapsed_ms,
            progress,
            live_text,
            live_reasoning,
        );
        if !incoming.status.is_empty() {
            self.status = incoming.status.clone();
        } else if !implied_status.is_empty() {
            self.status = implied_status.to_string();
        } else if self.status.is_empty() {
            self.status = "unknown".to_string();
        }
        if matches!(self.status.as_str(), "completed" | "failed" | "cancelled") {
            self.live_text = None;
            self.live_reasoning = None;
        }
    }
}

// ---------------------------------------------------------------------------
// Background tasks
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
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
    #[serde(default)]
    pub cwd: Option<String>,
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
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub tokens: Option<i64>,
    #[serde(default)]
    pub last_output_at: Option<i64>,
    #[serde(default)]
    pub native_kind: Option<String>,
    #[serde(default)]
    pub progress: Option<Value>,
    #[serde(default)]
    pub result: Option<String>,
    #[serde(default)]
    pub cause: Option<String>,
}

// ---------------------------------------------------------------------------
// Permissions and questions
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub option_id: String,
    #[serde(default)]
    pub name: String,
    /// `allow_once` | `allow_always` | `reject_once` | `reject_always`
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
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
    /// Native approval id (Codex `approvalId`, ACP request id alias).
    #[serde(default)]
    pub approval_id: Option<String>,
    #[serde(default)]
    pub environment_id: Option<String>,
    #[serde(default)]
    pub command_actions: Option<Value>,
    #[serde(default)]
    pub network_approval_context: Option<Value>,
    #[serde(default)]
    pub proposed_policy_amendments: Option<Value>,
    /// Requested permission overlay + grant scope (Codex
    /// `item/permissions/requestApproval`).
    #[serde(default)]
    pub permissions: Option<Value>,
    #[serde(default)]
    pub grant_scope: Option<String>,
    /// Opaque native request reference for diagnostics.
    #[serde(default)]
    pub native_request_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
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
    /// Display title (`AskUserQuestion` header, MCP elicitation message, ...).
    #[serde(default)]
    pub title: Option<String>,
    /// Native question mode (`form` / `url` / `ask_question`, ...).
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub server_name: Option<String>,
    #[serde(default)]
    pub elicitation_id: Option<String>,
    #[serde(default)]
    pub is_blocking: Option<bool>,
}

mod usage_and_session;
pub use usage_and_session::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_goal_reading_resumes_a_paused_goal_and_keeps_unstated_fields() {
        let mut held = GoalRecord {
            goal_id: "g-1".into(),
            objective: "ship".into(),
            status: GoalStatus::Paused,
            token_budget: Some(5000),
            checks: Some(3),
            ..Default::default()
        };
        held.merge_from(&GoalRecord {
            goal_id: "g-1".into(),
            objective: "ship".into(),
            status: GoalStatus::Active,
            iterations: Some(2),
            ..Default::default()
        });
        assert_eq!(
            held.status,
            GoalStatus::Active,
            "resume is an explicit active"
        );
        assert_eq!(held.token_budget, Some(5000));
        assert_eq!(held.checks, Some(3));
        assert_eq!(held.iterations, Some(2));
    }

    #[test]
    fn a_subagent_record_merges_every_field_and_clears_live_at_terminal() {
        let mut held = SubagentRecord {
            agent_id: "ch-1".into(),
            driver: Some("dsh".into()),
            mode: Some("continuable".into()),
            started_at: Some(100),
            status: "running".into(),
            live_text: Some("Hel".into()),
            live_reasoning: Some("Th".into()),
            ..Default::default()
        };
        // A later update speaks only of progress and live text: the fields
        // it leaves out stay as they were.
        held.merge_from(
            &SubagentRecord {
                agent_id: "ch-1".into(),
                status: "running".into(),
                progress: Some("working".into()),
                live_text: Some("Hello".into()),
                ..Default::default()
            },
            "",
        );
        assert_eq!(held.driver.as_deref(), Some("dsh"));
        assert_eq!(held.mode.as_deref(), Some("continuable"));
        assert_eq!(held.started_at, Some(100));
        assert_eq!(held.progress.as_deref(), Some("working"));
        assert_eq!(held.live_text.as_deref(), Some("Hello"));
        assert_eq!(held.live_reasoning.as_deref(), Some("Th"));

        // Terminal: the family's implied status lands, and live fields go.
        held.merge_from(
            &SubagentRecord {
                agent_id: "ch-1".into(),
                result: Some("Hello world".into()),
                ..Default::default()
            },
            "completed",
        );
        assert_eq!(held.status, "completed");
        assert_eq!(held.result.as_deref(), Some("Hello world"));
        assert_eq!(held.live_text, None);
        assert_eq!(held.live_reasoning, None);
        assert_eq!(held.started_at, Some(100));
    }
}
