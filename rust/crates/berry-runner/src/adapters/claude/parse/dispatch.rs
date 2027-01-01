use super::*;

/// Parse one line of Claude stream-json output into adapter events, mutating
/// `state` as it goes.
pub fn parse_claude_line(line: &str, state: &mut ClaudeTurnState) -> Vec<AdapterEvent> {
    parse_claude_line_at(line, state, crate::turn::now_ms())
}

/// Like [`parse_claude_line`] with an explicit clock for deterministic
/// time-derived goal fields.
pub fn parse_claude_line_at(
    line: &str,
    state: &mut ClaudeTurnState,
    now_ms: i64,
) -> Vec<AdapterEvent> {
    let mut out = Vec::new();
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return out;
    }
    let value: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => return out,
    };
    // Tolerate legacy role-wrapped envelopes (`{role:"agent", content:{type:
    // "output", data:{type:"system", ...}}}`) for out-of-band system frames.
    let value = if value.get("type").is_some() {
        value
    } else if let Some(data) = value
        .get("content")
        .and_then(|c| c.get("data"))
        .filter(|data| data.get("type").is_some())
    {
        data.clone()
    } else if let Some(data) = value.get("data").filter(|data| data.get("type").is_some()) {
        data.clone()
    } else {
        value
    };
    let kind = match value.get("type").and_then(|v| v.as_str()) {
        Some(k) => k,
        None => return out,
    };
    match kind {
        // Berry 2.1 (`RC-P7`): live streaming AI title frame emitted by Claude CLI.
        "ai-title" => {
            if let Some(title) = str_at(&value, "aiTitle")
                .or_else(|| str_at(&value, "title"))
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                out.push(
                    AdapterEvent::new(BerryEventPayload::SessionTitleChanged {
                        title: title.to_string(),
                        previous_title: None,
                        actor: Some("ai".to_string()),
                        reason: Some("ai-title".to_string()),
                        cleared: None,
                        applied: None,
                        locked: None,
                        rename_id: None,
                    })
                    .with_native_type("ai-title"),
                );
            }
        }
        "system" => {
            let subtype = str_at(&value, "subtype").unwrap_or("");
            match subtype {
                "init" => {
                    if let Some(session_id) = value
                        .get("session_id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        state.native_session_id = Some(session_id.to_string());
                        state.session_id = Some(session_id.to_string());
                    }
                    out.extend(claude_init_events(&value));
                }
                "status" | "compact_boundary" | "microcompact_boundary" => {
                    if let Some(mode) = str_at(&value, "permissionMode")
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        out.push(
                            AdapterEvent::new(BerryEventPayload::SessionModeChanged {
                                mode: None,
                                permission_mode: Some(mode.to_string()),
                                interaction_mode: None,
                            })
                            .with_native_type("system/status"),
                        );
                    }
                    if subtype == "microcompact_boundary" {
                        let id = format!("claude-microcompact-{}", state.turn_id);
                        let meta = value.get("compact_metadata");
                        let pre = meta
                            .and_then(|m| m.get("pre_tokens").or_else(|| m.get("preTokens")))
                            .and_then(Value::as_i64);
                        let post = meta
                            .and_then(|m| m.get("post_tokens").or_else(|| m.get("postTokens")))
                            .and_then(Value::as_i64);
                        out.push(
                            AdapterEvent::new(BerryEventPayload::CompactionCompleted {
                                compaction_id: Some(id.clone()),
                                tokens_before: pre,
                                tokens_after: post,
                                trigger: Some("micro".to_string()),
                                duration_ms: None,

                                context_window: None,
                                model: None,
                                provider: None,
                                summary_model: None,
                                summary_provider: None,
                                usage: None,
                                source_command_id: None,
                            })
                            .with_item(id)
                            .with_native_type("system/microcompact_boundary"),
                        );
                    } else {
                        out.extend(
                            state
                                .compaction
                                .claude_system(&value, &state.turn_id, now_ms),
                        );
                    }
                }
                "api_error" => {
                    out.extend(state.diag.claude_api_error(&value, &state.turn_id));
                }
                "api_retry" => {
                    out.extend(state.diag.claude_api_retry(&value, &state.turn_id));
                }
                "background_tasks_changed" => {
                    if let Some(tasks) = crate::background::parse_claude_background_tasks(&value) {
                        out.extend(state.background.snapshot(tasks));
                    }
                }
                "task_started" | "task_progress" | "task_updated" | "task_notification" => {
                    let events = state
                        .background
                        .handle_claude_task_frame(subtype, &value, now_ms);
                    out.extend(events);
                    out.extend(claude_workflow_task_finished(
                        state, subtype, &value, now_ms,
                    ));
                    out.extend(claude_task_subagent_events(state, subtype, &value, now_ms));
                }
                "thinking_tokens" => {
                    if let Some(tokens) = value
                        .get("estimated_tokens")
                        .or_else(|| value.get("estimatedTokens"))
                        .and_then(Value::as_i64)
                    {
                        let delta = value
                            .get("estimated_tokens_delta")
                            .or_else(|| value.get("estimatedTokensDelta"))
                            .and_then(Value::as_i64);
                        out.push(
                            AdapterEvent::new(BerryEventPayload::UsageThinking {
                                tokens,
                                delta,
                                model: state.model.clone(),
                            })
                            .with_native_type("system/thinking_tokens"),
                        );
                    }
                }
                "permission_denied" => {
                    let message = str_at(&value, "message")
                        .or_else(|| str_at(&value, "reason"))
                        .unwrap_or("permission denied")
                        .to_string();
                    out.push(
                        AdapterEvent::new(BerryEventPayload::Notice {
                            severity: Some("warning".to_string()),
                            title: None,
                            description: None,
                            message: Some(message),
                            code: Some("permission_denied".to_string()),
                            source: Some("claude".to_string()),
                            data: Some(value.clone()),
                            in_transcript: None,
                        })
                        .with_native_type("system/permission_denied"),
                    );
                }
                _ => {
                    // Tolerate role-wrapped background task snapshots and
                    // unknown future system subtypes without failing the turn.
                    if let Some(tasks) = crate::background::parse_claude_background_tasks(&value) {
                        out.extend(state.background.snapshot(tasks));
                    }
                }
            }
        }
        "active_goal" | "goal_status" => {
            out.extend(
                state
                    .goal
                    .handle_claude_frame(&value, state.session_id.as_deref(), now_ms),
            );
        }
        "rate_limit_event" => {
            out.extend(state.diag.claude_rate_limit_event(&value));
        }
        "task_started" | "task_progress" | "task_notification" => {
            out.extend(
                state
                    .background
                    .handle_claude_task_frame(kind, &value, now_ms),
            );
            out.extend(claude_workflow_task_finished(state, kind, &value, now_ms));
        }
        "stream_event" => {
            let Some(sidechain) = sidechain_parent_id(&value) else {
                // Only main-agent stream deltas feed the main streams; sidechain
                // (subagent) output is attributed through subagent.* and never
                // streamed as main text (legacy streamSnapshots rule).
                let event = match value.get("event") {
                    Some(e) => e,
                    None => return out,
                };
                match str_at(event, "type") {
                    // A new API message begins: settle the previous assistant
                    // message and start fresh per-message streams.
                    Some("message_start") => {
                        let new_id = event
                            .get("message")
                            .and_then(|m| m.get("id"))
                            .and_then(Value::as_str)
                            .filter(|id| !id.is_empty())
                            .map(String::from);
                        let changed = match (&state.current_message_id, &new_id) {
                            (Some(current), Some(next)) => current != next,
                            (None, _) => {
                                !state.text.is_empty()
                                    || !state.thinking.is_empty()
                                    || state.text_settled
                                    || state.thinking_settled
                            }
                            _ => false,
                        };
                        if changed {
                            state.begin_new_message(&mut out);
                        }
                        if new_id.is_some() {
                            state.current_message_id = new_id;
                        }
                        if let Some(model) = event
                            .get("message")
                            .and_then(|m| m.get("model"))
                            .and_then(Value::as_str)
                            .filter(|model| !model.is_empty())
                        {
                            state.model = Some(model.to_string());
                        }
                        // The message being generated states what went into its
                        // context (uncached input plus the cache it read and
                        // wrote) before its first delta.
                        if let Some(usage) = event.get("message").and_then(|m| m.get("usage"))
                            && let Some(context) = call_context_tokens(Some(usage))
                        {
                            state.last_call_context_tokens = Some(context);
                        }
                        return out;
                    }
                    Some("message_delta") => {
                        if let Some(stop_reason) = event
                            .get("delta")
                            .and_then(|d| d.get("stop_reason"))
                            .and_then(Value::as_str)
                            .filter(|reason| !reason.is_empty())
                        {
                            state.message_stop_reason = Some(stop_reason.to_string());
                        }
                        if let Some(usage) = event.get("usage").filter(|v| v.is_object()) {
                            let input = usage
                                .get("input_tokens")
                                .and_then(Value::as_i64)
                                .unwrap_or(0);
                            let output = usage
                                .get("output_tokens")
                                .and_then(Value::as_i64)
                                .unwrap_or(0);
                            let cache_read =
                                usage.get("cache_read_input_tokens").and_then(Value::as_i64);
                            let cache_creation = usage
                                .get("cache_creation_input_tokens")
                                .and_then(Value::as_i64);
                            let context = call_context_tokens(Some(usage));
                            if context.is_some() {
                                state.last_call_context_tokens = context;
                            }
                            if input > 0 || output > 0 || cache_read.is_some() {
                                let record = UsageRecord {
                                    input_tokens: input,
                                    output_tokens: output,
                                    total_tokens: Some(input + output),
                                    thought_tokens: None,
                                    cache_read_tokens: cache_read,
                                    cache_creation_tokens: cache_creation,
                                    context_tokens: context.or(state.last_call_context_tokens),
                                    context_window: None,
                                    model: state.model.clone(),
                                    // A live reading of the message being
                                    // streamed, not a settled amount: the
                                    // turn's accounting row is the `result`'s
                                    // `turn` record (MF-05).
                                    basis: Some("live".to_string()),
                                    message_id: state.current_message_id.clone(),
                                    ..Default::default()
                                };
                                let mut ev = AdapterEvent::new(BerryEventPayload::UsageUpdated {
                                    usage: record,
                                })
                                .with_native_type("stream_event/message_delta");
                                if let Some(model) = &state.model {
                                    ev = ev.with_model(model.clone());
                                }
                                out.push(ev);
                            }
                        }
                        return out;
                    }
                    Some("message_stop") => {
                        state.settle_current_message(&mut out);
                        return out;
                    }
                    Some("content_block_delta") => {}
                    _ => return out,
                }
                let delta = match event.get("delta") {
                    Some(d) => d,
                    None => return out,
                };
                match str_at(delta, "type") {
                    Some("text_delta") => {
                        if let Some(text) = str_at(delta, "text").filter(|t| !t.is_empty()) {
                            // A stream's offset counts characters, as every
                            // reader of it does: in bytes, text in Chinese
                            // reads as a stream that lost its place.
                            let offset = state.text.chars().count() as u64;
                            state.text.push_str(text);
                            state.text_streamed = true;
                            let mut ev = AdapterEvent::new(BerryEventPayload::MessageDelta {
                                stream: state.text_stream(),
                                offset,
                                delta: text.to_string(),
                                revision: Some(1),
                            })
                            .with_native_type("stream_event/text_delta");
                            if let Some(model) = &state.model {
                                ev = ev.with_model(model.clone());
                            }
                            out.push(ev);
                        }
                    }
                    Some("thinking_delta") => {
                        let text = str_at(delta, "thinking").or_else(|| str_at(delta, "text"));
                        if let Some(text) = text.filter(|t| !t.is_empty()) {
                            let offset = state.thinking.chars().count() as u64;
                            state.thinking.push_str(text);
                            state.thinking_streamed = true;
                            let mut ev = AdapterEvent::new(BerryEventPayload::ThinkingDelta {
                                stream: state.thinking_stream(),
                                offset,
                                delta: text.to_string(),
                                revision: Some(1),
                            })
                            .with_native_type("stream_event/thinking_delta");
                            if let Some(model) = &state.model {
                                ev = ev.with_model(model.clone());
                            }
                            out.push(ev);
                        }
                    }
                    _ => {}
                }
                return out;
            };
            let _ = sidechain;
        }
        "assistant" => {
            let sidechain = sidechain_parent_id(&value);
            let message = value.get("message");
            let message_id = message
                .and_then(|m| m.get("id"))
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(String::from);
            let message_model = message.and_then(|m| m.get("model")).and_then(Value::as_str);
            // A provider API error arrives as a synthetic assistant message:
            // model `<synthetic>`, `is_api_error_message: true`, and the
            // provider's words in an ordinary text block. It is the provider
            // refusing, not the assistant speaking: no model is taken from it
            // and its text is never streamed as an answer (MF-08).
            let synthetic_error = message_model.is_some_and(|m| m == "<synthetic>")
                || value
                    .get("is_api_error_message")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
            if sidechain.is_none() {
                if let Some(model) = message_model.filter(|m| !m.is_empty() && *m != "<synthetic>")
                {
                    state.model = Some(model.to_string());
                }
                // An aggregate assistant line with no preceding stream_event
                // still starts/ends a message of its own.
                if let (Some(current), Some(next)) = (&state.current_message_id, &message_id)
                    && current != next
                {
                    state.begin_new_message(&mut out);
                }
                if state.current_message_id.is_none() && message_id.is_some() {
                    state.current_message_id = message_id;
                }
                if synthetic_error || value.get("error").is_some_and(|v| !v.is_null()) {
                    let text = claude_synthetic_error_text(&value);
                    let api_type = str_at(&value, "api_error_type")
                        .or_else(|| str_at(&value, "apiErrorType"))
                        .map(String::from);
                    let api_status = value
                        .get("api_error_status")
                        .or_else(|| value.get("apiErrorStatus"))
                        .and_then(Value::as_i64);
                    let error_code = value
                        .get("error")
                        .filter(|v| v.is_string())
                        .and_then(Value::as_str)
                        .map(String::from)
                        .or_else(|| api_type.clone());
                    let kind = crate::diag::classify_error_kind_v2(
                        &text,
                        api_type.as_deref().or(error_code.as_deref()),
                        api_status,
                        error_code.as_deref().or(api_type.as_deref()),
                        Some("provider"),
                    );
                    let id = state
                        .last_error_id
                        .clone()
                        .unwrap_or_else(|| format!("claude-api-error-{}", state.turn_id));
                    state.last_error_id = Some(id.clone());
                    let error = ErrorRecord {
                        id,
                        kind: kind.to_string(),
                        message: text,
                        code: error_code.clone(),
                        retryable: Some(matches!(
                            kind,
                            "rate_limit" | "overloaded" | "timeout" | "gateway_timeout"
                        )),
                        source: Some("claude".to_string()),
                        http_status_code: api_status,
                        origin: api_type.clone(),
                        model: state.model.clone(),
                        native_code: error_code,
                        native_origin: api_type,
                        phase: Some("generating_text".into()),
                        scope: Some("turn".into()),
                        native_info: Some(json!({
                            "isApiErrorMessage": true,
                            "apiErrorStatus": api_status,
                            "apiErrorOrigin": value.get("api_error_origin").cloned().unwrap_or(Value::Null),
                            "apiErrorParams": value.get("api_error_params").cloned().unwrap_or(Value::Null),
                            "error": value.get("error").cloned().unwrap_or(Value::Null),
                            "model": message_model,
                        })),
                        ..Default::default()
                    };
                    out.extend(state.diag.claude_terminal_error(error));
                    return out;
                }
            }
            // The main conversation's calls alone say what its context is; a
            // subagent's line carries the subagent's smaller one.
            if sidechain.is_none()
                && let Some(message) = message
                && let Some(context) = call_context_tokens(message.get("usage"))
            {
                state.last_call_context_tokens = Some(context);
            }
            let content = match message
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())
            {
                Some(c) => c,
                None => return out,
            };
            for block in content {
                match str_at(block, "type") {
                    Some("text") => {
                        if sidechain.is_some() {
                            continue;
                        }
                        if let Some(text) = str_at(block, "text").filter(|t| !t.is_empty()) {
                            // Only emit if the streaming path did not already
                            // accumulate text for this message.
                            if !state.text_streamed && state.text.is_empty() {
                                state.text.push_str(text);
                                state.text_streamed = true;
                                let mut ev = AdapterEvent::new(BerryEventPayload::MessageDelta {
                                    stream: state.text_stream(),
                                    offset: 0,
                                    delta: text.to_string(),
                                    revision: Some(1),
                                })
                                .with_native_type("assistant/text");
                                if let Some(model) = &state.model {
                                    ev = ev.with_model(model.clone());
                                }
                                out.push(ev);
                            }
                        }
                    }
                    Some("thinking") => {
                        if sidechain.is_some() {
                            continue;
                        }
                        if let Some(text) = str_at(block, "thinking").filter(|t| !t.is_empty())
                            && !state.thinking_streamed
                        {
                            let offset = state.thinking.chars().count() as u64;
                            state.thinking.push_str(text);
                            state.thinking_streamed = true;
                            let mut ev = AdapterEvent::new(BerryEventPayload::ThinkingDelta {
                                stream: state.thinking_stream(),
                                offset,
                                delta: text.to_string(),
                                revision: Some(1),
                            })
                            .with_native_type("assistant/thinking");
                            if let Some(model) = &state.model {
                                ev = ev.with_model(model.clone());
                            }
                            out.push(ev);
                        }
                    }
                    Some("tool_use") | Some("server_tool_use") => {
                        let id = str_at(block, "id")
                            .map(String::from)
                            .unwrap_or_else(|| format!("tool-{}", state.tools.len() + 1));
                        let name = str_at(block, "name").unwrap_or("").to_string();
                        let input = block.get("input").filter(|v| !v.is_null()).cloned();
                        let server_side = str_at(block, "type") == Some("server_tool_use");
                        let record = ToolCallRecord {
                            call_id: id.clone(),
                            native_call_id: Some(id.clone()),
                            name: Some(name.clone()),
                            native_name: Some(name.clone()),
                            title: None,
                            kind: if server_side {
                                ToolKind::Fetch
                            } else {
                                map_tool_name(&name)
                            },
                            status: ToolStatus::InProgress,
                            scope: server_side.then(|| "server".to_string()),
                            input: input.clone(),
                            parent_item_id: state.current_message_id.clone(),
                            agent_id: sidechain.clone(),
                            ..Default::default()
                        };
                        state.tools.insert(id.clone(), record.clone());
                        let mut event = AdapterEvent::new(BerryEventPayload::ToolStarted {
                            tool: record.clone(),
                        })
                        .with_item(id.clone())
                        .with_native_type("assistant/tool_use");
                        if let Some(parent) = &sidechain {
                            event = event.with_agent(Some(parent.clone()), None);
                        }
                        out.push(event);
                        if sidechain.is_some() {
                            continue;
                        }
                        if let Some(events) = claude_special_tool_start(
                            state,
                            &id,
                            &name,
                            input.as_ref(),
                            &record,
                            now_ms,
                        ) {
                            out.extend(events);
                        }
                    }
                    _ => {}
                }
            }
            if sidechain.is_none() {
                state.settle_current_message(&mut out);
            }
        }
        "user" => {
            let sidechain = sidechain_parent_id(&value);
            let tool_use_result = value.get("toolUseResult").filter(|v| !v.is_null()).cloned();
            let content = match value
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())
            {
                Some(c) => c,
                None => return out,
            };
            if sidechain.is_none() {
                // A tool result closes the assistant message that asked for it.
                state.settle_current_message(&mut out);
            }
            for block in content {
                if str_at(block, "type") != Some("tool_result") {
                    continue;
                }
                let call_id = match str_at(block, "tool_use_id") {
                    Some(id) => id.to_string(),
                    None => continue,
                };
                let is_error = block
                    .get("is_error")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let content_value = block.get("content").cloned().unwrap_or(Value::Null);
                let mut record =
                    state
                        .tools
                        .get(&call_id)
                        .cloned()
                        .unwrap_or_else(|| ToolCallRecord {
                            call_id: call_id.clone(),
                            native_call_id: Some(call_id.clone()),
                            ..Default::default()
                        });
                record.call_id = call_id.clone();
                if record.native_call_id.is_none() {
                    record.native_call_id = Some(call_id.clone());
                }
                record.output = Some(content_value.clone());
                if let Some(structured) = tool_use_result.clone() {
                    record.structured_output = Some(structured);
                }
                if is_error {
                    record.status = ToolStatus::Failed;
                    record.error = Some(match &content_value {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    });
                } else {
                    record.status = ToolStatus::Completed;
                }
                state.tools.insert(call_id.clone(), record.clone());
                let payload = if is_error {
                    BerryEventPayload::ToolFailed {
                        tool: record.clone(),
                    }
                } else {
                    BerryEventPayload::ToolCompleted {
                        tool: record.clone(),
                    }
                };
                let mut event = AdapterEvent::new(payload)
                    .with_item(call_id.clone())
                    .with_native_type("user/tool_result");
                if let Some(parent) = &sidechain {
                    event = event.with_agent(Some(parent.clone()), None);
                }
                out.push(event);
                if sidechain.is_some() {
                    continue;
                }
                let tool_name = record.name.clone().unwrap_or_default();
                out.extend(claude_special_tool_result(
                    state,
                    &call_id,
                    &tool_name,
                    &content_value,
                    is_error,
                    now_ms,
                ));
            }
        }
        "tool_progress" => {
            let elapsed = value
                .get("elapsed_time_seconds")
                .or_else(|| value.get("elapsedTimeSeconds"))
                .and_then(Value::as_f64);
            // Claude Code 2.1.358's long-running-tool heartbeat is shaped
            // `tool_use_id: "<call>-heartbeat-<n>"` with the real call id in
            // `parent_tool_use_id` (verified against a foreground Bash call:
            // heartbeats at 30s, 60s, ...). Older/synthetic frames may carry
            // the call id directly; resolve both before matching a live tool.
            let raw_tool_id = str_at(&value, "tool_use_id").or_else(|| str_at(&value, "toolUseId"));
            let parent_id =
                str_at(&value, "parent_tool_use_id").or_else(|| str_at(&value, "parentToolUseId"));
            let strip_heartbeat = |id: &str| -> Option<String> {
                let (call, _) = id.rsplit_once("-heartbeat-")?;
                (!call.is_empty()).then(|| call.to_string())
            };
            let resolve = |id: &str| -> Option<String> {
                state.tools.contains_key(id).then(|| id.to_string())
            };
            let call_id = raw_tool_id
                .and_then(resolve)
                .or_else(|| {
                    raw_tool_id
                        .and_then(strip_heartbeat)
                        .and_then(|id| resolve(&id))
                })
                .or_else(|| parent_id.and_then(resolve))
                .or_else(|| {
                    parent_id
                        .and_then(strip_heartbeat)
                        .and_then(|id| resolve(&id))
                });
            if let Some(call_id) = call_id
                && let Some(record) = state.tools.get_mut(&call_id)
                && matches!(record.status, ToolStatus::Pending | ToolStatus::InProgress)
            {
                // A later snapshot speaks only of progress: keep earlier keys
                // and merge the new heartbeat fields in.
                let mut progress = match record.progress.take() {
                    Some(Value::Object(map)) => Value::Object(map),
                    _ => json!({}),
                };
                if let Some(obj) = progress.as_object_mut() {
                    if let Some(elapsed) = elapsed {
                        obj.insert("elapsedSeconds".into(), json!(elapsed));
                    }
                    if let Some(task_id) =
                        str_at(&value, "task_id").or_else(|| str_at(&value, "taskId"))
                    {
                        obj.insert("taskId".into(), json!(task_id));
                    }
                    if value.get("heartbeat").and_then(Value::as_bool) == Some(true) {
                        obj.insert("heartbeat".into(), json!(true));
                    }
                    if let Some(description) = str_at(&value, "description")
                        .map(str::trim)
                        .filter(|d| !d.is_empty())
                    {
                        obj.insert("description".into(), json!(description));
                    }
                    if let Some(tool_name) = str_at(&value, "tool_name")
                        .or_else(|| str_at(&value, "toolName"))
                        .map(str::trim)
                        .filter(|n| !n.is_empty())
                    {
                        obj.insert("toolName".into(), json!(tool_name));
                    }
                }
                record.progress = Some(progress);
                let updated = record.clone();
                out.push(
                    AdapterEvent::new(BerryEventPayload::ToolUpdated { tool: updated })
                        .with_item(call_id)
                        .with_native_type("tool_progress"),
                );
            }
        }
        "tool_use_summary" => {
            if let Some(summary) = str_at(&value, "summary").filter(|s| !s.trim().is_empty()) {
                let ids = value
                    .get("preceding_tool_use_ids")
                    .or_else(|| value.get("precedingToolUseIds"))
                    .cloned()
                    .unwrap_or(Value::Null);
                out.push(
                    AdapterEvent::new(BerryEventPayload::Notice {
                        severity: Some("info".to_string()),
                        title: Some("Tools used".to_string()),
                        description: None,
                        message: Some(summary.to_string()),
                        code: Some("tool_summary".to_string()),
                        source: Some("claude".to_string()),
                        data: Some(json!({ "precedingToolUseIds": ids })),
                        in_transcript: None,
                    })
                    .with_native_type("tool_use_summary"),
                );
            }
        }
        "result" => {
            state.settle_current_message(&mut out);
            if let Some(session_id) = str_at(&value, "session_id")
                .map(str::trim)
                .filter(|id| !id.is_empty())
            {
                state.native_session_id = Some(session_id.to_string());
                state.session_id = Some(session_id.to_string());
            }
            let subtype = str_at(&value, "subtype");
            let is_error = value
                .get("is_error")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
                || subtype.map(|s| s.starts_with("error")).unwrap_or(false)
                || value.get("error").is_some_and(|v| v != &Value::Null);
            // A resumed CLI answers a queued background notice with an empty
            // result (`num_turns: 0`) before taking the runner's prompt. That
            // is not the turn's outcome; the real turn follows.
            let preliminary = result_is_preliminary(&value);
            let model = str_at(&value, "model").or(state.model.as_deref());

            if let Some(usage) = value.get("usage").filter(|v| v.is_object()) {
                let input_tokens = usage
                    .get("input_tokens")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let output_tokens = usage
                    .get("output_tokens")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let cache_read_tokens = usage
                    .get("cache_read_input_tokens")
                    .and_then(|v| v.as_i64());
                let cache_creation_tokens = usage
                    .get("cache_creation_input_tokens")
                    .and_then(|v| v.as_i64());
                let thought_tokens = usage
                    .get("output_tokens_details")
                    .and_then(|d| d.get("thinking_tokens"))
                    .and_then(|v| v.as_i64());
                // The CLI's result carries cumulative totals for the native
                // session (`total_cost_usd`, `duration_api_ms`, `modelUsage`)
                // and a per-result model breakdown
                // (`model_usage_since_last_result`): report the difference
                // from the baseline, never the whole session's running sum
                // (MF-04, 2026-12-29).
                let cumulative_models = parse_claude_model_usage(value.get("modelUsage"));
                let mut model_usage =
                    parse_claude_model_usage(value.get("model_usage_since_last_result"));
                if model_usage.is_empty() {
                    model_usage =
                        diff_model_usage(&cumulative_models, &state.usage_baseline.models);
                }
                if model_usage.is_empty() {
                    model_usage = cumulative_models.clone();
                }
                let context_window = model_usage
                    .iter()
                    .find(|entry| Some(entry.model.as_str()) == model)
                    .or_else(|| model_usage.first())
                    .or_else(|| {
                        cumulative_models
                            .iter()
                            .find(|entry| Some(entry.model.as_str()) == model)
                    })
                    .or_else(|| cumulative_models.first())
                    .and_then(|entry| entry.context_window)
                    .filter(|window| *window > 0);
                let raw_cost_micros = micros(value.get("total_cost_usd").and_then(Value::as_f64));
                let raw_duration_api_ms = value.get("duration_api_ms").and_then(Value::as_i64);
                let cost_usd = raw_cost_micros.map(|raw| {
                    raw.saturating_sub(state.usage_baseline.cost_micros).max(0) as f64 / 1_000_000.0
                });
                let duration_api_ms = raw_duration_api_ms.map(|raw| {
                    raw.saturating_sub(state.usage_baseline.duration_api_ms)
                        .max(0)
                });
                if raw_cost_micros.is_some()
                    || raw_duration_api_ms.is_some()
                    || !cumulative_models.is_empty()
                {
                    let mut baseline = state.usage_baseline.clone();
                    if let Some(native) = state.native_session_id.clone() {
                        baseline.native_session_id = Some(native);
                    }
                    if let Some(raw) = raw_cost_micros {
                        baseline.cost_micros = raw;
                    }
                    if let Some(raw) = raw_duration_api_ms {
                        baseline.duration_api_ms = raw;
                    }
                    if !cumulative_models.is_empty() {
                        baseline.models = model_baselines(&cumulative_models);
                    }
                    state.usage_baseline = baseline;
                    state.usage_baseline_dirty = true;
                }
                let record = UsageRecord {
                    input_tokens,
                    output_tokens,
                    total_tokens: Some(input_tokens + output_tokens),
                    thought_tokens,
                    cache_read_tokens,
                    cache_creation_tokens,
                    // The context of the turn's last call, never the turn's
                    // cost: the figures above are summed over every call of
                    // the turn, and a forty-tool turn re-read its cache forty
                    // times. When no call reported a context of its own, say
                    // nothing — a turn total read as one call's context is
                    // tens of millions for a 1M window, not a measurement.
                    context_tokens: state.last_call_context_tokens,
                    context_window,
                    model: model.map(str::to_string),
                    cost_usd,
                    duration_api_ms,
                    basis: Some("turn".to_string()),
                    model_usage: (!model_usage.is_empty()).then(|| model_usage.clone()),
                    ..Default::default()
                };
                state.usage = Some(record.clone());
                out.push(
                    AdapterEvent::new(BerryEventPayload::UsageUpdated { usage: record })
                        .with_native_type("result/usage"),
                );

                // The old Web's turn-summary parser reads snake_case keys and
                // an object-shaped modelUsage map; keep that shape and add the
                // structured extras alongside it.
                let mut model_usage_map = serde_json::Map::new();
                for entry in &model_usage {
                    model_usage_map.insert(
                        entry.model.clone(),
                        json!({
                            "inputTokens": entry.input_tokens,
                            "outputTokens": entry.output_tokens,
                            "cacheReadInputTokens": entry.cache_read_tokens,
                            "cacheCreationInputTokens": entry.cache_creation_tokens,
                            "thinkingTokens": entry.thought_tokens,
                            "costUSD": entry.cost_usd,
                            "contextWindow": entry.context_window,
                            "maxOutputTokens": entry.max_output_tokens,
                            "webSearchRequests": entry.web_search_requests,
                            "provider": entry.provider,
                        }),
                    );
                }
                let summary = summary::round_summary_record(
                    state,
                    &value,
                    usage,
                    model_usage_map,
                    model,
                    cost_usd,
                    duration_api_ms,
                    is_error,
                );
                out.push(
                    AdapterEvent::new(BerryEventPayload::UsageRoundSummary { summary })
                        .with_native_type("result/summary"),
                );
            }

            state.stop_reason = match str_at(&value, "stop_reason") {
                Some(s) => Some(s.to_string()),
                None => match subtype {
                    Some("success") => Some(
                        state
                            .message_stop_reason
                            .clone()
                            .unwrap_or_else(|| "end_turn".to_string()),
                    ),
                    Some(other) => Some(other.to_string()),
                    None => state.message_stop_reason.clone(),
                },
            };
            state.num_turns = value
                .get("num_turns")
                .and_then(|v| v.as_u64())
                .map(|v| v as u32);
            state.duration_ms = value.get("duration_ms").and_then(|v| v.as_i64());
            if is_error {
                state.outcome = Some("failed".into());
                let message = str_at(&value, "result")
                    .map(String::from)
                    .or_else(|| str_at(&value, "error").map(String::from))
                    .unwrap_or_else(|| format!("claude error: {}", subtype.unwrap_or("unknown")));
                state.error = Some(message.clone());
                let api_type = str_at(&value, "api_error_type")
                    .or_else(|| str_at(&value, "apiErrorType"))
                    .map(String::from);
                let api_status = value
                    .get("api_error_status")
                    .or_else(|| value.get("apiErrorStatus"))
                    .and_then(Value::as_i64);
                let terminal_reason = str_at(&value, "terminal_reason").map(String::from);
                let code = api_type
                    .clone()
                    .or_else(|| terminal_reason.clone())
                    .or_else(|| subtype.filter(|s| *s != "success").map(String::from));
                let kind = classify_claude_result_error(&message, code.as_deref(), api_status);
                let id = state
                    .last_error_id
                    .clone()
                    .unwrap_or_else(|| format!("claude-result-error-{}", state.turn_id));
                state.last_error_id = Some(id.clone());
                let error = ErrorRecord {
                    id,
                    kind: kind.to_string(),
                    message,
                    code: code.clone(),
                    retryable: Some(matches!(
                        kind,
                        "rate_limit" | "overloaded" | "timeout" | "gateway_timeout"
                    )),
                    source: Some("claude".to_string()),
                    http_status_code: api_status,
                    origin: api_type.clone(),
                    model: state.model.clone(),
                    native_code: code.clone(),
                    native_origin: api_type,
                    scope: Some("turn".into()),
                    native_info: Some(json!({
                        "terminalReason": terminal_reason,
                        "subtype": subtype,
                    })),
                    ..Default::default()
                };
                out.extend(state.diag.claude_terminal_error(error));
            } else if preliminary {
                // The empty result of an answered background notice: leave
                // the outcome unset for the real turn's result to decide.
                state.outcome = None;
            } else {
                state.outcome = Some("completed".into());
                // A successful result closes the dedupe chain: a later error
                // in the same turn gets its own id instead of overwriting it.
                state.last_error_id = None;
                out.extend(state.diag.resolve());
            }
            if let Some(denials) = value
                .get("permission_denials")
                .and_then(Value::as_array)
                .filter(|denials| !denials.is_empty())
            {
                out.push(
                    AdapterEvent::new(BerryEventPayload::Notice {
                        severity: Some("warning".to_string()),
                        title: Some("Permission denied".to_string()),
                        description: None,
                        message: Some(format!("{} permission request(s) denied", denials.len())),
                        code: Some("permission_denied".to_string()),
                        source: Some("claude".to_string()),
                        data: Some(Value::Array(denials.clone())),
                        in_transcript: None,
                    })
                    .with_native_type("result/permission_denials"),
                );
            }
            if let Some(command) = str_at(&value, "local_command").filter(|c| !c.trim().is_empty())
            {
                let command_id = format!("claude-result-cmd-{}", state.turn_id);
                out.push(
                    AdapterEvent::new(BerryEventPayload::CommandCompleted {
                        command_id,
                        name: Some(command.trim_start_matches('/').to_string()),
                        outcome: if is_error { "error" } else { "success" }.to_string(),
                        output: str_at(&value, "result").map(String::from),
                        source_event_seq: None,
                    })
                    .with_native_type("result/local_command"),
                );
            }
        }
        _ => {}
    }
    out
}

