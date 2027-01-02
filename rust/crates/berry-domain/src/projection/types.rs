//! Shared session projection data types (`2.2-W1-01`).
//!
//! These records are the single set of DTOs consumed by `berry-store`
//! (persisted `session_state` rows / snapshot `state`) and `berry-client-kernel`
//! (live client projection mirrors + `SessionView`). Keeping one definition
//! here removes the duplicated store/client record families.

use std::collections::BTreeMap;

use berry_protocol::{
    BackgroundTaskRecord, CommandRunRecord, ErrorRecord, GoalRecord, PermissionRequestRecord,
    PlanRecord, PromptWaitReason, QuestionRecord, ScheduledTaskView, SessionCatalogRecord,
    SessionConfigRecord, SubagentRecord, ToolCallRecord, UsageRecord, WorkflowRecord,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Upper bounds for folded/unbounded event families in the shared projection.
pub const MAX_PROJECTED_ERRORS: usize = 50;
pub const MAX_PROJECTED_NOTICES: usize = 50;
pub const MAX_PROJECTED_COMPACTIONS: usize = 50;
pub const MAX_PROJECTED_GOAL_COMMANDS: usize = 50;
pub const MAX_PROJECTED_USAGE_ROUND_SUMMARIES: usize = 100;
pub const MAX_PROJECTED_TURNS: usize = 100;
pub const MAX_PROJECTED_THREADS: usize = 200;
pub const MAX_PROJECTED_ARTIFACTS: usize = 100;
pub const MAX_PROJECTED_COMMANDS: usize = 100;

/// Session mode snapshot (`mode` / `permissionMode` / `interactionMode`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionModeState {
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub interaction_mode: Option<String>,
}

impl SessionModeState {
    pub fn merge(
        &mut self,
        mode: Option<&String>,
        permission_mode: Option<&String>,
        interaction_mode: Option<&String>,
    ) {
        if let Some(mode) = mode {
            self.mode = Some(mode.clone());
        }
        if let Some(permission_mode) = permission_mode {
            self.permission_mode = Some(permission_mode.clone());
        }
        if let Some(interaction_mode) = interaction_mode {
            self.interaction_mode = Some(interaction_mode.clone());
        }
    }
}

/// One recorded `goal.command` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GoalCommandEntry {
    pub action: String,
    #[serde(default)]
    pub objective: Option<String>,
    #[serde(default)]
    pub executed_locally: Option<bool>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,
}

/// Latest retry info attached to an error entry (`error.retry`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ErrorRetryEntry {
    #[serde(default)]
    pub error_id: Option<String>,
    #[serde(default)]
    pub attempt: Option<u32>,
    #[serde(default)]
    pub max_attempts: Option<u32>,
    #[serde(default)]
    pub retry_after_ms: Option<i64>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
}

/// One folded error occurrence with its lifecycle.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ErrorEntry {
    #[serde(default)]
    pub error: ErrorRecord,
    #[serde(default)]
    pub resolved: bool,
    #[serde(default)]
    pub retry: Option<ErrorRetryEntry>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
}

/// One folded notice entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NoticeEntry {
    pub id: String,
    #[serde(default)]
    pub severity: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub data: Option<Value>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub seq: Option<i64>,
}

/// One context-compaction lifecycle entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CompactionEntry {
    pub id: String,
    #[serde(default)]
    pub compaction_id: Option<String>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub trigger: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub tokens_before: Option<i64>,
    #[serde(default)]
    pub tokens_after: Option<i64>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub completed_at: Option<i64>,
    #[serde(default)]
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
}

/// One turn (active or ended), shared by store projection and client state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TurnEntry {
    pub turn_id: String,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub ended_at: Option<i64>,
    #[serde(default)]
    pub outcome: Option<String>,
    #[serde(default)]
    pub stop_reason: Option<String>,
    #[serde(default)]
    pub num_turns: Option<u32>,
    #[serde(default)]
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub trigger: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub attempt: Option<u32>,
    #[serde(default)]
    pub started_modes: Option<Value>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub data: Option<Value>,
}

impl TurnEntry {
    pub fn new(turn_id: impl Into<String>) -> Self {
        Self {
            turn_id: turn_id.into(),
            ..Default::default()
        }
    }
}

/// Optimistic prompt delivery state (`prompt.*` events).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum PromptStatus {
    Queued,
    Consumed,
    Steered,
    Cancelled,
    Requeued,
    #[default]
    Indeterminate,
    DeliveryVerified,
    #[serde(other)]
    Unknown,
}

