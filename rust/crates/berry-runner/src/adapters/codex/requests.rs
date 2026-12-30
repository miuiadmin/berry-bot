use super::*;

// ---------------------------------------------------------------------------
// Pure notification parser
// ---------------------------------------------------------------------------

pub(super) fn raw_item_text(value: &Value, keys: &[&str]) -> Option<String> {
    let obj = value.as_object()?;
    keys.iter()
        .find_map(|key| obj.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

pub(super) fn raw_item_error(value: &Value) -> Option<String> {
    let obj = value.as_object()?;
    if let Some(error) = obj.get("error") {
        if let Some(text) = error.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            return Some(text.to_string());
        }
        if let Some(text) = error
            .get("message")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(text.to_string());
        }
    }
    raw_item_text(value, &["errorMessage", "error_message"])
}

pub(super) fn handle_raw_response_item(
    params: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let Some(item) = params.get("item").filter(|v| v.is_object()) else {
        return vec![];
    };
    let Some(item_type_raw) = get_str(item, &["type"]) else {
        return vec![];
    };
    let item_type = normalize_item_type(&item_type_raw);
    let call_id = get_str(item, &["call_id", "callId", "id"]);
    let turn_id = state.turn_id.clone();
    let session_id = state
        .session_id
        .clone()
        .or_else(|| state.thread_id.clone())
        .unwrap_or_default();
    match item_type.as_str() {
        "functioncall" => {
            let Some(call_id) = call_id else {
                return vec![];
            };
            let Some(name) = get_str(item, &["name", "tool"]) else {
                return vec![];
            };
            let Some(tool) = crate::subagent::codex_collab_tool_name(&json!({"tool": name})) else {
                return vec![];
            };
            if !matches!(tool.as_str(), "spawn_agent" | "resume_agent") {
                return vec![];
            }
            let args = match item.get("arguments") {
                Some(Value::String(text)) => {
                    serde_json::from_str::<Value>(text).unwrap_or(Value::Null)
                }
                Some(value) => value.clone(),
                None => Value::Null,
            };
            let task_name = get_str(&args, &["task_name", "taskName", "name"]);
            let prompt = get_str(&args, &["message", "prompt", "task"]);
            let title = task_name
                .clone()
                .or_else(|| prompt.clone().map(|p| p.chars().take(100).collect()))
                .unwrap_or_else(|| "Agent".to_string());
            let record = berry_protocol::SubagentRecord {
                agent_id: call_id.clone(),
                parent_agent_id: None,
                session_id: (!session_id.is_empty()).then(|| session_id.clone()),
                turn_id: (!turn_id.is_empty()).then(|| turn_id.clone()),
                origin: Some("provider_native".to_string()),
                driver: Some("codex".to_string()),
                title: Some(title),
                prompt,
                agent_type: get_str(&args, &["agent_type", "agentType", "subagent_type"]),
                model: get_str(&args, &["model"]),
                status: "running".to_string(),
                workflow_id: None,
                result: None,
                error: None,
                tokens: None,
                ..Default::default()
            };
            let out = state.subagents.start_record(record);
            stamp_codex_events(state, out)
        }
        "functioncalloutput" => {
            let Some(call_id) = call_id else {
                return vec![];
            };
            if !state.subagents.active.contains_key(&call_id) {
                return vec![];
            }
            let is_error = get_bool(item, &["is_error", "isError"]).unwrap_or(false);
            let error = raw_item_error(item);
            let output = raw_item_text(item, &["output", "result", "content", "text"])
                .or_else(|| error.clone());
            let out = state.subagents.finish_by_id(
                &call_id,
                output.as_deref(),
                is_error || error.is_some(),
            );
            stamp_codex_events(state, out)
        }
        "subagent" | "agentrun" => {
            let Some(agent_id) = get_str(
                item,
                &["agentId", "agent_id", "id", "threadId", "thread_id"],
            ) else {
                return vec![];
            };
            let status = crate::subagent::codex_agent_status(item);
            let message = crate::subagent::codex_agent_message(item)
                .or_else(|| get_str(item, &["summary", "result", "output"]));
            if status == "running" {
                if state.subagents.active.contains_key(&agent_id) {
                    return vec![];
                }
                let record = berry_protocol::SubagentRecord {
                    agent_id: agent_id.clone(),
                    parent_agent_id: get_str(item, &["parentAgentId", "parent_agent_id"]),
                    session_id: (!session_id.is_empty()).then(|| session_id.clone()),
                    turn_id: (!turn_id.is_empty()).then(|| turn_id.clone()),
                    origin: Some("provider_native".to_string()),
                    driver: Some("codex".to_string()),
                    title: get_str(item, &["title", "name", "prompt"]),
                    prompt: get_str(item, &["prompt", "input"]),
                    agent_type: get_str(item, &["agentType", "agent_type"]),
                    model: get_str(item, &["model"]),
                    status: "running".to_string(),
                    workflow_id: None,
                    result: None,
                    error: None,
                    tokens: None,
                    ..Default::default()
                };
                let out = state.subagents.start_record(record);
                stamp_codex_events(state, out)
            } else {
                let out =
                    state
                        .subagents
                        .finish_by_id(&agent_id, message.as_deref(), status == "failed");
                stamp_codex_events(state, out)
            }
        }
        _ => vec![],
    }
}

