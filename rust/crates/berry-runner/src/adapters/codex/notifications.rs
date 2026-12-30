use super::*;

// ---------------------------------------------------------------------------
// Plans / errors / usage / lifecycle
// ---------------------------------------------------------------------------

pub(super) fn normalize_plan_status(value: Option<&str>) -> String {
    let raw = value
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
        .replace([' ', '-'], "_");
    match raw.as_str() {
        "completed" | "complete" | "done" => "completed".into(),
        "in_progress" | "inprogress" | "active" | "running" => "in_progress".into(),
        _ => "pending".into(),
    }
}

pub(super) fn parse_plan_entries(value: &Value) -> Vec<PlanEntry> {
    let entries = match value {
        Value::Array(arr) => arr.clone(),
        Value::Object(obj) => ["plan", "items", "steps", "todos"]
            .iter()
            .find_map(|key| obj.get(*key).and_then(|v| v.as_array()).cloned())
            .unwrap_or_default(),
        _ => vec![],
    };
    let mut out = Vec::new();
    for entry in entries {
        if let Some(step) = entry.as_str() {
            if step.is_empty() {
                continue;
            }
            out.push(PlanEntry {
                content: step.to_string(),
                status: Some("pending".into()),
                ..Default::default()
            });
            continue;
        }
        let Some(content) = get_str(&entry, &["step", "content", "text", "title", "description"])
        else {
            continue;
        };
        out.push(PlanEntry {
            id: get_str(&entry, &["id"]),
            content,
            status: Some(normalize_plan_status(
                get_str(&entry, &["status", "state"]).as_deref(),
            )),
            priority: get_str(&entry, &["priority"]),
            active_form: get_str(&entry, &["activeForm", "active_form"]),
        });
    }
    out
}

pub(super) fn plan_updated_event(
    state: &CodexTurnState,
    plan_id: String,
    kind: &str,
    entries: Option<Vec<PlanEntry>>,
    markdown: Option<String>,
    explanation: Option<String>,
) -> AdapterEvent {
    make_event(
        state,
        BerryEventPayload::PlanUpdated {
            plan: PlanRecord {
                plan_id: plan_id.clone(),
                kind: Some(kind.to_string()),
                status: None,
                entries,
                markdown,
                source: Some("codex".into()),
                explanation,
                native_item_id: Some(plan_id.clone()),
                ..Default::default()
            },
        },
        Some(&plan_id),
    )
}

pub(super) fn handle_plan_update(params: &Value, state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    let raw = params
        .get("plan")
        .or_else(|| params.get("update"))
        .or_else(|| params.get("items"))
        .or_else(|| params.get("steps"))
        .unwrap_or(params);
    let entries = parse_plan_entries(raw);
    let plan_id = format!("codex-plan-{}", state.turn_id);
    if entries.is_empty() {
        let had_plan_source = raw.is_array()
            || raw.as_object().is_some_and(|obj| {
                ["plan", "items", "steps", "todos"]
                    .iter()
                    .any(|key| obj.get(*key).is_some_and(Value::is_array))
            });
        if had_plan_source {
            return vec![make_event(
                state,
                BerryEventPayload::PlanRemoved {
                    plan_id: plan_id.clone(),
                },
                Some(&plan_id),
            )];
        }
        return vec![];
    }
    let explanation = get_str(params, &["explanation"]);
    vec![plan_updated_event(
        state,
        plan_id,
        "todo_list",
        Some(entries),
        None,
        explanation,
    )]
}

pub(super) fn handle_plan_item_completed(
    item: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let entries = if item.get("plan").is_some()
        || item.get("items").is_some()
        || item.get("steps").is_some()
        || item.get("todos").is_some()
    {
        parse_plan_entries(item)
    } else {
        Vec::new()
    };
    let text = get_str(item, &["text", "markdown"])
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty());
    let Some(item_id) = get_str(item, &["id", "itemId", "item_id"]) else {
        return vec![];
    };
    let plan_id = format!("codex-plan-{item_id}");
    if !entries.is_empty() {
        return vec![plan_updated_event(
            state,
            plan_id,
            "todo_list",
            Some(entries),
            None,
            None,
        )];
    }
    if let Some(markdown) = text {
        let mut event =
            plan_updated_event(state, plan_id, "proposed_plan", None, Some(markdown), None);
        if let AdapterEvent {
            payload: BerryEventPayload::PlanUpdated { plan },
            ..
        } = &mut event
        {
            plan.status = Some("proposed".into());
        }
        return vec![event];
    }
    let had_empty_plan = ["plan", "items", "steps", "todos"]
        .iter()
        .any(|key| item.get(*key).is_some_and(Value::is_array));
    if had_empty_plan {
        return vec![make_event(
            state,
            BerryEventPayload::PlanRemoved {
                plan_id: plan_id.clone(),
            },
            Some(&plan_id),
        )];
    }
    vec![]
}

pub(super) fn handle_turn_started(params: &Value, state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    apply_scope(state, params);
    if let Some(model) = get_str(params, &["model"]).or_else(|| {
        params
            .get("turn")
            .filter(|v| v.is_object())
            .and_then(|turn| get_str(turn, &["model"]))
    }) {
        state.model = Some(model);
    }
    // TurnRunner already emitted `turn.started`; no duplicate event here.
    vec![]
}

