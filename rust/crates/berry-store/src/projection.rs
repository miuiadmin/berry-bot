//! Pure event → `session_state` projection (B-11 / D-04..D-12).
//!
//! [`SessionStateProjection`] folds a session's current-epoch `BerryEvent`s in
//! append order into the typed state persisted in the `session_state` table and
//! returned in `GET /api/v1/sessions/{id}/snapshot` (`state` field). The merge
//! rules mirror the client-core reducer (`berry-client-core::state`) so a
//! snapshot rebuilt from the event log matches the hub projection, with two
//! hub-specific additions:
//!
//! - **D-12 folding**: repeated `error.occurred` / `notice` events are folded
//!   (same id or same fingerprint replaces the existing entry instead of
//!   appending) and every display list is bounded (`MAX_PROJECTED_*`), so a
//!   retry loop cannot grow `session_state` without bound.
//! - **Turn-boundary hygiene**: `background.finished` implies
//!   `failed` when `exitCode != 0`, `background.attention` implies
//!   `needsUserAction = true` + `status = "waiting"`, matching the client.
//!
//! The projection is applied inside the same transaction as the event insert
//! (`Store::append_event*`), so persisted state can never drift from the log.

use berry_protocol::{
    BackgroundTaskRecord, BerryEvent, BerryEventPayload, CommandRunRecord, ErrorRecord, GoalRecord,
    PermissionRequestRecord, PlanRecord, QuestionRecord, SessionCatalogRecord, SessionConfigRecord,
    SubagentRecord, ToolCallRecord, ToolStatus, UsageRecord, WorkflowRecord,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Upper bounds for folded/unbounded event families in `session_state`.
pub const MAX_PROJECTED_ERRORS: usize = 50;
pub const MAX_PROJECTED_NOTICES: usize = 50;
pub const MAX_PROJECTED_COMPACTIONS: usize = 50;
pub const MAX_PROJECTED_GOAL_COMMANDS: usize = 50;
pub const MAX_PROJECTED_USAGE_ROUND_SUMMARIES: usize = 100;
pub const MAX_PROJECTED_TURNS: usize = 100;
pub const MAX_PROJECTED_THREADS: usize = 200;
pub const MAX_PROJECTED_ARTIFACTS: usize = 100;
pub const MAX_PROJECTED_COMMANDS: usize = 100;

fn ts_opt(timestamp: i64) -> Option<i64> {
    if timestamp == 0 {
        None
    } else {
        Some(timestamp)
    }
}

fn resolve_turn_id(event: &BerryEvent) -> String {
    event
        .turn_id
        .clone()
        .or_else(|| event.source.native_turn_id.clone())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("turn_{}", event.event_id))
}

fn truncate_front<T>(items: &mut Vec<T>, max: usize) {
    if items.len() > max {
        let excess = items.len() - max;
        items.drain(0..excess);
    }
}

// ---------------------------------------------------------------------------
// Projection sub-records
// ---------------------------------------------------------------------------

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
    fn merge(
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
    #[serde(default)]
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

/// One turn (active or ended), mirroring the client-core `TurnState`.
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

/// Optimistic prompt delivery state (`prompt.*` events).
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
    pub status: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub verdict: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
}

/// Prompt-wait state (`prompt.wait_changed`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WaitEntry {
    #[serde(default)]
    pub waiting: bool,
    #[serde(default)]
    pub reason: Option<String>,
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

/// The full persisted projection of one session's current-epoch event log.
///
/// Field names mirror the client-core `SessionView` so a client can overlay a
/// hub snapshot `state` onto its derived view.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionStateProjection {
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
}

/// Whether an event can change the persisted `session_state` projection.
/// Timeline-only events (stream snapshots/deltas, settled messages, title
/// changes, task notices, unknown) are no-ops in
/// [`SessionStateProjection::apply`]; the append path skips the projection
/// load/save for them — a streaming delta burst must not rewrite a
/// megabyte-sized state row for every delta.
pub fn projection_affected(payload: &BerryEventPayload) -> bool {
    !matches!(
        payload,
        BerryEventPayload::SessionTitleChanged { .. }
            | BerryEventPayload::MessageSnapshot { .. }
            | BerryEventPayload::MessageDelta { .. }
            | BerryEventPayload::MessageSettled { .. }
            | BerryEventPayload::ThinkingSnapshot { .. }
            | BerryEventPayload::ThinkingDelta { .. }
            | BerryEventPayload::ThinkingSettled { .. }
            | BerryEventPayload::SessionTasksChanged { .. }
            | BerryEventPayload::Unknown
    )
}

fn upsert_command(commands: &mut Vec<CommandRunRecord>, record: CommandRunRecord) {
    if let Some(existing) = commands
        .iter_mut()
        .find(|item| item.command_id == record.command_id)
    {
        *existing = record;
    } else {
        commands.push(record);
    }
    truncate_front(commands, MAX_PROJECTED_COMMANDS);
}

