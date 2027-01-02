use berry_domain::projection::ProjectionChange;
use berry_protocol::BerryEventPayload;

use super::*;

impl SessionState {
    pub(super) fn apply_payload(&mut self, event: &BerryEvent, changes: &mut Vec<StateChange>) {
        self.ensure_projection();
        let projection_changes = self.projection.apply_event(event);
        for change in projection_changes {
            self.apply_projection_change(&change, event, changes);
        }

        use BerryEventPayload::*;
        match &event.payload {
            SessionTitleChanged {
                title,
                applied,
                cleared,
                ..
            } => {
                if applied != &Some(false) {
                    let next_title = if cleared == &Some(true) || title.is_empty() {
                        None
                    } else {
                        Some(title.clone())
                    };
                    self.title = next_title.clone();
                    changes.push(StateChange::SessionTitleChanged {
                        session_id: self.session_id.clone(),
                        title: next_title.unwrap_or_default(),
                    });
                }
            }
            MessageSnapshot {
                stream,
                offset,
                revision,
                text,
                item_id,
                live: _,
            }
            | ThinkingSnapshot {
                stream,
                offset,
                revision,
                text,
                item_id,
                live: _,
            } => {
                self.apply_stream_snapshot(
                    event,
                    stream,
                    *offset,
                    *revision,
                    text,
                    item_id.as_ref(),
                    changes,
                );
            }
            MessageDelta {
                stream,
                offset,
                delta,
                revision,
            }
            | ThinkingDelta {
                stream,
                offset,
                delta,
                revision,
            } => {
                self.apply_stream_delta(event, stream, *offset, delta, *revision, changes);
            }
            MessageSettled {
                stream,
                item_id,
                final_text,
                supersedes_stream_id,
            } => {
                self.apply_stream_settled(
                    event,
                    MessageKind::Message,
                    stream,
                    item_id.as_ref(),
                    final_text,
                    supersedes_stream_id.as_ref(),
                    changes,
                );
            }
            ThinkingSettled {
                stream,
                item_id,
                final_text,
                supersedes_stream_id,
            } => {
                self.apply_stream_settled(
                    event,
                    MessageKind::Thinking,
                    stream,
                    item_id.as_ref(),
                    final_text,
                    supersedes_stream_id.as_ref(),
                    changes,
                );
            }
            PromptQueued {
                client_message_id,
                local_id,
                text: Some(text),
            } => {
                let key = client_message_id.as_deref().or(local_id.as_deref());
                if let Some(key) = key
                    && let Some((item_id, true)) =
                        self.ensure_user_message(key, text, ts_opt(event.timestamp))
                {
                    changes.push(StateChange::UserMessage {
                        session_id: self.session_id.clone(),
                        item_id,
                        text: text.clone(),
                    });
                }
            }
            _ => {}
        }
    }