pub(super) fn handle_turn_completed(
    params: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    apply_scope(state, params);
    let turn = params.get("turn").filter(|v| v.is_object());
    if let Some(turn_id) = get_str(params, &["turnId", "turn_id"])
        .or_else(|| turn.and_then(|t| get_str(t, &["id", "turnId", "turn_id"])))
    {
        state.native_turn_id = Some(turn_id);
    }
    let status = get_str(params, &["status"])
        .or_else(|| turn.and_then(|t| get_str(t, &["status"])))
        .map(|s| s.trim().to_ascii_lowercase());
    let error_obj = params
        .get("error")
        .filter(|v| v.is_object())
        .or_else(|| turn.and_then(|t| t.get("error").filter(|v| v.is_object())));
    let error_message = get_str(params, &["message", "reason"])
        .or_else(|| {
            params
                .get("error")
                .filter(|v| v.is_string())
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from)
        })
        .or_else(|| error_obj.and_then(|e| get_str(e, &["message", "reason"])));
    if matches!(status.as_deref(), Some("inprogress") | Some("in_progress")) {
        return vec![];
    }
    state.terminal = true;
    let duration_ms = get_i64(params, &["durationMs", "duration_ms"])
        .or_else(|| turn.and_then(|t| get_i64(t, &["durationMs", "duration_ms"])));
    let started_at = turn.and_then(|t| get_i64(t, &["startedAt", "started_at", "startedAtMs"]));
    let completed_at =
        turn.and_then(|t| get_i64(t, &["completedAt", "completed_at", "completedAtMs"]));
    let mut out = Vec::new();
    if duration_ms.is_some() || started_at.is_some() || completed_at.is_some() {
        out.push(make_event(
            state,
            BerryEventPayload::TurnUpdated {
                status: status.clone(),
                data: Some(json!({
                    "durationMs": duration_ms,
                    "startedAt": started_at,
                    "completedAt": completed_at,
                    "status": status,
                })),
            },
            None,
        ));
    }
    match status.as_deref() {
        Some("interrupted") | Some("cancelled") | Some("canceled") => {
            state.outcome = Some("cancelled".into());
            state.stop_reason = Some("cancelled".into());
            state.error = None;
        }
        Some("failed") | Some("error") => {
            let message = error_message.unwrap_or_else(|| "codex turn failed".into());
            state.outcome = Some("failed".into());
            state.stop_reason = Some("failed".into());
            state.error = Some(message.clone());
            let code = codex_error_info(params, error_obj);
            out.push(make_event(
                state,
                BerryEventPayload::ErrorOccurred {
                    error: codex_error_record(state, params, error_obj, message, code, Some(false)),
                },
                None,
            ));
        }
        other => {
            state.outcome = Some("completed".into());
            state.stop_reason = Some(
                other
                    .filter(|s| !s.is_empty())
                    .unwrap_or("completed")
                    .to_string(),
            );
            state.error = None;
            out.extend(state.diag.resolve());
        }
    }
    // Adapter handoff: command executions still open when the turn reaches a
    // terminal state become background tasks (Codex has no background terminal
    // inventory in this adapter yet).
    let now = crate::turn::now_ms();
    let open_tools: Vec<ToolCallRecord> = state
        .tools
        .values()
        .filter(|tool| {
            tool.kind == ToolKind::Execute
                && matches!(
                    tool.status,
                    ToolStatus::Pending | ToolStatus::InProgress | ToolStatus::AwaitingApproval
                )
        })
        .cloned()
        .collect();
    out.extend(
        state
            .background
            .handoff_open_tools(&open_tools, &HashMap::new(), now),
    );
    out
}

pub(super) fn handle_error_notification(
    params: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let error_obj = params.get("error").filter(|v| v.is_object());
    let will_retry = get_bool(params, &["willRetry", "will_retry"])
        .or_else(|| error_obj.and_then(|e| get_bool(e, &["willRetry", "will_retry"])));
    // Retryable errors fold into error.retry (same message/attempt repeats are
    // dropped); the turn keeps running until a terminal failure arrives.
    if will_retry == Some(true) {
        let turn_id = state.turn_id.clone();
        return state
            .diag
            .codex_error_retry(params, &turn_id, None, state.model.as_deref());
    }
    let message = get_str(params, &["message", "reason"])
        .or_else(|| error_obj.and_then(|e| get_str(e, &["message", "reason"])));
    let Some(message) = message else {
        return vec![];
    };
    apply_scope(state, params);
    let code = codex_error_info(params, error_obj);
    state.outcome = Some("failed".into());
    state.stop_reason = Some("failed".into());
    state.error = Some(message.clone());
    state.terminal = true;
    vec![make_event(
        state,
        BerryEventPayload::ErrorOccurred {
            error: codex_error_record(state, params, error_obj, message, code, Some(false)),
        },
        None,
    )]
}

