//! Unified session-status read model (`W5-6`).
//!
//! Aggregated status (activity, phase, counts, summary line, panels) is a
//! pure derivation from the event log, not a new persisted event. Every
//! surface (top status bar/panel, session list, mobile) consumes this shape.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::notice::NoticeRecord;
use crate::notice_codes::Severity;
use crate::records::{
    BackgroundTaskRecord, GoalRecord, PermissionRequestRecord, PlanRecord, QuestionRecord,
    SubagentRecord, WorkflowRecord,
};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatus {
    pub summary: SessionStatusSummary,
    #[serde(default)]
    pub turn: Option<TurnStatusView>,
    #[serde(default)]
    pub goal: Option<GoalRecord>,
    #[serde(default)]
    pub plan: Option<PlanRecord>,
    #[serde(default)]
    pub items: Vec<SessionActivityItem>,
    #[serde(default)]
    pub background: Vec<BackgroundTaskRecord>,
    #[serde(default)]
    pub subagents: Vec<SubagentRecord>,
    #[serde(default)]
    pub workflows: Vec<WorkflowRecord>,
    #[serde(default)]
    pub waiting: WaitingView,
    #[serde(default)]
    pub active_notices: Vec<NoticeRecord>,
    #[serde(default)]
    pub scheduled_tasks: Vec<ScheduledTaskView>,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatusSummary {
    /// `idle` | `foreground` | `background` | `awaiting_human`
    #[serde(default)]
    pub activity: String,
    /// `thinking` | `generating_text` | `tool_running` | `awaiting_approval` |
    /// `awaiting_answer` | `retrying` | `compacting` | `background_working`
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub foreground_running: bool,
    /// Only general background kinds (`command` / `monitor` /
    /// `background_task` / `heartbeat`) in `active` phase.
    #[serde(default)]
    pub background_running: u32,
    /// `waiting` / `blocked` / `needs_user_action` background tasks.
    #[serde(default)]
    pub background_waiting: u32,
    #[serde(default)]
    pub subagents_running: u32,
    #[serde(default)]
    pub subagents_waiting: u32,
    #[serde(default)]
    pub workflows_running: u32,
    #[serde(default)]
    pub permissions_pending: u32,
    #[serde(default)]
    pub questions_pending: u32,
    #[serde(default)]
    pub goal_active: bool,
    #[serde(default)]
    pub goal_progress: Option<GoalProgress>,
    #[serde(default)]
    pub tasks_completed: u32,
    #[serde(default)]
    pub tasks_total: u32,
    #[serde(default)]
    pub scheduled_active: u32,
    #[serde(default)]
    pub context_percent: Option<u32>,
    #[serde(default)]
    pub active_notice_severity: Option<Severity>,
    /// Ordered, locale-neutral segments rendered by the top summary line.
    #[serde(default)]
    pub line: Vec<StatusLineSegment>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GoalProgress {
    #[serde(default)]
    pub current: i64,
    #[serde(default)]
    pub total: i64,
    /// `rounds` / `tasks` / `percent`
    #[serde(default)]
    pub unit: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StatusLineSegment {
    /// `activity` | `phase` | `goal` | `tasks` | `background` | `subagent` |
    /// `workflow` | `wait` | `context` | `notice`
    pub kind: String,
    #[serde(default)]
    pub count: Option<u32>,
    #[serde(default)]
    pub total: Option<u32>,
    #[serde(default)]
    pub severity: Option<Severity>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub params: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TurnStatusView {
    #[serde(default)]
    pub turn_id: Option<String>,
    /// `idle` | `queued` | `dispatched` | `running` | `terminal`
    pub state: String,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub last_visible_progress_at: Option<i64>,
    #[serde(default)]
    pub outcome: Option<String>,
    #[serde(default)]
    pub error_id: Option<String>,
    #[serde(default)]
    pub error_kind: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionActivityItem {
    pub id: String,
    /// `command` | `monitor` | `background_task` | `heartbeat` | `subagent` | `workflow`
    pub kind: String,
    pub title: String,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    pub status: String,
    /// `active` | `waiting` | `terminal`
    pub phase: String,
    #[serde(default)]
    pub awaited: bool,
    #[serde(default)]
    pub needs_user_action: bool,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub settled_at: Option<i64>,
    #[serde(default)]
    pub exit_code: Option<i64>,
    #[serde(default)]
    pub output_path: Option<String>,
    #[serde(default)]
    pub progress: Option<Value>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub tokens: Option<i64>,
    #[serde(default)]
    pub provenance: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WaitingView {
    #[serde(default)]
    pub permissions: Vec<PermissionRequestRecord>,
    #[serde(default)]
    pub questions: Vec<QuestionRecord>,
    #[serde(default)]
    pub prompt_wait: Option<PromptWaitView>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PromptWaitView {
    pub waiting: bool,
    #[serde(default)]
    pub reason: Option<crate::event::PromptWaitReason>,
    /// Epoch ms when the oldest queued prompt arrived.
    #[serde(default)]
    pub since: Option<i64>,
    /// `agent_turn` / `awaiting_user`: when the holding turn started.
    #[serde(default)]
    pub turn_started_at: Option<i64>,
    /// `agent_turn` / `awaiting_user`: when the agent last produced anything
    /// in that turn; absent when nothing says so.
    #[serde(default)]
    pub last_progress_at: Option<i64>,
    /// `dispatching`: how many times the hub handed the prompt over again.
    #[serde(default)]
    pub attempts: Option<u32>,
    /// `machine_capacity`: how many turn slots on the machine are in use,
    /// and how many the machine offers.
    #[serde(default)]
    pub machine_busy: Option<u32>,
    #[serde(default)]
    pub machine_capacity: Option<u32>,
    #[serde(default)]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTaskView {
    pub task_id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub schedule: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub next_run_at: Option<i64>,
    #[serde(default)]
    pub last_run_at: Option<i64>,
}
