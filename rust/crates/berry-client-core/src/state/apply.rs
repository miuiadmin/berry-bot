use super::*;

impl SessionState {
    pub(super) fn apply_payload(&mut self, event: &BerryEvent, changes: &mut Vec<StateChange>) {
        use BerryEventPayload::*;
        match &event.payload {
            // ---- session metadata ---------------------------------------
            SessionStateChanged { state } => {
                self.state = Some(state.clone());
                changes.push(StateChange::SessionStateChanged {
                    session_id: self.session_id.clone(),
                    state: state.clone(),
                });
            }
            SessionModeChanged {
                mode,
                permission_mode,
                interaction_mode,
            } => {
                let info = self.mode.get_or_insert_with(SessionModeInfo::default);
                if mode.is_some() {
                    info.mode = mode.clone();
                }
                if permission_mode.is_some() {
                    info.permission_mode = permission_mode.clone();
                }
                if interaction_mode.is_some() {
                    info.interaction_mode = interaction_mode.clone();
                }
                changes.push(StateChange::SessionModeChanged {
                    session_id: self.session_id.clone(),
                    mode: mode.clone(),
                    permission_mode: permission_mode.clone(),
                    interaction_mode: interaction_mode.clone(),
                });
            }
            SessionConfigChanged { config } => {
                let snapshot = self.config.get_or_insert_default();
                snapshot.merge_from(config);
                let info = self.mode.get_or_insert_with(SessionModeInfo::default);
                if let Some(permission) = config.permission_mode.as_ref() {
                    info.permission_mode = Some(permission.clone());
                }
                if let Some(interaction) = config.interaction_mode.as_ref() {
                    info.interaction_mode = Some(interaction.clone());
                }
                changes.push(StateChange::SessionConfigChanged {
                    session_id: self.session_id.clone(),
                    config: config.clone(),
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
                    changes.push(StateChange::SessionConfigChanged {
                        session_id: self.session_id.clone(),
                        config: snapshot.clone(),
                    });
                }
            }
            AgentStatusChanged { .. } => {}
            SessionCommandsChanged { catalog } => {
                self.catalog = Some(catalog.clone());
                changes.push(StateChange::SessionCommandsChanged {
                    session_id: self.session_id.clone(),
                });
            }
            CommandStarted {
                command_id,
                name,
                args,
                source,
            } => {
                upsert_command_run(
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
                changes.push(StateChange::CommandUpdated {
                    session_id: self.session_id.clone(),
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
                upsert_command_run(&mut self.commands, record);
                changes.push(StateChange::CommandUpdated {
                    session_id: self.session_id.clone(),
                    command_id: command_id.clone(),
                });
            }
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

            // ---- messages / thinking ------------------------------------
            MessageSnapshot {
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
            ThinkingSnapshot {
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
            ThinkingDelta {
                stream,
                offset,
                delta,
                revision,
            } => {
                self.apply_stream_delta(event, stream, *offset, delta, *revision, changes);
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

            // ---- tools ---------------------------------------------------
            ToolStarted { tool } => {
                self.apply_tool_record(event, tool, Some(ToolStatus::InProgress), changes)
            }
            ToolUpdated { tool } => self.apply_tool_record(event, tool, None, changes),
            ToolOutput { tool } => self.apply_tool_record(event, tool, None, changes),
            ToolDiff { tool } => self.apply_tool_record(event, tool, None, changes),
            ToolCompleted { tool } => {
                self.apply_tool_record(event, tool, Some(ToolStatus::Completed), changes)
            }
            ToolFailed { tool } => {
                self.apply_tool_record(event, tool, Some(ToolStatus::Failed), changes)
            }
            ToolCancelled { tool } => {
                self.apply_tool_record(event, tool, Some(ToolStatus::Cancelled), changes)
            }

            // ---- permissions --------------------------------------------
            PermissionRequested { request } => {
                self.permissions
                    .insert(request.request_id.clone(), request.clone());
                changes.push(StateChange::PermissionRequested {
                    session_id: self.session_id.clone(),
                    request_id: request.request_id.clone(),
                });
            }
            PermissionResolved {
                request_id,
                option_id,
                outcome,
                resolved_by,
            } => {
                self.permissions.remove(request_id);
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
                    session_id: self.session_id.clone(),
                    request_id: request_id.clone(),
                    outcome: outcome.clone(),
                });
            }
            PermissionCancelled { request_id, reason } => {
                self.permissions.remove(request_id);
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
                    session_id: self.session_id.clone(),
                    request_id: request_id.clone(),
                    reason: reason.clone(),
                });
            }

            // ---- questions ----------------------------------------------
            QuestionRequested { question } => {
                self.questions
                    .insert(question.request_id.clone(), question.clone());
                changes.push(StateChange::QuestionRequested {
                    session_id: self.session_id.clone(),
                    request_id: question.request_id.clone(),
                });
            }
            QuestionResolved {
                request_id,
                answers,
            } => {
                self.questions.remove(request_id);
                self.upsert_resolved_question(ResolvedQuestion {
                    request_id: request_id.clone(),
                    resolution: QuestionResolution::Resolved,
                    answers: answers.clone(),
                    reason: None,
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                changes.push(StateChange::QuestionResolved {
                    session_id: self.session_id.clone(),
                    request_id: request_id.clone(),
                });
            }
            QuestionCancelled { request_id, reason } => {
                self.questions.remove(request_id);
                self.upsert_resolved_question(ResolvedQuestion {
                    request_id: request_id.clone(),
                    resolution: QuestionResolution::Cancelled,
                    answers: None,
                    reason: reason.clone(),
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                changes.push(StateChange::QuestionCancelled {
                    session_id: self.session_id.clone(),
                    request_id: request_id.clone(),
                    reason: reason.clone(),
                });
            }

            // ---- plan ----------------------------------------------------
            PlanUpdated { plan } => {
                self.plan = Some(plan.clone());
                changes.push(StateChange::PlanChanged {
                    session_id: self.session_id.clone(),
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
                    changes.push(StateChange::PlanRemoved {
                        session_id: self.session_id.clone(),
                        plan_id: plan_id.clone(),
                    });
                }
            }

            // ---- goal ----------------------------------------------------
            GoalUpdated { goal } => {
                match self.goal.as_mut() {
                    Some(current) if current.goal_id == goal.goal_id => current.merge_from(goal),
                    _ => self.goal = Some(goal.clone()),
                }
                let status = self.goal.as_ref().map(|g| g.status).unwrap_or(goal.status);
                changes.push(StateChange::GoalChanged {
                    session_id: self.session_id.clone(),
                    goal_id: goal.goal_id.clone(),
                    status,
                });
            }
            GoalCleared { goal_id, reason } => {
                let stale = match (&self.goal, goal_id) {
                    (Some(current), Some(id)) if !id.is_empty() => current.goal_id != *id,
                    _ => false,
                };
                if !stale {
                    self.goal = None;
                    changes.push(StateChange::GoalCleared {
                        session_id: self.session_id.clone(),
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
                self.goal_commands.push(GoalCommandInfo {
                    action: action.clone(),
                    objective: objective.clone(),
                    executed_locally: *executed_locally,
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                changes.push(StateChange::GoalCommand {
                    session_id: self.session_id.clone(),
                    action: action.clone(),
                });
            }

            // ---- workflows ----------------------------------------------
            WorkflowStarted { workflow } => {
                self.apply_workflow(event, workflow, "running", changes)
            }
            WorkflowUpdated { workflow } => self.apply_workflow(event, workflow, "", changes),
            WorkflowBackgrounded { workflow } => {
                self.apply_workflow(event, workflow, "backgrounded", changes)
            }
            WorkflowCompleted { workflow } => {
                self.apply_workflow(event, workflow, "completed", changes)
            }
            WorkflowFailed { workflow } => self.apply_workflow(event, workflow, "failed", changes),
            WorkflowCancelled { workflow } => {
                self.apply_workflow(event, workflow, "cancelled", changes)
            }
            WorkflowRemoved { workflow_id } => {
                self.workflows.remove(workflow_id);
                changes.push(StateChange::WorkflowRemoved {
                    session_id: self.session_id.clone(),
                    workflow_id: workflow_id.clone(),
                });
            }

            // ---- background tasks ---------------------------------------
            BackgroundStarted { task } => {
                self.apply_background(event, task, Some("running"), false, changes)
            }
            BackgroundUpdated { task } => self.apply_background(event, task, None, false, changes),
            BackgroundFinished { task } => {
                let implied = if task.exit_code.map(|code| code != 0).unwrap_or(false) {
                    "failed"
                } else {
                    "completed"
                };
                self.apply_background(event, task, Some(implied), false, changes)
            }
            BackgroundAttention { task } => {
                self.apply_background(event, task, Some("waiting"), true, changes)
            }
            BackgroundSnapshot { tasks } => {
                self.background.clear();
                for task in tasks {
                    self.background.insert(task.task_id.clone(), task.clone());
                }
                changes.push(StateChange::BackgroundSnapshot {
                    session_id: self.session_id.clone(),
                    count: tasks.len(),
                });
            }
            BackgroundLost { task_id, reason } => {
                let promoted = reason
                    .as_deref()
                    .is_some_and(|reason| reason.starts_with("promoted"));
                if promoted {
                    self.background.remove(task_id);
                } else if let Some(task) = self.background.get_mut(task_id) {
                    task.status = "lost".into();
                    task.settled_at = ts_opt(event.timestamp);
                    task.needs_user_action = Some(false);
                }
                changes.push(StateChange::BackgroundLost {
                    session_id: self.session_id.clone(),
                    task_id: task_id.clone(),
                    reason: reason.clone(),
                });
            }

            // ---- subagents ----------------------------------------------
            SubagentStarted { subagent } => {
                self.apply_subagent(event, subagent, "running", changes)
            }
            SubagentUpdated { subagent } => self.apply_subagent(event, subagent, "", changes),
            SubagentCompleted { subagent } => {
                self.apply_subagent(event, subagent, "completed", changes)
            }
            SubagentFailed { subagent } => self.apply_subagent(event, subagent, "failed", changes),
            SubagentCancelled { subagent } => {
                self.apply_subagent(event, subagent, "cancelled", changes)
            }

            // ---- usage ---------------------------------------------------
            UsageUpdated { usage } => {
                let slot = self.usage.get_or_insert_with(UsageRecord::default);
                slot.merge_update(usage);
                changes.push(StateChange::UsageChanged {
                    session_id: self.session_id.clone(),
                });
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
                changes.push(StateChange::UsageChanged {
                    session_id: self.session_id.clone(),
                });
            }
            UsageRoundSummary { summary } => {
                let summary = crate::frame::to_json_value(&summary).unwrap_or(Value::Null);
                self.usage_round_summaries.push(summary.clone());
                changes.push(StateChange::UsageRoundSummary {
                    session_id: self.session_id.clone(),
                    summary,
                });
            }
            UsageRateLimit { info } => {
                let info = crate::frame::to_json_value(&info).unwrap_or(Value::Null);
                self.rate_limit = Some(info.clone());
                changes.push(StateChange::RateLimitChanged {
                    session_id: self.session_id.clone(),
                    info,
                });
            }

            // ---- errors / notices ----------------------------------------
            ErrorOccurred { error } => {
                self.upsert_error_entry(error, event);
                changes.push(StateChange::ErrorOccurred {
                    session_id: self.session_id.clone(),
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
                self.apply_error_retry(
                    event,
                    error.as_ref(),
                    *attempt,
                    *max_attempts,
                    *retry_after_ms,
                    changes,
                );
            }
            ErrorResolved { error_id } => {
                match error_id {
                    Some(id) => {
                        for entry in &mut self.errors {
                            if entry.error.id == *id {
                                entry.resolved = true;
                            }
                        }
                    }
                    None => {
                        for entry in &mut self.errors {
                            entry.resolved = true;
                        }
                        self.last_error_retry = None;
                    }
                }
                changes.push(StateChange::ErrorResolved {
                    session_id: self.session_id.clone(),
                    error_id: error_id.clone(),
                });
            }
            Notice {
                severity,
                title,
                description,
                message,
                code,
                source,
                data,
                // A line kept in the conversation is a row of the page, which
                // the shells read from the timeline; nothing to hold here.
                in_transcript: _,
            } => {
                let item = NoticeItem {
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
                self.notices.push(item.clone());
                changes.push(StateChange::Notice {
                    session_id: self.session_id.clone(),
                    notice: item,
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
                let cid = self.compactions[idx].compaction_id.clone();
                let status = self.compactions[idx].status.clone();
                changes.push(StateChange::CompactionChanged {
                    session_id: self.session_id.clone(),
                    compaction_id: cid,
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
                let cid = self.compactions[idx].compaction_id.clone();
                let status = self.compactions[idx].status.clone();
                changes.push(StateChange::CompactionChanged {
                    session_id: self.session_id.clone(),
                    compaction_id: cid,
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
                let cid = self.compactions[idx].compaction_id.clone();
                let status = self.compactions[idx].status.clone();
                changes.push(StateChange::CompactionChanged {
                    session_id: self.session_id.clone(),
                    compaction_id: cid,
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
                let cid = self.compactions[idx].compaction_id.clone();
                let status = self.compactions[idx].status.clone();
                changes.push(StateChange::CompactionChanged {
                    session_id: self.session_id.clone(),
                    compaction_id: cid,
                    status,
                });
            }

            // ---- artifacts ----------------------------------------------
            ArtifactImage {
                image_id,
                file_name,
                mime_type,
                source,
                path,
                status,
            } => {
                self.images.push(ImageArtifact {
                    image_id: image_id.clone(),
                    file_name: file_name.clone(),
                    mime_type: mime_type.clone(),
                    source: source.clone(),
                    path: path.clone(),
                    status: status.clone(),
                    timestamp: ts_opt(event.timestamp),
                    turn_id: event.turn_id.clone(),
                });
                changes.push(StateChange::ArtifactImage {
                    session_id: self.session_id.clone(),
                    image_id: image_id.clone(),
                });
            }
            ArtifactDiff {
                call_id,
                path,
                diff,
            } => {
                self.diffs.push(DiffArtifact {
                    call_id: call_id.clone(),
                    path: path.clone(),
                    diff: diff.clone(),
                    timestamp: ts_opt(event.timestamp),
                    turn_id: event.turn_id.clone(),
                });
                changes.push(StateChange::ArtifactDiff {
                    session_id: self.session_id.clone(),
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
            } => {
                self.files.push(FileArtifact {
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
                changes.push(StateChange::ArtifactFile {
                    session_id: self.session_id.clone(),
                    file_id: file_id.clone(),
                });
            }

            // ---- prompt delivery / queue --------------------------------
            PromptQueued {
                client_message_id,
                local_id,
                text,
            } => {
                self.upsert_prompt(
                    event,
                    client_message_id.as_deref(),
                    local_id.as_deref(),
                    PromptStatus::Queued,
                    text.as_deref(),
                    None,
                    None,
                    changes,
                );
                if let Some(text) = text {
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
            }
            PromptConsumed {
                client_message_id,
                local_id,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                PromptStatus::Consumed,
                None,
                None,
                None,
                changes,
            ),
            PromptSteered {
                client_message_id,
                local_id,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                PromptStatus::Steered,
                None,
                None,
                None,
                changes,
            ),
            PromptCancelled {
                client_message_id,
                local_id,
                reason,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                PromptStatus::Cancelled,
                None,
                reason.as_deref(),
                None,
                changes,
            ),
            PromptRequeued {
                client_message_id,
                local_id,
                reason,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                PromptStatus::Requeued,
                None,
                reason.as_deref(),
                None,
                changes,
            ),
            PromptIndeterminate {
                client_message_id,
                local_id,
                reason,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                PromptStatus::Indeterminate,
                None,
                reason.as_deref(),
                None,
                changes,
            ),
            PromptDeliveryVerified {
                client_message_id,
                local_id,
                verdict,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                PromptStatus::DeliveryVerified,
                None,
                None,
                verdict.as_deref(),
                changes,
            ),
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
                let waiting = waiting.unwrap_or(false);
                self.waiting = Some(PromptWaitState {
                    waiting,
                    reason: *reason,
                    since: since.or_else(|| waiting.then_some(event.timestamp)),
                    turn_started_at: *turn_started_at,
                    last_progress_at: *last_progress_at,
                    attempts: *attempts,
                    machine_busy: *machine_busy,
                    machine_capacity: *machine_capacity,
                    session_id: session_id.clone().or_else(|| Some(self.session_id.clone())),
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                changes.push(StateChange::WaitChanged {
                    session_id: self.session_id.clone(),
                    waiting,
                    reason: *reason,
                });
            }

            // ---- turns ---------------------------------------------------
            TurnStarted {
                trigger,
                started_modes,
                model,
                attempt,
            } => {
                let turn_id = resolve_turn_id(event);
                let mut turn = match self.active_turn.take() {
                    Some(existing) if existing.turn_id == turn_id => existing,
                    _ => TurnState::new(&turn_id),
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
                changes.push(StateChange::TurnStarted {
                    session_id: self.session_id.clone(),
                    turn_id,
                    trigger: trigger.clone(),
                    model: model.clone(),
                });
            }
            TurnUpdated { status, data } => {
                let turn_id = event
                    .turn_id
                    .clone()
                    .or_else(|| self.active_turn.as_ref().map(|t| t.turn_id.clone()))
                    .unwrap_or_else(|| format!("turn_{}", event.event_id));
                if self.active_turn.is_none() {
                    let mut turn = TurnState::new(&turn_id);
                    turn.started_at = ts_opt(event.timestamp);
                    self.active_turn = Some(turn);
                }
                let turn = self.active_turn.as_mut().expect("active turn just ensured");
                if status.is_some() {
                    turn.status = status.clone();
                }
                if data.is_some() {
                    turn.data = data.clone();
                }
                let active_id = turn.turn_id.clone();
                changes.push(StateChange::TurnUpdated {
                    session_id: self.session_id.clone(),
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
                let mut turn = self
                    .active_turn
                    .take()
                    .unwrap_or_else(|| TurnState::new(fallback_id));
                if turn.turn_id.is_empty() {
                    turn.turn_id = resolve_turn_id(event);
                }
                turn.ended_at = ts_opt(event.timestamp);
                turn.outcome = Some(outcome.clone());
                // A finished turn's status says how it ended; leaving it
                // `running` (as it was set at turn.started) kept any reader
                // of the turn list believing the turn was still on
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
                let ended_id = turn.turn_id.clone();
                let close_background = stop_reason.as_deref() == Some("runner_restarted")
                    || outcome.as_str() != "completed";
                self.turns.push(turn);
                changes.push(StateChange::TurnEnded {
                    session_id: self.session_id.clone(),
                    turn_id: ended_id.clone(),
                    outcome: outcome.clone(),
                });
                // Parity with the hub/store projection (Constitution G1): a
                // tool cannot still be doing foreground work once its turn is
                // over — `close_tool_record` is the one shared rule.
                let ended_at = ts_opt(event.timestamp);
                let mut closed: Vec<(String, ToolStatus, ToolCallRecord)> = Vec::new();
                for call_id in self.tools_order.clone() {
                    if let Some(tool) = self.tools.get_mut(&call_id)
                        && berry_protocol::close_tool_record(tool, ended_at)
                    {
                        closed.push((call_id, tool.status, tool.clone()));
                    }
                }
                for (call_id, status, record) in closed {
                    changes.push(StateChange::ToolUpdated {
                        session_id: self.session_id.clone(),
                        call_id,
                        status,
                        record,
                    });
                }
                // The same turn-end rule closes every still-open workflow and
                // subagent (the runner's flush is unconditional); closing all,
                // not only this turn's records, also clears leftovers from an
                // abrupt runner restart on an earlier turn so they never show
                // as "Agent working" rows after the answer has finished.
                let workflow_ids: Vec<String> = self.workflows.keys().cloned().collect();
                for workflow_id in workflow_ids {
                    if let Some(workflow) = self.workflows.get_mut(&workflow_id)
                        && berry_protocol::close_workflow_record(
                            workflow,
                            ended_at,
                            close_background,
                        )
                    {
                        changes.push(StateChange::WorkflowChanged {
                            session_id: self.session_id.clone(),
                            workflow_id,
                            status: workflow.status.clone(),
                        });
                    }
                }
                let subagent_ids: Vec<String> = self.subagents.keys().cloned().collect();
                for agent_id in subagent_ids {
                    if let Some(subagent) = self.subagents.get_mut(&agent_id)
                        && berry_protocol::close_subagent_record(subagent, ended_at)
                    {
                        changes.push(StateChange::SubagentChanged {
                            session_id: self.session_id.clone(),
                            agent_id,
                            status: subagent.status.clone(),
                        });
                    }
                }
            }

            // ---- unknown future payloads --------------------------------
            Unknown => {
                // Forward compatibility: ignore the payload; the cursor has
                // already advanced above.
            }
            // `BerryEventPayload` is `#[non_exhaustive]`: a payload added by a
            // newer protocol revision is ignored rather than breaking the fold.
            _ => {}
        }
    }

    // -- stream helpers -----------------------------------------------------
}