impl SessionStateProjection {
    /// Fold the events of a session's current epoch (ascending `seq` order).
    pub fn rebuild_from_events<'a>(events: impl IntoIterator<Item = &'a BerryEvent>) -> Self {
        let mut projection = Self::default();
        for event in events {
            projection.apply(event);
        }
        projection
    }

    /// Apply one event. Never panics; unknown/irrelevant payloads are ignored.
    pub fn apply(&mut self, event: &BerryEvent) {
        use BerryEventPayload::*;
        match &event.payload {
            // ---- lifecycle -----------------------------------------------
            SessionStateChanged { state } => {
                self.state = Some(state.clone());
            }
            SessionModeChanged {
                mode,
                permission_mode,
                interaction_mode,
            } => {
                let info = self.mode.get_or_insert_with(SessionModeState::default);
                info.merge(
                    mode.as_ref(),
                    permission_mode.as_ref(),
                    interaction_mode.as_ref(),
                );
            }
            SessionConfigChanged { config } => {
                let snapshot = self.config.get_or_insert_default();
                snapshot.merge_from(config);
                let info = self.mode.get_or_insert_with(SessionModeState::default);
                if let Some(permission) = config.permission_mode.as_ref() {
                    info.permission_mode = Some(permission.clone());
                }
                if let Some(interaction) = config.interaction_mode.as_ref() {
                    info.interaction_mode = Some(interaction.clone());
                }
                if let Some(model) = config.model.as_ref() {
                    if let Some(turn) = self.active_turn.as_mut() {
                        if turn.model.is_none() {
                            turn.model = Some(model.clone());
                        }
                    }
                }
            }
            SessionCommandsChanged { catalog } => {
                self.catalog = Some(catalog.clone());
            }
            CommandStarted {
                command_id,
                name,
                args,
                source,
            } => {
                upsert_command(
                    &mut self.commands,
                    CommandRunRecord {
                        command_id: command_id.clone(),
                        name: Some(name.clone()),
                        args: args.clone(),
                        source: source.clone(),
                        outcome: Some("running".to_string()),
                        started_at: ts_opt(event.timestamp),
                        timestamp: ts_opt(event.timestamp),
                        seq: event.seq,
                        ..Default::default()
                    },
                );
            }
            CommandCompleted {
                command_id,
                name,
                outcome,
                output,
                source_event_seq,
            } => {
                let mut record = self
                    .commands
                    .iter()
                    .find(|item| item.command_id == *command_id)
                    .cloned()
                    .unwrap_or_else(|| CommandRunRecord {
                        command_id: command_id.clone(),
                        ..Default::default()
                    });
                if record.name.is_none() {
                    record.name = name.clone();
                }
                record.outcome = Some(outcome.clone());
                if output.is_some() {
                    record.output = output.clone();
                }
                if source_event_seq.is_some() {
                    record.source_event_seq = *source_event_seq;
                }
                record.completed_at = ts_opt(event.timestamp);
                record.timestamp = ts_opt(event.timestamp);
                record.seq = event.seq;
                upsert_command(&mut self.commands, record);
            }
            TurnStarted {
                trigger,
                started_modes,
                model,
                attempt,
            } => {
                let turn_id = resolve_turn_id(event);
                let mut turn = match self.active_turn.take() {
                    Some(existing) if existing.turn_id == turn_id => existing,
                    _ => TurnEntry {
                        turn_id,
                        ..Default::default()
                    },
                };
                if turn.started_at.is_none() {
                    turn.started_at = ts_opt(event.timestamp);
                }
                if trigger.is_some() {
                    turn.trigger = trigger.clone();
                }
                if model.is_some() {
                    turn.model = model.clone();
                }
                if attempt.is_some() {
                    turn.attempt = *attempt;
                }
                if started_modes.is_some() {
                    turn.started_modes = started_modes.clone();
                }
                if turn.status.is_none() {
                    turn.status = Some("running".to_string());
                }
                self.active_turn = Some(turn);
            }
            TurnUpdated { status, data } => {
                let turn_id = event
                    .turn_id
                    .clone()
                    .or_else(|| self.active_turn.as_ref().map(|t| t.turn_id.clone()))
                    .filter(|id| !id.is_empty())
                    .unwrap_or_else(|| format!("turn_{}", event.event_id));
                if self.active_turn.is_none() {
                    self.active_turn = Some(TurnEntry {
                        turn_id,
                        started_at: ts_opt(event.timestamp),
                        ..Default::default()
                    });
                }
                if let Some(turn) = self.active_turn.as_mut() {
                    if status.is_some() {
                        turn.status = status.clone();
                    }
                    if data.is_some() {
                        turn.data = data.clone();
                    }
                }
            }
            TurnEnded {
                outcome,
                stop_reason,
                num_turns,
                duration_ms,
                error,
            } => {
                let fallback_id = resolve_turn_id(event);
                let mut turn = self.active_turn.take().unwrap_or_else(|| TurnEntry {
                    turn_id: fallback_id.clone(),
                    ..Default::default()
                });
                if turn.turn_id.is_empty() {
                    turn.turn_id = fallback_id;
                }
                turn.ended_at = ts_opt(event.timestamp);
                turn.outcome = Some(outcome.clone());
                if stop_reason.is_some() {
                    turn.stop_reason = stop_reason.clone();
                }
                if num_turns.is_some() {
                    turn.num_turns = *num_turns;
                }
                if duration_ms.is_some() {
                    turn.duration_ms = *duration_ms;
                }
                if error.is_some() {
                    turn.error = error.clone();
                }
                self.turns.push(turn);
                truncate_front(&mut self.turns, MAX_PROJECTED_TURNS);
                // A tool cannot still be doing foreground work once its turn
                // is over: the adapter hands whatever is left open to the
                // background axis (`background.started`), and a tool record
                // left open here kept the session's list row spinning for
                // good (2026-12-29).
                let ended_at = ts_opt(event.timestamp);
                for tool in &mut self.tools {
                    if !is_terminal_tool_status(tool.status) {
                        tool.status = ToolStatus::Cancelled;
                        if tool.completed_at.is_none() {
                            tool.completed_at = ended_at;
                        }
                        if tool.status_detail.is_none() {
                            tool.status_detail = Some("turn ended".to_string());
                        }
                    }
                }
            }

            // ---- permissions / questions ---------------------------------
            PermissionRequested { request } => {
                self.upsert_permission(request);
            }
            PermissionResolved { request_id, .. } | PermissionCancelled { request_id, .. } => {
                self.pending_permissions
                    .retain(|request| request.request_id != *request_id);
            }
            QuestionRequested { question } => {
                self.upsert_question(question);
            }
            QuestionResolved { request_id, .. } | QuestionCancelled { request_id, .. } => {
                self.questions
                    .retain(|question| question.request_id != *request_id);
            }

            // ---- plans ---------------------------------------------------
            PlanUpdated { plan } => {
                self.plan = Some(plan.clone());
            }
            PlanRemoved { plan_id } => {
                let matches = match &self.plan {
                    Some(current) => plan_id.is_empty() || current.plan_id == *plan_id,
                    None => false,
                };
                if matches {
                    self.plan = None;
                }
            }

            // ---- goals ---------------------------------------------------
            GoalUpdated { goal } => {
                self.goal = Some(goal.clone());
            }
            GoalCleared { goal_id, .. } => {
                let stale = match (&self.goal, goal_id) {
                    (Some(current), Some(id)) if !id.is_empty() => current.goal_id != *id,
                    _ => false,
                };
                if !stale {
                    self.goal = None;
                }
            }
            GoalCommand {
                action,
                objective,
                executed_locally,
            } => {
                self.goal_commands.push(GoalCommandEntry {
                    action: action.clone(),
                    objective: objective.clone(),
                    executed_locally: *executed_locally,
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                    event_id: Some(event.event_id.clone()),
                });
                truncate_front(&mut self.goal_commands, MAX_PROJECTED_GOAL_COMMANDS);
            }

            // ---- workflows -----------------------------------------------
            WorkflowStarted { workflow } => {
                self.apply_workflow(event, workflow, "running");
            }
            WorkflowUpdated { workflow } => {
                self.apply_workflow(event, workflow, "");
            }
            WorkflowBackgrounded { workflow } => {
                self.apply_workflow(event, workflow, "backgrounded");
            }
            WorkflowCompleted { workflow } => {
                self.apply_workflow(event, workflow, "completed");
            }
            WorkflowFailed { workflow } => {
                self.apply_workflow(event, workflow, "failed");
            }
            WorkflowCancelled { workflow } => {
                self.apply_workflow(event, workflow, "cancelled");
            }
            WorkflowRemoved { workflow_id } => {
                self.workflows
                    .retain(|workflow| workflow.workflow_id != *workflow_id);
            }

            // ---- background tasks ----------------------------------------
            BackgroundStarted { task } => {
                self.apply_background(event, task, Some("running"), false);
            }
            BackgroundUpdated { task } => {
                self.apply_background(event, task, None, false);
            }
            BackgroundFinished { task } => {
                let implied = if task.exit_code.map(|code| code != 0).unwrap_or(false) {
                    "failed"
                } else {
                    "completed"
                };
                self.apply_background(event, task, Some(implied), false);
            }
            BackgroundAttention { task } => {
                self.apply_background(event, task, Some("waiting"), true);
            }
            BackgroundSnapshot { tasks } => {
                self.background.clear();
                for task in tasks {
                    self.upsert_background(task.clone());
                }
                self.sort_background();
            }
            BackgroundLost { task_id, .. } => {
                self.background.retain(|task| task.task_id != *task_id);
            }

            // ---- subagents -----------------------------------------------
            SubagentStarted { subagent } => {
                self.apply_subagent(subagent, "running");
            }
            SubagentUpdated { subagent } => {
                self.apply_subagent(subagent, "");
            }
            SubagentCompleted { subagent } => {
                self.apply_subagent(subagent, "completed");
            }
            SubagentFailed { subagent } => {
                self.apply_subagent(subagent, "failed");
            }
            SubagentCancelled { subagent } => {
                self.apply_subagent(subagent, "cancelled");
            }

            // ---- usage ---------------------------------------------------
            UsageUpdated { usage } => {
                self.usage = Some(usage.clone());
            }
            UsageThinking {
                tokens,
                delta: _,
                model,
            } => {
                let usage = self.usage.get_or_insert_with(UsageRecord::default);
                usage.thought_tokens = Some(*tokens);
                if usage.model.is_none() && model.is_some() {
                    usage.model = model.clone();
                }
            }
            UsageRoundSummary { summary } => {
                self.usage_round_summaries.push(summary.clone());
                truncate_front(
                    &mut self.usage_round_summaries,
                    MAX_PROJECTED_USAGE_ROUND_SUMMARIES,
                );
            }
            UsageRateLimit { info } => {
                self.rate_limit = Some(info.clone());
            }

            // ---- errors / notices (D-12 folded) --------------------------
            ErrorOccurred { error } => {
                self.upsert_error_entry(error, event);
            }
            ErrorRetry {
                error,
                attempt,
                max_attempts,
                retry_after_ms,
            } => {
                self.apply_error_retry(
                    event,
                    error.as_ref(),
                    *attempt,
                    *max_attempts,
                    *retry_after_ms,
                );
            }
            ErrorResolved { error_id } => match error_id {
                Some(id) if !id.is_empty() => {
                    for entry in &mut self.errors {
                        if entry.error.id == *id {
                            entry.resolved = true;
                        }
                    }
                }
                _ => {
                    for entry in &mut self.errors {
                        entry.resolved = true;
                    }
                }
            },
            Notice {
                severity,
                title,
                description,
                message,
                code,
                source,
                data,
                // Whether the line is kept in the conversation is the
                // timeline's to carry; the session's notice list holds all.
                in_transcript: _,
            } => {
                self.push_notice(NoticeEntry {
                    id: event.event_id.clone(),
                    severity: severity.clone(),
                    title: title.clone(),
                    description: description.clone(),
                    message: message.clone(),
                    code: code.clone(),
                    source: source.clone(),
                    data: data.clone(),
                    timestamp: ts_opt(event.timestamp),
                    turn_id: event.turn_id.clone(),
                    seq: event.seq,
                });
            }

            // ---- context compaction --------------------------------------
            CompactionStarted {
                compaction_id,
                trigger,
                tokens_before,
            } => {
                let idx = self.compaction_slot(compaction_id.as_deref(), event);
                let item = &mut self.compactions[idx];
                if item.compaction_id.is_none() && compaction_id.is_some() {
                    item.compaction_id = compaction_id.clone();
                }
                item.status = "started".to_string();
                if trigger.is_some() {
                    item.trigger = trigger.clone();
                }
                if tokens_before.is_some() {
                    item.tokens_before = *tokens_before;
                }
                if item.started_at.is_none() {
                    item.started_at = ts_opt(event.timestamp);
                }
                item.timestamp = ts_opt(event.timestamp);
                item.seq = event.seq;
                truncate_front(&mut self.compactions, MAX_PROJECTED_COMPACTIONS);
            }
            CompactionSummary {
                compaction_id,
                summary,
            } => {
                let idx = self.compaction_slot(compaction_id.as_deref(), event);
                let item = &mut self.compactions[idx];
                if item.compaction_id.is_none() && compaction_id.is_some() {
                    item.compaction_id = compaction_id.clone();
                }
                item.status = "summary".to_string();
                item.summary = Some(summary.clone());
                item.timestamp = ts_opt(event.timestamp);
                item.seq = event.seq;
                truncate_front(&mut self.compactions, MAX_PROJECTED_COMPACTIONS);
            }
            CompactionCompleted {
                compaction_id,
                tokens_before,
                tokens_after,
                trigger,
                duration_ms,
            } => {
                let idx = self.compaction_slot(compaction_id.as_deref(), event);
                let item = &mut self.compactions[idx];
                if item.compaction_id.is_none() && compaction_id.is_some() {
                    item.compaction_id = compaction_id.clone();
                }
                item.status = "completed".to_string();
                if tokens_before.is_some() {
                    item.tokens_before = *tokens_before;
                }
                if tokens_after.is_some() {
                    item.tokens_after = *tokens_after;
                }
                if trigger.is_some() {
                    item.trigger = trigger.clone();
                }
                if duration_ms.is_some() {
                    item.duration_ms = *duration_ms;
                }
                if item.completed_at.is_none() {
                    item.completed_at = ts_opt(event.timestamp);
                }
                item.timestamp = ts_opt(event.timestamp);
                item.seq = event.seq;
                truncate_front(&mut self.compactions, MAX_PROJECTED_COMPACTIONS);
            }
            CompactionFailed {
                compaction_id,
                error,
            } => {
                let idx = self.compaction_slot(compaction_id.as_deref(), event);
                let item = &mut self.compactions[idx];
                if item.compaction_id.is_none() && compaction_id.is_some() {
                    item.compaction_id = compaction_id.clone();
                }
                item.status = "failed".to_string();
                item.error = Some(error.clone());
                item.timestamp = ts_opt(event.timestamp);
                item.seq = event.seq;
                truncate_front(&mut self.compactions, MAX_PROJECTED_COMPACTIONS);
            }

            // ---- artifacts ------------------------------------------------
            ArtifactImage {
                image_id,
                file_name,
                mime_type,
                source,
                path,
                status,
            } => {
                self.images.push(ImageEntry {
                    image_id: image_id.clone(),
                    file_name: file_name.clone(),
                    mime_type: mime_type.clone(),
                    source: source.clone(),
                    path: path.clone(),
                    status: status.clone(),
                    timestamp: ts_opt(event.timestamp),
                    turn_id: event.turn_id.clone(),
                });
                truncate_front(&mut self.images, MAX_PROJECTED_ARTIFACTS);
            }
            ArtifactDiff {
                call_id,
                path,
                diff,
            } => {
                self.diffs.push(DiffEntry {
                    call_id: call_id.clone(),
                    path: path.clone(),
                    diff: diff.clone(),
                    timestamp: ts_opt(event.timestamp),
                    turn_id: event.turn_id.clone(),
                });
                truncate_front(&mut self.diffs, MAX_PROJECTED_ARTIFACTS);
            }

            // ---- tools ----------------------------------------------------
            ToolStarted { tool } => {
                self.apply_tool(event, tool, Some(ToolStatus::InProgress));
            }
            ToolUpdated { tool } => self.apply_tool(event, tool, None),
            ToolOutput { tool } => self.apply_tool(event, tool, None),
            ToolDiff { tool } => self.apply_tool(event, tool, None),
            ToolCompleted { tool } => {
                self.apply_tool(event, tool, Some(ToolStatus::Completed));
            }
            ToolFailed { tool } => {
                self.apply_tool(event, tool, Some(ToolStatus::Failed));
            }
            ToolCancelled { tool } => {
                self.apply_tool(event, tool, Some(ToolStatus::Cancelled));
            }

            // ---- prompt delivery / queue ---------------------------------
            PromptQueued {
                client_message_id,
                local_id,
                text,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                "queued",
                text.as_deref(),
                None,
                None,
            ),
            PromptConsumed {
                client_message_id,
                local_id,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                "consumed",
                None,
                None,
                None,
            ),
            PromptSteered {
                client_message_id,
                local_id,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                "steered",
                None,
                None,
                None,
            ),
            PromptCancelled {
                client_message_id,
                local_id,
                reason,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                "cancelled",
                None,
                reason.as_deref(),
                None,
            ),
            PromptRequeued {
                client_message_id,
                local_id,
                reason,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                "requeued",
                None,
                reason.as_deref(),
                None,
            ),
            PromptIndeterminate {
                client_message_id,
                local_id,
                reason,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                "indeterminate",
                None,
                reason.as_deref(),
                None,
            ),
            PromptDeliveryVerified {
                client_message_id,
                local_id,
                verdict,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                "delivery_verified",
                None,
                None,
                verdict.as_deref(),
            ),
            // A task's change is no part of the session's state projection.
            SessionTasksChanged { .. } => {}
            PromptWaitChanged {
                session_id,
                waiting,
                reason,
            } => {
                self.waiting = Some(WaitEntry {
                    waiting: waiting.unwrap_or(false),
                    reason: reason.clone(),
                    session_id: session_id
                        .clone()
                        .or_else(|| Some(event.session_id.clone())),
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
            }

            // ---- ignored in session_state (timeline streams/messages) -----
            SessionTitleChanged { .. }
            | MessageSnapshot { .. }
            | MessageDelta { .. }
            | MessageSettled { .. }
            | ThinkingSnapshot { .. }
            | ThinkingDelta { .. }
            | ThinkingSettled { .. }
            | Unknown => {}
        }
    }

    // -- permission / question helpers -------------------------------------

    fn upsert_permission(&mut self, request: &PermissionRequestRecord) {
        if let Some(existing) = self
            .pending_permissions
            .iter_mut()
            .find(|r| r.request_id == request.request_id)
        {
            *existing = request.clone();
        } else {
            self.pending_permissions.push(request.clone());
        }
        self.pending_permissions
            .sort_by(|a, b| a.request_id.cmp(&b.request_id));
    }

    fn upsert_question(&mut self, question: &QuestionRecord) {
        if let Some(existing) = self
            .questions
            .iter_mut()
            .find(|q| q.request_id == question.request_id)
        {
            *existing = question.clone();
        } else {
            self.questions.push(question.clone());
        }
        self.questions
            .sort_by(|a, b| a.request_id.cmp(&b.request_id));
    }

    // -- workflow helpers ---------------------------------------------------

    fn apply_workflow(
        &mut self,
        event: &BerryEvent,
        incoming: &WorkflowRecord,
        implied_status: &str,
    ) {
        let workflow_id = incoming.workflow_id.clone();
        let existing_index = self
            .workflows
            .iter()
            .position(|w| w.workflow_id == workflow_id);
        let existed = existing_index.is_some();
        let existing = existing_index
            .map(|idx| self.workflows[idx].clone())
            .unwrap_or_default();
        let mut merged = existing.clone();
        merged.workflow_id = workflow_id.clone();
        if incoming.session_id.is_some() {
            merged.session_id = incoming.session_id.clone();
        }
        if incoming.turn_id.is_some() {
            merged.turn_id = incoming.turn_id.clone();
        }
        if incoming.name.is_some() {
            merged.name = incoming.name.clone();
        }
        if incoming.description.is_some() {
            merged.description = incoming.description.clone();
        }
        merged.status = if !incoming.status.is_empty() {
            incoming.status.clone()
        } else if !implied_status.is_empty() {
            implied_status.to_string()
        } else if existed {
            existing.status.clone()
        } else {
            "unknown".to_string()
        };
        if incoming.background.is_some() {
            merged.background = incoming.background;
        }
        if incoming.job_id.is_some() {
            merged.job_id = incoming.job_id.clone();
        }
        if !incoming.phases.is_empty() {
            merged.phases = incoming.phases.clone();
        }
        if !incoming.agents.is_empty() {
            merged.agents = incoming.agents.clone();
        }
        if incoming.return_value.is_some() {
            merged.return_value = incoming.return_value.clone();
        }
        if incoming.error.is_some() {
            merged.error = incoming.error.clone();
        }
        if incoming.script_path.is_some() {
            merged.script_path = incoming.script_path.clone();
        }
        if incoming.started_at.is_some() {
            merged.started_at = incoming.started_at;
        }
        if incoming.updated_at.is_some() {
            merged.updated_at = incoming.updated_at;
        } else if event.timestamp != 0 {
            merged.updated_at = Some(event.timestamp);
        }
        match existing_index {
            Some(idx) => self.workflows[idx] = merged,
            None => self.workflows.push(merged),
        }
        self.workflows.sort_by(|a, b| {
            a.started_at
                .unwrap_or(i64::MAX)
                .cmp(&b.started_at.unwrap_or(i64::MAX))
                .then_with(|| a.workflow_id.cmp(&b.workflow_id))
        });
        if self.workflows.len() > MAX_PROJECTED_THREADS {
            let excess = self.workflows.len() - MAX_PROJECTED_THREADS;
            self.workflows.drain(0..excess);
        }
    }

    // -- background helpers -------------------------------------------------

    fn sort_background(&mut self) {
        self.background.sort_by(|a, b| a.task_id.cmp(&b.task_id));
    }

    fn upsert_background(&mut self, incoming: BackgroundTaskRecord) {
        if let Some(existing) = self
            .background
            .iter_mut()
            .find(|t| t.task_id == incoming.task_id)
        {
            *existing = incoming;
        } else {
            self.background.push(incoming);
        }
    }

    fn apply_background(
        &mut self,
        event: &BerryEvent,
        incoming: &BackgroundTaskRecord,
        implied_status: Option<&str>,
        mark_attention: bool,
    ) {
        let task_id = incoming.task_id.clone();
        // A backgrounded tool call opens a placeholder under its call id; the
        // native task id (or a bridge job id) takes over with `toolCallId`
        // pointing back at it. One run leaves one task: a placeholder not
        // retired stays `running` in the projection for good and the
        // session's list row keeps its spinner (2026-12-29).
        if let Some(call_id) = incoming.tool_call_id.as_deref()
            && call_id != task_id
        {
            self.background.retain(|task| task.task_id != call_id);
        }
        let existing_index = self.background.iter().position(|t| t.task_id == task_id);
        let existed = existing_index.is_some();
        let existing = existing_index
            .map(|idx| self.background[idx].clone())
            .unwrap_or_default();
        let mut merged = existing.clone();
        merged.task_id = task_id.clone();
        if incoming.session_id.is_some() {
            merged.session_id = incoming.session_id.clone();
        }
        if incoming.turn_id.is_some() {
            merged.turn_id = incoming.turn_id.clone();
        }
        if !incoming.kind.is_empty() {
            merged.kind = incoming.kind.clone();
        }
        if incoming.label.is_some() {
            merged.label = incoming.label.clone();
        }
        if incoming.description.is_some() {
            merged.description = incoming.description.clone();
        }
        if incoming.command.is_some() {
            merged.command = incoming.command.clone();
        }
        merged.status = if !incoming.status.is_empty() {
            incoming.status.clone()
        } else if let Some(status) = implied_status {
            status.to_string()
        } else if existed {
            existing.status.clone()
        } else {
            "unknown".to_string()
        };
        merged.awaited = incoming.awaited.or(existing.awaited);
        merged.needs_user_action = incoming.needs_user_action.or(existing.needs_user_action);
        if mark_attention && merged.needs_user_action.is_none() {
            merged.needs_user_action = Some(true);
        }
        if incoming.parent_task_id.is_some() {
            merged.parent_task_id = incoming.parent_task_id.clone();
        }
        if incoming.native_item_id.is_some() {
            merged.native_item_id = incoming.native_item_id.clone();
        }
        if incoming.tool_call_id.is_some() {
            merged.tool_call_id = incoming.tool_call_id.clone();
        }
        if incoming.exit_code.is_some() {
            merged.exit_code = incoming.exit_code;
        }
        if incoming.output_path.is_some() {
            merged.output_path = incoming.output_path.clone();
        }
        if incoming.stoppable.is_some() {
            merged.stoppable = incoming.stoppable;
        }
        if incoming.started_at.is_some() {
            merged.started_at = incoming.started_at;
        }
        if incoming.settled_at.is_some() {
            merged.settled_at = incoming.settled_at;
        } else if event.payload.type_name() == "background.finished" && merged.settled_at.is_none()
        {
            merged.settled_at = ts_opt(event.timestamp);
        }
        if incoming.provenance.is_some() {
            merged.provenance = incoming.provenance.clone();
        }
        if incoming.confidence.is_some() {
            merged.confidence = incoming.confidence.clone();
        }
        match existing_index {
            Some(idx) => self.background[idx] = merged,
            None => self.background.push(merged),
        }
        self.sort_background();
        if self.background.len() > MAX_PROJECTED_THREADS {
            let excess = self.background.len() - MAX_PROJECTED_THREADS;
            self.background.drain(0..excess);
        }
    }

    // -- subagent helpers ---------------------------------------------------

    fn apply_subagent(&mut self, incoming: &SubagentRecord, implied_status: &str) {
        let agent_id = incoming.agent_id.clone();
        let existing_index = self.subagents.iter().position(|s| s.agent_id == agent_id);
        let existed = existing_index.is_some();
        let existing = existing_index
            .map(|idx| self.subagents[idx].clone())
            .unwrap_or_default();
        let mut merged = existing.clone();
        merged.agent_id = agent_id.clone();
        if incoming.parent_agent_id.is_some() {
            merged.parent_agent_id = incoming.parent_agent_id.clone();
        }
        if incoming.session_id.is_some() {
            merged.session_id = incoming.session_id.clone();
        }
        if incoming.turn_id.is_some() {
            merged.turn_id = incoming.turn_id.clone();
        }
        if incoming.origin.is_some() {
            merged.origin = incoming.origin.clone();
        }
        if incoming.driver.is_some() {
            merged.driver = incoming.driver.clone();
        }
        if incoming.title.is_some() {
            merged.title = incoming.title.clone();
        }
        if incoming.prompt.is_some() {
            merged.prompt = incoming.prompt.clone();
        }
        if incoming.agent_type.is_some() {
            merged.agent_type = incoming.agent_type.clone();
        }
        if incoming.model.is_some() {
            merged.model = incoming.model.clone();
        }
        merged.status = if !incoming.status.is_empty() {
            incoming.status.clone()
        } else if !implied_status.is_empty() {
            implied_status.to_string()
        } else if existed {
            existing.status.clone()
        } else {
            "unknown".to_string()
        };
        if incoming.workflow_id.is_some() {
            merged.workflow_id = incoming.workflow_id.clone();
        }
        if incoming.result.is_some() {
            merged.result = incoming.result.clone();
        }
        if incoming.error.is_some() {
            merged.error = incoming.error.clone();
        }
        if incoming.tokens.is_some() {
            merged.tokens = incoming.tokens;
        }
        match existing_index {
            Some(idx) => self.subagents[idx] = merged,
            None => self.subagents.push(merged),
        }
        self.subagents.sort_by(|a, b| a.agent_id.cmp(&b.agent_id));
        if self.subagents.len() > MAX_PROJECTED_THREADS {
            let excess = self.subagents.len() - MAX_PROJECTED_THREADS;
            self.subagents.drain(0..excess);
        }
    }

    // -- error folding (D-12) -----------------------------------------------

    fn same_error_fingerprint(a: &ErrorRecord, b: &ErrorRecord) -> bool {
        a.kind == b.kind && a.message == b.message && a.code == b.code
    }

    fn upsert_error_entry(&mut self, error: &ErrorRecord, event: &BerryEvent) {
        // Same explicit id: update in place.
        if !error.id.is_empty()
            && let Some(entry) = self.errors.iter_mut().find(|e| e.error.id == error.id)
        {
            entry.error = error.clone();
            entry.resolved = false;
            entry.timestamp = ts_opt(event.timestamp);
            entry.seq = event.seq;
            return;
        }
        // Repeated error (same kind/message/code) folds into the latest
        // matching unresolved entry instead of growing the list.
        if let Some(idx) = self
            .errors
            .iter()
            .rposition(|e| !e.resolved && Self::same_error_fingerprint(&e.error, error))
        {
            let entry = &mut self.errors[idx];
            entry.error = error.clone();
            entry.resolved = false;
            entry.timestamp = ts_opt(event.timestamp);
            entry.seq = event.seq;
            return;
        }
        self.errors.push(ErrorEntry {
            error: error.clone(),
            resolved: false,
            retry: None,
            timestamp: ts_opt(event.timestamp),
            seq: event.seq,
        });
        if self.errors.len() > MAX_PROJECTED_ERRORS {
            let excess = self.errors.len() - MAX_PROJECTED_ERRORS;
            // Prefer dropping resolved entries first, then oldest.
            let mut dropped = 0;
            let mut idx = 0;
            while dropped < excess && idx < self.errors.len() {
                if self.errors[idx].resolved {
                    self.errors.remove(idx);
                    dropped += 1;
                } else {
                    idx += 1;
                }
            }
            if dropped < excess {
                let remaining = excess - dropped;
                self.errors.drain(0..remaining);
            }
        }
    }

    fn apply_error_retry(
        &mut self,
        event: &BerryEvent,
        error: Option<&ErrorRecord>,
        attempt: Option<u32>,
        max_attempts: Option<u32>,
        retry_after_ms: Option<i64>,
    ) {
        let mut error_id = error.map(|e| e.id.clone()).filter(|id| !id.is_empty());
        if let Some(err) = error {
            self.upsert_error_entry(err, event);
            if error_id.is_none() {
                error_id = self
                    .errors
                    .iter()
                    .rev()
                    .find(|e| !e.resolved)
                    .map(|e| e.error.id.clone())
                    .filter(|id| !id.is_empty());
            }
        }
        let info = ErrorRetryEntry {
            error_id: error_id.clone(),
            attempt,
            max_attempts,
            retry_after_ms,
            message: error.map(|e| e.message.clone()),
            timestamp: ts_opt(event.timestamp),
        };
        let target_index = match &error_id {
            Some(id) if !id.is_empty() => self.errors.iter().position(|e| e.error.id == *id),
            _ => self.errors.iter().rposition(|e| !e.resolved),
        };
        let Some(idx) = target_index else {
            return;
        };
        let entry = &mut self.errors[idx];
        if error.is_some() {
            if entry.error.attempt.is_none() {
                entry.error.attempt = attempt;
            }
            if entry.error.max_attempts.is_none() {
                entry.error.max_attempts = max_attempts;
            }
        }
        entry.retry = Some(info);
    }

    // -- notice folding (D-12) ----------------------------------------------

    fn push_notice(&mut self, incoming: NoticeEntry) {
        // Identical notice (same severity/title/description/message) updates
        // the existing entry in place (latest timestamp/seq/id) rather than
        // appending a duplicate.
        if let Some(existing) = self.notices.iter_mut().find(|n| {
            n.severity == incoming.severity
                && n.title == incoming.title
                && n.description == incoming.description
                && n.message == incoming.message
        }) {
            existing.id = incoming.id;
            existing.timestamp = incoming.timestamp;
            existing.turn_id = incoming.turn_id;
            existing.seq = incoming.seq;
            return;
        }
        self.notices.push(incoming);
        truncate_front(&mut self.notices, MAX_PROJECTED_NOTICES);
    }

    // -- compaction helpers -------------------------------------------------

    fn compaction_slot(&mut self, compaction_id: Option<&str>, event: &BerryEvent) -> usize {
        let existing = match compaction_id {
            Some(cid) => self
                .compactions
                .iter()
                .position(|c| c.compaction_id.as_deref() == Some(cid)),
            None => self
                .compactions
                .iter()
                .rposition(|c| matches!(c.status.as_str(), "started" | "summary")),
        };
        match existing {
            Some(idx) => idx,
            None => {
                let id = compaction_id
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("compaction_{}", event.event_id));
                self.compactions.push(CompactionEntry {
                    id,
                    compaction_id: compaction_id.map(str::to_string),
                    status: "started".to_string(),
                    ..Default::default()
                });
                self.compactions.len() - 1
            }
        }
    }

    // -- tool helpers -------------------------------------------------------

    fn apply_tool(
        &mut self,
        _event: &BerryEvent,
        record: &ToolCallRecord,
        implied: Option<ToolStatus>,
    ) {
        let call_id = record.call_id.clone();
        let existing_index = self.tools.iter().position(|t| t.call_id == call_id);
        let existed = existing_index.is_some();
        let existing = existing_index
            .map(|idx| self.tools[idx].clone())
            .unwrap_or_default();
        let mut merged = existing.clone();
        merged.call_id = call_id.clone();
        if record.native_call_id.is_some() {
            merged.native_call_id = record.native_call_id.clone();
        }
        if record.name.is_some() {
            merged.name = record.name.clone();
        }
        if record.native_name.is_some() {
            merged.native_name = record.native_name.clone();
        }
        if record.title.is_some() {
            merged.title = record.title.clone();
        }
        if record.kind != berry_protocol::ToolKind::Other
            || existing.kind == berry_protocol::ToolKind::Other
        {
            merged.kind = record.kind;
        }
        let status = if record.status != ToolStatus::Pending {
            record.status
        } else {
            match implied {
                Some(s) if is_terminal_tool_status(s) => s,
                Some(s) if !existed || existing.status == ToolStatus::Pending => s,
                Some(_) => existing.status,
                None if !existed || existing.status == ToolStatus::Pending => {
                    ToolStatus::InProgress
                }
                None => existing.status,
            }
        };
        merged.status = status;
        if record.scope.is_some() {
            merged.scope = record.scope.clone();
        }
        if record.input.is_some() {
            merged.input = record.input.clone();
        }
        if record.output.is_some() {
            merged.output = record.output.clone();
        }
        if record.changes.is_some() {
            merged.changes = record.changes.clone();
        }
        if record.progress.is_some() {
            merged.progress = record.progress.clone();
        }
        if record.exit_code.is_some() {
            merged.exit_code = record.exit_code;
        }
        if record.error.is_some() {
            merged.error = record.error.clone();
        }
        match existing_index {
            Some(idx) => self.tools[idx] = merged,
            None => self.tools.push(merged),
        }
        if self.tools.len() > MAX_PROJECTED_THREADS {
            let excess = self.tools.len() - MAX_PROJECTED_THREADS;
            self.tools.drain(0..excess);
        }
    }

    // -- prompt helpers -----------------------------------------------------

    fn prompt_key_for(
        &self,
        client_message_id: Option<&str>,
        local_id: Option<&str>,
    ) -> Option<String> {
        for prompt in &self.prompts {
            if let Some(cid) = client_message_id.filter(|s| !s.is_empty())
                && prompt.client_message_id.as_deref() == Some(cid)
            {
                return Some(prompt.key.clone());
            }
            if let Some(lid) = local_id.filter(|s| !s.is_empty())
                && prompt.local_id.as_deref() == Some(lid)
            {
                return Some(prompt.key.clone());
            }
        }
        client_message_id
            .filter(|s| !s.is_empty())
            .or(local_id.filter(|s| !s.is_empty()))
            .map(str::to_string)
    }

    #[allow(clippy::too_many_arguments)]
    fn upsert_prompt(
        &mut self,
        event: &BerryEvent,
        client_message_id: Option<&str>,
        local_id: Option<&str>,
        status: &str,
        text: Option<&str>,
        reason: Option<&str>,
        verdict: Option<&str>,
    ) {
        let Some(key) = self.prompt_key_for(client_message_id, local_id) else {
            return;
        };
        let existing_index = self.prompts.iter().position(|p| p.key == key);
        let idx = match existing_index {
            Some(idx) => idx,
            None => {
                self.prompts.push(PromptEntry {
                    key: key.clone(),
                    client_message_id: client_message_id.map(str::to_string),
                    local_id: local_id.map(str::to_string),
                    text: text.map(str::to_string),
                    status: status.to_string(),
                    reason: reason.map(str::to_string),
                    verdict: verdict.map(str::to_string),
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                self.prompts.len() - 1
            }
        };
        if existing_index.is_some() {
            let entry = &mut self.prompts[idx];
            if entry.client_message_id.is_none() {
                entry.client_message_id = client_message_id.map(str::to_string);
            }
            if entry.local_id.is_none() {
                entry.local_id = local_id.map(str::to_string);
            }
            if let Some(text) = text {
                entry.text = Some(text.to_string());
            }
            if let Some(reason) = reason {
                entry.reason = Some(reason.to_string());
            }
            if let Some(verdict) = verdict {
                entry.verdict = Some(verdict.to_string());
            }
            entry.status = status.to_string();
            entry.timestamp = ts_opt(event.timestamp);
            entry.seq = event.seq;
        }
        self.prompts.sort_by(|a, b| a.key.cmp(&b.key));
    }
}

fn is_terminal_tool_status(status: ToolStatus) -> bool {
    matches!(
        status,
        ToolStatus::Completed | ToolStatus::Failed | ToolStatus::Cancelled
    )
}