/// A Claude `task_notification` that ends a background workflow's task tells
/// the workflow axis too: the workflow record moves to completed/failed/
/// cancelled with the task (job_id is the task id).
pub(crate) fn claude_workflow_task_finished(
    state: &mut ClaudeTurnState,
    kind: &str,
    value: &Value,
    now_ms: i64,
) -> Vec<AdapterEvent> {
    if kind != "task_notification" {
        return vec![];
    }
    let Some(task_id) = str_at(value, "task_id")
        .or_else(|| str_at(value, "taskId"))
        .or_else(|| str_at(value, "id"))
    else {
        return vec![];
    };
    let raw = str_at(value, "status")
        .or_else(|| str_at(value, "state"))
        .or_else(|| str_at(value, "outcome"))
        .unwrap_or("")
        .to_ascii_lowercase()
        .replace([' ', '-'], "_");
    let status = match raw.as_str() {
        "completed" | "complete" | "done" | "success" | "succeeded" => "completed",
        "failed" | "error" => "failed",
        "cancelled" | "canceled" | "stopped" | "stopping" => "cancelled",
        _ => return vec![],
    };
    let error = str_at(value, "error")
        .or_else(|| str_at(value, "errorMessage"))
        .or_else(|| str_at(value, "error_message"));
    state
        .workflow
        .on_background_task_finished(task_id, status, error, now_ms)
}

