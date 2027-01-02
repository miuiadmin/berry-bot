//! Derived read-only views for UI / FFI: [`SessionView`] and
//! [`ClientSnapshot`]. Both are plain serde data (owned, no references into
//! the live state).

use berry_protocol::{
    BackgroundTaskRecord, CommandRunRecord, EventCursor, GoalRecord, NoticeRecord,
    PermissionRequestRecord, PlanRecord, QuestionRecord, SessionCatalogRecord, SessionConfigRecord,
    SessionStatus, SubagentRecord, ToolCallRecord, UsageRecord, WorkflowRecord,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::state::{
    ClientState, CompactionItem, ConnectionState, DiffArtifact, ErrorEntry, FileArtifact,
    GoalCommandInfo, ImageArtifact, NoticeItem, PromptState, PromptWaitState, SessionModeInfo,
    SessionState, StreamBuffer, TimelineMessage, TurnState,
};

/// Read-only view of one session. Fields are deterministically ordered:
/// messages/notices/errors/compactions in arrival order; streams sorted by
/// `streamId`; tools in first-seen order; everything else sorted by its id
/// (or `startedAt` for workflows).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub session_id: String,
    #[serde(default)]
    pub epoch: i64,
    #[serde(default)]
    pub cursor: Option<EventCursor>,
    #[serde(default)]
    pub last_seq: i64,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub mode: Option<SessionModeInfo>,
    #[serde(default)]
    pub config: Option<SessionConfigRecord>,
    #[serde(default)]
    pub catalog: Option<SessionCatalogRecord>,
    #[serde(default)]
    pub commands: Vec<CommandRunRecord>,
    #[serde(default)]
    pub needs_resync: bool,
    #[serde(default)]
    pub resync_reason: Option<String>,

    /// Finalized timeline: assistant text (`kind = "message"`), thinking
    /// blocks (`kind = "thinking"`) and locally-known user prompts.
    #[serde(default)]
    pub messages: Vec<TimelineMessage>,
    /// Streams currently streaming (display text).
    #[serde(default)]
    pub streams: Vec<StreamBuffer>,
    /// Tool calls in first-seen order (merged records).
    #[serde(default)]
    pub tools: Vec<ToolCallRecord>,
    /// Pending permission requests (awaiting user decision).
    #[serde(default)]
    pub pending_permissions: Vec<PermissionRequestRecord>,
    #[serde(default)]
    pub questions: Vec<QuestionRecord>,
    #[serde(default)]
    pub plan: Option<PlanRecord>,
    #[serde(default)]
    pub goal: Option<GoalRecord>,
    /// Recent `goal.command` history in arrival order (bounded client-side
    /// only by the event log; the hub projection keeps the last 50).
    #[serde(default)]
    pub goal_commands: Vec<GoalCommandInfo>,
    #[serde(default)]
    pub workflows: Vec<WorkflowRecord>,
    #[serde(default)]
    pub background: Vec<BackgroundTaskRecord>,
    #[serde(default)]
    pub subagents: Vec<SubagentRecord>,
    #[serde(default)]
    pub usage: Option<UsageRecord>,
    #[serde(default)]
    pub usage_round_summaries: Vec<Value>,
    #[serde(default)]
    pub rate_limit: Option<Value>,
    #[serde(default)]
    pub active_turn: Option<TurnState>,
    #[serde(default)]
    pub turns: Vec<TurnState>,
    #[serde(default)]
    pub errors: Vec<ErrorEntry>,
    #[serde(default)]
    pub notices: Vec<NoticeItem>,
    #[serde(default)]
    pub compactions: Vec<CompactionItem>,
    #[serde(default)]
    pub prompts: Vec<PromptState>,
    #[serde(default)]
    pub waiting: Option<PromptWaitState>,
    #[serde(default)]
    pub images: Vec<ImageArtifact>,
    #[serde(default)]
    pub diffs: Vec<DiffArtifact>,
    #[serde(default)]
    pub files: Vec<FileArtifact>,
    /// Unified derived session status (W5-6): summary line, counts, active
    /// items, waiting and active notices.
    #[serde(default)]
    pub status: SessionStatus,
    /// Unified derived notice records (W5-6) in chronological order.
    #[serde(default)]
    pub notice_records: Vec<NoticeRecord>,
}

/// Full client snapshot handed to UI shells / FFI: connection state plus one
/// [`SessionView`] per known session (sorted by `sessionId`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientSnapshot {
    pub connection: ConnectionState,
    pub sessions: Vec<SessionView>,
}

