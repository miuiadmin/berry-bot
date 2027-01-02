//! `BerryEvent`: the one unified event envelope and its payload taxonomy.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::records::*;

#[path = "event_payload_de.rs"]
mod payload_de;

pub const BERRY_EVENT_SCHEMA_VERSION: u16 = 1;
/// Wire `content.type` value used by legacy-compatible transports.
pub const BERRY_UNIFIED_EVENT_CONTENT_TYPE: &str = "berry-event";

fn default_schema_version() -> u16 {
    BERRY_EVENT_SCHEMA_VERSION
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum Channel {
    #[default]
    Transcript,
    State,
    Control,
    Diagnostic,
    /// Catch-all for unknown wire values (A1 / G8); never produced on the wire,
    /// so it is skipped in the JSON Schema.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

impl Channel {
    pub fn as_str(&self) -> &'static str {
        match self {
            Channel::Transcript => "transcript",
            Channel::State => "state",
            Channel::Control => "control",
            Channel::Diagnostic => "diagnostic",
            Channel::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum Origin {
    Live,
    Replay,
    /// Catch-all for unknown wire values (A1 / G8); never produced on the wire.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

impl Origin {
    pub fn as_str(&self) -> &'static str {
        match self {
            Origin::Live => "live",
            Origin::Replay => "replay",
            Origin::Unknown => "unknown",
        }
    }
}

/// Why a queued prompt is still waiting (`prompt.wait_changed`, legacy
/// `shared/src/queuedWait.ts` contract; Berry 2.1 `2.1-W1-06`).
///
/// The wait is stated by the hub, never inferred from its age: each value
/// names what ends it. Old Rust-only internal names (`turn_active`, `queue`,
/// `runner_offline`) stay readable through serde aliases; any other value
/// decodes to `Unknown` (G8 forward compatibility).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum PromptWaitReason {
    /// The agent's own running turn holds the queue; ends when that turn finishes.
    #[serde(alias = "turn_active")]
    AgentTurn,
    /// The running turn is waiting for a person's answer (permission/question).
    AwaitingUser,
    /// The agent process is coming up; ends when it is back.
    AgentStarting,
    /// The session's runner/agent is offline; ends when it comes back.
    #[serde(alias = "runner_offline")]
    AgentOffline,
    /// The session is archived; nothing moves until a person reopens it.
    SessionArchived,
    /// The hub is handing the prompt to an idle agent; ends when the agent takes it.
    #[serde(alias = "queue")]
    Dispatching,
    /// The session is idle, but every turn slot on its machine is in use (or
    /// reserved by the hub's admission scheduler); ends when a slot frees.
    /// `machine_busy` / `machine_capacity` say how many of how many are in use.
    MachineCapacity,
    /// Catch-all for unknown wire values (A1 / G8); never produced on the wire.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

impl PromptWaitReason {
    pub fn as_str(&self) -> &'static str {
        match self {
            PromptWaitReason::AgentTurn => "agent_turn",
            PromptWaitReason::AwaitingUser => "awaiting_user",
            PromptWaitReason::AgentStarting => "agent_starting",
            PromptWaitReason::AgentOffline => "agent_offline",
            PromptWaitReason::SessionArchived => "session_archived",
            PromptWaitReason::Dispatching => "dispatching",
            PromptWaitReason::MachineCapacity => "machine_capacity",
            PromptWaitReason::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum SourceKind {
    Agent,
    Hub,
    #[default]
    System,
    User,
    Plugin,
    /// Catch-all for unknown wire values; never produced on the wire, so it is
    /// skipped in the JSON Schema (the schema lists only real wire values).
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EventSource {
    #[serde(default)]
    pub kind: SourceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_item_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub producer_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u32>,
    /// Native frame/event name that produced this event (e.g. `system/init`,
    /// `item/completed`, `session/update:tool_call`). Diagnostic + provenance;
    /// never required to interpret the payload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_type: Option<String>,
    /// Model the event ran with, when the native frame names one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Upstream provider/gateway label when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// Sub-kind phase carried by the native item (Codex agentMessage
    /// `commentary` / `final_answer` / `partial_answer`, ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
}

/// The unified event envelope. `epoch` / `seq` / `ingestedAt` are assigned by
/// the hub inside its append transaction; producers leave them `None`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BerryEvent {
    #[serde(default = "default_schema_version")]
    pub schema_version: u16,
    pub event_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epoch: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
    #[serde(default)]
    pub timestamp: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_seq: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ingested_at: Option<i64>,
    #[serde(default)]
    pub source: EventSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
    #[serde(default)]
    pub channel: Channel,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<Origin>,
    pub payload: BerryEventPayload,
}

impl BerryEvent {
    /// Convenience constructor for producers (hub fills epoch/seq/ingestedAt).
    pub fn new(
        event_id: impl Into<String>,
        session_id: impl Into<String>,
        channel: Channel,
        payload: BerryEventPayload,
    ) -> Self {
        Self {
            schema_version: BERRY_EVENT_SCHEMA_VERSION,
            event_id: event_id.into(),
            session_id: session_id.into(),
            turn_id: None,
            epoch: None,
            seq: None,
            timestamp: 0,
            source_seq: None,
            ingested_at: None,
            source: EventSource::default(),
            parent_event_id: None,
            correlation_id: None,
            channel,
            origin: None,
            payload,
        }
    }

    /// Dotted event type, e.g. `message.delta`.
    pub fn event_type(&self) -> &'static str {
        self.payload.type_name()
    }
}

/// Payload discriminated union. `type` is the dotted event type string.
/// Unknown future types decode into `Unknown` so older readers keep their
/// cursor moving instead of failing the stream.
#[derive(Debug, Clone, Serialize, JsonSchema)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
#[non_exhaustive]
pub enum BerryEventPayload {
    // ---- lifecycle -------------------------------------------------------
    #[serde(rename = "turn.started")]
    TurnStarted {
        #[serde(default)]
        trigger: Option<String>,
        #[serde(default)]
        started_modes: Option<Value>,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        attempt: Option<u32>,
    },
    #[serde(rename = "turn.updated")]
    TurnUpdated {
        #[serde(default)]
        status: Option<String>,
        #[serde(default)]
        data: Option<Value>,
    },
    #[serde(rename = "turn.ended")]
    TurnEnded {
        outcome: String,
        #[serde(default)]
        stop_reason: Option<String>,
        #[serde(default)]
        num_turns: Option<u32>,
        #[serde(default)]
        duration_ms: Option<i64>,
        #[serde(default)]
        error: Option<String>,
        #[serde(default)]
        error_id: Option<String>,
        #[serde(default)]
        error_kind: Option<String>,
        #[serde(default)]
        exit_code: Option<i64>,
        #[serde(default)]
        signal: Option<String>,
    },
    #[serde(rename = "session.state.changed")]
    SessionStateChanged { state: String },
    #[serde(rename = "session.mode.changed")]
    SessionModeChanged {
        #[serde(default)]
        mode: Option<String>,
        #[serde(default)]
        permission_mode: Option<String>,
        #[serde(default)]
        interaction_mode: Option<String>,
    },
    /// Configuration changed: model, reasoning effort, permission/interaction
    /// mode, cwd, provider, ... A partial snapshot; absent fields are unchanged.
    #[serde(rename = "session.config.changed")]
    SessionConfigChanged { config: SessionConfigRecord },
    /// Authoritative model-route transition: from -> to, cause, reason, and
    /// (when error-driven) the triggering error chain. Additive v1 payload;
    /// old readers decode it as `Unknown`.
    #[serde(rename = "session.model.changed")]
    SessionModelChanged { transition: ModelTransitionRecord },
    /// Agent process/host lifecycle (exit, crash, blocked, unavailable,
    /// recovery). Additive v1 payload.
    #[serde(rename = "agent.status.changed")]
    AgentStatusChanged { status: AgentStatusRecord },
    /// The agent's currently available commands, tools, skills, subagents,
    /// MCP servers and models.
    #[serde(rename = "session.commands.changed")]
    SessionCommandsChanged { catalog: SessionCatalogRecord },
    #[serde(rename = "session.title.changed")]
    SessionTitleChanged {
        title: String,
        #[serde(default)]
        previous_title: Option<String>,
        #[serde(default)]
        actor: Option<String>,
        #[serde(default)]
        reason: Option<String>,
        #[serde(default)]
        cleared: Option<bool>,
        #[serde(default)]
        applied: Option<bool>,
        #[serde(default)]
        locked: Option<bool>,
        #[serde(default)]
        rename_id: Option<String>,
    },
    /// A slash/host command started running (`/compact`, `/plan`, DSH
    /// `command/run`, Claude local command, ...).
    #[serde(rename = "command.started")]
    CommandStarted {
        command_id: String,
        name: String,
        #[serde(default)]
        args: Option<String>,
        #[serde(default)]
        source: Option<String>,
    },
    #[serde(rename = "command.completed")]
    CommandCompleted {
        command_id: String,
        #[serde(default)]
        name: Option<String>,
        /// `success` | `error` | `cancelled`
        outcome: String,
        #[serde(default)]
        output: Option<String>,
        #[serde(default)]
        source_event_seq: Option<i64>,
    },

    // ---- messages / thinking --------------------------------------------
    #[serde(rename = "message.snapshot")]
    MessageSnapshot {
        stream: StreamRef,
        offset: u64,
        revision: u64,
        text: String,
        #[serde(default)]
        item_id: Option<String>,
        #[serde(default)]
        live: Option<bool>,
    },
    #[serde(rename = "message.delta")]
    MessageDelta {
        stream: StreamRef,
        offset: u64,
        delta: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        revision: Option<u64>,
    },
    #[serde(rename = "message.settled")]
    MessageSettled {
        stream: StreamRef,
        #[serde(default)]
        item_id: Option<String>,
        final_text: String,
        #[serde(default)]
        supersedes_stream_id: Option<String>,
    },
    #[serde(rename = "thinking.snapshot")]
    ThinkingSnapshot {
        stream: StreamRef,
        offset: u64,
        revision: u64,
        text: String,
        #[serde(default)]
        item_id: Option<String>,
        #[serde(default)]
        live: Option<bool>,
    },
    #[serde(rename = "thinking.delta")]
    ThinkingDelta {
        stream: StreamRef,
        offset: u64,
        delta: String,
        #[serde(default)]
        revision: Option<u64>,
    },
    #[serde(rename = "thinking.settled")]
    ThinkingSettled {
        stream: StreamRef,
        #[serde(default)]
        item_id: Option<String>,
        final_text: String,
        #[serde(default)]
        supersedes_stream_id: Option<String>,
    },

    // ---- tools -----------------------------------------------------------
    #[serde(rename = "tool.started")]
    ToolStarted { tool: ToolCallRecord },
    #[serde(rename = "tool.updated")]
    ToolUpdated { tool: ToolCallRecord },
    #[serde(rename = "tool.output")]
    ToolOutput { tool: ToolCallRecord },
    #[serde(rename = "tool.diff")]
    ToolDiff { tool: ToolCallRecord },
    #[serde(rename = "tool.completed")]
    ToolCompleted { tool: ToolCallRecord },
    #[serde(rename = "tool.failed")]
    ToolFailed { tool: ToolCallRecord },
    #[serde(rename = "tool.cancelled")]
    ToolCancelled { tool: ToolCallRecord },

    // ---- permissions / questions ----------------------------------------
    #[serde(rename = "permission.requested")]
    PermissionRequested { request: PermissionRequestRecord },
    #[serde(rename = "permission.resolved")]
    PermissionResolved {
        request_id: String,
        #[serde(default)]
        option_id: Option<String>,
        outcome: String,
        #[serde(default)]
        resolved_by: Option<String>,
    },
    #[serde(rename = "permission.cancelled")]
    PermissionCancelled {
        request_id: String,
        #[serde(default)]
        reason: Option<String>,
    },
    #[serde(rename = "question.requested")]
    QuestionRequested { question: QuestionRecord },
    #[serde(rename = "question.resolved")]
    QuestionResolved {
        request_id: String,
        #[serde(default)]
        answers: Option<Value>,
    },
    #[serde(rename = "question.cancelled")]
    QuestionCancelled {
        request_id: String,
        #[serde(default)]
        reason: Option<String>,
    },

    // ---- plans -----------------------------------------------------------
    #[serde(rename = "plan.updated")]
    PlanUpdated { plan: PlanRecord },
    #[serde(rename = "plan.removed")]
    PlanRemoved { plan_id: String },

    // ---- goals -----------------------------------------------------------
    #[serde(rename = "goal.command")]
    GoalCommand {
        action: String,
        #[serde(default)]
        objective: Option<String>,
        #[serde(default)]
        executed_locally: Option<bool>,
    },
    #[serde(rename = "goal.updated")]
    GoalUpdated { goal: GoalRecord },
    #[serde(rename = "goal.cleared")]
    GoalCleared {
        #[serde(default)]
        goal_id: Option<String>,
        #[serde(default)]
        reason: Option<String>,
    },

    // ---- subagents -------------------------------------------------------
    #[serde(rename = "subagent.started")]
    SubagentStarted { subagent: SubagentRecord },
    #[serde(rename = "subagent.updated")]
    SubagentUpdated { subagent: SubagentRecord },
    #[serde(rename = "subagent.completed")]
    SubagentCompleted { subagent: SubagentRecord },
    #[serde(rename = "subagent.failed")]
    SubagentFailed { subagent: SubagentRecord },
    #[serde(rename = "subagent.cancelled")]
    SubagentCancelled { subagent: SubagentRecord },

    // ---- workflows -------------------------------------------------------
    #[serde(rename = "workflow.started")]
    WorkflowStarted { workflow: WorkflowRecord },
    #[serde(rename = "workflow.updated")]
    WorkflowUpdated { workflow: WorkflowRecord },
    #[serde(rename = "workflow.backgrounded")]
    WorkflowBackgrounded { workflow: WorkflowRecord },
    #[serde(rename = "workflow.completed")]
    WorkflowCompleted { workflow: WorkflowRecord },
    #[serde(rename = "workflow.failed")]
    WorkflowFailed { workflow: WorkflowRecord },
    #[serde(rename = "workflow.cancelled")]
    WorkflowCancelled { workflow: WorkflowRecord },
    #[serde(rename = "workflow.removed")]
    WorkflowRemoved { workflow_id: String },

    // ---- background tasks ------------------------------------------------
    #[serde(rename = "background.started")]
    BackgroundStarted { task: BackgroundTaskRecord },
    #[serde(rename = "background.updated")]
    BackgroundUpdated { task: BackgroundTaskRecord },
    #[serde(rename = "background.finished")]
    BackgroundFinished { task: BackgroundTaskRecord },
    #[serde(rename = "background.snapshot")]
    BackgroundSnapshot { tasks: Vec<BackgroundTaskRecord> },
    #[serde(rename = "background.lost")]
    BackgroundLost {
        task_id: String,
        #[serde(default)]
        reason: Option<String>,
    },
    #[serde(rename = "background.attention")]
    BackgroundAttention { task: BackgroundTaskRecord },

    // ---- usage -----------------------------------------------------------
    #[serde(rename = "usage.updated")]
    UsageUpdated { usage: UsageRecord },
    #[serde(rename = "usage.round_summary")]
    UsageRoundSummary { summary: UsageRoundSummaryRecord },
    #[serde(rename = "usage.rate_limit")]
    UsageRateLimit { info: RateLimitRecord },
    /// Live estimate of thought tokens produced so far (Claude
    /// `system/thinking_tokens`). Updates only `usage.thoughtTokens`.
    #[serde(rename = "usage.thinking")]
    UsageThinking {
        tokens: i64,
        #[serde(default)]
        delta: Option<i64>,
        #[serde(default)]
        model: Option<String>,
    },

    // ---- errors / notices ------------------------------------------------
    #[serde(rename = "error.occurred")]
    ErrorOccurred { error: ErrorRecord },
    #[serde(rename = "error.retry")]
    ErrorRetry {
        #[serde(default)]
        error: Option<ErrorRecord>,
        #[serde(default)]
        attempt: Option<u32>,
        #[serde(default)]
        max_attempts: Option<u32>,
        #[serde(default)]
        retry_after_ms: Option<i64>,
    },
    #[serde(rename = "error.resolved")]
    ErrorResolved {
        #[serde(default)]
        error_id: Option<String>,
    },
    #[serde(rename = "notice")]
    Notice {
        #[serde(default)]
        severity: Option<String>,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        description: Option<String>,
        #[serde(default)]
        message: Option<String>,
        /// Stable machine-readable reason (`config_warning`,
        /// `deprecation`, `model_rerouted`, `tool_summary`, ...).
        #[serde(default)]
        code: Option<String>,
        /// Source subsystem (`claude`, `codex`, `dsh`, `hub`, ...).
        #[serde(default)]
        source: Option<String>,
        #[serde(default)]
        data: Option<Value>,
        /// `true` for a line of the conversation (2026-12-29): the hub keeps
        /// it as a row of the timeline and a client seats it in the page, as
        /// the old launchers' own lines were stored rows. Any other notice is
        /// a passing word shown once and not kept.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        in_transcript: Option<bool>,
    },

    // ---- context compaction ---------------------------------------------
    #[serde(rename = "context.compaction.started")]
    CompactionStarted {
        #[serde(default)]
        compaction_id: Option<String>,
        #[serde(default)]
        trigger: Option<String>,
        #[serde(default)]
        tokens_before: Option<i64>,
        #[serde(default)]
        context_window: Option<i64>,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        provider: Option<String>,
        #[serde(default)]
        source_command_id: Option<String>,
    },
    #[serde(rename = "context.compaction.summary")]
    CompactionSummary {
        #[serde(default)]
        compaction_id: Option<String>,
        summary: String,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        provider: Option<String>,
        #[serde(default)]
        usage: Option<serde_json::Value>,
        #[serde(default)]
        max_tokens: Option<i64>,
        #[serde(default)]
        shadowed_range: Option<serde_json::Value>,
        #[serde(default)]
        shadowed_seqs: Option<Vec<i64>>,
        #[serde(default)]
        source_command_id: Option<String>,
    },
    #[serde(rename = "context.compaction.completed")]
    CompactionCompleted {
        #[serde(default)]
        compaction_id: Option<String>,
        #[serde(default)]
        tokens_before: Option<i64>,
        #[serde(default)]
        tokens_after: Option<i64>,
        #[serde(default)]
        trigger: Option<String>,
        #[serde(default)]
        duration_ms: Option<i64>,
        #[serde(default)]
        context_window: Option<i64>,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        provider: Option<String>,
        #[serde(default)]
        summary_model: Option<String>,
        #[serde(default)]
        summary_provider: Option<String>,
        #[serde(default)]
        usage: Option<serde_json::Value>,
        #[serde(default)]
        source_command_id: Option<String>,
    },
    #[serde(rename = "context.compaction.failed")]
    CompactionFailed {
        #[serde(default)]
        compaction_id: Option<String>,
        error: String,
        #[serde(default)]
        trigger: Option<String>,
        #[serde(default)]
        error_kind: Option<String>,
        #[serde(default)]
        error_id: Option<String>,
        #[serde(default)]
        tokens_before: Option<i64>,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        provider: Option<String>,
        #[serde(default)]
        retryable: Option<bool>,
        #[serde(default)]
        source_command_id: Option<String>,
    },

    // ---- artifacts -------------------------------------------------------
    #[serde(rename = "artifact.image")]
    ArtifactImage {
        image_id: String,
        #[serde(default)]
        file_name: Option<String>,
        #[serde(default)]
        mime_type: Option<String>,
        #[serde(default)]
        source: Option<Value>,
        #[serde(default)]
        path: Option<String>,
        #[serde(default)]
        status: Option<String>,
    },
    #[serde(rename = "artifact.diff")]
    ArtifactDiff {
        #[serde(default)]
        call_id: Option<String>,
        #[serde(default)]
        path: Option<String>,
        #[serde(default)]
        diff: Option<String>,
    },
    #[serde(rename = "artifact.file")]
    ArtifactFile {
        file_id: String,
        filename: String,
        mime_type: String,
        size: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sha256: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        caption: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expires_at: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        call_id: Option<String>,
        /// `"inline"` (chat inline image/video/audio player) or `"card"` (file card).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        display_mode: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        width: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        height: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        poster_file_id: Option<String>,
    },

    // ---- prompt delivery / queue ----------------------------------------
    #[serde(rename = "prompt.queued")]
    PromptQueued {
        #[serde(default)]
        client_message_id: Option<String>,
        #[serde(default)]
        local_id: Option<String>,
        #[serde(default)]
        text: Option<String>,
    },
    #[serde(rename = "prompt.consumed")]
    PromptConsumed {
        #[serde(default)]
        client_message_id: Option<String>,
        #[serde(default)]
        local_id: Option<String>,
    },
    #[serde(rename = "prompt.steered")]
    PromptSteered {
        #[serde(default)]
        client_message_id: Option<String>,
        #[serde(default)]
        local_id: Option<String>,
    },
    #[serde(rename = "prompt.cancelled")]
    PromptCancelled {
        #[serde(default)]
        client_message_id: Option<String>,
        #[serde(default)]
        local_id: Option<String>,
        #[serde(default)]
        reason: Option<String>,
    },
    #[serde(rename = "prompt.requeued")]
    PromptRequeued {
        #[serde(default)]
        client_message_id: Option<String>,
        #[serde(default)]
        local_id: Option<String>,
        #[serde(default)]
        reason: Option<String>,
    },
    #[serde(rename = "prompt.indeterminate")]
    PromptIndeterminate {
        #[serde(default)]
        client_message_id: Option<String>,
        #[serde(default)]
        local_id: Option<String>,
        #[serde(default)]
        reason: Option<String>,
    },
    #[serde(rename = "prompt.delivery_verified")]
    PromptDeliveryVerified {
        #[serde(default)]
        client_message_id: Option<String>,
        #[serde(default)]
        local_id: Option<String>,
        #[serde(default)]
        verdict: Option<String>,
    },
    /// A session's tasks changed: a run was sent, taken or skipped, a task
    /// was paused, resumed, edited or deleted. Clients refetch the session's
    /// tasks (C-06, H-14).
    #[serde(rename = "session.tasks.changed")]
    SessionTasksChanged {
        #[serde(default)]
        session_id: Option<String>,
        /// What became of the task concerned, for a toast; absent on a plain
        /// refetch.
        #[serde(default)]
        task_id: Option<String>,
        #[serde(default)]
        reason: Option<String>,
    },
    /// A queued prompt's wait state changed (`2.1-W1-06` / `PR-P1`, full
    /// `queuedWait` contract): `waiting` and `reason` say what ends the wait;
    /// `since` is when the oldest queued prompt arrived (epoch ms);
    /// `turnStartedAt` / `lastProgressAt` accompany `agent_turn` /
    /// `awaiting_user`; `attempts` counts hub re-hand-overs (`dispatching`).
    /// `machineBusy` / `machineCapacity` accompany `machine_capacity`.
    #[serde(rename = "prompt.wait_changed")]
    PromptWaitChanged {
        #[serde(default)]
        session_id: Option<String>,
        #[serde(default)]
        waiting: Option<bool>,
        #[serde(default)]
        reason: Option<PromptWaitReason>,
        #[serde(default)]
        since: Option<i64>,
        #[serde(default)]
        turn_started_at: Option<i64>,
        #[serde(default)]
        last_progress_at: Option<i64>,
        #[serde(default)]
        attempts: Option<u32>,
        #[serde(default)]
        machine_busy: Option<u32>,
        #[serde(default)]
        machine_capacity: Option<u32>,
    },

    /// Unknown future event type: preserved as raw payload for forward compat.
    /// Decoding-only catch-all; skipped in the JSON Schema so the generated
    /// `oneOf` lists only real event types.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

impl BerryEventPayload {
    /// Dotted event type name, e.g. `turn.ended`.
    pub fn type_name(&self) -> &'static str {
        use BerryEventPayload::*;
        match self {
            TurnStarted { .. } => "turn.started",
            TurnUpdated { .. } => "turn.updated",
            TurnEnded { .. } => "turn.ended",
            SessionStateChanged { .. } => "session.state.changed",
            SessionModeChanged { .. } => "session.mode.changed",
            SessionConfigChanged { .. } => "session.config.changed",
            SessionModelChanged { .. } => "session.model.changed",
            AgentStatusChanged { .. } => "agent.status.changed",
            SessionCommandsChanged { .. } => "session.commands.changed",
            SessionTitleChanged { .. } => "session.title.changed",
            CommandStarted { .. } => "command.started",
            CommandCompleted { .. } => "command.completed",
            MessageSnapshot { .. } => "message.snapshot",
            MessageDelta { .. } => "message.delta",
            MessageSettled { .. } => "message.settled",
            ThinkingSnapshot { .. } => "thinking.snapshot",
            ThinkingDelta { .. } => "thinking.delta",
            ThinkingSettled { .. } => "thinking.settled",
            ToolStarted { .. } => "tool.started",
            ToolUpdated { .. } => "tool.updated",
            ToolOutput { .. } => "tool.output",
            ToolDiff { .. } => "tool.diff",
            ToolCompleted { .. } => "tool.completed",
            ToolFailed { .. } => "tool.failed",
            ToolCancelled { .. } => "tool.cancelled",
            PermissionRequested { .. } => "permission.requested",
            PermissionResolved { .. } => "permission.resolved",
            PermissionCancelled { .. } => "permission.cancelled",
            QuestionRequested { .. } => "question.requested",
            QuestionResolved { .. } => "question.resolved",
            QuestionCancelled { .. } => "question.cancelled",
            PlanUpdated { .. } => "plan.updated",
            PlanRemoved { .. } => "plan.removed",
            GoalCommand { .. } => "goal.command",
            GoalUpdated { .. } => "goal.updated",
            GoalCleared { .. } => "goal.cleared",
            SubagentStarted { .. } => "subagent.started",
            SubagentUpdated { .. } => "subagent.updated",
            SubagentCompleted { .. } => "subagent.completed",
            SubagentFailed { .. } => "subagent.failed",
            SubagentCancelled { .. } => "subagent.cancelled",
            WorkflowStarted { .. } => "workflow.started",
            WorkflowUpdated { .. } => "workflow.updated",
            WorkflowBackgrounded { .. } => "workflow.backgrounded",
            WorkflowCompleted { .. } => "workflow.completed",
            WorkflowFailed { .. } => "workflow.failed",
            WorkflowCancelled { .. } => "workflow.cancelled",
            WorkflowRemoved { .. } => "workflow.removed",
            BackgroundStarted { .. } => "background.started",
            BackgroundUpdated { .. } => "background.updated",
            BackgroundFinished { .. } => "background.finished",
            BackgroundSnapshot { .. } => "background.snapshot",
            BackgroundLost { .. } => "background.lost",
            BackgroundAttention { .. } => "background.attention",
            UsageUpdated { .. } => "usage.updated",
            UsageRoundSummary { .. } => "usage.round_summary",
            UsageRateLimit { .. } => "usage.rate_limit",
            UsageThinking { .. } => "usage.thinking",
            ErrorOccurred { .. } => "error.occurred",
            ErrorRetry { .. } => "error.retry",
            ErrorResolved { .. } => "error.resolved",
            Notice { .. } => "notice",
            CompactionStarted { .. } => "context.compaction.started",
            CompactionSummary { .. } => "context.compaction.summary",
            CompactionCompleted { .. } => "context.compaction.completed",
            CompactionFailed { .. } => "context.compaction.failed",
            ArtifactImage { .. } => "artifact.image",
            ArtifactDiff { .. } => "artifact.diff",
            ArtifactFile { .. } => "artifact.file",
            PromptQueued { .. } => "prompt.queued",
            PromptConsumed { .. } => "prompt.consumed",
            PromptSteered { .. } => "prompt.steered",
            PromptCancelled { .. } => "prompt.cancelled",
            PromptRequeued { .. } => "prompt.requeued",
            PromptIndeterminate { .. } => "prompt.indeterminate",
            PromptDeliveryVerified { .. } => "prompt.delivery_verified",
            SessionTasksChanged { .. } => "session.tasks.changed",
            PromptWaitChanged { .. } => "prompt.wait_changed",
            Unknown => "unknown",
        }
    }
}

impl BerryEventPayload {
    /// Default transport channel for this payload. Producers may override
    /// with an explicit `channel`, but every consumer uses this as the
    /// canonical classification when none is given.
    pub fn default_channel(&self) -> Channel {
        use BerryEventPayload::*;
        match self {
            MessageSnapshot { .. }
            | MessageDelta { .. }
            | MessageSettled { .. }
            | ThinkingSnapshot { .. }
            | ThinkingDelta { .. }
            | ThinkingSettled { .. }
            | ToolStarted { .. }
            | ToolUpdated { .. }
            | ToolOutput { .. }
            | ToolDiff { .. }
            | ToolCompleted { .. }
            | ToolFailed { .. }
            | ToolCancelled { .. }
            | PlanUpdated { .. }
            | PlanRemoved { .. }
            | UsageUpdated { .. }
            | UsageRoundSummary { .. }
            | UsageRateLimit { .. }
            | UsageThinking { .. }
            | WorkflowStarted { .. }
            | WorkflowUpdated { .. }
            | WorkflowBackgrounded { .. }
            | WorkflowCompleted { .. }
            | WorkflowFailed { .. }
            | WorkflowCancelled { .. }
            | WorkflowRemoved { .. }
            | BackgroundStarted { .. }
            | BackgroundUpdated { .. }
            | BackgroundFinished { .. }
            | BackgroundAttention { .. }
            | SubagentStarted { .. }
            | SubagentUpdated { .. }
            | SubagentCompleted { .. }
            | SubagentFailed { .. }
            | SubagentCancelled { .. }
            | CompactionStarted { .. }
            | CompactionSummary { .. }
            | CompactionCompleted { .. }
            | CompactionFailed { .. }
            | ErrorOccurred { .. }
            | ErrorRetry { .. }
            | ErrorResolved { .. }
            | Notice { .. } => Channel::Transcript,

            TurnStarted { .. }
            | TurnUpdated { .. }
            | TurnEnded { .. }
            | SessionStateChanged { .. }
            | SessionModeChanged { .. }
            | SessionConfigChanged { .. }
            | SessionModelChanged { .. }
            | AgentStatusChanged { .. }
            | SessionCommandsChanged { .. }
            | SessionTitleChanged { .. }
            | CommandStarted { .. }
            | CommandCompleted { .. }
            | GoalUpdated { .. }
            | GoalCleared { .. }
            | BackgroundSnapshot { .. }
            | BackgroundLost { .. } => Channel::State,

            PermissionRequested { .. }
            | PermissionResolved { .. }
            | PermissionCancelled { .. }
            | QuestionRequested { .. }
            | QuestionResolved { .. }
            | QuestionCancelled { .. }
            | GoalCommand { .. } => Channel::Control,

            ArtifactImage { .. }
            | ArtifactDiff { .. }
            | ArtifactFile { .. }
            | PromptQueued { .. }
            | PromptConsumed { .. }
            | PromptSteered { .. }
            | PromptCancelled { .. }
            | PromptRequeued { .. }
            | PromptIndeterminate { .. }
            | PromptDeliveryVerified { .. }
            | SessionTasksChanged { .. }
            | PromptWaitChanged { .. }
            | Unknown => Channel::State,
        }
    }

    /// Whether a warm/idle agent may hold this event until the next turn
    /// starts (durable status, never a live answer delta or tool frame).
    pub fn durable_while_idle(&self) -> bool {
        let kind = self.type_name();
        matches!(self, BerryEventPayload::Notice { .. })
            || kind.starts_with("error.")
            || kind.starts_with("turn.")
            || kind == "session.model.changed"
            || kind == "agent.status.changed"
            || kind.starts_with("background.")
            || kind.starts_with("context.compaction.")
            || kind.starts_with("subagent.")
            || kind.starts_with("workflow.")
            || kind.starts_with("goal.")
            || kind.starts_with("question.")
            || kind.starts_with("permission.")
    }

    /// Whether this event belongs to the visible transcript and advances a
    /// session's `transcriptSeq` / unread watermark. Delegates to the single
    /// shared classification list ([`crate::event_class::is_content_event`])
    /// so the wire predicate and SQL `IN (...)` list cannot diverge (`2.2-W1-01`).
    pub fn affects_transcript(&self) -> bool {
        crate::event_class::is_content_event(self.type_name())
    }

    /// Stable native entity identity carried by this payload, when it has
    /// one (a tool call, request, plan, goal, task, stream, ...). Used for
    /// correlation and for clients to merge records uniformly.
    pub fn entity_id(&self) -> Option<&str> {
        use BerryEventPayload::*;
        match self {
            MessageSnapshot { stream, .. }
            | MessageDelta { stream, .. }
            | MessageSettled { stream, .. }
            | ThinkingSnapshot { stream, .. }
            | ThinkingDelta { stream, .. }
            | ThinkingSettled { stream, .. } => Some(stream.stream_id.as_str()),
            ToolStarted { tool }
            | ToolUpdated { tool }
            | ToolOutput { tool }
            | ToolDiff { tool }
            | ToolCompleted { tool }
            | ToolFailed { tool }
            | ToolCancelled { tool } => Some(tool.call_id.as_str()),
            PermissionRequested { request } => Some(request.request_id.as_str()),
            PermissionResolved { request_id, .. } | PermissionCancelled { request_id, .. } => {
                Some(request_id.as_str())
            }
            QuestionRequested { question } => Some(question.request_id.as_str()),
            QuestionResolved { request_id, .. } | QuestionCancelled { request_id, .. } => {
                Some(request_id.as_str())
            }
            PlanUpdated { plan } => Some(plan.plan_id.as_str()),
            PlanRemoved { plan_id } => Some(plan_id.as_str()),
            GoalUpdated { goal } => Some(goal.goal_id.as_str()),
            GoalCleared { goal_id, .. } => goal_id.as_deref(),
            SubagentStarted { subagent }
            | SubagentUpdated { subagent }
            | SubagentCompleted { subagent }
            | SubagentFailed { subagent }
            | SubagentCancelled { subagent } => Some(subagent.agent_id.as_str()),
            WorkflowStarted { workflow }
            | WorkflowUpdated { workflow }
            | WorkflowBackgrounded { workflow }
            | WorkflowCompleted { workflow }
            | WorkflowFailed { workflow }
            | WorkflowCancelled { workflow } => Some(workflow.workflow_id.as_str()),
            WorkflowRemoved { workflow_id } => Some(workflow_id.as_str()),
            SessionModelChanged { transition } => Some(transition.switch_id.as_str()),
            BackgroundStarted { task }
            | BackgroundUpdated { task }
            | BackgroundFinished { task }
            | BackgroundAttention { task } => Some(task.task_id.as_str()),
            BackgroundLost { task_id, .. } => Some(task_id.as_str()),
            CompactionStarted { compaction_id, .. }
            | CompactionSummary { compaction_id, .. }
            | CompactionCompleted { compaction_id, .. }
            | CompactionFailed { compaction_id, .. } => compaction_id.as_deref(),
            CommandStarted { command_id, .. } | CommandCompleted { command_id, .. } => {
                Some(command_id.as_str())
            }
            ArtifactImage { image_id, .. } => Some(image_id.as_str()),
            ArtifactDiff { call_id, .. } => call_id.as_deref(),
            ArtifactFile { file_id, .. } => Some(file_id.as_str()),
            PromptQueued {
                client_message_id,
                local_id,
                ..
            }
            | PromptConsumed {
                client_message_id,
                local_id,
                ..
            }
            | PromptSteered {
                client_message_id,
                local_id,
                ..
            }
            | PromptCancelled {
                client_message_id,
                local_id,
                ..
            }
            | PromptRequeued {
                client_message_id,
                local_id,
                ..
            }
            | PromptIndeterminate {
                client_message_id,
                local_id,
                ..
            }
            | PromptDeliveryVerified {
                client_message_id,
                local_id,
                ..
            } => client_message_id.as_deref().or(local_id.as_deref()),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_message_delta() {
        let ev = BerryEvent::new(
            "evt_1",
            "sess_1",
            Channel::Transcript,
            BerryEventPayload::MessageDelta {
                stream: StreamRef::text("s1"),
                offset: 12,
                delta: "hello".into(),
                revision: None,
            },
        );
        let json = serde_json::to_string(&ev).unwrap();
        let back: BerryEvent = serde_json::from_str(&json).unwrap();
        assert_eq!(back.event_type(), "message.delta");
        assert_eq!(back.session_id, "sess_1");
        let v: Value = serde_json::from_str(&json).unwrap();
        assert_eq!(v["payload"]["type"], "message.delta");
        assert_eq!(v["payload"]["stream"]["streamId"], "s1");
        assert_eq!(v["payload"]["stream"]["kind"], "text");
        assert_eq!(v["channel"], "transcript");
        assert_eq!(v["source"]["kind"], "system");
    }

    #[test]
    fn roundtrip_all_representative_payloads() {
        let samples = vec![
            BerryEventPayload::TurnStarted {
                trigger: Some("user_prompt".into()),
                started_modes: None,
                model: Some("glm-5.4".into()),
                attempt: Some(1),
            },
            BerryEventPayload::TurnEnded {
                outcome: "completed".into(),
                stop_reason: Some("end_turn".into()),
                num_turns: Some(3),
                duration_ms: Some(1234),
                error: None,
                error_id: None,
                error_kind: None,
                exit_code: None,
                signal: None,
            },
            BerryEventPayload::ToolStarted {
                tool: ToolCallRecord {
                    call_id: "c1".into(),
                    ..Default::default()
                },
            },
            BerryEventPayload::GoalUpdated {
                goal: GoalRecord {
                    goal_id: "g1".into(),
                    objective: "ship it".into(),
                    status: GoalStatus::Complete,
                    ..Default::default()
                },
            },
            BerryEventPayload::WorkflowStarted {
                workflow: WorkflowRecord::default(),
            },
            BerryEventPayload::BackgroundSnapshot {
                tasks: vec![BackgroundTaskRecord::default()],
            },
            BerryEventPayload::PermissionRequested {
                request: PermissionRequestRecord::default(),
            },
            BerryEventPayload::PlanUpdated {
                plan: PlanRecord {
                    plan_id: "p1".into(),
                    ..Default::default()
                },
            },
            BerryEventPayload::PromptQueued {
                client_message_id: Some("cm1".into()),
                local_id: None,
                text: Some("hi".into()),
            },
        ];
        for p in samples {
            let ev = BerryEvent::new("evt_x", "s", Channel::State, p);
            let json = serde_json::to_string(&ev).unwrap();
            let back: BerryEvent = serde_json::from_str(&json).unwrap();
            assert!(!back.event_type().is_empty());
        }
    }

    #[test]
    fn unknown_type_is_tolerated() {
        let raw = r#"{"eventId":"e","sessionId":"s","payload":{"type":"future.thing","x":1}}"#;
        let ev: BerryEvent = serde_json::from_str(raw).unwrap();
        assert_eq!(ev.event_type(), "unknown");
        assert_eq!(ev.schema_version, BERRY_EVENT_SCHEMA_VERSION);
        assert_eq!(ev.channel, Channel::Transcript);
    }

    #[test]
    fn camel_case_wire_shape() {
        let ev = BerryEvent {
            schema_version: 1,
            event_id: "evt_1".into(),
            session_id: "sess".into(),
            turn_id: Some("t1".into()),
            epoch: Some(1),
            seq: Some(7),
            timestamp: 100,
            source_seq: Some(2),
            ingested_at: Some(101),
            source: EventSource {
                kind: SourceKind::Agent,
                agent: Some("claude".into()),
                native_item_id: Some("n1".into()),
                ..Default::default()
            },
            parent_event_id: None,
            correlation_id: Some("corr".into()),
            channel: Channel::Transcript,
            origin: Some(Origin::Live),
            payload: BerryEventPayload::MessageSettled {
                stream: StreamRef::text("s1"),
                item_id: Some("m1".into()),
                final_text: "done".into(),
                supersedes_stream_id: None,
            },
        };
        let v = serde_json::to_value(&ev).unwrap();
        assert_eq!(v["schemaVersion"], 1);
        assert_eq!(v["eventId"], "evt_1");
        assert_eq!(v["source"]["nativeItemId"], "n1");
        assert_eq!(v["origin"], "live");
        assert_eq!(v["payload"]["itemId"], "m1");
        assert_eq!(v["payload"]["finalText"], "done");
    }

    #[test]
    fn legacy_events_without_new_fields_still_decode() {
        // An event stored before the polished fields existed must keep
        // decoding (missing optional fields default, unknown extra ignored).
        let raw = r#"{
            "schemaVersion": 1,
            "eventId": "evt_old",
            "sessionId": "sess_old",
            "timestamp": 5,
            "source": {"kind": "agent", "agent": "claude"},
            "channel": "transcript",
            "payload": {"type": "message.settled", "stream": {"streamId":"s1","kind":"text"}, "finalText": "hi"}
        }"#;
        let event: BerryEvent = serde_json::from_str(raw).unwrap();
        assert_eq!(event.event_type(), "message.settled");
        assert!(event.source.native_type.is_none());
        assert!(event.source.phase.is_none());
    }

    #[test]
    fn new_source_fields_and_events_roundtrip() {
        let mut event = BerryEvent::new(
            "evt_cfg",
            "s1",
            Channel::State,
            BerryEventPayload::SessionConfigChanged {
                config: SessionConfigRecord {
                    model: Some("glm-5.4".into()),
                    reasoning_effort: Some("high".into()),
                    reason: Some("init".into()),
                    ..Default::default()
                },
            },
        );
        event.source.native_type = Some("system/init".into());
        event.source.model = Some("glm-5.4".into());
        event.source.provider = Some("relay".into());
        event.source.phase = Some("final_answer".into());
        let json = serde_json::to_string(&event).unwrap();
        let back: BerryEvent = serde_json::from_str(&json).unwrap();
        assert_eq!(back.event_type(), "session.config.changed");
        assert_eq!(back.source.native_type.as_deref(), Some("system/init"));
        assert_eq!(back.source.model.as_deref(), Some("glm-5.4"));
        assert_eq!(back.source.provider.as_deref(), Some("relay"));
        assert_eq!(back.source.phase.as_deref(), Some("final_answer"));

        let payloads = vec![
            BerryEventPayload::SessionCommandsChanged {
                catalog: SessionCatalogRecord {
                    commands: vec![SessionCommandRecord {
                        name: "compact".into(),
                        ..Default::default()
                    }],
                    tools: vec!["Bash".into()],
                    ..Default::default()
                },
            },
            BerryEventPayload::UsageThinking {
                tokens: 42,
                delta: Some(3),
                model: Some("glm-5.4".into()),
            },
            BerryEventPayload::CommandStarted {
                command_id: "c1".into(),
                name: "compact".into(),
                args: None,
                source: Some("slash".into()),
            },
            BerryEventPayload::CommandCompleted {
                command_id: "c1".into(),
                name: Some("compact".into()),
                outcome: "success".into(),
                output: None,
                source_event_seq: Some(7),
            },
        ];
        for payload in payloads {
            let expected = payload.type_name().to_string();
            let ev = BerryEvent::new("evt_p", "s", Channel::State, payload);
            let back: BerryEvent =
                serde_json::from_str(&serde_json::to_string(&ev).unwrap()).unwrap();
            assert_eq!(back.event_type(), expected);
        }
    }

    #[test]
    fn payload_helpers_classify_new_families() {
        let cfg = BerryEventPayload::SessionConfigChanged {
            config: SessionConfigRecord::default(),
        };
        assert_eq!(cfg.default_channel(), Channel::State);
        assert!(!cfg.affects_transcript());
        let cmd = BerryEventPayload::CommandCompleted {
            command_id: "c1".into(),
            name: None,
            outcome: "success".into(),
            output: None,
            source_event_seq: None,
        };
        assert!(cmd.affects_transcript());
        assert_eq!(cmd.entity_id(), Some("c1"));
        let permission = BerryEventPayload::PermissionRequested {
            request: PermissionRequestRecord {
                request_id: "perm-1".into(),
                tool_call_id: Some("call-1".into()),
                ..Default::default()
            },
        };
        assert!(permission.durable_while_idle());
        assert_eq!(permission.default_channel(), Channel::Control);
        assert_eq!(permission.entity_id(), Some("perm-1"));
        let tool = BerryEventPayload::ToolCompleted {
            tool: ToolCallRecord {
                call_id: "call-1".into(),
                ..Default::default()
            },
        };
        assert_eq!(tool.default_channel(), Channel::Transcript);
        assert_eq!(tool.entity_id(), Some("call-1"));
        assert!(!tool.durable_while_idle());
        let usage = BerryEventPayload::UsageThinking {
            tokens: 1,
            delta: None,
            model: None,
        };
        assert_eq!(usage.default_channel(), Channel::Transcript);
        assert_eq!(usage.entity_id(), None);
    }

    #[test]
    fn records_tolerate_extra_fields_and_keep_unknowns() {
        let mut extra = serde_json::Map::new();
        extra.insert("vendorFlag".into(), serde_json::json!(true));
        let config = SessionConfigRecord {
            model: Some("m".into()),
            extra,
            ..Default::default()
        };
        let value = serde_json::to_value(&config).unwrap();
        assert_eq!(value["vendorFlag"], true);
        let back: SessionConfigRecord = serde_json::from_value(value).unwrap();
        assert_eq!(back.model.as_deref(), Some("m"));
        assert_eq!(back.extra.get("vendorFlag"), Some(&serde_json::json!(true)));
    }
    #[test]
    fn affects_transcript_delegates_to_the_shared_content_event_list() {
        use crate::event_class::is_content_event;
        let payloads = vec![
            BerryEventPayload::MessageSettled {
                stream: StreamRef::text("s1"),
                item_id: None,
                final_text: "hi".into(),
                supersedes_stream_id: None,
            },
            BerryEventPayload::Notice {
                severity: None,
                title: None,
                description: None,
                message: Some("m".into()),
                code: None,
                source: None,
                data: None,
                in_transcript: None,
            },
            BerryEventPayload::CommandCompleted {
                command_id: "c1".into(),
                name: None,
                outcome: "success".into(),
                output: None,
                source_event_seq: None,
            },
            BerryEventPayload::BackgroundStarted {
                task: BackgroundTaskRecord::default(),
            },
            BerryEventPayload::SubagentStarted {
                subagent: SubagentRecord::default(),
            },
            BerryEventPayload::WorkflowUpdated {
                workflow: WorkflowRecord::default(),
            },
            BerryEventPayload::SessionConfigChanged {
                config: SessionConfigRecord::default(),
            },
            BerryEventPayload::TurnStarted {
                trigger: None,
                started_modes: None,
                model: None,
                attempt: None,
            },
        ];
        for payload in payloads {
            assert_eq!(
                payload.affects_transcript(),
                is_content_event(payload.type_name()),
                "{} must use the single shared content list",
                payload.type_name()
            );
        }
        // New status/progress families are not transcript content even though
        // they change session state.
        for payload in [
            BerryEventPayload::BackgroundUpdated {
                task: BackgroundTaskRecord::default(),
            },
            BerryEventPayload::SubagentUpdated {
                subagent: SubagentRecord::default(),
            },
            BerryEventPayload::WorkflowStarted {
                workflow: WorkflowRecord::default(),
            },
        ] {
            assert!(!payload.affects_transcript());
        }
    }
}
