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
    Question,
    Mcp,
    #[default]
    #[serde(other)]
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

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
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
    #[serde(default)]
    pub cost_usd: Option<f64>,
    #[serde(default)]
    pub duration_api_ms: Option<i64>,
    /// What the numbers measure: `last_call` | `turn` | `session` |
    /// `context` | `estimate` | a provider-specific label.
    #[serde(default)]
    pub basis: Option<String>,
    /// Per-model breakdown when the provider reports more than one model
    /// (`modelUsage`).
    #[serde(default)]
    pub model_usage: Option<Vec<ModelUsageRecord>>,
    /// Cumulative totals when the provider reports both the last call and
    /// the running total (Codex `thread/tokenUsage/updated`).
    #[serde(default)]
    pub cumulative: Option<UsageBreakdownRecord>,
    /// True when the numbers are an estimate (context pressure heuristic),
    /// not billed provider usage.
    #[serde(default)]
    pub estimated: Option<bool>,
    #[serde(default)]
    pub provider: Option<String>,
    /// Native message/step the usage belongs to, when known.
    #[serde(default)]
    pub message_id: Option<String>,
    #[serde(default)]
    pub step: Option<i64>,
}

impl UsageRecord {
    /// Fold a newer `usage.updated` reading into this one.
    ///
    /// A record states only what its producer measured: a streamed Claude
    /// message delta carries an output count and nothing else; a DSH
    /// `usage_update` is a context reading with no provider numbers; a
    /// `result` has the turn's numbers but no thought estimate; a cost-only or
    /// cumulative-only reading carries no token counts. So the merge is
    /// **presence-aware** (S-16): the wire shape has no option around the
    /// token counts, so `0` means "not said" and never erases a known count;
    /// a cost-only / model-only / context-only reading moves only what it
    /// carries (MF-06).
    pub fn merge_update(&mut self, incoming: &UsageRecord) {
        let carried_counts = incoming.input_tokens > 0 || incoming.output_tokens > 0;
        if incoming.input_tokens > 0 {
            self.input_tokens = incoming.input_tokens;
        }
        if incoming.output_tokens > 0 {
            self.output_tokens = incoming.output_tokens;
        }
        if let Some(total) = incoming.total_tokens {
            self.total_tokens = Some(total);
        } else if carried_counts {
            self.total_tokens = Some(self.input_tokens + self.output_tokens);
        }
        self.thought_tokens = incoming.thought_tokens.or(self.thought_tokens);
        self.cache_read_tokens = incoming.cache_read_tokens.or(self.cache_read_tokens);
        self.cache_creation_tokens = incoming
            .cache_creation_tokens
            .or(self.cache_creation_tokens);
        self.context_tokens = incoming.context_tokens.or(self.context_tokens);
        self.context_window = incoming.context_window.or(self.context_window);
        self.model = incoming.model.clone().or_else(|| self.model.clone());
        self.cost_usd = incoming.cost_usd.or(self.cost_usd);
        self.duration_api_ms = incoming.duration_api_ms.or(self.duration_api_ms);
        self.basis = incoming.basis.clone().or_else(|| self.basis.clone());
        self.model_usage = incoming
            .model_usage
            .clone()
            .or_else(|| self.model_usage.clone());
        self.cumulative = incoming
            .cumulative
            .clone()
            .or_else(|| self.cumulative.clone());
        self.estimated = incoming.estimated.or(self.estimated);
        self.provider = incoming.provider.clone().or_else(|| self.provider.clone());
        self.message_id = incoming
            .message_id
            .clone()
            .or_else(|| self.message_id.clone());
        self.step = incoming.step.or(self.step);
    }
}

/// One model's slice of a turn's usage.
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageRecord {
    pub model: String,
    #[serde(default)]
    pub input_tokens: i64,
    #[serde(default)]
    pub output_tokens: i64,
    #[serde(default)]
    pub thought_tokens: Option<i64>,
    #[serde(default)]
    pub cache_read_tokens: Option<i64>,
    #[serde(default)]
    pub cache_creation_tokens: Option<i64>,
    #[serde(default)]
    pub cost_usd: Option<f64>,
    #[serde(default)]
    pub context_window: Option<i64>,
    #[serde(default)]
    pub max_output_tokens: Option<i64>,
    #[serde(default)]
    pub web_search_requests: Option<i64>,
    #[serde(default)]
    pub provider: Option<String>,
}

/// A cumulative usage breakdown (Codex `TokenUsage.total`, Claude
/// `result.usage`).
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageBreakdownRecord {
    #[serde(default)]
    pub input_tokens: i64,
    #[serde(default)]
    pub cached_input_tokens: Option<i64>,
    #[serde(default)]
    pub cache_write_input_tokens: Option<i64>,
    #[serde(default)]
    pub output_tokens: i64,
    #[serde(default)]
    pub reasoning_output_tokens: Option<i64>,
    #[serde(default)]
    pub total_tokens: Option<i64>,
}