    /// Map one domain projection change to the client `StateChange` list and
    /// mirror its shared facet into the compatibility fields.
    fn apply_projection_change(
        &mut self,
        change: &ProjectionChange,
        event: &BerryEvent,
        changes: &mut Vec<StateChange>,
    ) {
        use ProjectionChange as C;
        let session_id = self.session_id.clone();
        match change {
            C::SessionStateChanged { state } => {
                self.state = self.projection.state.clone();
                changes.push(StateChange::SessionStateChanged {
                    session_id,
                    state: state.clone(),
                });
            }
            C::SessionModeChanged {
                mode,
                permission_mode,
                interaction_mode,
            } => {
                self.mode = self.projection.mode.clone();
                changes.push(StateChange::SessionModeChanged {
                    session_id,
                    mode: mode.clone(),
                    permission_mode: permission_mode.clone(),
                    interaction_mode: interaction_mode.clone(),
                });
            }
            C::SessionConfigChanged { config } => {
                self.config = self.projection.config.clone();
                self.mode = self.projection.mode.clone();
                self.active_turn = self.projection.active_turn.clone();
                changes.push(StateChange::SessionConfigChanged {
                    session_id,
                    config: config.clone(),
                });
            }
            C::SessionCommandsChanged => {
                self.catalog = self.projection.catalog.clone();
                changes.push(StateChange::SessionCommandsChanged { session_id });
            }
            C::CommandUpdated { command_id } => {
                self.commands = self.projection.commands.clone();
                changes.push(StateChange::CommandUpdated {
                    session_id,
                    command_id: command_id.clone(),
                });
            }
            C::ToolUpdated {
                call_id,
                status,
                record,
            } => {
                // Re-mirror the bounded canonical tool list so caps and
                // first-seen order match the store projection exactly.
                self.tools = self
                    .projection
                    .tools
                    .iter()
                    .map(|tool| (tool.call_id.clone(), tool.clone()))
                    .collect();
                self.tools_order = self
                    .projection
                    .tools
                    .iter()
                    .map(|tool| tool.call_id.clone())
                    .collect();
                changes.push(StateChange::ToolUpdated {
                    session_id,
                    call_id: call_id.clone(),
                    status: *status,
                    record: (**record).clone(),
                });
            }
            C::TurnStarted {
                turn_id,
                trigger,
                model,
            } => {
                self.active_turn = self.projection.active_turn.clone();
                changes.push(StateChange::TurnStarted {
                    session_id,
                    turn_id: turn_id.clone(),
                    trigger: trigger.clone(),
                    model: model.clone(),
                });
            }
            C::TurnUpdated { turn_id, status } => {
                self.active_turn = self.projection.active_turn.clone();
                changes.push(StateChange::TurnUpdated {
                    session_id,
                    turn_id: turn_id.clone(),
                    status: status.clone(),
                });
            }
            C::TurnEnded { turn_id, outcome } => {
                self.active_turn = self.projection.active_turn.clone();
                self.turns = self.projection.turns.clone();
                changes.push(StateChange::TurnEnded {
                    session_id,
                    turn_id: turn_id.clone(),
                    outcome: outcome.clone(),
                });
            }
            C::PermissionRequested { request_id } => {
                self.permissions = self
                    .projection
                    .pending_permissions
                    .iter()
                    .map(|r| (r.request_id.clone(), r.clone()))
                    .collect();
                changes.push(StateChange::PermissionRequested {
                    session_id,
                    request_id: request_id.clone(),
                });
            }
            C::PermissionResolved {
                request_id,
                option_id,
                outcome,
                resolved_by,
            } => {
                self.permissions = self
                    .projection
                    .pending_permissions
                    .iter()
                    .map(|r| (r.request_id.clone(), r.clone()))
                    .collect();
                self.upsert_resolved_permission(ResolvedPermission {
                    request_id: request_id.clone(),
                    resolution: PermissionResolution::Resolved,
                    option_id: option_id.clone(),
                    outcome: Some(outcome.clone()),
                    resolved_by: resolved_by.clone(),
                    reason: None,
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                changes.push(StateChange::PermissionResolved {
                    session_id,
                    request_id: request_id.clone(),
                    outcome: outcome.clone(),
                });
            }
            C::PermissionCancelled { request_id, reason } => {
                self.permissions = self
                    .projection
                    .pending_permissions
                    .iter()
                    .map(|r| (r.request_id.clone(), r.clone()))
                    .collect();
                self.upsert_resolved_permission(ResolvedPermission {
                    request_id: request_id.clone(),
                    resolution: PermissionResolution::Cancelled,
                    option_id: None,
                    outcome: None,
                    resolved_by: None,
                    reason: reason.clone(),
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                changes.push(StateChange::PermissionCancelled {
                    session_id,
                    request_id: request_id.clone(),
                    reason: reason.clone(),
                });
            }
            C::QuestionRequested { request_id } => {
                self.questions = self
                    .projection
                    .questions
                    .iter()
                    .map(|q| (q.request_id.clone(), q.clone()))
                    .collect();
                changes.push(StateChange::QuestionRequested {
                    session_id,
                    request_id: request_id.clone(),
                });
            }
            C::QuestionResolved {
                request_id,
                answers,
            } => {
                self.questions = self
                    .projection
                    .questions
                    .iter()
                    .map(|q| (q.request_id.clone(), q.clone()))
                    .collect();
                self.upsert_resolved_question(ResolvedQuestion {
                    request_id: request_id.clone(),
                    resolution: QuestionResolution::Resolved,
                    answers: answers.clone(),
                    reason: None,
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                changes.push(StateChange::QuestionResolved {
                    session_id,
                    request_id: request_id.clone(),
                });
            }
            C::QuestionCancelled { request_id, reason } => {
                self.questions = self
                    .projection
                    .questions
                    .iter()
                    .map(|q| (q.request_id.clone(), q.clone()))
                    .collect();
                self.upsert_resolved_question(ResolvedQuestion {
                    request_id: request_id.clone(),
                    resolution: QuestionResolution::Cancelled,
                    answers: None,
                    reason: reason.clone(),
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                changes.push(StateChange::QuestionCancelled {
                    session_id,
                    request_id: request_id.clone(),
                    reason: reason.clone(),
                });
            }
            C::PlanChanged { plan_id } => {
                self.plan = self.projection.plan.clone();
                changes.push(StateChange::PlanChanged {
                    session_id,
                    plan_id: plan_id.clone(),
                });
            }
            C::PlanRemoved { plan_id } => {
                self.plan = self.projection.plan.clone();
                changes.push(StateChange::PlanRemoved {
                    session_id,
                    plan_id: plan_id.clone(),
                });
            }
            C::GoalChanged { goal_id, status } => {
                self.goal = self.projection.goal.clone();
                changes.push(StateChange::GoalChanged {
                    session_id,
                    goal_id: goal_id.clone(),
                    status: *status,
                });
            }
            C::GoalCleared { goal_id, reason } => {
                self.goal = self.projection.goal.clone();
                changes.push(StateChange::GoalCleared {
                    session_id,
                    goal_id: goal_id.clone(),
                    reason: reason.clone(),
                });
            }
            C::GoalCommand { action } => {
                self.goal_commands = self.projection.goal_commands.clone();
                changes.push(StateChange::GoalCommand {
                    session_id,
                    action: action.clone(),
                });
            }
            C::WorkflowChanged {
                workflow_id,
                status,
            } => {
                self.sync_workflows();
                changes.push(StateChange::WorkflowChanged {
                    session_id,
                    workflow_id: workflow_id.clone(),
                    status: status.clone(),
                });
            }
            C::WorkflowRemoved { workflow_id } => {
                self.workflows.remove(workflow_id);
                changes.push(StateChange::WorkflowRemoved {
                    session_id,
                    workflow_id: workflow_id.clone(),
                });
            }
            C::BackgroundChanged { task_id, status } => {
                self.sync_background();
                changes.push(StateChange::BackgroundChanged {
                    session_id,
                    task_id: task_id.clone(),
                    status: status.clone(),
                });
            }
            C::BackgroundSnapshot { count } => {
                self.sync_background();
                changes.push(StateChange::BackgroundSnapshot {
                    session_id,
                    count: *count,
                });
            }
            C::BackgroundLost { task_id, reason } => {
                self.sync_background();
                changes.push(StateChange::BackgroundLost {
                    session_id,
                    task_id: task_id.clone(),
                    reason: reason.clone(),
                });
            }
            C::SubagentChanged { agent_id, status } => {
                self.sync_subagents();
                changes.push(StateChange::SubagentChanged {
                    session_id,
                    agent_id: agent_id.clone(),
                    status: status.clone(),
                });
            }
            C::UsageChanged => {
                self.usage = self.projection.usage.clone();
                changes.push(StateChange::UsageChanged { session_id });
            }
            C::UsageRoundSummary { summary } => {
                self.usage_round_summaries = self.projection.usage_round_summaries.clone();
                changes.push(StateChange::UsageRoundSummary {
                    session_id,
                    summary: summary.clone(),
                });
            }
            C::RateLimitChanged { info } => {
                self.rate_limit = self.projection.rate_limit.clone();
                changes.push(StateChange::RateLimitChanged {
                    session_id,
                    info: info.clone(),
                });
            }
            C::ErrorOccurred {
                error_id,
                kind,
                message,
            } => {
                self.errors = self.projection.errors.clone();
                changes.push(StateChange::ErrorOccurred {
                    session_id,
                    error_id: error_id.clone(),
                    kind: kind.clone(),
                    message: message.clone(),
                });
            }
            C::ErrorRetry {
                error_id,
                attempt,
                max_attempts,
                retry_after_ms,
                orphan,
            } => {
                self.errors = self.projection.errors.clone();
                if *orphan {
                    let message = match &event.payload {
                        BerryEventPayload::ErrorRetry { error, .. } => {
                            error.as_ref().map(|e| e.message.clone())
                        }
                        _ => None,
                    };
                    self.last_error_retry = Some(ErrorRetryInfo {
                        error_id: error_id.clone(),
                        attempt: *attempt,
                        max_attempts: *max_attempts,
                        retry_after_ms: *retry_after_ms,
                        message,
                        timestamp: ts_opt(event.timestamp),
                    });
                }
                changes.push(StateChange::ErrorRetry {
                    session_id,
                    error_id: error_id.clone(),
                    attempt: *attempt,
                    max_attempts: *max_attempts,
                    retry_after_ms: *retry_after_ms,
                });
            }
            C::ErrorResolved {
                error_id,
                cleared_all,
            } => {
                self.errors = self.projection.errors.clone();
                if *cleared_all {
                    self.last_error_retry = None;
                }
                changes.push(StateChange::ErrorResolved {
                    session_id,
                    error_id: error_id.clone(),
                });
            }
            C::Notice { notice } => {
                self.notices = self.projection.notices.clone();
                changes.push(StateChange::Notice {
                    session_id,
                    notice: notice.clone(),
                });
            }
            C::CompactionChanged {
                compaction_id,
                status,
            } => {
                self.compactions = self.projection.compactions.clone();
                changes.push(StateChange::CompactionChanged {
                    session_id,
                    compaction_id: compaction_id.clone(),
                    status: status.clone(),
                });
            }
            C::ArtifactImage { image_id } => {
                self.images = self.projection.images.clone();
                changes.push(StateChange::ArtifactImage {
                    session_id,
                    image_id: image_id.clone(),
                });
            }
            C::ArtifactDiff { call_id, path } => {
                self.diffs = self.projection.diffs.clone();
                changes.push(StateChange::ArtifactDiff {
                    session_id,
                    call_id: call_id.clone(),
                    path: path.clone(),
                });
            }
            C::ArtifactFile { file_id } => {
                self.files = self.projection.files.clone();
                changes.push(StateChange::ArtifactFile {
                    session_id,
                    file_id: file_id.clone(),
                });
            }
            C::PromptUpdated { key, status } => {
                self.sync_prompts();
                changes.push(StateChange::PromptUpdated {
                    session_id,
                    key: key.clone(),
                    status: *status,
                });
            }
            C::WaitChanged { waiting, reason } => {
                self.waiting = self.projection.waiting.clone();
                changes.push(StateChange::WaitChanged {
                    session_id,
                    waiting: *waiting,
                    reason: *reason,
                });
            }
            _ => {}
        }
    }
}