pub(super) fn usage_from_params(params: &Value, state_model: Option<&str>) -> Option<UsageRecord> {
    let usage = params
        .get("tokenUsage")
        .or_else(|| params.get("token_usage"))
        .or_else(|| params.get("usage"))
        .or_else(|| params.get("info"))
        .unwrap_or(params);
    // Prefer the most recent request's usage (`last`), fall back to `total`.
    let source = [
        "last",
        "lastTokenUsage",
        "last_token_usage",
        "turn",
        "turnUsage",
        "total",
        "totalTokenUsage",
        "total_token_usage",
    ]
    .iter()
    .find_map(|key| usage.get(*key).filter(|v| v.is_object()))
    .unwrap_or(usage);
    let input_tokens = get_i64(source, &["input_tokens", "inputTokens"])?;
    let output_tokens = get_i64(source, &["output_tokens", "outputTokens"])?;
    let cache_read_tokens = get_i64(
        source,
        &[
            "cached_input_tokens",
            "cachedInputTokens",
            "cache_read_input_tokens",
            "cacheReadInputTokens",
            "cacheReadTokens",
            "cache_read_tokens",
        ],
    );
    let cache_creation_tokens = get_i64(
        source,
        &[
            "cache_write_input_tokens",
            "cacheWriteInputTokens",
            "cache_creation_input_tokens",
            "cacheCreationInputTokens",
            "cacheCreationTokens",
            "cache_creation_tokens",
        ],
    );
    let thought_tokens = get_i64(
        source,
        &[
            "reasoning_output_tokens",
            "reasoningOutputTokens",
            "reasoning_tokens",
            "thought_tokens",
            "thoughtTokens",
        ],
    );
    let total_tokens =
        get_i64(source, &["total_tokens", "totalTokens"]).or(Some(input_tokens + output_tokens));
    let context_tokens = get_i64(usage, &["contextTokens", "context_tokens"])
        .or_else(|| get_i64(source, &["contextTokens", "context_tokens"]))
        .or(Some(input_tokens));
    let context_window = get_i64(usage, &["modelContextWindow", "model_context_window"])
        .or_else(|| get_i64(params, &["modelContextWindow", "model_context_window"]));
    let model = get_str(params, &["model"])
        .or_else(|| get_str(usage, &["model"]))
        .or_else(|| state_model.map(String::from));
    // `total` runs beside `last` in `thread/tokenUsage/updated`.
    let cumulative = usage
        .get("total")
        .or_else(|| usage.get("totalTokenUsage"))
        .or_else(|| usage.get("total_token_usage"))
        .filter(|v| v.is_object())
        .map(|total| berry_protocol::UsageBreakdownRecord {
            input_tokens: get_i64(total, &["input_tokens", "inputTokens"]).unwrap_or(0),
            cached_input_tokens: get_i64(
                total,
                &[
                    "cached_input_tokens",
                    "cachedInputTokens",
                    "cacheReadTokens",
                ],
            ),
            cache_write_input_tokens: get_i64(
                total,
                &[
                    "cache_write_input_tokens",
                    "cacheWriteInputTokens",
                    "cacheCreationTokens",
                ],
            ),
            output_tokens: get_i64(total, &["output_tokens", "outputTokens"]).unwrap_or(0),
            reasoning_output_tokens: get_i64(
                total,
                &["reasoning_output_tokens", "reasoningOutputTokens"],
            ),
            total_tokens: get_i64(total, &["total_tokens", "totalTokens"]),
        });
    let used_last = usage
        .get("last")
        .or_else(|| usage.get("lastTokenUsage"))
        .or_else(|| usage.get("last_token_usage"))
        .is_some_and(|v| v.is_object());
    Some(UsageRecord {
        input_tokens,
        output_tokens,
        total_tokens,
        thought_tokens,
        cache_read_tokens,
        cache_creation_tokens,
        context_tokens,
        context_window,
        model,
        basis: Some(if used_last { "last_call" } else { "cumulative" }.to_string()),
        cumulative,
        estimated: Some(false),
        ..Default::default()
    })
}

/// Normalize Codex `account/rateLimits/updated` into the typed rate-limit
/// shape while preserving the raw payload under `extra` for older consumers.
pub(super) fn codex_rate_limit_info(params: &Value) -> berry_protocol::RateLimitRecord {
    let snapshot = params
        .get("rateLimits")
        .or_else(|| params.get("rateLimitsSnapshot"))
        .filter(|v| v.is_object())
        .unwrap_or(params);
    let window = |key: &str| snapshot.get(key).filter(|v| v.is_object()).cloned();
    let primary = window("primary");
    let secondary = window("secondary");
    let used_percent = primary
        .as_ref()
        .and_then(|p| p.get("usedPercent").and_then(Value::as_f64));
    let resets_at = primary
        .as_ref()
        .and_then(|p| p.get("resetsAt").and_then(Value::as_i64))
        .map(|value| {
            if value > 0 && value < 10_000_000_000 {
                value * 1000
            } else {
                value
            }
        });
    let mut extra = Map::new();
    if let Some(obj) = params.as_object() {
        for (key, value) in obj {
            extra.insert(key.clone(), value.clone());
        }
    }
    let spend_control_reached =
        get_bool(snapshot, &["spendControlReached", "spend_control_reached"]);
    let exhausted =
        spend_control_reached == Some(true) || used_percent.is_some_and(|percent| percent >= 100.0);
    let status = if exhausted { "rejected" } else { "allowed" };
    berry_protocol::RateLimitRecord {
        status: Some(status.into()),
        limit_type: get_str(snapshot, &["limitId", "limit_id"]),
        utilization: used_percent.map(|percent| percent / 100.0),
        resets_at,
        allowed: Some(!exhausted),
        at_limit: Some(exhausted),
        account_key: None,
        overage_status: None,
        overage_resets_at: None,
        is_using_overage: None,
        surpassed_threshold: used_percent.map(|percent| percent >= 90.0),
        plan_type: get_str(snapshot, &["planType", "plan_type"]),
        primary,
        secondary,
        credits: snapshot.get("credits").filter(|v| !v.is_null()).cloned(),
        spend_control_reached,
        extra,
        ..Default::default()
    }
}

