//! Fold one `BerryEvent` into the shared [`SessionProjection`], returning
//! the semantic [`ProjectionChange`] list consumed by client-core.

use berry_protocol::{
    BerryEvent, BerryEventPayload, CommandRunRecord, ErrorRecord, PromptWaitReason, ToolCallRecord,
    ToolStatus, UsageRecord,
};
use serde_json::Value;

use super::*;

impl SessionProjection {
    /// Event fold entry point used by store/fork/rebuild callers that only
    /// need the state (the semantic change list is ignored).
    pub fn apply(&mut self, event: &BerryEvent) {
        let _ = self.apply_event(event);
    }

    /// Apply one event. Never panics; unknown/irrelevant payloads are ignored.
    pub fn apply_event(&mut self, event: &BerryEvent) -> Vec<ProjectionChange> {
        use BerryEventPayload::*;
        let mut out: Vec<ProjectionChange> = Vec::new();
        self.updated_at = self.updated_at.max(event.timestamp);
        if crate::status::is_visible_progress(&event.payload) {
            self.last_visible_progress_at = Some(
                self.last_visible_progress_at
                    .unwrap_or(event.timestamp)
                    .max(event.timestamp),
            );
        }

        if let Some((record, implied)) = tool_reading(&event.payload) {
            let merged = self.apply_tool(record, implied);
            out.push(ProjectionChange::ToolUpdated {
                call_id: record.call_id.clone(),
                status: merged.status,
                record: Box::new(merged),
            });
            return out;
        }

        match &event.payload {
            // ---- lifecycle -----------------------------------------------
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
                let id = turn.turn_id.clone();
                self.active_turn = Some(turn);
                out.push(ProjectionChange::TurnStarted {
                    turn_id: id,
                    trigger: trigger.clone(),
                    model: model.clone(),
                });
            }
            TurnUpdated { status, data } => {
                let turn_id = event
                    .turn_id
                    .clone()
                    .filter(|id| !id.is_empty())
                    .or_else(|| self.active_turn.as_ref().map(|t| t.turn_id.clone()))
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
                let active_id = self
                    .active_turn
                    .as_ref()
                    .map(|t| t.turn_id.clone())
                    .unwrap_or_default();
                out.push(ProjectionChange::TurnUpdated {
                    turn_id: active_id,
                    status: status.clone(),
                });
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
                let ended_id = turn.turn_id.clone();
                self.turns.push(turn);
                truncate_front(&mut self.turns, MAX_PROJECTED_TURNS);
                out.push(ProjectionChange::TurnEnded {
                    turn_id: ended_id,
                    outcome: outcome.clone(),
                });
                let close_background = stop_reason.as_deref() == Some("runner_restarted")
                    || outcome.as_str() != "completed";
                let ended_at = ts_opt(event.timestamp);
                for tool in &mut self.tools {
                    if close_tool_record(tool, ended_at) {
                        out.push(ProjectionChange::ToolUpdated {
                            call_id: tool.call_id.clone(),
                            status: tool.status,
                            record: Box::new(tool.clone()),
                        });
                    }
                }
                for workflow in &mut self.workflows {
                    if close_workflow_record(workflow, ended_at, close_background) {
                        out.push(ProjectionChange::WorkflowChanged {
                            workflow_id: workflow.workflow_id.clone(),
                            status: workflow.status.clone(),
                        });
                    }
                }
                for subagent in &mut self.subagents {
                    if close_subagent_record(subagent, ended_at) {
                        out.push(ProjectionChange::SubagentChanged {
                            agent_id: subagent.agent_id.clone(),
                            status: subagent.status.clone(),
                        });
                    }
                }
            }
            SessionStateChanged { state } => {
                self.state = Some(state.clone());
                out.push(ProjectionChange::SessionStateChanged {
                    state: state.clone(),
                });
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
                out.push(ProjectionChange::SessionModeChanged {
                    mode: mode.clone(),
                    permission_mode: permission_mode.clone(),
                    interaction_mode: interaction_mode.clone(),
                });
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
                out.push(ProjectionChange::SessionConfigChanged {
                    config: snapshot.clone(),
                });
            }
            SessionModelChanged { transition } => {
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
                    out.push(ProjectionChange::SessionConfigChanged {
                        config: snapshot.clone(),
                    });
                }
            }
            AgentStatusChanged { .. } => {}
            SessionCommandsChanged { catalog } => {
                self.catalog = Some(catalog.clone());
                out.push(ProjectionChange::SessionCommandsChanged);
            }
            SessionTitleChanged { .. } => {}
            CommandStarted {
                command_id,
                name,
                args,
                source,
            } => {
                self.upsert_command(CommandRunRecord {
                    command_id: command_id.clone(),
                    name: Some(name.clone()),
                    args: args.clone(),
                    source: source.clone(),
                    outcome: Some("running".to_string()),
                    started_at: ts_opt(event.timestamp),
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                    ..Default::default()
                });
                out.push(ProjectionChange::CommandUpdated {
                    command_id: command_id.clone(),
                });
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
                self.upsert_command(record);
                out.push(ProjectionChange::CommandUpdated {
                    command_id: command_id.clone(),
                });
            }