impl SessionState {
    /// Build the read-only view of this session.
    pub fn to_view(&self) -> SessionView {
        let rebuilt_projection;
        let projection = if self.projection_ready {
            &self.projection
        } else {
            let mut rebuilt = self.clone();
            rebuilt.rebuild_projection_from_mirrors();
            rebuilt_projection = rebuilt.projection;
            &rebuilt_projection
        };
        let mut streams: Vec<StreamBuffer> = self.streams.values().cloned().collect();
        streams.sort_by(|a, b| a.stream_id.cmp(&b.stream_id));

        let mut tools: Vec<ToolCallRecord> = Vec::with_capacity(self.tools.len());
        let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for id in &self.tools_order {
            if let Some(tool) = self.tools.get(id)
                && seen.insert(id.as_str())
            {
                tools.push(tool.clone());
            }
        }
        let mut leftovers: Vec<&ToolCallRecord> = self
            .tools
            .iter()
            .filter(|(id, _)| !seen.contains(id.as_str()))
            .map(|(_, tool)| tool)
            .collect();
        leftovers.sort_by(|a, b| a.call_id.cmp(&b.call_id));
        tools.extend(leftovers.into_iter().cloned());

        let mut pending_permissions: Vec<PermissionRequestRecord> =
            self.permissions.values().cloned().collect();
        pending_permissions.sort_by(|a, b| a.request_id.cmp(&b.request_id));

        let mut questions: Vec<QuestionRecord> = self.questions.values().cloned().collect();
        questions.sort_by(|a, b| a.request_id.cmp(&b.request_id));

        let mut workflows: Vec<WorkflowRecord> = self.workflows.values().cloned().collect();
        workflows.sort_by(|a, b| {
            a.started_at
                .unwrap_or(i64::MAX)
                .cmp(&b.started_at.unwrap_or(i64::MAX))
                .then_with(|| a.workflow_id.cmp(&b.workflow_id))
        });

        let mut background: Vec<BackgroundTaskRecord> = self.background.values().cloned().collect();
        background.sort_by(|a, b| a.task_id.cmp(&b.task_id));

        let mut subagents: Vec<SubagentRecord> = self.subagents.values().cloned().collect();
        subagents.sort_by(|a, b| a.agent_id.cmp(&b.agent_id));

        let mut prompts: Vec<PromptState> = self.prompts.values().cloned().collect();
        prompts.sort_by(|a, b| a.key.cmp(&b.key));

        SessionView {
            session_id: self.session_id.clone(),
            epoch: self.epoch,
            cursor: self.cursor,
            last_seq: self.last_seq,
            title: self.title.clone(),
            state: self.state.clone(),
            mode: self.mode.clone(),
            config: self.config.clone(),
            catalog: self.catalog.clone(),
            commands: self.commands.clone(),
            needs_resync: self.needs_resync,
            resync_reason: self.resync_reason.clone(),
            messages: self.messages.clone(),
            streams,
            tools,
            pending_permissions,
            questions,
            plan: self.plan.clone(),
            goal: self.goal.clone(),
            goal_commands: self.goal_commands.clone(),
            workflows,
            background,
            subagents,
            usage: self.usage.clone(),
            usage_round_summaries: self.usage_round_summaries.clone(),
            rate_limit: self.rate_limit.clone(),
            active_turn: self.active_turn.clone(),
            turns: self.turns.clone(),
            errors: self.errors.clone(),
            notices: self.notices.clone(),
            compactions: self.compactions.clone(),
            prompts,
            waiting: self.waiting.clone(),
            images: self.images.clone(),
            diffs: self.diffs.clone(),
            files: self.files.clone(),
            status: {
                let mut derived = projection.status_state(
                    Some(self.session_id.clone()),
                    Some(self.epoch),
                    self.status_state.notices.clone(),
                );
                derived.updated_at = derived.updated_at.max(self.status_state.updated_at);
                derived.last_visible_progress_at = derived
                    .last_visible_progress_at
                    .or(self.status_state.last_visible_progress_at);
                derived.snapshot()
            },
            notice_records: {
                let mut records = self.status_state.notices.all_records();
                records.sort_by(|a, b| {
                    a.created_at
                        .cmp(&b.created_at)
                        .then_with(|| a.notice_id.cmp(&b.notice_id))
                });
                records
            },
        }
    }
}

impl ClientState {
    /// Build a full read-only snapshot of the client state.
    pub fn snapshot(&self) -> ClientSnapshot {
        let mut sessions: Vec<SessionView> =
            self.sessions.values().map(SessionState::to_view).collect();
        sessions.sort_by(|a, b| a.session_id.cmp(&b.session_id));
        ClientSnapshot {
            connection: self.connection.clone(),
            sessions,
        }
    }

    /// View of one session, if known.
    pub fn session_view(&self, session_id: &str) -> Option<SessionView> {
        self.sessions.get(session_id).map(SessionState::to_view)
    }
}