pub(super) fn handle_token_usage(params: &Value, state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    apply_scope(state, params);
    let Some(usage) = usage_from_params(params, state.model.as_deref()) else {
        return vec![];
    };
    vec![make_event(
        state,
        BerryEventPayload::UsageUpdated { usage },
        None,
    )]
}

// ---------------------------------------------------------------------------
// item/started + item/completed dispatch
// ---------------------------------------------------------------------------

pub(super) fn tool_status_from_item(item: &Value) -> (ToolStatus, Option<String>) {
    let status = get_str(item, &["status", "state"]);
    let lower = status
        .as_deref()
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let failed = get_bool(item, &["success"]).map(|ok| !ok).unwrap_or(false)
        || item.get("error").is_some_and(|v| !v.is_null());
    let status = match lower.as_str() {
        "completed" | "complete" | "succeeded" | "success" => ToolStatus::Completed,
        "failed" | "error" => ToolStatus::Failed,
        "cancelled" | "canceled" | "declined" => ToolStatus::Cancelled,
        "interrupted" => ToolStatus::Interrupted,
        "inprogress" | "in_progress" | "running" => ToolStatus::InProgress,
        "pending" | "queued" => ToolStatus::Pending,
        _ if failed => ToolStatus::Failed,
        _ if lower.is_empty() => ToolStatus::InProgress,
        _ => ToolStatus::Completed,
    };
    (status, status_detail(&lower))
}

pub(super) fn status_detail(lower: &str) -> Option<String> {
    (!lower.is_empty()).then(|| lower.to_string())
}

pub(super) fn tool_payload_for(
    status: ToolStatus,
    started: bool,
    tool: ToolCallRecord,
) -> BerryEventPayload {
    match status {
        ToolStatus::Failed => BerryEventPayload::ToolFailed { tool },
        ToolStatus::Cancelled | ToolStatus::Interrupted => {
            BerryEventPayload::ToolCancelled { tool }
        }
        ToolStatus::Completed if !started => BerryEventPayload::ToolCompleted { tool },
        _ if started => BerryEventPayload::ToolStarted { tool },
        _ => BerryEventPayload::ToolUpdated { tool },
    }
}

pub(super) fn handle_dynamic_tool_item(
    item_id: &str,
    item: &Value,
    state: &mut CodexTurnState,
    started: bool,
) -> Vec<AdapterEvent> {
    let namespace = get_str(item, &["namespace"]);
    let tool = get_str(item, &["tool", "toolName", "tool_name", "name"])
        .unwrap_or_else(|| "dynamic_tool".to_string());
    let name = match namespace.as_deref() {
        Some(namespace) => format!("{namespace}.{tool}"),
        None => tool.clone(),
    };
    let mut record = state.tools.get(item_id).cloned().unwrap_or_default();
    record.call_id = item_id.to_string();
    record.native_call_id = Some(item_id.to_string());
    record.name = Some(name.clone());
    record.native_name = Some(tool);
    record.title = get_str(item, &["title"]).or(Some(name));
    record.kind = ToolKind::Other;
    record.namespace = namespace;
    record.input = Some(
        item.get("arguments")
            .or_else(|| item.get("input"))
            .cloned()
            .unwrap_or_else(|| json!({})),
    );
    record.started_at = get_i64(item, &["startedAtMs", "started_at_ms"]).or(record.started_at);
    let (mut status, detail) = tool_status_from_item(item);
    if started {
        status = ToolStatus::InProgress;
    } else if status == ToolStatus::InProgress {
        status = ToolStatus::Completed;
    }
    record.status = status;
    record.status_detail = detail;
    record.completed_at = get_i64(item, &["completedAtMs", "completed_at_ms"]);
    record.duration_ms = get_i64(item, &["durationMs", "duration_ms"]);
    if item.get("contentItems").is_some() || item.get("success").is_some() {
        record.output = Some(json!({
            "contentItems": item.get("contentItems").cloned().unwrap_or(Value::Null),
            "success": item.get("success").cloned().unwrap_or(Value::Null),
        }));
    }
    if let Some(err) = extract_error_text(item.get("error")) {
        record.error = Some(err);
    }
    state.tools.insert(item_id.to_string(), record.clone());
    vec![
        make_event(
            state,
            tool_payload_for(status, started, record),
            Some(item_id),
        )
        .with_native_type("threadItem/dynamicToolCall"),
    ]
}