            // ---- messages / thinking (client timeline only) --------------
            MessageSnapshot { .. }
            | MessageDelta { .. }
            | MessageSettled { .. }
            | ThinkingSnapshot { .. }
            | ThinkingDelta { .. }
            | ThinkingSettled { .. } => {}

            // ---- tools are answered above via `tool_reading` -------------
            ToolStarted { .. }
            | ToolUpdated { .. }
            | ToolOutput { .. }
            | ToolDiff { .. }
            | ToolCompleted { .. }
            | ToolFailed { .. }
            | ToolCancelled { .. } => {}

            // ---- permissions / questions ---------------------------------
            PermissionRequested { request } => {
                self.upsert_permission(request);
                out.push(ProjectionChange::PermissionRequested {
                    request_id: request.request_id.clone(),
                });
            }
            PermissionResolved {
                request_id,
                option_id,
                outcome,
                resolved_by,
            } => {
                self.pending_permissions
                    .retain(|request| request.request_id != *request_id);
                out.push(ProjectionChange::PermissionResolved {
                    request_id: request_id.clone(),
                    option_id: option_id.clone(),
                    outcome: outcome.clone(),
                    resolved_by: resolved_by.clone(),
                });
            }
            PermissionCancelled { request_id, reason } => {
                self.pending_permissions
                    .retain(|request| request.request_id != *request_id);
                out.push(ProjectionChange::PermissionCancelled {
                    request_id: request_id.clone(),
                    reason: reason.clone(),
                });
            }
            QuestionRequested { question } => {
                self.upsert_question(question);
                out.push(ProjectionChange::QuestionRequested {
                    request_id: question.request_id.clone(),
                });
            }
            QuestionResolved {
                request_id,
                answers,
            } => {
                self.questions
                    .retain(|question| question.request_id != *request_id);
                out.push(ProjectionChange::QuestionResolved {
                    request_id: request_id.clone(),
                    answers: answers.clone(),
                });
            }
            QuestionCancelled { request_id, reason } => {
                self.questions
                    .retain(|question| question.request_id != *request_id);
                out.push(ProjectionChange::QuestionCancelled {
                    request_id: request_id.clone(),
                    reason: reason.clone(),
                });
            }

            // ---- plans ---------------------------------------------------
            PlanUpdated { plan } => {
                self.plan = Some(plan.clone());
                out.push(ProjectionChange::PlanChanged {
                    plan_id: plan.plan_id.clone(),
                });
            }
            PlanRemoved { plan_id } => {
                let matches = match &self.plan {
                    Some(current) => plan_id.is_empty() || current.plan_id == *plan_id,
                    None => true,
                };
                if matches {
                    self.plan = None;
                    out.push(ProjectionChange::PlanRemoved {
                        plan_id: plan_id.clone(),
                    });
                }
            }