/// Parse one Codex app-server notification into adapter events, updating
/// `state` (stream buffers, tool records, turn outcome). Unknown methods are
/// ignored (logged at debug level) and never panic.
pub fn parse_codex_notification(
    method: &str,
    params: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let mut events = parse_codex_notification_inner(method, params, state);
    for event in &mut events {
        if event.native_type.is_none() {
            event.native_type = Some(method.to_string());
        }
    }
    events
}

pub(super) fn notification_thread_id(params: &Value) -> Option<String> {
    extract_thread_id(params).or_else(|| {
        object_at(params, &["tokenUsage", "token_usage"])
            .and_then(|u| get_str(u, &["threadId", "thread_id"]))
    })
}

pub(super) fn notification_turn_id(params: &Value) -> Option<String> {
    extract_turn_id(params).or_else(|| {
        object_at(params, &["tokenUsage", "token_usage"])
            .and_then(|u| get_str(u, &["turnId", "turn_id"]))
    })
}

/// A child thread's notifications arrive on the parent connection: never let
/// them touch the main turn's state, terminal/outcome or tool records.
pub(super) fn foreign_thread_notification(
    method: &str,
    params: &Value,
    state: &CodexTurnState,
) -> bool {
    if let (Some(main), Some(incoming)) =
        (state.thread_id.as_deref(), notification_thread_id(params))
        && main != incoming
    {
        return true;
    }
    let turn_scoped = method.starts_with("turn/")
        || matches!(
            method,
            "item/started" | "item/completed" | "item/agentMessage/delta" | "error"
        );
    if turn_scoped
        && let (Some(current), Some(incoming)) = (
            state.native_turn_id.as_deref(),
            notification_turn_id(params),
        )
        && current != incoming
    {
        return true;
    }
    false
}

