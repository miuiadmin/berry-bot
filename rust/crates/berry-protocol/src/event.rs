//! `BerryEvent`: the one unified event envelope and its payload taxonomy.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::records::*;

pub const BERRY_EVENT_SCHEMA_VERSION: u16 = 1;
/// Wire `content.type` value used by legacy-compatible transports.
pub const BERRY_UNIFIED_EVENT_CONTENT_TYPE: &str = "berry-event";

fn default_schema_version() -> u16 {
    BERRY_EVENT_SCHEMA_VERSION
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Channel {
    #[default]
    Transcript,
    State,
    Control,
    Diagnostic,
}

impl Channel {
    pub fn as_str(&self) -> &'static str {
        match self {
            Channel::Transcript => "transcript",
            Channel::State => "state",
            Channel::Control => "control",
            Channel::Diagnostic => "diagnostic",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Origin {
    Live,
    Replay,
}

impl Origin {
    pub fn as_str(&self) -> &'static str {
        match self {
            Origin::Live => "live",
            Origin::Replay => "replay",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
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
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub backend: Option<String>,
    #[serde(default)]
    pub native_session_id: Option<String>,
    #[serde(default)]
    pub native_turn_id: Option<String>,
    #[serde(default)]
    pub native_item_id: Option<String>,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub parent_agent_id: Option<String>,
    #[serde(default)]
    pub producer_kind: Option<String>,
    #[serde(default)]
    pub attempt: Option<u32>,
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
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub epoch: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
    #[serde(default)]
    pub timestamp: i64,
    #[serde(default)]
    pub source_seq: Option<i64>,
    #[serde(default)]
    pub ingested_at: Option<i64>,
    #[serde(default)]
    pub source: EventSource,
    #[serde(default)]
    pub parent_event_id: Option<String>,
    #[serde(default)]
    pub correlation_id: Option<String>,
    #[serde(default)]
    pub channel: Channel,
    #[serde(default)]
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
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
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
    #[serde(rename = "session.title.changed")]
    SessionTitleChanged { title: String },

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
        #[serde(default)]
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
    UsageRoundSummary { summary: Value },
    #[serde(rename = "usage.rate_limit")]
    UsageRateLimit { info: Value },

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
    },

    // ---- context compaction ---------------------------------------------
    #[serde(rename = "context.compaction.started")]
    CompactionStarted {
        #[serde(default)]
        compaction_id: Option<String>,
        #[serde(default)]
        trigger: Option<String>,
    },
    #[serde(rename = "context.compaction.summary")]
    CompactionSummary {
        #[serde(default)]
        compaction_id: Option<String>,
        summary: String,
    },
    #[serde(rename = "context.compaction.completed")]
    CompactionCompleted {
        #[serde(default)]
        compaction_id: Option<String>,
        #[serde(default)]
        tokens_before: Option<i64>,
        #[serde(default)]
        tokens_after: Option<i64>,
    },
    #[serde(rename = "context.compaction.failed")]
    CompactionFailed {
        #[serde(default)]
        compaction_id: Option<String>,
        error: String,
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
    #[serde(rename = "prompt.wait_changed")]
    PromptWaitChanged {
        #[serde(default)]
        session_id: Option<String>,
        #[serde(default)]
        waiting: Option<bool>,
        #[serde(default)]
        reason: Option<String>,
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
            SessionTitleChanged { .. } => "session.title.changed",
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
}