pub(super) fn handle_web_search_item(
    item_id: &str,
    item: &Value,
    state: &mut CodexTurnState,
    started: bool,
) -> Vec<AdapterEvent> {
    let action = item.get("action").cloned();
    let action_type = action
        .as_ref()
        .and_then(|a| get_str(a, &["type"]))
        .unwrap_or_default();
    let is_fetch = action_type.to_ascii_lowercase().contains("open")
        || action_type.to_ascii_lowercase().contains("page")
        || action_type.to_ascii_lowercase().contains("fetch");
    let mut record = state.tools.get(item_id).cloned().unwrap_or_default();
    record.call_id = item_id.to_string();
    record.native_call_id = Some(item_id.to_string());
    record.name = Some("web_search".to_string());
    record.native_name = Some("webSearch".to_string());
    record.title = get_str(item, &["query"])
        .map(|q| format!("web search: {q}"))
        .or_else(|| Some("web search".to_string()));
    record.kind = if is_fetch {
        ToolKind::Fetch
    } else {
        ToolKind::Search
    };
    record.input = Some(json!({
        "query": item.get("query").cloned().unwrap_or(Value::Null),
        "action": action.unwrap_or(Value::Null),
    }));
    record.started_at = get_i64(item, &["startedAtMs", "started_at_ms"]).or(record.started_at);
    let (mut status, detail) = tool_status_from_item(item);
    if started {
        status = ToolStatus::InProgress;
    } else if status == ToolStatus::InProgress {
        status = ToolStatus::Completed;
    }
    record.status = status;
    record.status_detail = detail;
    record.completed_at = get_i64(item, &["completedAtMs", "completed_at_ms"]);
    if let Some(results) = item.get("results").filter(|v| !v.is_null()) {
        record.output = Some(results.clone());
    }
    state.tools.insert(item_id.to_string(), record.clone());
    vec![
        make_event(
            state,
            tool_payload_for(status, started, record),
            Some(item_id),
        )
        .with_native_type("threadItem/webSearch"),
    ]
}

pub(super) fn handle_image_view_item(
    item_id: &str,
    item: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let path = get_str(item, &["path", "filePath", "file_path"]);
    let file_name = path
        .as_deref()
        .and_then(|p| Path::new(p).file_name())
        .map(|name| name.to_string_lossy().to_string());
    vec![
        make_event(
            state,
            BerryEventPayload::ArtifactImage {
                image_id: item_id.to_string(),
                file_name,
                mime_type: None,
                source: Some(json!({
                    "kind": "viewed",
                    "path": path,
                })),
                path,
                status: Some("viewed".to_string()),
            },
            Some(item_id),
        )
        .with_native_type("threadItem/imageView"),
    ]
}

pub(super) fn handle_image_generation_item(
    item_id: &str,
    item: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let path = get_str(item, &["savedPath", "saved_path"]);
    let file_name = path
        .as_deref()
        .and_then(|p| Path::new(p).file_name())
        .map(|name| name.to_string_lossy().to_string());
    let status = get_str(item, &["status"]).unwrap_or_else(|| "completed".to_string());
    let failure = item.get("failure").filter(|v| !v.is_null()).cloned();
    let mime_type = file_name
        .as_deref()
        .and_then(|name| {
            let lower = name.to_ascii_lowercase();
            if lower.ends_with(".png") {
                Some("image/png")
            } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
                Some("image/jpeg")
            } else if lower.ends_with(".webp") {
                Some("image/webp")
            } else if lower.ends_with(".gif") {
                Some("image/gif")
            } else {
                None
            }
        })
        .map(String::from);
    let mut out = vec![make_event(
        state,
        BerryEventPayload::ArtifactImage {
            image_id: get_str(item, &["fileId", "file_id"]).unwrap_or_else(|| item_id.to_string()),
            file_name,
            mime_type,
            source: Some(json!({
                "kind": "generated",
                "generationId": item.get("generationId").or_else(|| item.get("generation_id")).cloned().unwrap_or(Value::Null),
                "revisedPrompt": item.get("revisedPrompt").or_else(|| item.get("revised_prompt")).cloned().unwrap_or(Value::Null),
                "failure": failure,
            })),
            path,
            status: Some(status.clone()),
        },
        Some(item_id),
    )
    .with_native_type("threadItem/imageGeneration")];
    if matches!(status.to_ascii_lowercase().as_str(), "failed" | "error") {
        out.push(make_event(
            state,
            BerryEventPayload::Notice {
                severity: Some("warning".to_string()),
                title: Some("Image generation failed".to_string()),
                description: None,
                message: get_str(item, &["failure", "error"])
                    .or_else(|| failure.as_ref().map(|v| v.to_string())),
                code: Some("image_generation_failed".to_string()),
                source: Some("codex".to_string()),
                data: Some(item.clone()),
                in_transcript: None,
            },
            Some(item_id),
        ));
    }
    out
}

pub(super) fn handle_subagent_activity_item(
    item_id: &str,
    item: &Value,
    state: &mut CodexTurnState,
    started: bool,
) -> Vec<AdapterEvent> {
    let agent_id = get_str(
        item,
        &[
            "agentThreadId",
            "agent_thread_id",
            "agentId",
            "agent_id",
            "threadId",
        ],
    )
    .unwrap_or_else(|| item_id.to_string());
    let kind = get_str(item, &["kind"])
        .or_else(|| (!started).then(|| "completed".to_string()))
        .unwrap_or_else(|| "started".to_string())
        .to_ascii_lowercase();
    let status = match kind.as_str() {
        "started" | "start" => "running",
        "interacted" | "interaction" => "running",
        "interrupted" | "interrupt" => "cancelled",
        "completed" | "complete" => "completed",
        "failed" | "error" => "failed",
        _ => "running",
    };
    if status == "running" {
        if let Some(mut record) = state.subagents.active.get(&agent_id).cloned() {
            record.status = "running".to_string();
            record.progress = get_str(item, &["summary", "message", "text"]);
            return state.subagents.updated(record);
        }
        let record = berry_protocol::SubagentRecord {
            agent_id: agent_id.clone(),
            parent_agent_id: get_str(item, &["parentAgentId", "parent_agent_id"])
                .or_else(|| state.thread_id.clone()),
            session_id: state.session_id.clone(),
            turn_id: Some(state.turn_id.clone()),
            origin: Some("provider_native".to_string()),
            driver: Some("codex".to_string()),
            title: get_str(item, &["title", "name"]).or_else(|| Some("Agent".to_string())),
            agent_type: get_str(item, &["agent_type", "agentType"]),
            status: "running".to_string(),
            agent_path: get_str(item, &["agentPath", "agent_path"]),
            started_at: get_i64(item, &["startedAtMs", "started_at_ms"])
                .or_else(|| Some(crate::turn::now_ms())),
            progress: get_str(item, &["summary", "message", "text"]),
            provenance: Some("provider_event".to_string()),
            confidence: Some("strong".to_string()),
            ..Default::default()
        };
        state.subagents.start_record(record)
    } else if status == "cancelled" {
        state.subagents.on_cancelled(&agent_id, Some(&kind))
    } else {
        let result = get_str(item, &["summary", "message", "text", "result"]);
        state
            .subagents
            .finish_by_id(&agent_id, result.as_deref(), status == "failed")
    }
}