pub(crate) fn claude_special_tool_start(
    state: &mut ClaudeTurnState,
    call_id: &str,
    name: &str,
    input: Option<&Value>,
    record: &ToolCallRecord,
    now_ms: i64,
) -> Option<Vec<AdapterEvent>> {
    let mut events = Vec::new();
    events.extend(claude_todo_plan_events(state, name, input));
    if crate::workflow::is_workflow_tool_name(name) {
        let turn_id = state.turn_id.clone();
        let wf_events = state
            .workflow
            .on_tool_start(call_id, name, input, &turn_id, now_ms);
        // Claude Code's workflow tool runs its own agents and reports the
        // workflow as a tool card; do not synthesize subagent cards from the
        // script's static labels (dynamic labels truncated, a failed script
        // parse would show pseudo-agents as failed subagents).
        events.extend(wf_events);
    }
    if crate::subagent::is_subagent_tool_name(name) {
        let session_id = state.session_id.clone().unwrap_or_default();
        events.extend(state.subagents.on_tool_start(
            call_id,
            name,
            input,
            &state.turn_id.clone(),
            &session_id,
            "claude",
            None,
            None,
            now_ms,
        ));
    }
    if let Some(input) = input
        && claude_tool_has_background_meta(input)
    {
        events.extend(
            state
                .background
                .on_background_tool_start(call_id, name, input, record, now_ms),
        );
    }
    if events.is_empty() {
        None
    } else {
        Some(events)
    }
}

