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
    BackgroundTaskRecord, BerryEvent, BerryEventPayload, CommandRunRecord, ErrorRecord,
    PermissionRequestRecord, QuestionRecord, SubagentRecord, ToolCallRecord, ToolStatus,
    UsageRecord, WorkflowRecord, close_subagent_record, close_workflow_record,
    sanitize_subagent_record, sanitize_workflow_record,
};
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

pub(crate) fn ts_opt(timestamp: i64) -> Option<i64> {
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

pub use crate::projection_types::*;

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
    ///
    /// A tool event is applied to `tools` here as it is in memory (a fork, a
    /// rewind and a rebuild fold a whole epoch through this); the append path
    /// keeps each tool call as a row of its own instead and does not go
    /// through here for it (`session_state::upsert_tool_record_in_tx`).
    pub fn apply(&mut self, event: &BerryEvent) {
        use BerryEventPayload::*;
        if let Some((record, implied)) = tool_reading(&event.payload) {
            self.apply_tool(event, record, implied);
            return;
        }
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
                if let Some(model) = config.model.as_ref()
                    && let Some(turn) = self.active_turn.as_mut()
                    && turn.model.is_none()
                {
                    turn.model = Some(model.clone());
                }
            }
            SessionCommandsChanged { catalog } => {
                self.catalog = Some(catalog.clone());
            }
            SessionModelChanged { transition } => {
                // The session status and notice projections derive the full
                // model-route record; keep the hot config mirror in step for
                // old readers. Rejected/requested attempts did not change the
                // active model.
                if !matches!(transition.phase.as_str(), "rejected" | "requested")
                    && let Some(to) = transition.to.as_ref()
                {
                    let snapshot = self.config.get_or_insert_default();
                    snapshot.previous_model = transition
                        .from
                        .as_ref()
                        .map(|from| from.model.clone())
                        .or_else(|| snapshot.model.clone());
                    snapshot.previous_model_source_id = transition
                        .from
                        .as_ref()
                        .and_then(|from| from.source_id.clone())
                        .or_else(|| snapshot.model_source_id.clone());
                    snapshot.model = Some(to.model.clone());
                    snapshot.provider = to.provider.clone();
                    snapshot.model_source_id = to.source_id.clone();
                    snapshot.model_change_reason = transition
                        .reason
                        .as_ref()
                        .map(|reason| reason.code.clone())
                        .or_else(|| Some(transition.cause.clone()));
                    snapshot.cause_error_id = transition
                        .reason
                        .as_ref()
                        .and_then(|reason| reason.trigger_error_id.clone());
                    snapshot.switch_id = Some(transition.switch_id.clone());
                    snapshot.applies_to = transition.applies_to.clone();
                }
            }
            AgentStatusChanged { .. } => {}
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
                ..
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
                // The turn is over: its status must say so too, or a record
                // that was `running` stays `running` for good and whoever
                // reads the turn back thinks the session is still working
                // (2026-12-29).
                turn.status = Some(outcome.clone());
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
                let close_background = stop_reason.as_deref() == Some("runner_restarted")
                    || outcome.as_str() != "completed";
                self.turns.push(turn);
                truncate_front(&mut self.turns, MAX_PROJECTED_TURNS);
                // A tool cannot still be doing foreground work once its turn
                // is over: the adapter hands whatever is left open to the
                // background axis (`background.started`), and a tool record
                // left open here kept the session's list row spinning for
                // good (2026-12-29).
                let ended_at = ts_opt(event.timestamp);
                for tool in &mut self.tools {
                    close_tool_record(tool, ended_at);
                }
                // The same rule closes every still-open workflow/subagent at
                // the turn boundary (the runner's turn-end flush is
                // unconditional); closing all also clears leftovers from an
                // abrupt runner restart on an earlier turn.
                self.close_threads_for_turn(ended_at, close_background);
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
            GoalUpdated { goal } => match self.goal.as_mut() {
                Some(current) if current.goal_id == goal.goal_id => current.merge_from(goal),
                _ => self.goal = Some(goal.clone()),
            },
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
            BackgroundLost { task_id, reason } => {
                let promoted = reason
                    .as_deref()
                    .is_some_and(|reason| reason.starts_with("promoted"));
                if promoted {
                    self.background.retain(|task| task.task_id != *task_id);
                } else if let Some(task) = self
                    .background
                    .iter_mut()
                    .find(|task| task.task_id == *task_id)
                {
                    task.status = "lost".into();
                    task.settled_at = ts_opt(event.timestamp);
                    task.needs_user_action = Some(false);
                }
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
                let slot = self.usage.get_or_insert_with(UsageRecord::default);
                slot.merge_update(usage);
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
                self.usage_round_summaries
                    .push(serde_json::to_value(summary).unwrap_or(Value::Null));
                truncate_front(
                    &mut self.usage_round_summaries,
                    MAX_PROJECTED_USAGE_ROUND_SUMMARIES,
                );
            }
            UsageRateLimit { info } => {
                self.rate_limit = Some(serde_json::to_value(info).unwrap_or(Value::Null));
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
                // Runners before 2026-12-29 mirrored every harness-injected
                // message (goal rounds, compact checkpoints, context blocks)
                // as a notice; those are not lines of the conversation and
                // must not come back when a projection is rebuilt.
                if code.as_deref() == Some("injected_message") {
                    return;
                }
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
                ..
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
                ..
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
                ..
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
                ..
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
            ArtifactFile {
                file_id,
                filename,
                mime_type,
                size,
                sha256,
                title,
                caption,
                expires_at,
                call_id,
            } => {
                self.files.push(FileEntry {
                    file_id: file_id.clone(),
                    filename: filename.clone(),
                    mime_type: mime_type.clone(),
                    size: *size,
                    sha256: sha256.clone(),
                    title: title.clone(),
                    caption: caption.clone(),
                    expires_at: *expires_at,
                    call_id: call_id.clone(),
                    timestamp: ts_opt(event.timestamp),
                    turn_id: event.turn_id.clone(),
                });
                truncate_front(&mut self.files, MAX_PROJECTED_ARTIFACTS);
            }

            // ---- tools ----------------------------------------------------
            // Answered before this match (`tool_reading`).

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
                since,
                turn_started_at,
                last_progress_at,
                attempts,
                machine_busy,
                machine_capacity,
            } => {
                self.waiting = Some(WaitEntry {
                    waiting: waiting.unwrap_or(false),
                    reason: *reason,
                    since: since.or_else(|| waiting.unwrap_or(false).then_some(event.timestamp)),
                    turn_started_at: *turn_started_at,
                    last_progress_at: *last_progress_at,
                    attempts: *attempts,
                    machine_busy: *machine_busy,
                    machine_capacity: *machine_capacity,
                    session_id: session_id
                        .clone()
                        .or_else(|| Some(event.session_id.clone())),
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
            }

            // Answered before this match (`tool_reading`); named here so the
            // match stays complete.
            ToolStarted { .. }
            | ToolUpdated { .. }
            | ToolOutput { .. }
            | ToolDiff { .. }
            | ToolCompleted { .. }
            | ToolFailed { .. }
            | ToolCancelled { .. } => {}

            // ---- ignored in session_state (timeline streams/messages) -----
            SessionTitleChanged { .. }
            | MessageSnapshot { .. }
            | MessageDelta { .. }
            | MessageSettled { .. }
            | ThinkingSnapshot { .. }
            | ThinkingDelta { .. }
            | ThinkingSettled { .. }
            | Unknown => {}
            // `BerryEventPayload` is `#[non_exhaustive]`: a newer protocol
            // payload is ignored by an older projection fold.
            _ => {}
        }
    }

    /// Close every workflow/subagent record still open when a turn ends —
    /// the same rule as the runner's `WorkflowState::flush` /
    /// `SubagentState::flush`: a foreground workflow or a subagent cannot
    /// still be working once the turn is over. Closing all (not only records
    /// tagged with this turn) also clears leftovers an abrupt runner restart
    /// left behind on an earlier turn.
    fn close_threads_for_turn(&mut self, ended_at: Option<i64>, close_background: bool) {
        for workflow in &mut self.workflows {
            close_workflow_record(workflow, ended_at, close_background);
        }
        for subagent in &mut self.subagents {
            close_subagent_record(subagent, ended_at);
        }
    }

    /// Reconcile persisted records from before this rule existed: a workflow
    /// or subagent still marked open whose turn already appears in the ended
    /// turn history is closed with that turn's end timestamp and outcome.
    pub fn reconcile_open_threads(&mut self) {
        use berry_protocol::{sanitize_subagent_record, sanitize_workflow_record};
        for workflow in &mut self.workflows {
            sanitize_workflow_record(workflow);
            if berry_protocol::workflow_status_is_terminal(&workflow.status) {
                continue;
            }
            let ended = match workflow.turn_id.as_deref() {
                Some(id) => self
                    .turns
                    .iter()
                    .rev()
                    .find(|turn| {
                        turn.turn_id == id && (turn.ended_at.is_some() || turn.outcome.is_some())
                    })
                    .cloned(),
                None if self.active_turn.is_none() => self
                    .turns
                    .iter()
                    .rev()
                    .find(|turn| turn.ended_at.is_some() || turn.outcome.is_some())
                    .cloned(),
                None => None,
            };
            if let Some(turn) = ended {
                let outcome = turn.outcome.as_deref().unwrap_or("completed");
                let close_background = outcome != "completed"
                    || turn.stop_reason.as_deref() == Some("runner_restarted");
                close_workflow_record(
                    workflow,
                    turn.ended_at.or(turn.started_at),
                    close_background,
                );
            }
        }
        for subagent in &mut self.subagents {
            sanitize_subagent_record(subagent);
            if berry_protocol::subagent_status_is_terminal(&subagent.status) {
                continue;
            }
            let ended = match subagent.turn_id.as_deref() {
                Some(id) => self
                    .turns
                    .iter()
                    .rev()
                    .find(|turn| {
                        turn.turn_id == id && (turn.ended_at.is_some() || turn.outcome.is_some())
                    })
                    .cloned(),
                None if self.active_turn.is_none() => self
                    .turns
                    .iter()
                    .rev()
                    .find(|turn| turn.ended_at.is_some() || turn.outcome.is_some())
                    .cloned(),
                None => None,
            };
            if let Some(turn) = ended {
                close_subagent_record(subagent, turn.ended_at.or(turn.started_at));
            }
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
        let mut merged = existing_index
            .map(|idx| self.workflows[idx].clone())
            .unwrap_or_default();
        let mut reading = incoming.clone();
        if reading.status.is_empty() {
            if !implied_status.is_empty() {
                reading.status = implied_status.to_string();
            } else if !existed {
                reading.status = "unknown".to_string();
            }
        }
        merged.merge_from(&reading);
        merged.workflow_id = workflow_id;
        sanitize_workflow_record(&mut merged);
        if reading.updated_at.is_none() && event.timestamp != 0 {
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
        let mut merged = existing_index
            .map(|idx| self.background[idx].clone())
            .unwrap_or_default();
        let mut reading = incoming.clone();
        if reading.status.is_empty() {
            if let Some(status) = implied_status {
                reading.status = status.to_string();
            } else if !existed {
                reading.status = "unknown".to_string();
            }
        }
        merged.merge_from(&reading);
        merged.task_id = task_id;
        match event.payload.type_name() {
            "background.attention" => {
                merged.needs_user_action = Some(true);
            }
            "background.finished" => {
                if merged.settled_at.is_none() {
                    merged.settled_at = ts_opt(event.timestamp);
                }
                merged.needs_user_action = Some(false);
            }
            "background.updated" => {
                if incoming.needs_user_action != Some(true)
                    && matches!(merged.status.as_str(), "running" | "monitoring")
                {
                    merged.needs_user_action = Some(false);
                }
            }
            _ => {
                if mark_attention && merged.needs_user_action.is_none() {
                    merged.needs_user_action = Some(true);
                }
            }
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
        let mut merged = existing_index
            .map(|idx| self.subagents[idx].clone())
            .unwrap_or_default();
        merged.merge_from(incoming, implied_status);
        sanitize_subagent_record(&mut merged);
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
        let merged = merge_tool_record(
            self.tools.iter().find(|t| t.call_id == call_id),
            record,
            implied,
        );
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

pub use berry_protocol::{close_tool_record, merge_tool_record, tool_reading};

/// Derive the W5-6 status summary from a stored projection without replaying
/// events. Shared by list and detail reads so both report the same counts and
/// summary line.
pub fn status_summary(projection: &SessionStateProjection) -> berry_protocol::SessionStatusSummary {
    use berry_domain::{SessionStatusState, TurnLifecycle, TurnOutcome, TurnPhase};
    use berry_protocol::PromptWaitView;
    let mut state = SessionStatusState::new();
    state.goal = projection.goal.clone();
    state.plan = projection.plan.clone();
    state.background = projection
        .background
        .iter()
        .map(|task| (task.task_id.clone(), task.clone()))
        .collect();
    state.subagents = projection
        .subagents
        .iter()
        .map(|subagent| (subagent.agent_id.clone(), subagent.clone()))
        .collect();
    state.workflows = projection
        .workflows
        .iter()
        .map(|workflow| (workflow.workflow_id.clone(), workflow.clone()))
        .collect();
    state.permissions = projection
        .pending_permissions
        .iter()
        .map(|request| (request.request_id.clone(), request.clone()))
        .collect();
    state.questions = projection
        .questions
        .iter()
        .map(|question| (question.request_id.clone(), question.clone()))
        .collect();
    state.usage = projection.usage.clone();
    state.prompt_wait = projection.waiting.as_ref().map(|wait| PromptWaitView {
        waiting: wait.waiting,
        reason: wait.reason,
        since: wait.since.or(wait.timestamp),
        turn_started_at: wait.turn_started_at,
        last_progress_at: wait.last_progress_at,
        attempts: wait.attempts,
        machine_busy: wait.machine_busy,
        machine_capacity: wait.machine_capacity,
        session_id: wait.session_id.clone(),
    });
    if let Some(turn) = &projection.active_turn {
        state.turn = match turn.outcome.as_deref() {
            Some(outcome) => TurnLifecycle::Terminal {
                turn_id: turn.turn_id.clone(),
                outcome: TurnOutcome::from_wire(outcome, turn.error.clone()),
                ended_at_ms: turn.ended_at.unwrap_or(0),
            },
            None => TurnLifecycle::Running {
                turn_id: turn.turn_id.clone(),
                phase: TurnPhase::Thinking,
                started_at_ms: turn.started_at.unwrap_or(0),
                last_visible_progress_ms: turn.started_at.unwrap_or(0),
            },
        };
    }
    state.snapshot().summary
}

#[cfg(test)]
mod status_summary_tests {
    use super::*;
    use berry_protocol::{BackgroundTaskRecord, SubagentRecord};

    #[test]
    fn status_summary_counts_running_and_waiting_and_dedupes_subagent_mirror() {
        let projection = SessionStateProjection {
            background: vec![
                BackgroundTaskRecord {
                    task_id: "bg-1".into(),
                    kind: "command".into(),
                    status: "running".into(),
                    ..Default::default()
                },
                BackgroundTaskRecord {
                    task_id: "bg-2".into(),
                    kind: "monitor".into(),
                    status: "running".into(),
                    needs_user_action: Some(true),
                    ..Default::default()
                },
                BackgroundTaskRecord {
                    task_id: "sub-1".into(),
                    kind: "subagent".into(),
                    status: "running".into(),
                    ..Default::default()
                },
            ],
            subagents: vec![SubagentRecord {
                agent_id: "sub-1".into(),
                status: "running".into(),
                title: Some("Review".into()),
                ..Default::default()
            }],
            ..Default::default()
        };
        let summary = status_summary(&projection);
        assert_eq!(summary.background_running, 1);
        assert_eq!(summary.background_waiting, 1);
        assert_eq!(summary.subagents_running, 1);
        assert_eq!(summary.activity, "awaiting_human");
        assert!(summary.line.iter().any(|seg| seg.kind == "background"
            && seg.code.as_deref() == Some("running")
            && seg.count == Some(1)));
        assert!(summary.line.iter().any(|seg| seg.kind == "background"
            && seg.code.as_deref() == Some("waiting")
            && seg.count == Some(1)));
    }
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    use serde_json::json;

    fn event(seq: i64, payload: serde_json::Value) -> BerryEvent {
        serde_json::from_value(json!({
            "schemaVersion": 1,
            "eventId": format!("evt-{seq}"),
            "sessionId": "s-life",
            "turnId": "turn_1",
            "epoch": 1,
            "seq": seq,
            "timestamp": 1_000 + seq,
            "source": {"kind": "agent", "agent": "claude"},
            "channel": "state",
            "payload": payload
        }))
        .expect("event fixture")
    }

    #[test]
    fn turn_end_closes_open_threads_and_reconcile_cleans_old_rows() {
        let mut projection = SessionStateProjection::default();
        projection.apply(&event(
            1,
            json!({
                "type": "workflow.started",
                "workflow": {
                    "workflowId": "wf-1",
                    "turnId": "turn_1",
                    "status": "running",
                    "agents": [{"index": 0, "label": "audit:${slice.id}", "state": "running"}]
                }
            }),
        ));
        projection.apply(&event(
            2,
            json!({
                "type": "subagent.started",
                "subagent": {
                    "agentId": "wf-1:audit:${slice.id}",
                    "turnId": "turn_1",
                    "status": "running",
                    "title": "audit:${slice.id}"
                }
            }),
        ));
        projection.apply(&event(
            3,
            json!({
                "type": "turn.ended",
                "outcome": "failed",
                "stopReason": "runner_restarted",
                "error": "runner restarted"
            }),
        ));
        assert_eq!(projection.workflows[0].status, "failed");
        assert_eq!(projection.workflows[0].agents[0].label, "Agent 1");
        assert_eq!(projection.subagents[0].status, "cancelled");
        assert!(projection.subagents[0].title.is_none());
    }

    #[test]
    fn reconcile_closes_legacy_open_threads_from_persisted_turns() {
        let mut projection = SessionStateProjection::default();
        projection.workflows.push(WorkflowRecord {
            workflow_id: "wf-bg".into(),
            turn_id: Some("turn_9".into()),
            status: "backgrounded".into(),
            agents: vec![berry_protocol::WorkflowAgent {
                index: 0,
                label: "verify:${slice.id}".into(),
                state: Some("running".into()),
                ..Default::default()
            }],
            ..Default::default()
        });
        projection.subagents.push(SubagentRecord {
            agent_id: "wf-bg:verify".into(),
            turn_id: Some("turn_9".into()),
            status: "running".into(),
            title: Some("verify:${slice.id}".into()),
            ..Default::default()
        });
        projection
            .turns
            .push(super::super::projection_types::TurnEntry {
                turn_id: "turn_9".into(),
                ended_at: Some(500),
                outcome: Some("failed".into()),
                stop_reason: Some("runner_restarted".into()),
                ..Default::default()
            });
        projection.reconcile_open_threads();
        assert_eq!(projection.workflows[0].status, "cancelled");
        assert_eq!(projection.workflows[0].agents[0].label, "Agent 1");
        assert_eq!(projection.subagents[0].status, "cancelled");
        assert!(projection.subagents[0].title.is_none());
    }
}