pub(super) fn handle_item_event(
    method: &str,
    params: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let item = params
        .get("item")
        .filter(|v| v.is_object())
        .unwrap_or(params);
    let Some(item_type_raw) = get_str(item, &["type", "itemType", "kind"]) else {
        return vec![];
    };
    let item_type = normalize_item_type(&item_type_raw);
    let Some(item_id) =
        extract_item_id(params).or_else(|| get_str(item, &["id", "itemId", "item_id"]))
    else {
        return vec![];
    };
    let started = method == "item/started";
    match item_type.as_str() {
        "agentmessage" => {
            if started {
                vec![]
            } else {
                handle_agent_message_completed(params, item, state)
            }
        }
        "reasoning" => {
            if started {
                vec![]
            } else {
                handle_reasoning_completed(params, item, state)
            }
        }
        "commandexecution" => {
            if started {
                let mut out = handle_command_started(&item_id, item, state);
                let monitor = get_bool(item, &["monitor"]).unwrap_or(false);
                let background = monitor
                    || get_bool(
                        item,
                        &[
                            "background",
                            "isBackground",
                            "is_background",
                            "backgrounded",
                        ],
                    )
                    .unwrap_or(false);
                if background && let Some(record) = state.tools.get(&item_id).cloned() {
                    let input = record.input.clone().unwrap_or_else(|| json!({}));
                    let semantic = if monitor {
                        "monitor"
                    } else {
                        "command_execution"
                    };
                    out.extend(state.background.on_background_tool_start(
                        &item_id,
                        semantic,
                        &input,
                        &record,
                        crate::turn::now_ms(),
                    ));
                }
                stamp_codex_events(state, out)
            } else {
                let out = handle_command_completed(&item_id, item, state);
                stamp_codex_events(state, out)
            }
        }
        "filechange" => {
            if started {
                handle_file_change_started(&item_id, item, state)
            } else {
                handle_file_change_completed(&item_id, item, state)
            }
        }
        "mcptoolcall" => {
            if started {
                handle_mcp_started(&item_id, item, state)
            } else {
                handle_mcp_completed(&item_id, item, state)
            }
        }
        "plan" | "todo" | "todolist" => {
            if started {
                vec![]
            } else {
                handle_plan_item_completed(item, state)
            }
        }
        "contextcompaction" => {
            if started {
                if state.started_compactions.insert(item_id.clone()) {
                    vec![make_event(
                        state,
                        BerryEventPayload::CompactionStarted {
                            compaction_id: Some(item_id.clone()),
                            trigger: None,
                            tokens_before: None,
                            context_window: None,
                            model: None,
                            provider: None,
                            source_command_id: None,
                        },
                        Some(&item_id),
                    )]
                } else {
                    vec![]
                }
            } else {
                let failed = get_str(item, &["status", "state"])
                    .is_some_and(|s| is_failed_status(&s))
                    || item.get("error").is_some_and(|v| !v.is_null());
                let error = get_str(item, &["error", "errorMessage", "error_message"]);
                let out = crate::compaction::codex_compaction_end_events(
                    &item_id,
                    item,
                    failed,
                    error.as_deref(),
                );
                if state.compacting {
                    state.terminal = true;
                    state.outcome = Some(if failed { "failed" } else { "completed" }.into());
                    state.stop_reason = Some(if failed { "failed" } else { "compact" }.into());
                    if failed {
                        state.error = Some(
                            error
                                .clone()
                                .unwrap_or_else(|| "compaction failed".to_string()),
                        );
                    }
                }
                stamp_codex_events(state, out)
            }
        }
        "collabagenttoolcall" => {
            let turn_id = state.turn_id.clone();
            let session_id = state
                .session_id
                .clone()
                .or_else(|| state.thread_id.clone())
                .unwrap_or_default();
            let mut out = state.subagents.codex_collab_item(
                item,
                started,
                &turn_id,
                &session_id,
                crate::turn::now_ms(),
            );
            // Keep the collab tool call visible as a tool card too.
            let tool = crate::subagent::codex_collab_tool_name(item);
            if let Some(tool_name) = tool {
                let mut record = state.tools.get(&item_id).cloned().unwrap_or_default();
                record.call_id = item_id.clone();
                record.native_call_id = Some(item_id.clone());
                record.name = Some(tool_name.clone());
                record.native_name = Some(tool_name.clone());
                record.title = Some(tool_name.clone());
                record.kind = ToolKind::Subagent;
                record.input = Some(json!({
                    "tool": tool_name,
                    "prompt": item.get("prompt").cloned().unwrap_or(Value::Null),
                    "model": item.get("model").cloned().unwrap_or(Value::Null),
                    "reasoningEffort": item.get("reasoningEffort").cloned().unwrap_or(Value::Null),
                    "receiverThreadIds": item.get("receiverThreadIds").cloned().unwrap_or(Value::Null),
                }));
                let status = get_str(item, &["status"])
                    .map(|s| match s.to_ascii_lowercase().as_str() {
                        "failed" => ToolStatus::Failed,
                        "cancelled" | "canceled" => ToolStatus::Cancelled,
                        "completed" => ToolStatus::Completed,
                        _ => ToolStatus::InProgress,
                    })
                    .unwrap_or(ToolStatus::InProgress);
                let status = if started && status == ToolStatus::Completed {
                    ToolStatus::InProgress
                } else {
                    status
                };
                record.status = status;
                if let Some(states) = item.get("agentsStates") {
                    record.output = Some(json!({ "agentsStates": states }));
                }
                state.tools.insert(item_id.clone(), record.clone());
                out.push(
                    make_event(
                        state,
                        tool_payload_for(status, started, record.clone()),
                        Some(&item_id),
                    )
                    .with_native_type("threadItem/collabAgentToolCall"),
                );
            }
            stamp_codex_events(state, out)
        }
        "dynamictoolcall" => handle_dynamic_tool_item(&item_id, item, state, started),
        "websearch" => handle_web_search_item(&item_id, item, state, started),
        "imageview" => {
            if started {
                vec![]
            } else {
                handle_image_view_item(&item_id, item, state)
            }
        }
        "imagegeneration" => {
            if started {
                vec![]
            } else {
                handle_image_generation_item(&item_id, item, state)
            }
        }
        "subagentactivity" => handle_subagent_activity_item(&item_id, item, state, started),
        "enteredreviewmode" | "exitedreviewmode" => {
            if started {
                vec![
                    make_event(
                        state,
                        BerryEventPayload::Notice {
                            severity: Some("info".to_string()),
                            title: Some(if item_type == "enteredreviewmode" {
                                "Review mode started".to_string()
                            } else {
                                "Review mode ended".to_string()
                            }),
                            description: None,
                            message: None,
                            code: Some("review_mode".to_string()),
                            source: Some("codex".to_string()),
                            data: item.get("review").cloned(),
                            in_transcript: None,
                        },
                        Some(&item_id),
                    )
                    .with_native_type("threadItem/reviewMode"),
                ]
            } else {
                vec![]
            }
        }
        "hookprompt" => {
            if started {
                vec![
                    make_event(
                        state,
                        BerryEventPayload::Notice {
                            severity: Some("info".to_string()),
                            title: Some("Hook prompt".to_string()),
                            description: None,
                            message: None,
                            code: Some("hook_prompt".to_string()),
                            source: Some("codex".to_string()),
                            data: Some(item.clone()),
                            in_transcript: None,
                        },
                        Some(&item_id),
                    )
                    .with_native_type("threadItem/hookPrompt"),
                ]
            } else {
                vec![]
            }
        }
        _ => {
            tracing::debug!(
                target: "berry_runner::codex",
                method,
                item_type = %item_type_raw,
                "ignoring unimplemented codex item type"
            );
            vec![]
        }
    }
}