pub(crate) fn claude_special_tool_result(
    state: &mut ClaudeTurnState,
    call_id: &str,
    tool_name: &str,
    content_value: &Value,
    is_error: bool,
    now_ms: i64,
) -> Vec<AdapterEvent> {
    let mut events = Vec::new();
    let text = claude_tool_result_text(content_value);
    if crate::goal::is_goal_tool_name(tool_name) {
        events.extend(state.goal.handle_goal_tool_result(
            tool_name,
            content_value,
            is_error,
            state.session_id.as_deref(),
            Some(&state.turn_id.clone()),
            now_ms,
        ));
    }
    if crate::workflow::is_workflow_tool_name(tool_name) {
        let workflow_events =
            state
                .workflow
                .on_tool_result(call_id, tool_name, content_value, is_error, now_ms);
        for event in &workflow_events {
            if matches!(
                event.payload,
                BerryEventPayload::WorkflowBackgrounded { .. }
                    | BerryEventPayload::WorkflowCompleted { .. }
                    | BerryEventPayload::WorkflowFailed { .. }
                    | BerryEventPayload::WorkflowCancelled { .. }
            ) {
                events.extend(
                    state
                        .background
                        .on_workflow_event(&event.payload, call_id, now_ms),
                );
            }
        }
        events.extend(workflow_events);
    }
    if crate::subagent::is_subagent_tool_name(tool_name) {
        events.extend(
            state
                .subagents
                .on_tool_end(call_id, Some(content_value), is_error),
        );
    }
    if state.background.tasks.get(call_id).is_some_and(|task| {
        task.tool_call_id.as_deref() == Some(call_id) || task.task_id == call_id
    }) {
        events.extend(state.background.on_background_tool_result(
            call_id,
            text.as_deref(),
            is_error,
            now_ms,
        ));
    }
    events
}

/// Terminalize every open projection at turn end: dangling compaction,
/// workflows, subagents, background tasks (lost on process exit) and retry
/// state.
pub fn flush_claude_turn(state: &mut ClaudeTurnState) -> Vec<AdapterEvent> {
    let now = crate::turn::now_ms();
    let mut out = Vec::new();
    out.extend(
        state
            .compaction
            .flush("turn ended before compaction completed"),
    );
    out.extend(state.workflow.flush(now));
    out.extend(state.subagents.flush());
    out.extend(state.background.flush_lost("session_ended"));
    out
}