impl PromptStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            PromptStatus::Queued => "queued",
            PromptStatus::Consumed => "consumed",
            PromptStatus::Steered => "steered",
            PromptStatus::Cancelled => "cancelled",
            PromptStatus::Requeued => "requeued",
            PromptStatus::Indeterminate => "indeterminate",
            PromptStatus::DeliveryVerified => "delivery_verified",
            PromptStatus::Unknown => "unknown",
        }
    }

    /// Parse the snake_case wire status string (e.g. the hub snapshot
    /// projection's `prompts[].status`). Returns `None` for unknown values.
    pub fn from_wire(value: &str) -> Option<Self> {
        match value {
            "queued" => Some(PromptStatus::Queued),
            "consumed" => Some(PromptStatus::Consumed),
            "steered" => Some(PromptStatus::Steered),
            "cancelled" => Some(PromptStatus::Cancelled),
            "requeued" => Some(PromptStatus::Requeued),
            "indeterminate" => Some(PromptStatus::Indeterminate),
            "delivery_verified" => Some(PromptStatus::DeliveryVerified),
            _ => None,
        }
    }
}

impl From<&str> for PromptStatus {
    fn from(value: &str) -> Self {
        PromptStatus::from_wire(value).unwrap_or(PromptStatus::Unknown)
    }
}

impl PartialEq<&str> for PromptStatus {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

impl PartialEq<str> for PromptStatus {
    fn eq(&self, other: &str) -> bool {
        self.as_str() == other
    }
}

/// Optimistic delivery state for a user prompt, keyed by `clientMessageId`
/// (or `localId` when only that is present).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PromptEntry {
    pub key: String,
    #[serde(default)]
    pub client_message_id: Option<String>,
    #[serde(default)]
    pub local_id: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub status: PromptStatus,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub verdict: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
}

/// Prompt-wait state (`prompt.wait_changed`, full `queuedWait` contract).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WaitEntry {
    #[serde(default)]
    pub waiting: bool,
    #[serde(default)]
    pub reason: Option<PromptWaitReason>,
    #[serde(default)]
    pub since: Option<i64>,
    #[serde(default)]
    pub turn_started_at: Option<i64>,
    #[serde(default)]
    pub last_progress_at: Option<i64>,
    #[serde(default)]
    pub attempts: Option<u32>,
    #[serde(default)]
    pub machine_busy: Option<u32>,
    #[serde(default)]
    pub machine_capacity: Option<u32>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
}

/// One image artifact (`artifact.image`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ImageEntry {
    pub image_id: String,
    #[serde(default)]
    pub file_name: Option<String>,
    #[serde(default)]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub source: Option<Value>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub turn_id: Option<String>,
}

impl FileEntry {
    /// Extract a [`FileEntry`] from an `artifact.file` [`berry_protocol::BerryEvent`].
    pub fn from_event(event: &berry_protocol::BerryEvent) -> Option<Self> {
        let berry_protocol::BerryEventPayload::ArtifactFile {
            file_id,
            filename,
            mime_type,
            size,
            sha256,
            title,
            caption,
            expires_at,
            call_id,
            display_mode,
            width,
            height,
            duration_ms,
            poster_file_id,
        } = &event.payload
        else {
            return None;
        };
        Some(Self {
            file_id: file_id.clone(),
            filename: filename.clone(),
            mime_type: mime_type.clone(),
            size: *size,
            sha256: sha256.clone(),
            title: title.clone(),
            caption: caption.clone(),
            expires_at: *expires_at,
            call_id: call_id.clone(),
            display_mode: display_mode.clone(),
            width: *width,
            height: *height,
            duration_ms: *duration_ms,
            poster_file_id: poster_file_id.clone(),
            timestamp: (event.timestamp > 0).then_some(event.timestamp),
            turn_id: event.turn_id.clone(),
        })
    }
}

/// One diff artifact (`artifact.diff`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DiffEntry {
    #[serde(default)]
    pub call_id: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub diff: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub turn_id: Option<String>,
}

/// One delivered file artifact (`artifact.file`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub file_id: String,
    pub filename: String,
    pub mime_type: String,
    pub size: i64,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub caption: Option<String>,
    #[serde(default)]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub poster_file_id: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub turn_id: Option<String>,
}