/// Typed summary of one completed round/turn (`usage.round_summary`): the
/// shape the CLI reports and the old Web's turn-summary parser reads —
/// snake_case keys, an object-shaped `modelUsage` map, and the structured
/// extras beside them. Unknown provider fields are preserved in `extra`.
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
pub struct UsageRoundSummaryRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The `usage` object of the result, as the CLI reported it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<Value>,
    /// Per-model usage, an object keyed by model id (`modelUsage`).
    #[serde(
        rename = "modelUsage",
        alias = "model_usage",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub model_usage: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_cost_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub num_turns: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_duration_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation_output_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_index: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_denials: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_stats: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safety_stops: Option<Value>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ErrorRecord {
    #[serde(default)]
    pub id: String,
    /// `usage_limit` | `rate_limit` | `provider_error` | `transport_error` |
    /// `max_turns` | `max_budget` | `structured_output` | `execution_error` |
    /// `permission_denied` | `auth` | `timeout` | `validation_error` | ...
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
    /// HTTP status when the provider reported one.
    #[serde(default)]
    pub http_status_code: Option<i64>,
    /// Native error origin/category (`origin`, `api_error_type`, ...).
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub additional_details: Option<String>,
    /// Native structured error info (Codex `codexErrorInfo`, Claude
    /// `api_error` fields, ...).
    #[serde(default)]
    pub native_info: Option<Value>,
    #[serde(default)]
    pub will_retry: Option<bool>,
    #[serde(default)]
    pub misalignment: Option<Value>,
}

/// Typed rate-limit snapshot (`usage.rate_limit`). Unknown provider fields
/// are preserved in `extra` so existing consumers keep working.
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub utilization: Option<f64>,
    /// Reset time in epoch milliseconds (normalized from seconds when the
    /// provider reports seconds).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overage_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overage_resets_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_using_overage: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surpassed_threshold: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secondary: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credits: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spend_control_reached: Option<bool>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

impl RateLimitRecord {
    /// Read a provider's rate-limit snapshot as this record. A payload that
    /// does not fit the typed fields is kept as it came, in `extra`, so no
    /// field the provider sent is lost on the way out.
    pub fn from_json(value: Value) -> Self {
        match value {
            Value::Object(map) => match serde_json::from_value(Value::Object(map.clone())) {
                Ok(record) => record,
                Err(_) => RateLimitRecord {
                    extra: map,
                    ..Default::default()
                },
            },
            Value::Null => RateLimitRecord::default(),
            other => {
                let mut extra = serde_json::Map::new();
                extra.insert("value".to_string(), other);
                RateLimitRecord {
                    extra,
                    ..Default::default()
                }
            }
        }
    }
}

/// Session configuration snapshot/changes (`session.config.changed`).
/// Every field is optional: a provider may report only what changed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionConfigRecord {
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub previous_model: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub interaction_mode: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub output_style: Option<String>,
    #[serde(default)]
    pub native_version: Option<String>,
    #[serde(default)]
    pub api_key_source: Option<String>,
    #[serde(default)]
    pub fast_mode_state: Option<String>,
    #[serde(default)]
    pub context_window: Option<i64>,
    #[serde(default)]
    pub sandbox_mode: Option<String>,
    #[serde(default)]
    pub approval_policy: Option<String>,
    /// Why the configuration changed (`init` / `rerouted` / `settings` /
    /// `config_option` / ...).
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// One command / skill / slash entry available in a session.
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionCommandRecord {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub argument_hint: Option<String>,
}

/// Session catalog snapshot (`session.commands.changed`): the tools, skills,
/// slash commands, subagents and MCP servers the agent currently offers.
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionCatalogRecord {
    #[serde(default)]
    pub commands: Vec<SessionCommandRecord>,
    #[serde(default)]
    pub tools: Vec<String>,
    #[serde(default)]
    pub skills: Vec<String>,
    #[serde(default)]
    pub agents: Vec<String>,
    #[serde(default)]
    pub mcp_servers: Vec<Value>,
    #[serde(default)]
    pub models: Vec<String>,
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
    /// The client id a scheduled send (a one-shot task) was made under, as
    /// `clientLocalId` was given at its create; absent for a loop task.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_local_id: Option<String>,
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
    /// The client id a scheduled send is made under (1–128 characters, no
    /// control characters). While a task of the session made under the same
    /// id is still waiting for its time, a create under it is that task, not
    /// a second one — the way a prompt's `localId` makes a re-post the same
    /// prompt.
    #[serde(default)]
    pub client_local_id: Option<String>,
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

impl SessionConfigRecord {
    /// Merge a partial configuration update into this snapshot; `Some` fields
    /// win, `None` leaves the existing value.
    pub fn merge_from(&mut self, other: &SessionConfigRecord) {
        macro_rules! merge {
            ($($field:ident),+ $(,)?) => {
                $(if other.$field.is_some() { self.$field = other.$field.clone(); })+
            };
        }
        merge!(
            agent,
            model,
            previous_model,
            reasoning_effort,
            permission_mode,
            interaction_mode,
            provider,
            cwd,
            output_style,
            native_version,
            api_key_source,
            fast_mode_state,
            context_window,
            sandbox_mode,
            approval_policy,
            reason,
        );
        for (key, value) in &other.extra {
            self.extra.insert(key.clone(), value.clone());
        }
    }
}

/// One slash/host command run (`command.started` / `command.completed`),
/// shared by the hub projection and the client core.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CommandRunRecord {
    pub command_id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub args: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
    /// `running` | `success` | `error` | `cancelled`
    #[serde(default)]
    pub outcome: Option<String>,
    #[serde(default)]
    pub output: Option<String>,
    #[serde(default)]
    pub source_event_seq: Option<i64>,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub completed_at: Option<i64>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
}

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