// ---------------------------------------------------------------------------
// Wrapped legacy notifications (`codex/event/*`)
// ---------------------------------------------------------------------------

pub(super) fn parse_wrapped_codex_event(
    wrapped_type: &str,
    params: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let Some(msg) = params.get("msg").filter(|v| v.is_object()) else {
        return vec![];
    };
    let msg_type = get_str(msg, &["type"]).unwrap_or_else(|| wrapped_type.to_string());
    let thread_id = get_str(msg, &["thread_id", "threadId"]).or_else(|| extract_thread_id(msg));
    let turn_id = get_str(msg, &["turn_id", "turnId"]).or_else(|| extract_turn_id(msg));
    let mut scope = Map::new();
    if let Some(thread_id) = &thread_id {
        scope.insert("threadId".into(), Value::String(thread_id.clone()));
    }
    if let Some(turn_id) = &turn_id {
        scope.insert("turnId".into(), Value::String(turn_id.clone()));
    }
    let synthesize = |extra: Value| -> Value {
        let mut merged = scope.clone();
        if let Some(extra) = extra.as_object() {
            for (k, v) in extra {
                merged.insert(k.clone(), v.clone());
            }
        }
        Value::Object(merged)
    };
    match msg_type.as_str() {
        "item_started" | "item_completed" => {
            let item = msg
                .get("item")
                .filter(|v| v.is_object())
                .cloned()
                .unwrap_or_else(|| json!({}));
            let mut extra = Map::new();
            extra.insert("item".into(), item.clone());
            if let Some(item_id) = get_str(msg, &["item_id", "itemId", "id"])
                .or_else(|| get_str(&item, &["id", "itemId", "item_id"]))
            {
                extra.insert("itemId".into(), Value::String(item_id));
            }
            let params = synthesize(Value::Object(extra));
            let method = if msg_type == "item_started" {
                "item/started"
            } else {
                "item/completed"
            };
            handle_item_event(method, &params, state)
        }
        "agent_message_delta" | "agent_message_content_delta" => {
            let item_id = get_str(msg, &["item_id", "itemId", "id"])
                .unwrap_or_else(|| "agent-message".into());
            let Some(delta) = get_str(msg, &["delta", "text", "message"]) else {
                return vec![];
            };
            let params = synthesize(json!({"itemId": item_id, "delta": delta}));
            handle_agent_message_delta(&params, state)
        }
        "reasoning_content_delta" => {
            let item_id =
                get_str(msg, &["item_id", "itemId", "id"]).unwrap_or_else(|| "reasoning".into());
            let Some(delta) = get_str(msg, &["delta", "text", "message"]) else {
                return vec![];
            };
            let params = synthesize(json!({"itemId": item_id, "delta": delta}));
            handle_reasoning_delta(&params, state)
        }
        "exec_command_output_delta" => {
            let item_id = get_str(msg, &["call_id", "callId", "item_id", "itemId", "id"]);
            let Some(item_id) = item_id else {
                return vec![];
            };
            let Some(delta) = get_str(msg, &["delta", "output", "stdout", "text"]) else {
                return vec![];
            };
            let params = synthesize(json!({"itemId": item_id, "delta": delta}));
            handle_command_output_delta(&params, state)
        }
        "error" => {
            let error_obj = msg.get("error").filter(|v| v.is_object());
            let will_retry = get_bool(msg, &["will_retry", "willRetry"])
                .or_else(|| error_obj.and_then(|e| get_bool(e, &["will_retry", "willRetry"])));
            if will_retry == Some(true) {
                let turn_id = state.turn_id.clone();
                return state.diag.codex_error_retry(
                    &synthesize(msg.clone()),
                    &turn_id,
                    None,
                    state.model.as_deref(),
                );
            }
            let message = get_str(msg, &["message", "reason"])
                .or_else(|| error_obj.and_then(|e| get_str(e, &["message", "reason"])));
            let Some(message) = message else {
                return vec![];
            };
            apply_scope(state, &synthesize(json!({})));
            let code = codex_error_info(msg, error_obj);
            state.outcome = Some("failed".into());
            state.stop_reason = Some("failed".into());
            state.error = Some(message.clone());
            state.terminal = true;
            vec![make_event(
                state,
                BerryEventPayload::ErrorOccurred {
                    error: codex_error_record(state, msg, error_obj, message, code, None),
                },
                None,
            )]
        }
        "plan_update" => {
            let raw = msg
                .get("plan")
                .or_else(|| msg.get("update"))
                .or_else(|| msg.get("items"))
                .or_else(|| msg.get("steps"))
                .unwrap_or(msg);
            let entries = parse_plan_entries(raw);
            if entries.is_empty() {
                return vec![];
            }
            let params = synthesize(json!({}));
            apply_scope(state, &params);
            let plan_id = format!("codex-plan-{}", state.turn_id);
            vec![plan_updated_event(
                state,
                plan_id,
                "todo_list",
                Some(entries),
                None,
                get_str(msg, &["explanation"]),
            )]
        }
        "task_started" => {
            apply_scope(state, &synthesize(json!({})));
            if let Some(turn_id) = turn_id {
                state.native_turn_id = Some(turn_id);
            }
            vec![]
        }
        "task_complete" => {
            let Some(_turn_id) = turn_id else {
                return vec![];
            };
            apply_scope(state, &synthesize(json!({})));
            state.outcome = Some("completed".into());
            state.stop_reason = Some("completed".into());
            state.error = None;
            state.terminal = true;
            vec![]
        }
        "turn_aborted" => {
            let Some(_turn_id) = turn_id else {
                return vec![];
            };
            apply_scope(state, &synthesize(json!({})));
            state.outcome = Some("cancelled".into());
            state.stop_reason = Some("cancelled".into());
            state.error = None;
            state.terminal = true;
            vec![]
        }
        "task_failed" => {
            let Some(_turn_id) = turn_id else {
                return vec![];
            };
            apply_scope(state, &synthesize(json!({})));
            let error = msg
                .get("error")
                .and_then(|v| {
                    v.as_str()
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .or_else(|| get_str(v, &["message"]))
                })
                .or_else(|| get_str(msg, &["message"]))
                .unwrap_or_else(|| "codex turn failed".to_string());
            state.outcome = Some("failed".into());
            state.stop_reason = Some("failed".into());
            state.error = Some(error.clone());
            state.terminal = true;
            vec![make_event(
                state,
                BerryEventPayload::ErrorOccurred {
                    error: provider_error_record(state, error, None, None),
                },
                None,
            )]
        }
        "context_compacted" => {
            if let Some(thread_id) = thread_id {
                let out =
                    crate::compaction::codex_compaction_end_events(&thread_id, msg, false, None);
                stamp_codex_events(state, out)
            } else {
                vec![]
            }
        }
        "thread_goal_updated" => {
            let goal = msg.get("goal").cloned().unwrap_or(Value::Null);
            let params = synthesize(json!({ "goal": goal }));
            let out = state.goal.handle_codex_goal_updated(
                &params,
                state.native_turn_id.clone().as_deref(),
                crate::turn::now_ms(),
            );
            stamp_codex_events(state, out)
        }
        "thread_goal_cleared" => {
            let params = synthesize(json!({}));
            let out = state.goal.handle_codex_goal_cleared(&params);
            stamp_codex_events(state, out)
        }
        _ => {
            tracing::debug!(
                target: "berry_runner::codex",
                method = %format!("codex/event/{wrapped_type}"),
                "ignoring unhandled wrapped codex event"
            );
            vec![]
        }
    }
}