pub(super) fn parse_codex_notification_inner(
    method: &str,
    params: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    if foreign_thread_notification(method, params, state) {
        tracing::debug!(
            method,
            "codex: ignoring a notification from a foreign thread/turn"
        );
        return vec![];
    }
    if let Some(wrapped) = method.strip_prefix("codex/event/") {
        return parse_wrapped_codex_event(wrapped, params, state);
    }
    match method {
        "item/agentMessage/delta" => {
            apply_scope(state, params);
            handle_agent_message_delta(params, state)
        }
        "item/reasoning/textDelta" | "item/reasoning/summaryTextDelta" => {
            apply_scope(state, params);
            handle_reasoning_delta(params, state)
        }
        "item/reasoning/summaryPartAdded" => {
            // No section-break event in the unified protocol; ignore.
            vec![]
        }
        "item/commandExecution/outputDelta" => {
            apply_scope(state, params);
            handle_command_output_delta(params, state)
        }
        "item/started" => {
            apply_scope(state, params);
            handle_item_event("item/started", params, state)
        }
        "item/completed" => {
            apply_scope(state, params);
            handle_item_event("item/completed", params, state)
        }
        "turn/started" => handle_turn_started(params, state),
        "turn/completed" => handle_turn_completed(params, state),
        "turn/plan/updated" => {
            apply_scope(state, params);
            handle_plan_update(params, state)
        }
        "thread/tokenUsage/updated"
        | "turn/tokenUsage/updated"
        | "tokenUsage/updated"
        | "usage/updated" => handle_token_usage(params, state),
        "turn/diff/updated" => {
            apply_scope(state, params);
            let diff = get_str(params, &["diff", "unified_diff", "unifiedDiff"]);
            match diff {
                Some(diff) => vec![make_event(
                    state,
                    BerryEventPayload::ArtifactDiff {
                        call_id: None,
                        path: None,
                        diff: Some(diff),
                    },
                    None,
                )],
                None => vec![],
            }
        }
        "account/rateLimits/updated" => {
            apply_scope(state, params);
            vec![make_event(
                state,
                BerryEventPayload::UsageRateLimit {
                    info: codex_rate_limit_info(params),
                },
                None,
            )]
        }
        "thread/started" | "thread/resumed" => {
            apply_scope(state, params);
            vec![]
        }
        "thread/goal/updated" => {
            apply_scope(state, params);
            let turn_id = state
                .native_turn_id
                .clone()
                .or_else(|| extract_turn_id(params));
            let out = state.goal.handle_codex_goal_updated(
                params,
                turn_id.as_deref(),
                crate::turn::now_ms(),
            );
            stamp_codex_events(state, out)
        }
        "thread/goal/cleared" => {
            apply_scope(state, params);
            let out = state.goal.handle_codex_goal_cleared(params);
            stamp_codex_events(state, out)
        }
        "thread/compacted" => {
            apply_scope(state, params);
            let thread_id = extract_thread_id(params).or_else(|| state.thread_id.clone());
            let turn_id = extract_turn_id(params);
            match thread_id {
                Some(thread_id) => {
                    let compaction_id = match turn_id {
                        Some(turn) => format!("{thread_id}:{turn}"),
                        None => format!("{thread_id}:compacted"),
                    };
                    let mut out = Vec::new();
                    if state.started_compactions.insert(compaction_id.clone()) {
                        out.push(make_event(
                            state,
                            BerryEventPayload::CompactionStarted {
                                compaction_id: Some(compaction_id.clone()),
                                trigger: None,
                                tokens_before: None,
                            },
                            Some(&compaction_id),
                        ));
                    }
                    out.extend(crate::compaction::codex_compaction_end_events(
                        &compaction_id,
                        params,
                        false,
                        None,
                    ));
                    if state.compacting {
                        state.terminal = true;
                        state.outcome = Some("completed".into());
                        state.stop_reason = Some("compact".into());
                    }
                    stamp_codex_events(state, out)
                }
                None => vec![],
            }
        }
        "rawResponseItem/completed" => handle_raw_response_item(params, state),
        "error" => {
            let out = handle_error_notification(params, state);
            stamp_codex_events(state, out)
        }
        "item/fileChange/patchUpdated" => {
            apply_scope(state, params);
            handle_file_change_patch_updated(params, state)
        }
        "item/mcpToolCall/progress" => {
            apply_scope(state, params);
            handle_mcp_progress(params, state)
        }
        "item/commandExecution/terminalInteraction" => {
            apply_scope(state, params);
            handle_terminal_interaction(params, state)
        }
        "thread/name/updated" => {
            apply_scope(state, params);
            get_str(params, &["threadName", "name", "title"])
                .filter(|title| !title.trim().is_empty())
                .map(|title| {
                    vec![make_event(
                        state,
                        BerryEventPayload::SessionTitleChanged { title },
                        None,
                    )]
                })
                .unwrap_or_default()
        }
        "thread/settings/updated" => {
            apply_scope(state, params);
            let settings = params
                .get("threadSettings")
                .filter(|v| v.is_object())
                .unwrap_or(params);
            let mut config = berry_protocol::SessionConfigRecord {
                reason: Some("settings".to_string()),
                ..Default::default()
            };
            if let Some(model) = get_str(settings, &["model"]) {
                config.model = Some(model);
            }
            if let Some(effort) = get_str(settings, &["effort", "reasoningEffort"]) {
                config.reasoning_effort = Some(effort);
            }
            if let Some(provider) = get_str(settings, &["modelProvider", "provider"]) {
                config.provider = Some(provider);
            }
            if let Some(cwd) = get_str(settings, &["cwd"]) {
                config.cwd = Some(cwd);
            }
            let collaboration = settings
                .get("collaborationMode")
                .or_else(|| settings.get("collaboration_mode"));
            let interaction_mode = match collaboration {
                Some(Value::String(mode)) if !mode.is_empty() => Some(mode.clone()),
                Some(value) if value.is_object() => get_str(value, &["mode"]),
                _ => None,
            };
            if let Some(mode) = interaction_mode {
                config.interaction_mode = Some(mode);
            }
            match settings
                .get("approvalPolicy")
                .or_else(|| settings.get("approval_policy"))
            {
                Some(Value::String(policy)) if !policy.is_empty() => {
                    config.approval_policy = Some(policy.clone());
                }
                Some(value) if !value.is_null() => {
                    config
                        .extra
                        .insert("approvalPolicy".to_string(), value.clone());
                }
                _ => {}
            }
            if let Some(reviewer) = get_str(settings, &["approvalsReviewer", "approvals_reviewer"])
            {
                config
                    .extra
                    .insert("approvalsReviewer".to_string(), json!(reviewer));
            }
            if let Some(sandbox) = settings
                .get("sandboxPolicy")
                .or_else(|| settings.get("sandbox_policy"))
            {
                config.sandbox_mode = sandbox
                    .as_str()
                    .map(String::from)
                    .or_else(|| get_str(sandbox, &["type"]));
            }
            if config.model.is_some()
                || config.reasoning_effort.is_some()
                || config.provider.is_some()
                || config.interaction_mode.is_some()
                || config.approval_policy.is_some()
                || config.sandbox_mode.is_some()
                || !config.extra.is_empty()
            {
                vec![make_event(
                    state,
                    BerryEventPayload::SessionConfigChanged { config },
                    None,
                )]
            } else {
                vec![]
            }
        }
        "thread/status/changed" => {
            apply_scope(state, params);
            let status = params
                .get("status")
                .filter(|v| v.is_object())
                .or_else(|| params.get("thread").and_then(|t| t.get("status")));
            let status_type = status
                .and_then(|s| get_str(s, &["type"]))
                .or_else(|| get_str(params, &["statusType", "status_type"]));
            if status_type.as_deref() == Some("systemError") {
                let message = status
                    .and_then(|s| get_str(s, &["message", "error"]))
                    .or_else(|| get_str(params, &["message", "error"]))
                    .unwrap_or_else(|| "Codex thread entered systemError".to_string());
                vec![make_event(
                    state,
                    BerryEventPayload::ErrorOccurred {
                        error: provider_error_record(state, message, None, None),
                    },
                    None,
                )]
            } else {
                let flags: Vec<String> = status
                    .and_then(|s| s.get("activeFlags").or_else(|| s.get("active_flags")))
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| item.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                let waiting = flags.iter().any(|flag| {
                    matches!(
                        flag.as_str(),
                        "waitingOnApproval" | "waitingOnUserInput" | "waiting_on_approval"
                    )
                });
                let state_name = if waiting {
                    Some("waiting")
                } else {
                    match status_type.as_deref() {
                        Some("active") => Some("running"),
                        Some("idle") => Some("idle"),
                        _ => None,
                    }
                };
                state_name
                    .map(|name| {
                        vec![make_event(
                            state,
                            BerryEventPayload::SessionStateChanged {
                                state: name.to_string(),
                            },
                            None,
                        )]
                    })
                    .unwrap_or_default()
            }
        }
        "warning"
        | "guardianWarning"
        | "configWarning"
        | "deprecationNotice"
        | "model/verification"
        | "model/safetyBuffering/updated"
        | "modelProvider/authRecoveryStarted"
        | "modelProvider/authRecoveryCompleted"
        | "turn/moderationMetadata"
        | "hook/started"
        | "hook/completed"
        | "skills/changed"
        | "subagent/started"
        | "subagent/completed" => codex_lifecycle_notice(method, params, state),
        "model/rerouted" => {
            apply_scope(state, params);
            let from_model = get_str(params, &["fromModel", "from_model"]);
            let to_model = get_str(params, &["toModel", "to_model"]);
            if let Some(to) = to_model.as_ref() {
                state.model = Some(to.clone());
            }
            let config = berry_protocol::SessionConfigRecord {
                model: to_model.clone(),
                previous_model: from_model.clone(),
                reason: Some("rerouted".to_string()),
                ..Default::default()
            };
            let mut out = vec![make_event(
                state,
                BerryEventPayload::SessionConfigChanged { config },
                None,
            )];
            out.push(make_event(
                state,
                BerryEventPayload::Notice {
                    severity: Some("info".to_string()),
                    title: Some("Model rerouted".to_string()),
                    description: None,
                    message: get_str(params, &["reason"]),
                    code: Some("model_rerouted".to_string()),
                    source: Some("codex".to_string()),
                    data: Some(params.clone()),
                    in_transcript: None,
                },
                None,
            ));
            out
        }
        "thread/archived" | "thread/unarchived" | "thread/deleted" | "thread/closed"
        | "thread/reverted" => {
            apply_scope(state, params);
            let state_name = match method {
                "thread/archived" => "archived",
                "thread/unarchived" => "active",
                "thread/deleted" => "deleted",
                "thread/closed" => "closed",
                _ => "reverted",
            };
            vec![make_event(
                state,
                BerryEventPayload::SessionStateChanged {
                    state: state_name.to_string(),
                },
                None,
            )]
        }
        _ => {
            tracing::debug!(
                target: "berry_runner::codex",
                method,
                "ignoring unhandled codex notification"
            );
            vec![]
        }
    }
}