            // ---- goals ---------------------------------------------------
            GoalUpdated { goal } => {
                match self.goal.as_mut() {
                    Some(current) if current.goal_id == goal.goal_id => current.merge_from(goal),
                    _ => self.goal = Some(goal.clone()),
                }
                let (goal_id, status) = self
                    .goal
                    .as_ref()
                    .map(|goal| (goal.goal_id.clone(), goal.status))
                    .unwrap_or((goal.goal_id.clone(), goal.status));
                out.push(ProjectionChange::GoalChanged { goal_id, status });
            }
            GoalCleared { goal_id, reason } => {
                let stale = match (&self.goal, goal_id) {
                    (Some(current), Some(id)) if !id.is_empty() => current.goal_id != *id,
                    _ => false,
                };
                if !stale {
                    self.goal = None;
                    out.push(ProjectionChange::GoalCleared {
                        goal_id: goal_id.clone(),
                        reason: reason.clone(),
                    });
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
                out.push(ProjectionChange::GoalCommand {
                    action: action.clone(),
                });
            }

            // ---- subagents -----------------------------------------------
            SubagentStarted { subagent } => {
                let status = self.apply_subagent(subagent, "running");
                out.push(ProjectionChange::SubagentChanged {
                    agent_id: subagent.agent_id.clone(),
                    status,
                });
            }
            SubagentUpdated { subagent } => {
                let status = self.apply_subagent(subagent, "");
                out.push(ProjectionChange::SubagentChanged {
                    agent_id: subagent.agent_id.clone(),
                    status,
                });
            }
            SubagentCompleted { subagent } => {
                let status = self.apply_subagent(subagent, "completed");
                out.push(ProjectionChange::SubagentChanged {
                    agent_id: subagent.agent_id.clone(),
                    status,
                });
            }
            SubagentFailed { subagent } => {
                let status = self.apply_subagent(subagent, "failed");
                out.push(ProjectionChange::SubagentChanged {
                    agent_id: subagent.agent_id.clone(),
                    status,
                });
            }
            SubagentCancelled { subagent } => {
                let status = self.apply_subagent(subagent, "cancelled");
                out.push(ProjectionChange::SubagentChanged {
                    agent_id: subagent.agent_id.clone(),
                    status,
                });
            }

            // ---- workflows -----------------------------------------------
            WorkflowStarted { workflow } => {
                let status = self.apply_workflow(event, workflow, "running");
                out.push(ProjectionChange::WorkflowChanged {
                    workflow_id: workflow.workflow_id.clone(),
                    status,
                });
            }
            WorkflowUpdated { workflow } => {
                let status = self.apply_workflow(event, workflow, "");
                out.push(ProjectionChange::WorkflowChanged {
                    workflow_id: workflow.workflow_id.clone(),
                    status,
                });
            }
            WorkflowBackgrounded { workflow } => {
                let status = self.apply_workflow(event, workflow, "backgrounded");
                out.push(ProjectionChange::WorkflowChanged {
                    workflow_id: workflow.workflow_id.clone(),
                    status,
                });
            }
            WorkflowCompleted { workflow } => {
                let status = self.apply_workflow(event, workflow, "completed");
                out.push(ProjectionChange::WorkflowChanged {
                    workflow_id: workflow.workflow_id.clone(),
                    status,
                });
            }
            WorkflowFailed { workflow } => {
                let status = self.apply_workflow(event, workflow, "failed");
                out.push(ProjectionChange::WorkflowChanged {
                    workflow_id: workflow.workflow_id.clone(),
                    status,
                });
            }
            WorkflowCancelled { workflow } => {
                let status = self.apply_workflow(event, workflow, "cancelled");
                out.push(ProjectionChange::WorkflowChanged {
                    workflow_id: workflow.workflow_id.clone(),
                    status,
                });
            }
            WorkflowRemoved { workflow_id } => {
                self.workflows
                    .retain(|workflow| workflow.workflow_id != *workflow_id);
                out.push(ProjectionChange::WorkflowRemoved {
                    workflow_id: workflow_id.clone(),
                });
            }

            // ---- background tasks ----------------------------------------
            BackgroundStarted { task } => {
                let status = self.apply_background(event, task, Some("running"));
                out.push(ProjectionChange::BackgroundChanged {
                    task_id: task.task_id.clone(),
                    status,
                });
            }
            BackgroundUpdated { task } => {
                let status = self.apply_background(event, task, None);
                out.push(ProjectionChange::BackgroundChanged {
                    task_id: task.task_id.clone(),
                    status,
                });
            }
            BackgroundFinished { task } => {
                let implied = if task.exit_code.map(|code| code != 0).unwrap_or(false) {
                    "failed"
                } else {
                    "completed"
                };
                let status = self.apply_background(event, task, Some(implied));
                out.push(ProjectionChange::BackgroundChanged {
                    task_id: task.task_id.clone(),
                    status,
                });
            }
            BackgroundAttention { task } => {
                let status = self.apply_background(event, task, Some("waiting"));
                out.push(ProjectionChange::BackgroundChanged {
                    task_id: task.task_id.clone(),
                    status,
                });
            }
            BackgroundSnapshot { tasks } => {
                self.background.clear();
                for task in tasks {
                    self.upsert_background(task.clone());
                }
                self.background.sort_by(|a, b| a.task_id.cmp(&b.task_id));
                if self.background.len() > MAX_PROJECTED_THREADS {
                    let excess = self.background.len() - MAX_PROJECTED_THREADS;
                    self.background.drain(0..excess);
                }
                out.push(ProjectionChange::BackgroundSnapshot { count: tasks.len() });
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
                out.push(ProjectionChange::BackgroundLost {
                    task_id: task_id.clone(),
                    reason: reason.clone(),
                });
            }

            // ---- usage ---------------------------------------------------
            UsageUpdated { usage } => {
                let slot = self.usage.get_or_insert_with(UsageRecord::default);
                slot.merge_update(usage);
                out.push(ProjectionChange::UsageChanged);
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
                out.push(ProjectionChange::UsageChanged);
            }
            UsageRoundSummary { summary } => {
                let summary = serde_json::to_value(summary).unwrap_or(Value::Null);
                self.usage_round_summaries.push(summary.clone());
                truncate_front(
                    &mut self.usage_round_summaries,
                    MAX_PROJECTED_USAGE_ROUND_SUMMARIES,
                );
                out.push(ProjectionChange::UsageRoundSummary { summary });
            }
            UsageRateLimit { info } => {
                let info = serde_json::to_value(info).unwrap_or(Value::Null);
                self.rate_limit = Some(info.clone());
                out.push(ProjectionChange::RateLimitChanged { info });
            }

            // ---- errors / notices (D-12 folded) --------------------------
            ErrorOccurred { error } => {
                self.upsert_error_entry(error, event);
                out.push(ProjectionChange::ErrorOccurred {
                    error_id: error.id.clone(),
                    kind: error.kind.clone(),
                    message: error.message.clone(),
                });
            }
            ErrorRetry {
                error,
                attempt,
                max_attempts,
                retry_after_ms,
            } => {
                let (error_id, orphan) = self.apply_error_retry(
                    event,
                    error.as_ref(),
                    *attempt,
                    *max_attempts,
                    *retry_after_ms,
                );
                out.push(ProjectionChange::ErrorRetry {
                    error_id,
                    attempt: *attempt,
                    max_attempts: *max_attempts,
                    retry_after_ms: *retry_after_ms,
                    orphan,
                });
            }
            ErrorResolved { error_id } => {
                let id = error_id.as_deref().filter(|id| !id.is_empty());
                match id {
                    Some(id) => {
                        for entry in &mut self.errors {
                            if entry.error.id == *id {
                                entry.resolved = true;
                            }
                        }
                        out.push(ProjectionChange::ErrorResolved {
                            error_id: Some(id.to_string()),
                            cleared_all: false,
                        });
                    }
                    None => {
                        for entry in &mut self.errors {
                            entry.resolved = true;
                        }
                        out.push(ProjectionChange::ErrorResolved {
                            error_id: None,
                            cleared_all: true,
                        });
                    }
                }
            }
            Notice {
                severity,
                title,
                description,
                message,
                code,
                source,
                data,
                in_transcript: _,
            } => {
                if code.as_deref() == Some("injected_message") {
                    return out;
                }
                let incoming = NoticeEntry {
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
                };
                let notice = self.push_notice(incoming);
                out.push(ProjectionChange::Notice { notice });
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
                let compaction_id = item.compaction_id.clone();
                let status = item.status.clone();
                truncate_front(&mut self.compactions, MAX_PROJECTED_COMPACTIONS);
                out.push(ProjectionChange::CompactionChanged {
                    compaction_id,
                    status,
                });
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
                let compaction_id = item.compaction_id.clone();
                let status = item.status.clone();
                truncate_front(&mut self.compactions, MAX_PROJECTED_COMPACTIONS);
                out.push(ProjectionChange::CompactionChanged {
                    compaction_id,
                    status,
                });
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
                let compaction_id = item.compaction_id.clone();
                let status = item.status.clone();
                truncate_front(&mut self.compactions, MAX_PROJECTED_COMPACTIONS);
                out.push(ProjectionChange::CompactionChanged {
                    compaction_id,
                    status,
                });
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
                if item.completed_at.is_none() {
                    item.completed_at = ts_opt(event.timestamp);
                }
                item.timestamp = ts_opt(event.timestamp);
                item.seq = event.seq;
                let compaction_id = item.compaction_id.clone();
                let status = item.status.clone();
                truncate_front(&mut self.compactions, MAX_PROJECTED_COMPACTIONS);
                out.push(ProjectionChange::CompactionChanged {
                    compaction_id,
                    status,
                });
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
                out.push(ProjectionChange::ArtifactImage {
                    image_id: image_id.clone(),
                });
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
                out.push(ProjectionChange::ArtifactDiff {
                    call_id: call_id.clone(),
                    path: path.clone(),
                });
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
                display_mode,
                width,
                height,
                duration_ms,
                poster_file_id,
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
                    display_mode: display_mode.clone(),
                    width: *width,
                    height: *height,
                    duration_ms: *duration_ms,
                    poster_file_id: poster_file_id.clone(),
                    timestamp: ts_opt(event.timestamp),
                    turn_id: event.turn_id.clone(),
                });
                truncate_front(&mut self.files, MAX_PROJECTED_ARTIFACTS);
                out.push(ProjectionChange::ArtifactFile {
                    file_id: file_id.clone(),
                });
            }

            // ---- prompt delivery / queue ---------------------------------
            PromptQueued {
                client_message_id,
                local_id,
                text,
            } => {
                if let Some(key) = self.upsert_prompt(
                    event,
                    client_message_id.as_deref(),
                    local_id.as_deref(),
                    PromptStatus::Queued,
                    text.as_deref(),
                    None,
                    None,
                ) {
                    out.push(ProjectionChange::PromptUpdated {
                        key,
                        status: PromptStatus::Queued,
                    });
                }
            }
            PromptConsumed {
                client_message_id,
                local_id,
            } => {
                if let Some(key) = self.upsert_prompt(
                    event,
                    client_message_id.as_deref(),
                    local_id.as_deref(),
                    PromptStatus::Consumed,
                    None,
                    None,
                    None,
                ) {
                    out.push(ProjectionChange::PromptUpdated {
                        key,
                        status: PromptStatus::Consumed,
                    });
                }
            }
            PromptSteered {
                client_message_id,
                local_id,
            } => {
                if let Some(key) = self.upsert_prompt(
                    event,
                    client_message_id.as_deref(),
                    local_id.as_deref(),
                    PromptStatus::Steered,
                    None,
                    None,
                    None,
                ) {
                    out.push(ProjectionChange::PromptUpdated {
                        key,
                        status: PromptStatus::Steered,
                    });
                }
            }
            PromptCancelled {
                client_message_id,
                local_id,
                reason,
            } => {
                if let Some(key) = self.upsert_prompt(
                    event,
                    client_message_id.as_deref(),
                    local_id.as_deref(),
                    PromptStatus::Cancelled,
                    None,
                    reason.as_deref(),
                    None,
                ) {
                    out.push(ProjectionChange::PromptUpdated {
                        key,
                        status: PromptStatus::Cancelled,
                    });
                }
            }
            PromptRequeued {
                client_message_id,
                local_id,
                reason,
            } => {
                if let Some(key) = self.upsert_prompt(
                    event,
                    client_message_id.as_deref(),
                    local_id.as_deref(),
                    PromptStatus::Requeued,
                    None,
                    reason.as_deref(),
                    None,
                ) {
                    out.push(ProjectionChange::PromptUpdated {
                        key,
                        status: PromptStatus::Requeued,
                    });
                }
            }
            PromptIndeterminate {
                client_message_id,
                local_id,
                reason,
            } => {
                if let Some(key) = self.upsert_prompt(
                    event,
                    client_message_id.as_deref(),
                    local_id.as_deref(),
                    PromptStatus::Indeterminate,
                    None,
                    reason.as_deref(),
                    None,
                ) {
                    out.push(ProjectionChange::PromptUpdated {
                        key,
                        status: PromptStatus::Indeterminate,
                    });
                }
            }
            PromptDeliveryVerified {
                client_message_id,
                local_id,
                verdict,
            } => {
                if let Some(key) = self.upsert_prompt(
                    event,
                    client_message_id.as_deref(),
                    local_id.as_deref(),
                    PromptStatus::DeliveryVerified,
                    None,
                    None,
                    verdict.as_deref(),
                ) {
                    out.push(ProjectionChange::PromptUpdated {
                        key,
                        status: PromptStatus::DeliveryVerified,
                    });
                }
            }
            SessionTasksChanged {
                task_id, reason, ..
            } => {
                self.apply_tasks_changed(task_id.as_deref(), reason.as_deref());
            }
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
                let waiting = waiting.unwrap_or(false);
                self.waiting = Some(WaitEntry {
                    waiting,
                    reason: *reason,
                    since: since.or_else(|| waiting.then_some(event.timestamp)),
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
                out.push(ProjectionChange::WaitChanged {
                    waiting,
                    reason: *reason,
                });
            }
            Unknown => {}
            // `BerryEventPayload` is `#[non_exhaustive]`: a newer payload is
            // ignored by this fold instead of breaking it.
            _ => {}
        }
        out
    }
}

// Keep types referenced by helper signatures visible to rustdoc.
#[allow(dead_code)]
fn _keep_types(
    _: Option<ErrorRecord>,
    _: Option<PromptWaitReason>,
    _: Option<ToolCallRecord>,
    _: Option<ToolStatus>,
) {
}