/// Semantic mutation produced by one event fold. Store ignores it (it only
/// needs the state); client-core maps it 1:1 onto `StateChange` plus its
/// client-only timeline/log fields.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
#[allow(clippy::large_enum_variant)]
pub enum ProjectionChange {
    SessionStateChanged {
        state: String,
    },
    SessionModeChanged {
        mode: Option<String>,
        permission_mode: Option<String>,
        interaction_mode: Option<String>,
    },
    SessionConfigChanged {
        config: SessionConfigRecord,
    },
    SessionCommandsChanged,
    CommandUpdated {
        command_id: String,
    },
    ToolUpdated {
        call_id: String,
        status: berry_protocol::ToolStatus,
        record: Box<ToolCallRecord>,
    },
    TurnStarted {
        turn_id: String,
        trigger: Option<String>,
        model: Option<String>,
    },
    TurnUpdated {
        turn_id: String,
        status: Option<String>,
    },
    TurnEnded {
        turn_id: String,
        outcome: String,
    },
    PermissionRequested {
        request_id: String,
    },
    PermissionResolved {
        request_id: String,
        option_id: Option<String>,
        outcome: String,
        resolved_by: Option<String>,
    },
    PermissionCancelled {
        request_id: String,
        reason: Option<String>,
    },
    QuestionRequested {
        request_id: String,
    },
    QuestionResolved {
        request_id: String,
        answers: Option<Value>,
    },
    QuestionCancelled {
        request_id: String,
        reason: Option<String>,
    },
    PlanChanged {
        plan_id: String,
    },
    PlanRemoved {
        plan_id: String,
    },
    GoalChanged {
        goal_id: String,
        status: berry_protocol::GoalStatus,
    },
    GoalCleared {
        goal_id: Option<String>,
        reason: Option<String>,
    },
    GoalCommand {
        action: String,
    },
    WorkflowChanged {
        workflow_id: String,
        status: String,
    },
    WorkflowRemoved {
        workflow_id: String,
    },
    BackgroundChanged {
        task_id: String,
        status: String,
    },
    BackgroundSnapshot {
        count: usize,
    },
    BackgroundLost {
        task_id: String,
        reason: Option<String>,
    },
    SubagentChanged {
        agent_id: String,
        status: String,
    },
    UsageChanged,
    UsageRoundSummary {
        summary: Value,
    },
    RateLimitChanged {
        info: Value,
    },
    ErrorOccurred {
        error_id: String,
        kind: String,
        message: String,
    },
    ErrorRetry {
        error_id: Option<String>,
        attempt: Option<u32>,
        max_attempts: Option<u32>,
        retry_after_ms: Option<i64>,
        orphan: bool,
    },
    ErrorResolved {
        error_id: Option<String>,
        cleared_all: bool,
    },
    Notice {
        notice: NoticeEntry,
    },
    CompactionChanged {
        compaction_id: Option<String>,
        status: String,
    },
    ArtifactImage {
        image_id: String,
    },
    ArtifactDiff {
        call_id: Option<String>,
        path: Option<String>,
    },
    ArtifactFile {
        file_id: String,
    },
    PromptUpdated {
        key: String,
        status: PromptStatus,
    },
    WaitChanged {
        waiting: bool,
        reason: Option<PromptWaitReason>,
    },
}

/// The canonical session state projection folded from a session's
/// current-epoch event log (`2.2-W1-01`). Shared by `berry-store` (SQL
/// persistence) and `berry-client-kernel` (client mirror / status derivation).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionProjection {
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub mode: Option<SessionModeState>,
    #[serde(default)]
    pub config: Option<SessionConfigRecord>,
    #[serde(default)]
    pub catalog: Option<SessionCatalogRecord>,
    #[serde(default)]
    pub commands: Vec<CommandRunRecord>,
    #[serde(default)]
    pub goal: Option<GoalRecord>,
    #[serde(default)]
    pub goal_commands: Vec<GoalCommandEntry>,
    #[serde(default)]
    pub plan: Option<PlanRecord>,
    #[serde(default)]
    pub workflows: Vec<WorkflowRecord>,
    #[serde(default)]
    pub background: Vec<BackgroundTaskRecord>,
    #[serde(default)]
    pub subagents: Vec<SubagentRecord>,
    #[serde(default)]
    pub pending_permissions: Vec<PermissionRequestRecord>,
    #[serde(default)]
    pub questions: Vec<QuestionRecord>,
    #[serde(default)]
    pub usage: Option<UsageRecord>,
    #[serde(default)]
    pub usage_round_summaries: Vec<Value>,
    #[serde(default)]
    pub rate_limit: Option<Value>,
    #[serde(default)]
    pub active_turn: Option<TurnEntry>,
    #[serde(default)]
    pub turns: Vec<TurnEntry>,
    #[serde(default)]
    pub errors: Vec<ErrorEntry>,
    #[serde(default)]
    pub notices: Vec<NoticeEntry>,
    #[serde(default)]
    pub compactions: Vec<CompactionEntry>,
    #[serde(default)]
    pub prompts: Vec<PromptEntry>,
    #[serde(default)]
    pub waiting: Option<WaitEntry>,
    #[serde(default)]
    pub tools: Vec<ToolCallRecord>,
    #[serde(default)]
    pub images: Vec<ImageEntry>,
    #[serde(default)]
    pub diffs: Vec<DiffEntry>,
    #[serde(default)]
    pub files: Vec<FileEntry>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub scheduled_tasks: BTreeMap<String, ScheduledTaskView>,
    /// Client clock bookkeeping (not persisted in the store's SQL facets).
    #[serde(skip)]
    pub updated_at: i64,
    #[serde(skip)]
    pub last_visible_progress_at: Option<i64>,
}
/// Compatibility name used by `berry-store` (the SQL-persisted session state
/// projection) and existing callers.
pub type SessionStateProjection = SessionProjection;