pub(super) fn codex_lifecycle_notice(
    method: &str,
    params: &Value,
    state: &CodexTurnState,
) -> Vec<AdapterEvent> {
    let (severity, code, title, message) = match method {
        "warning" | "guardianWarning" => (
            "warning",
            method.replace('/', "_"),
            "Codex warning",
            get_str(params, &["message", "summary"]),
        ),
        "configWarning" => (
            "warning",
            "config_warning".to_string(),
            "Codex config warning",
            get_str(params, &["summary", "message"]),
        ),
        "deprecationNotice" => (
            "warning",
            "deprecation_notice".to_string(),
            "Deprecation notice",
            get_str(params, &["summary", "message"]),
        ),
        "model/verification" => (
            "info",
            "model_verification".to_string(),
            "Model verification",
            None,
        ),
        "model/safetyBuffering/updated" => (
            "info",
            "safety_buffering".to_string(),
            "Safety buffering updated",
            None,
        ),
        "modelProvider/authRecoveryStarted" => (
            "warning",
            "auth_recovery_started".to_string(),
            "Provider auth recovery started",
            get_str(params, &["message"]),
        ),
        "modelProvider/authRecoveryCompleted" => (
            "info",
            "auth_recovery_completed".to_string(),
            "Provider auth recovery completed",
            get_str(params, &["message"]),
        ),
        "turn/moderationMetadata" => (
            "info",
            "moderation_metadata".to_string(),
            "Moderation metadata",
            None,
        ),
        "hook/started" => ("info", "hook_started".to_string(), "Hook started", None),
        "hook/completed" => ("info", "hook_completed".to_string(), "Hook completed", None),
        "skills/changed" => ("info", "skills_changed".to_string(), "Skills changed", None),
        "subagent/started" => (
            "info",
            "subagent_started".to_string(),
            "Subagent started",
            None,
        ),
        "subagent/completed" => (
            "info",
            "subagent_completed".to_string(),
            "Subagent completed",
            None,
        ),
        _ => ("info", method.replace('/', "_"), "Codex notice", None),
    };
    vec![make_event(
        state,
        BerryEventPayload::Notice {
            severity: Some(severity.to_string()),
            title: Some(title.to_string()),
            description: get_str(params, &["details"])
                .or_else(|| get_str(params, &["run"]).or_else(|| get_str(params, &["summary"]))),
            message,
            code: Some(code),
            source: Some("codex".to_string()),
            data: Some(params.clone()),
            in_transcript: None,
        },
        None,
    )]
}

