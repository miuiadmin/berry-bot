use super::*;

pub(super) fn handle_session_update(params: &Value, ctx: &ReaderCtx) {
    let update = match params.get("update") {
        Some(u) => u,
        None => return,
    };
    let update_type = match update.get("sessionUpdate").and_then(|v| v.as_str()) {
        Some(t) => t,
        None => return,
    };
    match update_type {
        "agent_message_chunk" => {
            if let Some(text) = content_text(update.get("content")) {
                let mut state = lock_or_recover(&ctx.state);
                state.push_text(&text, &ctx.events);
            } else if let Some(content) = update.get("content")
                && let Some(event) = content_image_artifact(content)
            {
                let _ = ctx.events.send(event);
            }
        }
        "agent_thought_chunk" => {
            if let Some(text) = content_text(update.get("content")) {
                let mut state = lock_or_recover(&ctx.state);
                state.push_thinking(&text, &ctx.events);
            }
        }
        "tool_call" => handle_tool_call(update, ctx),
        "tool_call_update" => handle_tool_call_update(update, ctx),
        "plan" => handle_plan(update, ctx),
        "usage_update" => handle_usage_update(update, ctx),
        "goal_update" | "goal_updated" | "goal" => {
            let mut state = lock_or_recover(&ctx.state);
            let session_id = state.session_id.clone();
            let turn_id = state.turn_id.clone();
            let events = state.goal.handle_acp_goal_update(
                update,
                &session_id,
                &turn_id,
                "provider_native",
                crate::turn::now_ms(),
            );
            for event in events {
                let _ = ctx.events.send(event);
            }
        }
        "goal_cleared" | "goal_clear" => {
            let mut state = lock_or_recover(&ctx.state);
            let session_id = state.session_id.clone();
            let events = state.goal.handle_acp_goal_cleared(update, &session_id);
            for event in events {
                let _ = ctx.events.send(event);
            }
        }
        "compaction_start"
        | "context_compaction_started"
        | "compaction_started"
        | "compaction_update" => {
            if update_type == "compaction_update"
                && update
                    .get("status")
                    .and_then(Value::as_str)
                    .is_some_and(|s| {
                        !matches!(
                            s.to_ascii_lowercase().as_str(),
                            "started" | "in_progress" | "running"
                        )
                    })
            {
                let id = update
                    .get("compactionId")
                    .or_else(|| update.get("compaction_id"))
                    .or_else(|| update.get("id"))
                    .and_then(Value::as_str)
                    .map(String::from)
                    .unwrap_or_else(|| {
                        let state = lock_or_recover(&ctx.state);
                        format!("acp-compaction-{}", state.turn_id)
                    });
                let failed = update
                    .get("status")
                    .and_then(Value::as_str)
                    .is_some_and(|s| matches!(s.to_ascii_lowercase().as_str(), "failed" | "error"))
                    || update.get("error").is_some_and(|v| !v.is_null());
                let error = update.get("error").and_then(Value::as_str);
                for event in
                    crate::compaction::codex_compaction_end_events(&id, update, failed, error)
                {
                    let _ = ctx.events.send(event);
                }
                return;
            }
            let mut state = lock_or_recover(&ctx.state);
            state.compaction_count += 1;
            let id = update
                .get("compactionId")
                .or_else(|| update.get("compaction_id"))
                .or_else(|| update.get("id"))
                .and_then(Value::as_str)
                .map(String::from)
                .unwrap_or_else(|| {
                    format!(
                        "acp-compaction-{}-{}",
                        state.turn_id, state.compaction_count
                    )
                });
            let trigger = update
                .get("trigger")
                .or_else(|| update.get("reason"))
                .and_then(Value::as_str)
                .map(String::from);
            let _ = ctx.events.send(
                AdapterEvent::new(BerryEventPayload::CompactionStarted {
                    compaction_id: Some(id.clone()),
                    trigger,
                    tokens_before: None,
                    context_window: None,
                    model: None,
                    provider: None,
                    source_command_id: None,
                })
                .with_item(id),
            );
        }
        "compaction_end" | "compaction_completed" | "context_compaction_completed" => {
            let state = lock_or_recover(&ctx.state);
            let id = update
                .get("compactionId")
                .or_else(|| update.get("compaction_id"))
                .or_else(|| update.get("id"))
                .and_then(Value::as_str)
                .map(String::from)
                .unwrap_or_else(|| format!("acp-compaction-{}", state.turn_id));
            let failed = update
                .get("status")
                .and_then(Value::as_str)
                .is_some_and(|s| matches!(s.to_ascii_lowercase().as_str(), "failed" | "error"))
                || update
                    .get("error")
                    .or_else(|| update.get("errorMessage"))
                    .is_some_and(|v| !v.is_null());
            let error = update
                .get("error")
                .or_else(|| update.get("errorMessage"))
                .and_then(Value::as_str)
                .map(String::from);
            let events = crate::compaction::codex_compaction_end_events(
                &id,
                update,
                failed,
                error.as_deref(),
            );
            for event in events {
                let _ = ctx.events.send(event);
            }
            let _ = &state.compaction_count;
        }
        "error" | "session_error" => {
            let message = update
                .get("message")
                .or_else(|| update.get("error"))
                .or_else(|| update.get("detail"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("agent error")
                .to_string();
            let kind = crate::diag::classify_error_kind_v2(&message, None, None, None, None);
            let turn_id = lock_or_recover(&ctx.state).turn_id.clone();
            let _ = ctx
                .events
                .send(AdapterEvent::new(BerryEventPayload::ErrorOccurred {
                    error: berry_protocol::ErrorRecord {
                        id: format!("acp-error-{}-{}", ctx.agent_name, turn_id),
                        kind: kind.to_string(),
                        message,
                        source: Some(ctx.agent_name.to_string()),
                        scope: Some("turn".to_string()),
                        ..Default::default()
                    },
                }));
        }
        "notice" => {
            let mut state = lock_or_recover(&ctx.state);
            let message = update
                .get("message")
                .or_else(|| update.get("text"))
                .and_then(Value::as_str)
                .map(String::from);
            let severity = update
                .get("severity")
                .or_else(|| update.get("level"))
                .and_then(Value::as_str)
                .unwrap_or("info")
                .to_string();
            let events = state.diag.notice(&severity, None, None, message);
            drop(state);
            for event in events {
                let _ = ctx.events.send(event);
            }
        }
        "rate_limit" | "usage_rate_limit" => {
            let info = update
                .get("info")
                .or_else(|| update.get("rateLimitInfo"))
                .cloned()
                .unwrap_or_else(|| update.clone());
            let _ = ctx
                .events
                .send(AdapterEvent::new(BerryEventPayload::UsageRateLimit {
                    info: berry_protocol::RateLimitRecord::from_json(info),
                }));
        }
        "current_mode_update" => {
            let mode = update
                .get("currentModeId")
                .or_else(|| update.get("mode"))
                .and_then(|v| v.as_str())
                .map(String::from);
            if let Some(mode) = mode {
                let _ = ctx
                    .events
                    .send(AdapterEvent::new(BerryEventPayload::SessionModeChanged {
                        mode: Some(mode),
                        permission_mode: None,
                        interaction_mode: None,
                    }));
            }
        }
        "config_option_update" => {
            let options = update
                .get("configOptions")
                .or_else(|| update.get("config_options"))
                .cloned();
            if let Some(options) = options {
                {
                    let mut state = lock_or_recover(&ctx.state);
                    state.config_options = Some(json!({ "configOptions": options.clone() }));
                }
                let mut extra = serde_json::Map::new();
                extra.insert("configOptions".into(), options);
                let config = berry_protocol::SessionConfigRecord {
                    reason: Some("config_option_update".to_string()),
                    extra,
                    ..Default::default()
                };
                let _ =
                    ctx.events
                        .send(AdapterEvent::new(BerryEventPayload::SessionConfigChanged {
                            config,
                        }));
            }
        }
        "plan_update" => {
            handle_plan(update, ctx);
        }
        "plan_removed" => {
            let state = lock_or_recover(&ctx.state);
            let plan_id = update
                .get("planId")
                .or_else(|| update.get("plan_id"))
                .and_then(Value::as_str)
                .map(String::from)
                .unwrap_or_else(|| format!("acp-plan-{}", state.session_id));
            let _ = ctx.events.send(
                AdapterEvent::new(BerryEventPayload::PlanRemoved {
                    plan_id: plan_id.clone(),
                })
                .with_item(plan_id),
            );
        }
        "compaction_summary_chunk" | "compaction_summary" => {
            let state = lock_or_recover(&ctx.state);
            let id = update
                .get("compactionId")
                .or_else(|| update.get("compaction_id"))
                .and_then(Value::as_str)
                .map(String::from)
                .or_else(|| state.dsh_compaction.clone())
                .or_else(|| Some(format!("acp-compaction-{}", state.turn_id)));
            let summary = update
                .get("summary")
                .or_else(|| update.get("text"))
                .or_else(|| update.get("delta"))
                .and_then(Value::as_str)
                .map(String::from);
            if let (Some(id), Some(summary)) = (id, summary) {
                if !summary.is_empty() {
                    let _ = ctx.events.send(
                        AdapterEvent::new(BerryEventPayload::CompactionSummary {
                            compaction_id: Some(id.clone()),
                            summary,
                            model: None,
                            provider: None,
                            usage: None,
                            max_tokens: None,
                            shadowed_range: None,
                            shadowed_seqs: None,
                            source_command_id: None,
                        })
                        .with_item(id),
                    );
                }
            }
        }
        "session_info_update" => {
            if let Some(title) = update
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|title| !title.is_empty())
            {
                let _ =
                    ctx.events
                        .send(AdapterEvent::new(BerryEventPayload::SessionTitleChanged {
                            title: title.to_string(),
                            previous_title: None,
                            actor: None,
                            reason: None,
                            cleared: None,
                            applied: None,
                            locked: None,
                            rename_id: None,
                        }));
            }
            if let Some(updated_at) = update.get("updatedAt").and_then(Value::as_i64) {
                let _ = updated_at;
            }
        }
        "available_commands_update" => {
            let commands: Vec<berry_protocol::SessionCommandRecord> = update
                .get("availableCommands")
                .or_else(|| update.get("available_commands"))
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| {
                            let name = item
                                .get("name")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|name| !name.is_empty())?;
                            Some(berry_protocol::SessionCommandRecord {
                                name: name.to_string(),
                                description: item
                                    .get("description")
                                    .and_then(Value::as_str)
                                    .map(String::from),
                                kind: Some("slash_command".to_string()),
                                argument_hint: item
                                    .get("input")
                                    .and_then(|input| input.get("hint"))
                                    .and_then(Value::as_str)
                                    .map(String::from),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            if !commands.is_empty() {
                let catalog = berry_protocol::SessionCatalogRecord {
                    commands,
                    ..Default::default()
                };
                let _ = ctx.events.send(AdapterEvent::new(
                    BerryEventPayload::SessionCommandsChanged { catalog },
                ));
            }
        }
        "user_message_chunk" => {}
        _ => {}
    }
}

pub(super) fn content_image_artifact(content: &Value) -> Option<AdapterEvent> {
    let block = content
        .get("content")
        .filter(|v| v.is_object())
        .unwrap_or(content);
    if block.get("type").and_then(Value::as_str) != Some("image")
        && block.get("type").and_then(Value::as_str) != Some("content")
    {
        return None;
    }
    let inner = block
        .get("content")
        .filter(|v| v.is_object())
        .unwrap_or(block);
    if inner.get("type").and_then(Value::as_str) != Some("image") {
        return None;
    }
    let data = inner
        .get("data")
        .or_else(|| inner.get("source").and_then(|s| s.get("data")))
        .and_then(Value::as_str)?;
    if data.len() > 6 * 1024 * 1024 {
        return None;
    }
    let mime_type = inner
        .get("mimeType")
        .or_else(|| inner.get("mime_type"))
        .or_else(|| inner.get("source").and_then(|s| s.get("media_type")))
        .and_then(Value::as_str)
        .map(String::from);
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    data.hash(&mut hasher);
    let image_id = format!("img_{:016x}", hasher.finish());
    let mut source = serde_json::Map::new();
    source.insert("type".into(), json!("base64"));
    source.insert("data".into(), json!(data));
    if let Some(mime) = &mime_type {
        source.insert("media_type".into(), json!(mime));
    }
    Some(
        AdapterEvent::new(BerryEventPayload::ArtifactImage {
            image_id,
            file_name: None,
            mime_type,
            source: Some(Value::Object(source)),
            path: None,
            status: Some("inline".to_string()),
        })
        .with_native_type("session/update:agent_message_chunk"),
    )
}

pub(super) fn handle_tool_call(update: &Value, ctx: &ReaderCtx) {
    let call_id = match update.get("toolCallId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let title = update
        .get("title")
        .and_then(|v| v.as_str())
        .map(String::from);
    let kind = map_kind(update.get("kind").and_then(|v| v.as_str()));
    let status = map_status(update.get("status").and_then(|v| v.as_str()));
    let raw_input = update.get("rawInput").filter(|v| !v.is_null()).cloned();
    let mut raw_output = update.get("rawOutput").filter(|v| !v.is_null()).cloned();
    if let Some(output) = raw_output.as_mut() {
        normalize_acp_content(output);
    }
    let semantic = acp_canonical_tool(
        &acp_semantic_tool_name(update, title.as_deref()),
        title.as_deref(),
    );
    let kind = if kind == ToolKind::Other && !semantic.is_empty() {
        map_tool_name_kind(&semantic)
    } else {
        kind
    };
    let locations = parse_acp_locations(update.get("locations"));

    let mut state = lock_or_recover(&ctx.state);
    // A tool call is an item boundary: settle open text/thinking streams first.
    state.flush_streams(&ctx.events);
    let existed = state.tools.contains_key(&call_id);
    let record = ToolCallRecord {
        call_id: call_id.clone(),
        native_call_id: Some(call_id.clone()),
        name: if semantic.is_empty() {
            title.clone()
        } else {
            Some(semantic.clone())
        },
        native_name: if semantic.is_empty() {
            title.clone()
        } else {
            Some(semantic.clone())
        },
        title,
        kind,
        status,
        input: raw_input.clone(),
        output: raw_output,
        locations,
        ..Default::default()
    };
    state.tools.insert(call_id.clone(), record.clone());
    if !semantic.is_empty() {
        state
            .tool_semantic_names
            .insert(call_id.clone(), semantic.clone());
    }
    let payload = match (existed, record.status) {
        (true, ToolStatus::Completed) => BerryEventPayload::ToolCompleted {
            tool: record.clone(),
        },
        (true, ToolStatus::Failed) => BerryEventPayload::ToolFailed {
            tool: record.clone(),
        },
        (true, ToolStatus::Cancelled) => BerryEventPayload::ToolCancelled {
            tool: record.clone(),
        },
        (true, _) => BerryEventPayload::ToolUpdated {
            tool: record.clone(),
        },
        (false, ToolStatus::Completed) => BerryEventPayload::ToolCompleted {
            tool: record.clone(),
        },
        (false, ToolStatus::Failed) => BerryEventPayload::ToolFailed {
            tool: record.clone(),
        },
        (false, ToolStatus::Cancelled) => BerryEventPayload::ToolCancelled {
            tool: record.clone(),
        },
        (false, _) => BerryEventPayload::ToolStarted {
            tool: record.clone(),
        },
    };
    let _ = ctx
        .events
        .send(AdapterEvent::new(payload).with_item(call_id.clone()));
    let now = crate::turn::now_ms();
    if !semantic.is_empty() {
        if !existed {
            let events = acp_tool_start_events(
                &mut state,
                &call_id,
                &semantic,
                raw_input.as_ref(),
                &record,
                ctx.agent_name,
                now,
            );
            for event in events {
                let _ = ctx.events.send(event);
            }
        }
        if matches!(
            record.status,
            ToolStatus::Completed | ToolStatus::Failed | ToolStatus::Cancelled
        ) {
            let output = record.output.clone().unwrap_or(Value::Null);
            let events = acp_tool_terminal_events(
                &mut state,
                &call_id,
                &semantic,
                &output,
                record.status,
                ctx.agent_name,
                now,
            );
            for event in events {
                let _ = ctx.events.send(event);
            }
        }
    }
}

pub(super) fn handle_tool_call_update(update: &Value, ctx: &ReaderCtx) {
    let call_id = match update.get("toolCallId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let mut state = lock_or_recover(&ctx.state);
    let existed = state.tools.contains_key(&call_id);
    let mut record = state.tools.get(&call_id).cloned().unwrap_or_default();
    record.call_id = call_id.clone();
    if record.native_call_id.is_none() {
        record.native_call_id = Some(call_id.clone());
    }
    if let Some(title) = update.get("title").and_then(|v| v.as_str()) {
        record.title = Some(title.to_string());
        record.name = Some(title.to_string());
    }
    if let Some(kind) = update.get("kind").and_then(|v| v.as_str()) {
        record.kind = map_kind(Some(kind));
    }
    if let Some(locations) = parse_acp_locations(update.get("locations")) {
        record.locations = Some(locations);
    }
    if let Some(status) = update.get("status").and_then(|v| v.as_str()) {
        record.status = map_status(Some(status));
    }
    if let Some(input) = update.get("rawInput").filter(|v| !v.is_null()) {
        record.input = Some(input.clone());
    }
    // Inline images (DSH `read_image` tool results) are normalized to the
    // standard content-block shape: the hub keeps them as session files and
    // the old Web shows them by file id (tool_images::keep_for_event).
    let mut tool_content: Option<Value> = None;
    if let Some(mut content) = update.get("content").filter(|v| !v.is_null()).cloned() {
        normalize_acp_content(&mut content);
        let keep = match &content {
            Value::Array(blocks) => !blocks.is_empty(),
            Value::Null => false,
            _ => true,
        };
        if keep {
            tool_content = Some(content);
        }
    }
    let metadata_only_raw = update
        .get("rawOutput")
        .and_then(Value::as_object)
        .is_some_and(|obj| obj.len() == 1 && obj.contains_key("metadata"));
    if let Some(mut output) = update.get("rawOutput").filter(|v| !v.is_null()).cloned() {
        let _ = normalize_acp_content(&mut output);
        if metadata_only_raw && tool_content.is_some() {
            if let Some(content) = tool_content.clone() {
                let mut obj = match content {
                    Value::Object(map) => map,
                    other => {
                        let mut map = serde_json::Map::new();
                        map.insert("output".into(), other);
                        map
                    }
                };
                if let Some(metadata) = output.get("metadata") {
                    obj.insert("metadata".into(), metadata.clone());
                }
                record.output = Some(Value::Object(obj));
            }
        } else {
            record.output = Some(output);
        }
    } else if let Some(content) = tool_content
        && record.output.is_none()
    {
        record.output = Some(content);
    }
    let candidate = acp_canonical_tool(
        &acp_semantic_tool_name(update, record.title.as_deref()),
        record.title.as_deref(),
    );
    let candidate_is_special = crate::goal::is_goal_tool_name(&candidate)
        || crate::workflow::is_workflow_tool_name(&candidate)
        || crate::subagent::is_subagent_tool_name(&candidate);
    let semantic = if candidate_is_special || !state.tool_semantic_names.contains_key(&call_id) {
        candidate
    } else {
        state
            .tool_semantic_names
            .get(&call_id)
            .cloned()
            .unwrap_or_default()
    };
    if !semantic.is_empty()
        && (candidate_is_special || !state.tool_semantic_names.contains_key(&call_id))
    {
        state
            .tool_semantic_names
            .insert(call_id.clone(), semantic.clone());
    }
    state.tools.insert(call_id.clone(), record.clone());
    let payload = match record.status {
        ToolStatus::Completed => BerryEventPayload::ToolCompleted {
            tool: record.clone(),
        },
        ToolStatus::Failed => BerryEventPayload::ToolFailed {
            tool: record.clone(),
        },
        ToolStatus::Cancelled => BerryEventPayload::ToolCancelled {
            tool: record.clone(),
        },
        _ if existed => BerryEventPayload::ToolUpdated {
            tool: record.clone(),
        },
        _ => BerryEventPayload::ToolStarted {
            tool: record.clone(),
        },
    };
    let _ = ctx
        .events
        .send(AdapterEvent::new(payload).with_item(call_id.clone()));
    let now = crate::turn::now_ms();
    if !semantic.is_empty() {
        if !existed {
            let events = acp_tool_start_events(
                &mut state,
                &call_id,
                &semantic,
                record.input.as_ref(),
                &record,
                ctx.agent_name,
                now,
            );
            for event in events {
                let _ = ctx.events.send(event);
            }
        }
        if !matches!(
            record.status,
            ToolStatus::Completed | ToolStatus::Failed | ToolStatus::Cancelled
        ) && crate::workflow::is_workflow_tool_name(&semantic)
        {
            let turn_id = state.turn_id.clone();
            let session_id = state.session_id.clone();
            let progress_events = state.workflow.on_tool_progress(&call_id, &semantic, now);
            let agent_events = state.subagents.project_workflow_events(
                &progress_events,
                ctx.agent_name,
                &turn_id,
                &session_id,
            );
            for event in progress_events.into_iter().chain(agent_events) {
                let _ = ctx.events.send(event);
            }
        }
        if matches!(
            record.status,
            ToolStatus::Completed | ToolStatus::Failed | ToolStatus::Cancelled
        ) {
            let output = record.output.clone().unwrap_or(Value::Null);
            let events = acp_tool_terminal_events(
                &mut state,
                &call_id,
                &semantic,
                &output,
                record.status,
                ctx.agent_name,
                now,
            );
            for event in events {
                let _ = ctx.events.send(event);
            }
        }
    }
}

pub(super) fn handle_plan(update: &Value, ctx: &ReaderCtx) {
    let entries: Vec<PlanEntry> = update
        .get("entries")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|e| {
                    let content = e
                        .get("content")
                        .or_else(|| e.get("text"))
                        .or_else(|| e.get("title"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    PlanEntry {
                        id: e.get("id").and_then(|v| v.as_str()).map(String::from),
                        content,
                        status: e.get("status").and_then(|v| v.as_str()).map(String::from),
                        priority: e.get("priority").and_then(|v| v.as_str()).map(String::from),
                        active_form: e
                            .get("activeForm")
                            .or_else(|| e.get("active_form"))
                            .and_then(|v| v.as_str())
                            .map(String::from),
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    let markdown = update
        .get("markdown")
        .or_else(|| update.get("plan"))
        .or_else(|| update.get("content"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let status = update
        .get("status")
        .and_then(|v| v.as_str())
        .map(String::from);
    let mut state = lock_or_recover(&ctx.state);
    let plan_id = format!("acp-plan-{}", state.session_id);
    state.flush_streams(&ctx.events);
    if entries.is_empty() && markdown.is_none() {
        let _ = ctx.events.send(
            AdapterEvent::new(BerryEventPayload::PlanRemoved {
                plan_id: plan_id.clone(),
            })
            .with_item(plan_id),
        );
        return;
    }
    let kind = if entries.is_empty() {
        "proposed_plan"
    } else {
        "todo_list"
    };
    let payload = BerryEventPayload::PlanUpdated {
        plan: PlanRecord {
            plan_id: plan_id.clone(),
            kind: Some(kind.into()),
            status,
            entries: if entries.is_empty() {
                None
            } else {
                Some(entries)
            },
            markdown,
            source: None,
            ..Default::default()
        },
    };
    let _ = ctx
        .events
        .send(AdapterEvent::new(payload).with_item(plan_id));
}

pub(super) fn handle_usage_update(update: &Value, ctx: &ReaderCtx) {
    let used = update.get("used").and_then(|v| v.as_i64());
    let size = update.get("size").and_then(|v| v.as_i64());
    let input_tokens = update
        .get("inputTokens")
        .or_else(|| update.get("input_tokens"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let output_tokens = update
        .get("outputTokens")
        .or_else(|| update.get("output_tokens"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let cache_read = update
        .get("cacheReadTokens")
        .or_else(|| update.get("cachedReadTokens"))
        .and_then(|v| v.as_i64());
    let cache_creation = update
        .get("cacheCreationTokens")
        .or_else(|| update.get("cachedWriteTokens"))
        .and_then(|v| v.as_i64());
    let cost_usd = update.get("cost").and_then(Value::as_f64);
    let provider_usage = input_tokens > 0 || output_tokens > 0 || cache_read.is_some();
    // A context reading and a provider usage notice travel different channels
    // with no order between them (MF-06): a missing context figure never
    // erases the one already known, and the emitted record carries the
    // combined view so neither reading wipes the other's fields.
    let (context_tokens, context_window) = {
        let mut state = lock_or_recover(&ctx.state);
        if let Some(used) = used {
            state.context_tokens = Some(used);
        }
        if let Some(size) = size {
            state.context_window = Some(size);
        }
        (state.context_tokens, state.context_window)
    };
    let usage = UsageRecord {
        input_tokens,
        output_tokens,
        total_tokens: (input_tokens > 0 || output_tokens > 0)
            .then_some(input_tokens + output_tokens),
        thought_tokens: None,
        cache_read_tokens: cache_read,
        cache_creation_tokens: cache_creation,
        context_tokens,
        context_window,
        model: update
            .get("model")
            .and_then(Value::as_str)
            .map(String::from),
        cost_usd,
        basis: Some(if provider_usage {
            "last_call".to_string()
        } else {
            "context".to_string()
        }),
        estimated: Some(!provider_usage),
        ..Default::default()
    };
    let _ = ctx
        .events
        .send(AdapterEvent::new(BerryEventPayload::UsageUpdated { usage }));
}

pub(super) fn flush_acp_turn(state: &mut AcpTurnState) -> Vec<AdapterEvent> {
    let now = crate::turn::now_ms();
    let mut out = Vec::new();
    let open_tools: Vec<ToolCallRecord> = state
        .tools
        .values()
        .filter(|tool| {
            matches!(
                tool.status,
                ToolStatus::Pending | ToolStatus::InProgress | ToolStatus::AwaitingApproval
            )
        })
        .cloned()
        .collect();
    let semantic_names = state.tool_semantic_names.clone();
    out.extend(
        state
            .background
            .handoff_open_tools(&open_tools, &semantic_names, now),
    );
    out.extend(state.workflow.flush(now));
    out.extend(state.subagents.flush());
    out.extend(state.diag.resolve());
    if let Some(error_id) = state.dsh_retry_error_id.take() {
        out.push(AdapterEvent::new(BerryEventPayload::ErrorResolved {
            error_id: Some(error_id),
        }));
    }
    out
}

pub(super) fn spawn_reader(stdout: ChildStdout, ctx: ReaderCtx) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) => break,
                Ok(_) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    match serde_json::from_str::<Value>(trimmed) {
                        Ok(frame) => handle_frame(frame, &ctx).await,
                        Err(err) => {
                            tracing::warn!(error = %err, "acp: ignoring non-JSON stdout line");
                        }
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "acp: stdout read error");
                    break;
                }
            }
        }
        // EOF: fail every in-flight request so the turn does not hang.
        let mut pending = lock_or_recover(&ctx.pending);
        for (_, tx) in pending.drain() {
            let _ = tx.send(Err("agent process exited".into()));
        }
    })
}

pub(super) fn spawn_writer(mut stdin: ChildStdin, mut rx: mpsc::UnboundedReceiver<String>) {
    tokio::spawn(async move {
        while let Some(line) = rx.recv().await {
            if stdin.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            if stdin.write_all(b"\n").await.is_err() {
                break;
            }
            if stdin.flush().await.is_err() {
                break;
            }
        }
    });
}

/// Let a warm process go: cancel its waiters, ask the agent to release its
/// durable session, then drop it (which kills the child and removes its
/// files/record). Async so a session/close can land before the kill.
pub(super) fn retire_warm(warm: WarmProcess) {
    warm.permission_cancel.cancel();
    warm.question_cancel.cancel();
    if let Ok(mut target) = warm.target.lock() {
        target.clear();
    }
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => {
            handle.spawn(async move {
                if warm.close_supported {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(2),
                        warm.conn.request(
                            "session/close",
                            json!({"sessionId": warm.native_session_id}),
                        ),
                    )
                    .await;
                }
                drop(warm);
            });
        }
        Err(_) => drop(warm),
    }
}

/// How long a dsh process kept warm between turns stays alive unused.
pub(super) const WARM_IDLE: Duration = Duration::from_secs(1800);
/// The most warm dsh processes one runner connection keeps.
pub(super) const WARM_MAX: usize = 4;