pub(super) fn handle_file_change_patch_updated(
    params: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let Some(item_id) = extract_item_id(params) else {
        return vec![];
    };
    let Some(mut record) = state.tools.get(&item_id).cloned() else {
        return vec![];
    };
    let changes = parse_file_changes(params);
    if !changes.is_empty() {
        record.title = Some(file_change_title(&changes));
        record.changes = Some(changes);
    }
    record.completed_at = None;
    state.tools.insert(item_id.clone(), record.clone());
    vec![make_event(
        state,
        BerryEventPayload::ToolDiff { tool: record },
        Some(&item_id),
    )]
}

pub(super) fn handle_mcp_progress(params: &Value, state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    let Some(item_id) = extract_item_id(params) else {
        return vec![];
    };
    let Some(mut record) = state.tools.get(&item_id).cloned() else {
        return vec![];
    };
    if let Some(message) = get_str(params, &["message", "progress"]) {
        record.progress = Some(json!({ "message": message }));
    }
    state.tools.insert(item_id.clone(), record.clone());
    vec![make_event(
        state,
        BerryEventPayload::ToolUpdated { tool: record },
        Some(&item_id),
    )]
}

pub(super) fn handle_terminal_interaction(
    params: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let Some(item_id) = extract_item_id(params) else {
        return vec![];
    };
    let Some(mut record) = state.tools.get(&item_id).cloned() else {
        return vec![];
    };
    if let Some(process_id) = get_str(params, &["processId", "process_id"]) {
        record.process_id = Some(process_id);
    }
    if let Some(stdin) = get_str(params, &["stdin"]) {
        let mut progress = record.progress.take().unwrap_or_else(|| json!({}));
        if let Some(obj) = progress.as_object_mut() {
            obj.insert("stdin".into(), Value::String(stdin));
        }
        record.progress = Some(progress);
    }
    state.tools.insert(item_id.clone(), record.clone());
    vec![make_event(
        state,
        BerryEventPayload::ToolUpdated { tool: record },
        Some(&item_id),
    )]
}

/// Terminalize projections at turn end (dangling subagents / background
/// handoffs lost when the process exits / unresolved retry state).
pub fn flush_codex_turn(state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    let now = crate::turn::now_ms();
    let mut out = Vec::new();
    out.extend(state.subagents.flush());
    out.extend(state.background.flush_lost("process_exit"));
    out.extend(state.diag.resolve());
    let _ = now;
    out
}

/// Convert the collected terminal state into the runner's normalized outcome.
pub fn outcome_from_state(state: &CodexTurnState) -> AdapterOutcome {
    match state.outcome.as_deref() {
        Some("completed") => AdapterOutcome {
            outcome: "completed".into(),
            stop_reason: state
                .stop_reason
                .clone()
                .or_else(|| Some("completed".into())),
            num_turns: None,
            error: None,
        },
        Some("cancelled") => AdapterOutcome {
            outcome: "cancelled".into(),
            stop_reason: state
                .stop_reason
                .clone()
                .or_else(|| Some("cancelled".into())),
            num_turns: None,
            error: None,
        },
        Some("failed") => AdapterOutcome {
            outcome: "failed".into(),
            stop_reason: state.stop_reason.clone(),
            num_turns: None,
            error: Some(
                state
                    .error
                    .clone()
                    .unwrap_or_else(|| "codex turn failed".to_string()),
            ),
        },
        _ => AdapterOutcome::failed("codex turn ended without an outcome"),
    }
}

// ---------------------------------------------------------------------------
// Reverse-request question bridge
// ---------------------------------------------------------------------------

/// Codex app-server server→client request methods answered through the shared
/// [`QuestionBroker`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodexQuestionMethod {
    /// `item/tool/requestUserInput` (EXPERIMENTAL). Params:
    /// `{threadId, turnId, itemId, isBlocking, questions:[{id, header,
    /// question, isOther, isSecret, options?:[{label, description}]}]}`.
    /// Response: `{answers: {<questionId>: {answers: [<string>, ...]}}}`.
    RequestUserInput,
    /// `mcpServer/elicitation/request`. Params: `{serverName, threadId,
    /// turnId?, mode: "form"|"url"|..., message, requestedSchema?,
    /// elicitationId?, url?}`. Response: `{action: "accept"|"decline"|"cancel",
    /// content?}`.
    McpElicitation,
}

/// Map a server→client request method to the question bridge, or `None` for
/// other reverse requests (which still get JSON-RPC `-32601`).
pub fn codex_question_method(method: &str) -> Option<CodexQuestionMethod> {
    match method {
        "item/tool/requestUserInput" => Some(CodexQuestionMethod::RequestUserInput),
        "mcpServer/elicitation/request" => Some(CodexQuestionMethod::McpElicitation),
        _ => None,
    }
}

/// Build the `question.requested` adapter event (`channel: control`, item id
/// = request id).
pub fn codex_question_requested_event(question: QuestionRecord) -> AdapterEvent {
    let request_id = question.request_id.clone();
    AdapterEvent::new(BerryEventPayload::QuestionRequested { question })
        .with_item(request_id)
        .with_channel(Channel::Control)
}

/// Build the `question.resolved` adapter event.
pub fn codex_question_resolved_event(request_id: String, answers: Value) -> AdapterEvent {
    AdapterEvent::new(BerryEventPayload::QuestionResolved {
        request_id,
        answers: Some(answers),
    })
    .with_channel(Channel::Control)
}

/// Build the `question.cancelled` adapter event.
pub fn codex_question_cancelled_event(request_id: String, reason: &str) -> AdapterEvent {
    AdapterEvent::new(BerryEventPayload::QuestionCancelled {
        request_id,
        reason: Some(reason.to_string()),
    })
    .with_channel(Channel::Control)
}

/// Map one Codex `request_user_input` question into the web-next/Cursor
/// `{questions:[{id, prompt, options:[{id, label}]}]}` shape while preserving
/// the original header/question/isOther/isSecret metadata.
pub(super) fn map_codex_question(question: &Value) -> Value {
    let id = get_str(question, &["id", "questionId", "key"]).unwrap_or_default();
    let header = get_str(question, &["header", "title"]);
    let question_text = get_str(question, &["question", "prompt", "message"]);
    let prompt = question_text
        .clone()
        .or_else(|| header.clone())
        .unwrap_or_else(|| id.clone());
    let options: Vec<Value> = question
        .get("options")
        .and_then(Value::as_array)
        .map(|options| {
            options
                .iter()
                .filter_map(|option| match option {
                    Value::String(label) => Some(json!({"id": label, "label": label})),
                    Value::Object(_) => {
                        let label = get_str(option, &["label", "title", "name", "text"])
                            .unwrap_or_default();
                        let option_id = get_str(option, &["id", "value", "optionId"])
                            .unwrap_or_else(|| label.clone());
                        let mut mapped = Map::new();
                        mapped.insert("id".into(), Value::String(option_id));
                        mapped.insert("label".into(), Value::String(label));
                        if let Some(description) = get_str(option, &["description", "desc"]) {
                            mapped.insert("description".into(), Value::String(description));
                        }
                        Some(Value::Object(mapped))
                    }
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();
    let mut mapped = Map::new();
    mapped.insert("id".into(), Value::String(id));
    mapped.insert("prompt".into(), Value::String(prompt));
    if let Some(header) = header {
        mapped.insert("header".into(), Value::String(header));
    }
    if let Some(question_text) = question_text {
        mapped.insert("question".into(), Value::String(question_text));
    }
    for key in ["isOther", "isSecret"] {
        if let Some(flag) = question.get(key).filter(|v| v.is_boolean()) {
            mapped.insert(key.into(), flag.clone());
        }
    }
    mapped.insert("options".into(), Value::Array(options));
    Value::Object(mapped)
}

/// Build the [`QuestionRecord`] for a Codex reverse question request.
pub fn build_codex_question_record(
    method: CodexQuestionMethod,
    request_id: String,
    session_id: String,
    turn_id: String,
    params: &Value,
) -> QuestionRecord {
    match method {
        CodexQuestionMethod::RequestUserInput => {
            let tool_call_id = get_str(
                params,
                &[
                    "itemId",
                    "item_id",
                    "callId",
                    "call_id",
                    "toolCallId",
                    "tool_call_id",
                ],
            );
            let prompt = get_str(params, &["message", "prompt", "title"])
                .or_else(|| {
                    params
                        .get("questions")
                        .and_then(Value::as_array)
                        .and_then(|questions| questions.first())
                        .and_then(|first| {
                            get_str(first, &["question", "header", "prompt", "title"])
                        })
                })
                .unwrap_or_default();
            let fields = params
                .get("questions")
                .and_then(Value::as_array)
                .map(|questions| {
                    let mapped: Vec<Value> = questions.iter().map(map_codex_question).collect();
                    let mut fields = Map::new();
                    fields.insert("questions".into(), Value::Array(mapped));
                    if let Some(is_blocking) = params.get("isBlocking").filter(|v| v.is_boolean()) {
                        fields.insert("isBlocking".into(), is_blocking.clone());
                    }
                    Value::Object(fields)
                });
            QuestionRecord {
                request_id,
                session_id: Some(session_id),
                turn_id: Some(turn_id),
                tool_call_id,
                prompt: Some(prompt),
                fields,
                ..Default::default()
            }
        }
        CodexQuestionMethod::McpElicitation => {
            let request = unwrap_elicitation_params(params);
            let tool_call_id = get_str(
                request,
                &["elicitationId", "itemId", "item_id", "callId", "toolCallId"],
            )
            .or_else(|| {
                get_str(
                    params,
                    &["elicitationId", "itemId", "item_id", "callId", "toolCallId"],
                )
            });
            let prompt = get_str(request, &["message", "prompt", "title"])
                .or_else(|| get_str(params, &["message", "prompt", "title"]))
                .unwrap_or_default();
            let schema = request
                .get("requestedSchema")
                .filter(|v| v.is_object())
                .cloned();
            let url = get_str(request, &["url"]);
            let fields = match schema {
                Some(schema) => Some(schema),
                None => url.map(|url| {
                    json!({
                        "questions": [{
                            "id": "__mcp_url_confirmation",
                            "prompt": prompt,
                            "options": [{
                                "id": url,
                                "label": "Open sign-in page and continue",
                                "description": url,
                            }],
                            "required": true,
                        }],
                        "url": url,
                    })
                }),
            };
            QuestionRecord {
                request_id,
                session_id: Some(session_id),
                turn_id: Some(turn_id),
                tool_call_id,
                prompt: Some(prompt),
                fields,
                ..Default::default()
            }
        }
    }
}

/// Some Codex versions wrap MCP elicitation payloads in a `request` object
/// (`{serverName, threadId, request:{mode, message, requestedSchema, ...}}`);
/// unwrap when present, mirroring the legacy TS `unwrapElicitationRequest`.
pub(super) fn unwrap_elicitation_params(params: &Value) -> &Value {
    params
        .get("request")
        .filter(|v| v.is_object())
        .unwrap_or(params)
}

pub(super) fn unwrap_codex_answers(answers: &Value) -> &Value {
    answers
        .get("answers")
        .filter(|inner| inner.is_object())
        .unwrap_or(answers)
}

pub(super) fn codex_answer_strings(value: &Value) -> Vec<String> {
    match value {
        Value::Array(items) => items
            .iter()
            .filter_map(|item| match item {
                Value::String(s) => Some(s.clone()),
                Value::Bool(b) => Some(b.to_string()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
            .collect(),
        Value::String(s) => vec![s.clone()],
        Value::Bool(b) => vec![b.to_string()],
        Value::Number(n) => vec![n.to_string()],
        Value::Object(map) => map
            .get("answers")
            .filter(|v| v.is_array())
            .map(codex_answer_strings)
            .unwrap_or_default(),
        _ => vec![],
    }
}

pub(super) fn const_values(value: &Value, keys: &[&str]) -> Option<Vec<Value>> {
    keys.iter().find_map(|key| {
        value.get(*key).and_then(Value::as_array).map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("const").cloned())
                .collect()
        })
    })
}

pub(super) fn elicitation_choice_values(property: &Value) -> Vec<Value> {
    if let Some(values) = property.get("enum").and_then(Value::as_array) {
        return values.clone();
    }
    if let Some(values) = const_values(property, &["oneOf"]) {
        return values;
    }
    let property_type = property.get("type").and_then(Value::as_str);
    if property_type == Some("array")
        && let Some(items) = property.get("items").filter(|v| v.is_object())
    {
        if let Some(values) = items.get("enum").and_then(Value::as_array) {
            return values.clone();
        }
        if let Some(values) = const_values(items, &["oneOf", "anyOf"]) {
            return values;
        }
        if items.get("type").and_then(Value::as_str) == Some("boolean") {
            return vec![Value::Bool(true), Value::Bool(false)];
        }
    }
    if property_type == Some("boolean") {
        return vec![Value::Bool(true), Value::Bool(false)];
    }
    vec![]
}

pub(super) fn coerce_elicitation_value(value: &str, schema: &Value) -> Option<Value> {
    match schema.get("type").and_then(Value::as_str) {
        Some("boolean") => match value {
            "true" => Some(Value::Bool(true)),
            "false" => Some(Value::Bool(false)),
            _ => None,
        },
        Some("number") => value
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite())
            .and_then(serde_json::Number::from_f64)
            .map(Value::Number),
        Some("integer") => value.parse::<i64>().ok().map(|n| Value::Number(n.into())),
        _ => Some(Value::String(value.to_string())),
    }
}

pub(super) fn build_elicitation_content(params: &Value, answers: &Value) -> Value {
    let request = unwrap_elicitation_params(params);
    if request.get("mode").and_then(Value::as_str) == Some("url") {
        return json!({});
    }
    let Some(properties) = request
        .get("requestedSchema")
        .and_then(|schema| schema.get("properties"))
        .and_then(Value::as_object)
    else {
        return json!({});
    };
    let answer_map = unwrap_codex_answers(answers);
    let mut content = Map::new();
    for (id, property) in properties {
        let values = answer_map
            .get(id)
            .map(codex_answer_strings)
            .unwrap_or_default();
        let selected_values: Vec<String> = values
            .iter()
            .filter(|value| !value.starts_with("user_note: "))
            .cloned()
            .collect();
        let note = values
            .iter()
            .find_map(|value| value.strip_prefix("user_note: ").map(String::from));
        let selected = selected_values.first().cloned();
        let has_schema_choices = !elicitation_choice_values(property).is_empty();
        if has_schema_choices && selected.is_none() {
            continue;
        }
        let Some(value) = selected.or(note) else {
            continue;
        };
        if property.get("type").and_then(Value::as_str) == Some("array") {
            let item_schema = property.get("items").cloned().unwrap_or(Value::Null);
            let raw_values = if selected_values.is_empty() {
                vec![value]
            } else {
                selected_values
            };
            let coerced: Vec<Value> = raw_values
                .iter()
                .filter_map(|item| coerce_elicitation_value(item, &item_schema))
                .collect();
            content.insert(id.clone(), Value::Array(coerced));
        } else if let Some(coerced) = coerce_elicitation_value(&value, property) {
            content.insert(id.clone(), coerced);
        }
    }
    Value::Object(content)
}

/// Build the JSON-RPC `result` for an accepted answer.
pub fn codex_question_answer_response(
    method: CodexQuestionMethod,
    params: &Value,
    answers: &Value,
) -> Value {
    match method {
        CodexQuestionMethod::RequestUserInput => {
            let answer_map = unwrap_codex_answers(answers);
            let mut out = Map::new();
            if let Some(map) = answer_map.as_object() {
                for (id, value) in map {
                    out.insert(id.clone(), json!({"answers": codex_answer_strings(value)}));
                }
            }
            json!({"answers": out})
        }
        CodexQuestionMethod::McpElicitation => json!({
            "action": "accept",
            "content": build_elicitation_content(params, answers)
        }),
    }
}

/// Build the JSON-RPC `result` for a declined/cancelled/timed-out question.
///
/// `item/tool/requestUserInput` has no decline variant in the Codex protocol
/// (`ToolRequestUserInputResponse` is just `{answers}`); an empty answers map
/// is the schema-valid "no answer" result Codex feeds back to the model.
/// `mcpServer/elicitation/request` carries `action: "decline" | "cancel"`.
pub fn codex_question_cancel_response(method: CodexQuestionMethod, outcome: &str) -> Value {
    match method {
        CodexQuestionMethod::RequestUserInput => json!({"answers": {}}),
        CodexQuestionMethod::McpElicitation => {
            let action = if outcome == "decline" {
                "decline"
            } else {
                "cancel"
            };
            json!({"action": action, "content": null})
        }
    }
}
