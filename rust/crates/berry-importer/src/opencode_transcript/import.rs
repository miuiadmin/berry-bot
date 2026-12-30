use super::*;

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

pub(super) struct OpencodeBuilder {
    session_id: String,
    session_model: Option<String>,
    messages: Vec<OpencodeProjectedMessage>,
    events: Vec<BerryEvent>,
    seen_message_ids: HashSet<String>,
    seen_local_ids: HashSet<String>,
    seen_event_ids: HashSet<String>,
    stats: OpencodeSessionStats,
}

impl OpencodeBuilder {
    fn new(session_id: &str, session_model: Option<&str>) -> Self {
        Self {
            session_id: session_id.to_string(),
            session_model: session_model.map(str::to_string),
            messages: Vec::new(),
            events: Vec::new(),
            seen_message_ids: HashSet::new(),
            seen_local_ids: HashSet::new(),
            seen_event_ids: HashSet::new(),
            stats: OpencodeSessionStats::default(),
        }
    }

    fn project_message(&mut self, role: &str, text: &str, created_at: i64, item_key: &str) -> bool {
        let id = make_message_id(&self.session_id, item_key);
        if !self.seen_message_ids.insert(id.clone()) {
            return false;
        }
        let lid = format!("opencode:{}:{}", self.session_id, item_key);
        let local_id =
            if lid.chars().count() <= MAX_LOCAL_ID && self.seen_local_ids.insert(lid.clone()) {
                Some(lid)
            } else {
                None
            };
        let seq = self.messages.len() as i64 + 1;
        self.messages.push(OpencodeProjectedMessage {
            id,
            role: role.to_string(),
            seq,
            local_id,
            content: json!({"type": "text", "text": text}),
            created_at,
        });
        true
    }

    fn push_event(
        &mut self,
        native_item_id: &str,
        timestamp: i64,
        channel: Channel,
        payload: BerryEventPayload,
        correlation_id: Option<String>,
    ) {
        let event_type = payload.type_name();
        let event_id = derive_event_id(&EventIdInput {
            session_id: &self.session_id,
            agent: None,
            native_session_id: None,
            native_turn_id: None,
            native_item_id: Some(native_item_id),
            event_type,
            revision: None,
        });
        if !self.seen_event_ids.insert(event_id.clone()) {
            self.stats.duplicate_events += 1;
            return;
        }
        self.events.push(BerryEvent {
            schema_version: BERRY_EVENT_SCHEMA_VERSION,
            event_id,
            session_id: self.session_id.clone(),
            turn_id: None,
            epoch: None,
            seq: None,
            timestamp,
            source_seq: None,
            ingested_at: None,
            source: EventSource {
                kind: SourceKind::Agent,
                agent: Some(OPENCODE_AGENT.to_string()),
                backend: Some(OPENCODE_BACKEND.to_string()),
                native_item_id: Some(native_item_id.to_string()),
                ..Default::default()
            },
            parent_event_id: None,
            correlation_id,
            channel,
            origin: Some(Origin::Replay),
            payload,
        });
    }

    // -- v1 messages + parts ------------------------------------------------

    fn process_v1(
        &mut self,
        messages: &[RawMessage],
        parts: &HashMap<String, Vec<RawPart>>,
        session_updated_at: i64,
    ) {
        // Compaction markers: a user message carrying a `compaction` part
        // marks a compaction; `auto` picks the legacy trigger wording.
        let mut compaction_markers: HashSet<String> = HashSet::new();
        for message in messages {
            if message.role.as_deref() != Some("user") {
                continue;
            }
            let marker = parts
                .get(&message.parts_key)
                .map(|list| {
                    list.iter()
                        .any(|part| part_type(part) == Some("compaction"))
                })
                .unwrap_or(false);
            if marker {
                compaction_markers.insert(message.id.clone());
            }
        }
        let mut summary_siblings: HashMap<String, u64> = HashMap::new();
        for message in messages {
            if message.role.as_deref() == Some("assistant")
                && message.summary
                && let Some(parent) = message.parent_id.as_deref()
                && compaction_markers.contains(parent)
            {
                *summary_siblings.entry(parent.to_string()).or_default() += 1;
            }
        }

        let mut current_ts = session_updated_at;
        for message in messages {
            if let Some(ts) = message.time_created {
                current_ts = ts;
            }
            let message_ts = current_ts;
            let role = message.role.clone().unwrap_or_default();

            // v1 compaction outcome: the assistant summary message of a
            // compacted user message.
            if role == "assistant"
                && message.summary
                && let Some(parent) = message.parent_id.as_deref()
                && compaction_markers.contains(parent)
            {
                if message
                    .error
                    .as_ref()
                    .is_some_and(|value| truthy(Some(value)))
                {
                    let error = error_text(message.error.as_ref())
                        .unwrap_or_else(|| "compaction failed".to_string());
                    self.stats.compactions_failed += 1;
                    self.push_event(
                        parent,
                        message_ts,
                        Channel::State,
                        BerryEventPayload::CompactionFailed {
                            compaction_id: Some(parent.to_string()),
                            error,
                            trigger: None,
                            error_kind: None,
                            error_id: None,
                            tokens_before: None,
                            model: None,
                            provider: None,
                            retryable: None,
                            source_command_id: None,
                        },
                        None,
                    );
                } else if summary_siblings.get(parent).copied().unwrap_or(0) == 1 {
                    let summary = compaction_summary_text(parts.get(&message.parts_key));
                    if !summary.trim().is_empty() {
                        self.stats.compactions_summary += 1;
                        self.push_event(
                            parent,
                            message_ts,
                            Channel::State,
                            BerryEventPayload::CompactionSummary {
                                compaction_id: Some(parent.to_string()),
                                summary,
                                model: None,
                                provider: None,
                                usage: None,
                                max_tokens: None,
                                shadowed_range: None,
                                shadowed_seqs: None,
                                source_command_id: None,
                            },
                            None,
                        );
                    }
                }
            }

            let Some(message_parts) = parts.get(&message.parts_key) else {
                continue;
            };
            for part in message_parts {
                self.process_v1_part(&role, message, part, message_ts);
            }
        }
    }

    fn process_v1_part(
        &mut self,
        role: &str,
        message: &RawMessage,
        part: &RawPart,
        message_ts: i64,
    ) {
        let row_ts = part.time_created.unwrap_or(message_ts);
        match part_type(part) {
            Some("text") => {
                let Some(text) = part.data.get("text").and_then(Value::as_str) else {
                    self.stats.ignored_parts += 1;
                    return;
                };
                if text.trim().is_empty() || truthy(part.data.get("ignored")) {
                    self.stats.ignored_parts += 1;
                    return;
                }
                let synthetic = truthy(part.data.get("synthetic"));
                let end = object_time_ms(&part.data, "end");
                let start = object_time_ms(&part.data, "start");
                // Legacy streaming gate: assistant text parts are mutable while
                // the response streams; only finished (time.end) or synthetic
                // parts are stable enough to import. User text has no gate.
                if role != "user" && !synthetic && end.is_none() {
                    self.stats.skipped_unfinished_text += 1;
                    return;
                }
                let item_key = format!("{}:{}", message.id, part.id);
                if role == "user" {
                    if self.project_message("user", text, message_ts, &item_key) {
                        self.stats.user_messages += 1;
                    }
                } else {
                    if self.project_message("assistant", text, message_ts, &item_key) {
                        self.stats.assistant_messages += 1;
                    }
                    let ts = end.or(start).unwrap_or(row_ts);
                    self.push_event(
                        &part.id,
                        ts,
                        Channel::Transcript,
                        BerryEventPayload::MessageSettled {
                            stream: StreamRef::text(format!("legacy-opencode-{}", part.id)),
                            item_id: Some(part.id.clone()),
                            final_text: text.to_string(),
                            supersedes_stream_id: None,
                        },
                        None,
                    );
                }
            }
            Some("reasoning") => {
                let Some(text) = part.data.get("text").and_then(Value::as_str) else {
                    self.stats.ignored_parts += 1;
                    return;
                };
                if text.trim().is_empty() || truthy(part.data.get("ignored")) {
                    self.stats.ignored_parts += 1;
                    return;
                }
                let end = object_time_ms(&part.data, "end");
                let start = object_time_ms(&part.data, "start");
                let ts = end.or(start).unwrap_or(row_ts);
                self.stats.thinking_events += 1;
                self.push_event(
                    &part.id,
                    ts,
                    Channel::Transcript,
                    BerryEventPayload::ThinkingSettled {
                        stream: StreamRef::reasoning(format!(
                            "legacy-opencode-{}-thinking",
                            part.id
                        )),
                        item_id: Some(part.id.clone()),
                        final_text: text.to_string(),
                        supersedes_stream_id: None,
                    },
                    None,
                );
            }
            Some("tool") => self.process_tool_part(part, row_ts),
            Some("step-finish") => self.process_step_finish(part, &message.data, row_ts),
            Some("compaction") => {
                // Consumed through the summary message above.
                self.stats.ignored_parts += 1;
            }
            Some("step-start") => self.stats.ignored_parts += 1,
            _ => self.stats.ignored_parts += 1,
        }
    }

    fn process_tool_part(&mut self, part: &RawPart, row_ts: i64) {
        let data = &part.data;
        let state = data.get("state").and_then(Value::as_object);
        let Some(name) = get_str(data, &["tool", "name"]) else {
            self.stats.tool_parts_missing_name += 1;
            return;
        };
        let call_id = get_str(data, &["callID", "callId", "tool_call_id", "toolCallId"])
            .or_else(|| get_str(data, &["id"]))
            .unwrap_or_else(|| part.id.clone());
        let kind = map_tool_name(&name);
        let status_text = state
            .and_then(|s| s.get("status"))
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let state_time = state.and_then(|s| s.get("time")).and_then(Value::as_object);
        let start_ts = state_time
            .and_then(|t| get_f64(t, "start"))
            .map(normalize_timestamp)
            .unwrap_or(row_ts);
        let end_ts = state_time
            .and_then(|t| get_f64(t, "end"))
            .map(normalize_timestamp)
            .unwrap_or(start_ts);
        let title = state
            .and_then(|s| get_str(s, &["title"]))
            .or_else(|| get_str(data, &["title"]));
        let raw_input = state
            .and_then(|s| s.get("input").or_else(|| s.get("raw")))
            .or_else(|| data.get("input"))
            .or_else(|| data.get("args"))
            .or_else(|| data.get("arguments"))
            .or_else(|| data.get("raw"));
        let input = usable_tool_input(parse_maybe_json(raw_input));

        let make_started = |status: ToolStatus| ToolCallRecord {
            call_id: call_id.clone(),
            native_call_id: Some(call_id.clone()),
            name: Some(name.clone()),
            native_name: Some(name.clone()),
            title: title.clone(),
            kind,
            status,
            input: input.clone(),
            output: None,
            error: None,
            ..Default::default()
        };

        match status_text.as_str() {
            "pending" | "running" => {
                let status = if status_text == "pending" {
                    ToolStatus::Pending
                } else {
                    ToolStatus::InProgress
                };
                self.stats.tool_starts += 1;
                self.stats.incomplete_tools += 1;
                let record = make_started(status);
                self.push_event(
                    &call_id,
                    start_ts,
                    Channel::Transcript,
                    BerryEventPayload::ToolStarted { tool: record },
                    Some(call_id.clone()),
                );
            }
            "completed" => {
                self.stats.tool_starts += 1;
                let started = make_started(ToolStatus::InProgress);
                self.push_event(
                    &call_id,
                    start_ts,
                    Channel::Transcript,
                    BerryEventPayload::ToolStarted { tool: started },
                    Some(call_id.clone()),
                );
                let output = state
                    .and_then(|s| s.get("output"))
                    .filter(|v| !v.is_null())
                    .cloned()
                    .or_else(|| title.clone().map(Value::String));
                let record = ToolCallRecord {
                    call_id: call_id.clone(),
                    native_call_id: Some(call_id.clone()),
                    name: Some(name.clone()),
                    native_name: Some(name.clone()),
                    title: None,
                    kind,
                    status: ToolStatus::Completed,
                    input: None,
                    output,
                    error: None,
                    ..Default::default()
                };
                self.stats.tool_results += 1;
                self.push_event(
                    &call_id,
                    end_ts,
                    Channel::Transcript,
                    BerryEventPayload::ToolCompleted { tool: record },
                    Some(call_id.clone()),
                );
            }
            "error" => {
                self.stats.tool_starts += 1;
                let started = make_started(ToolStatus::InProgress);
                self.push_event(
                    &call_id,
                    start_ts,
                    Channel::Transcript,
                    BerryEventPayload::ToolStarted { tool: started },
                    Some(call_id.clone()),
                );
                let error_value = state
                    .and_then(|s| s.get("error"))
                    .filter(|v| !v.is_null())
                    .cloned();
                let error =
                    error_text(error_value.as_ref()).unwrap_or_else(|| "tool failed".to_string());
                let record = ToolCallRecord {
                    call_id: call_id.clone(),
                    native_call_id: Some(call_id.clone()),
                    name: Some(name.clone()),
                    native_name: Some(name.clone()),
                    title: None,
                    kind,
                    status: ToolStatus::Failed,
                    input: None,
                    output: error_value,
                    error: Some(error),
                    ..Default::default()
                };
                self.stats.tool_results += 1;
                self.stats.tool_failures += 1;
                self.push_event(
                    &call_id,
                    end_ts,
                    Channel::Transcript,
                    BerryEventPayload::ToolFailed { tool: record },
                    Some(call_id.clone()),
                );
            }
            _ => {
                self.stats.ignored_tool_parts += 1;
            }
        }
    }

    fn process_step_finish(
        &mut self,
        part: &RawPart,
        message_data: &Map<String, Value>,
        row_ts: i64,
    ) {
        let Some(tokens) = part.data.get("tokens").and_then(Value::as_object) else {
            return;
        };
        let Some(usage) = build_usage_record(tokens, message_data, self.session_model.as_deref())
        else {
            self.stats.usage_skipped_zero += 1;
            return;
        };
        let ts = object_time_ms(&part.data, "end").unwrap_or(row_ts);
        self.stats.usage_events += 1;
        self.push_event(
            &part.id,
            ts,
            Channel::State,
            BerryEventPayload::UsageUpdated { usage },
            None,
        );
    }

    // -- v2 session_message rows -------------------------------------------

    fn process_v2(&mut self, rows: &[V2MessageRow], session_updated_at: i64) {
        let mut current_ts = session_updated_at;
        for row in rows {
            if let Some(ts) = row.time_created {
                current_ts = ts;
            }
            let ts = current_ts;
            let Some(data) = row.data.as_ref() else {
                continue;
            };
            match row.row_type.as_str() {
                "user" | "synthetic" => {
                    let Some(text) = data.get("text").and_then(Value::as_str) else {
                        self.stats.ignored_message_rows += 1;
                        continue;
                    };
                    if text.trim().is_empty() {
                        self.stats.ignored_message_rows += 1;
                        continue;
                    }
                    let key = format!("{}:0", row.id);
                    let item_key = format!("{}:{}", row.id, key);
                    if self.project_message("user", text, ts, &item_key) {
                        self.stats.user_messages += 1;
                    }
                }
                "system" => {
                    // v2 system rows carry the session system prompt, not
                    // conversation (v1 never imported them either).
                    self.stats.ignored_message_rows += 1;
                }
                "assistant" => {
                    let Some(content) = data.get("content").and_then(Value::as_array) else {
                        self.stats.ignored_message_rows += 1;
                        continue;
                    };
                    for (index, item) in content.iter().enumerate() {
                        let Some(item) = item.as_object() else {
                            self.stats.ignored_message_rows += 1;
                            continue;
                        };
                        match item.get("type").and_then(Value::as_str) {
                            Some("text") => {
                                let Some(text) = item.get("text").and_then(Value::as_str) else {
                                    self.stats.ignored_parts += 1;
                                    continue;
                                };
                                if text.trim().is_empty() {
                                    self.stats.ignored_parts += 1;
                                    continue;
                                }
                                let key = format!("{}:{}", row.id, index);
                                let item_key = format!("{}:{}", row.id, key);
                                if self.project_message("assistant", text, ts, &item_key) {
                                    self.stats.assistant_messages += 1;
                                }
                                self.push_event(
                                    &key,
                                    ts,
                                    Channel::Transcript,
                                    BerryEventPayload::MessageSettled {
                                        stream: StreamRef::text(format!("legacy-opencode-{key}")),
                                        item_id: Some(key.clone()),
                                        final_text: text.to_string(),
                                        supersedes_stream_id: None,
                                    },
                                    None,
                                );
                            }
                            Some("reasoning") => {
                                let Some(text) = item.get("text").and_then(Value::as_str) else {
                                    self.stats.ignored_parts += 1;
                                    continue;
                                };
                                if text.trim().is_empty() || truthy(item.get("ignored")) {
                                    self.stats.ignored_parts += 1;
                                    continue;
                                }
                                let key = format!("{}:{}", row.id, index);
                                self.stats.thinking_events += 1;
                                self.push_event(
                                    &key,
                                    ts,
                                    Channel::Transcript,
                                    BerryEventPayload::ThinkingSettled {
                                        stream: StreamRef::reasoning(format!(
                                            "legacy-opencode-{key}-thinking"
                                        )),
                                        item_id: Some(key.clone()),
                                        final_text: text.to_string(),
                                        supersedes_stream_id: None,
                                    },
                                    None,
                                );
                            }
                            _ => {
                                // Tool items are not imported: legacy v2
                                // parity is text only.
                                self.stats.ignored_parts += 1;
                            }
                        }
                    }
                }
                "compaction" => self.process_v2_compaction(&row.id, data, ts),
                _ => {
                    self.stats.ignored_message_rows += 1;
                }
            }
        }
    }

    fn process_v2_compaction(&mut self, row_id: &str, data: &Map<String, Value>, ts: i64) {
        let status = data
            .get("status")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let reason = data
            .get("reason")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        match status.as_str() {
            "running" => {
                self.stats.compactions_started += 1;
                self.push_event(
                    row_id,
                    ts,
                    Channel::State,
                    BerryEventPayload::CompactionStarted {
                        compaction_id: Some(row_id.to_string()),
                        trigger: reason,
                        tokens_before: None,
                        context_window: None,
                        model: None,
                        provider: None,
                        source_command_id: None,
                    },
                    None,
                );
            }
            "completed" => {
                let Some(summary) = data.get("summary").and_then(Value::as_str) else {
                    self.stats.ignored_message_rows += 1;
                    return;
                };
                self.stats.compactions_summary += 1;
                self.push_event(
                    row_id,
                    ts,
                    Channel::State,
                    BerryEventPayload::CompactionSummary {
                        compaction_id: Some(row_id.to_string()),
                        summary: summary.to_string(),
                        model: None,
                        provider: None,
                        usage: None,
                        max_tokens: None,
                        shadowed_range: None,
                        shadowed_seqs: None,
                        source_command_id: None,
                    },
                    None,
                );
            }
            "failed" | "error" => {
                let error = error_text(data.get("error"))
                    .unwrap_or_else(|| "compaction failed".to_string());
                self.stats.compactions_failed += 1;
                self.push_event(
                    row_id,
                    ts,
                    Channel::State,
                    BerryEventPayload::CompactionFailed {
                        compaction_id: Some(row_id.to_string()),
                        error,
                        trigger: None,
                        error_kind: None,
                        error_id: None,
                        tokens_before: None,
                        model: None,
                        provider: None,
                        retryable: None,
                        source_command_id: None,
                    },
                    None,
                );
            }
            _ => {
                self.stats.ignored_message_rows += 1;
            }
        }
    }
}

pub(super) fn part_type(part: &RawPart) -> Option<&str> {
    part.data.get("type").and_then(Value::as_str)
}

pub(super) fn compaction_summary_text(parts: Option<&Vec<RawPart>>) -> String {
    let Some(parts) = parts else {
        return String::new();
    };
    parts
        .iter()
        .filter(|part| part_type(part) == Some("text"))
        .filter_map(|part| part.data.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Select the v2 tail of a migrated session (legacy `selectV2Tail`).
///
/// A migrated session keeps its v1 history and appends the v2 messages that
/// came after it. The cut-off is the last v1 message: by id when the
/// migration kept the ids, otherwise by position over the v1 `user` /
/// `assistant` rows (non-chat v1 rows must not inflate the count).
pub(super) fn select_v2_tail(
    v1_messages: &[RawMessage],
    v2_messages: &[V2MessageRow],
) -> Vec<usize> {
    if v2_messages.is_empty() {
        return Vec::new();
    }
    if v1_messages.is_empty() {
        return (0..v2_messages.len()).collect();
    }
    let last_v1 = v1_messages.last().expect("non-empty v1 messages");
    if let Some(counterpart_idx) = v2_messages.iter().position(|row| row.id == last_v1.id) {
        let counterpart_seq = v2_messages[counterpart_idx].seq;
        let v1_ids: HashSet<&str> = v1_messages.iter().map(|m| m.id.as_str()).collect();
        return v2_messages
            .iter()
            .enumerate()
            .filter(|(_, row)| !v1_ids.contains(row.id.as_str()) && row.seq > counterpart_seq)
            .map(|(idx, _)| idx)
            .collect();
    }
    // The ids differ: align the mirrored prefix by position instead.
    let v1_mirrorable = v1_messages
        .iter()
        .filter(|m| matches!(m.role.as_deref(), Some("user") | Some("assistant")))
        .count();
    if v1_mirrorable == 0 {
        return (0..v2_messages.len()).collect();
    }
    let mirror: Vec<usize> = v2_messages
        .iter()
        .enumerate()
        .filter(|(_, row)| row.row_type == "user" || row.row_type == "assistant")
        .map(|(idx, _)| idx)
        .collect();
    if mirror.len() < v1_mirrorable {
        // Inconsistent mirror: keep the v1 transcript instead of importing a
        // tail that may not belong here.
        return Vec::new();
    }
    let cutoff_index = mirror[v1_mirrorable - 1];
    (cutoff_index + 1..v2_messages.len()).collect()
}

/// Finalise one transcript from its session metadata, projected messages and
/// events: title fallback, timestamps and warnings.
#[allow(clippy::too_many_arguments)]
pub(super) fn finish_transcript(
    label: &str,
    source: PathBuf,
    format: OpencodeStorageFormat,
    session_id: String,
    raw_session_id: String,
    explicit_title: Option<String>,
    cwd: Option<String>,
    model: Option<String>,
    time_created: Option<i64>,
    time_updated: Option<i64>,
    mut builder: OpencodeBuilder,
) -> OpencodeTranscript {
    let mut warnings = Vec::new();
    let label = label.to_string();

    let first_user_text = builder.messages.iter().find_map(|message| {
        if message.role == "user" {
            message
                .content
                .get("text")
                .and_then(Value::as_str)
                .map(str::to_string)
        } else {
            None
        }
    });
    let title = explicit_title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .or_else(|| {
            first_user_text
                .as_deref()
                .map(|text| text.trim().chars().take(80).collect::<String>())
                .map(|title| title.trim().to_string())
                .filter(|title| !title.is_empty())
        });

    let mut created_at = time_created.unwrap_or(0);
    let mut updated_at = time_updated.unwrap_or(0);
    for message in &builder.messages {
        let ts = message.created_at;
        if ts > 0 {
            if created_at == 0 || ts < created_at {
                created_at = ts;
            }
            if ts > updated_at {
                updated_at = ts;
            }
        }
    }
    for event in &builder.events {
        let ts = event.timestamp;
        if ts > 0 {
            if created_at == 0 || ts < created_at {
                created_at = ts;
            }
            if ts > updated_at {
                updated_at = ts;
            }
        }
    }
    if updated_at == 0 {
        updated_at = created_at;
    }
    if created_at == 0 {
        created_at = updated_at;
    }

    let stats = std::mem::take(&mut builder.stats);
    if stats.bad_message_rows > 0 {
        warnings.push(format!(
            "{label}: {} message row(s) had malformed JSON or a missing role and were skipped",
            stats.bad_message_rows
        ));
    }
    if stats.bad_part_rows > 0 {
        warnings.push(format!(
            "{label}: {} part row(s) had malformed JSON and were skipped",
            stats.bad_part_rows
        ));
    }
    if stats.skipped_unfinished_text > 0 {
        warnings.push(format!(
            "{label}: skipped {} unfinished assistant text part(s) without time.end",
            stats.skipped_unfinished_text
        ));
    }
    if stats.incomplete_tools > 0 {
        warnings.push(format!(
            "{label}: {} tool part(s) were still pending/running; emitted tool.started only",
            stats.incomplete_tools
        ));
    }
    if stats.tool_parts_missing_name > 0 {
        warnings.push(format!(
            "{label}: {} tool part(s) lacked a tool name and were skipped",
            stats.tool_parts_missing_name
        ));
    }
    if stats.ignored_tool_parts > 0 {
        warnings.push(format!(
            "{label}: ignored {} tool part(s) with an unknown state.status",
            stats.ignored_tool_parts
        ));
    }
    if stats.usage_skipped_zero > 0 {
        warnings.push(format!(
            "{label}: skipped {} step-finish part(s) with zero or unparseable token usage",
            stats.usage_skipped_zero
        ));
    }
    if stats.duplicate_events > 0 {
        warnings.push(format!(
            "{label}: suppressed {} duplicate event id(s) while building the session",
            stats.duplicate_events
        ));
    }
    if created_at == 0 && (!builder.messages.is_empty() || !builder.events.is_empty()) {
        warnings.push(format!(
            "{label}: no parseable timestamps; session timestamps default to 0"
        ));
    }

    OpencodeTranscript {
        source,
        format,
        session_id,
        raw_session_id,
        cwd,
        model,
        title,
        messages: builder.messages,
        events: builder.events,
        created_at,
        updated_at,
        warnings,
        stats,
    }
}

// ---------------------------------------------------------------------------
// Database parsing
// ---------------------------------------------------------------------------

pub(super) fn build_db_transcript(
    db_path: &Path,
    conn: &Connection,
    row: &DbSessionRecord,
    availability: SchemaAvailability,
) -> OpencodeTranscript {
    let raw_session_id = row.id.trim().to_string();
    let label = format!("{} (session {raw_session_id})", db_path.display());
    let (session_id, id_warning) = fit_session_id(&raw_session_id, &label);
    let mut warnings_prefix: Vec<String> = Vec::new();
    if let Some(warning) = id_warning {
        warnings_prefix.push(warning);
    }
    let explicit_title = row.title.clone();
    let mut stats_for_keys = OpencodeSessionStats::default();
    let mut builder = OpencodeBuilder::new(&session_id, row.model.as_deref());
    let mut all_messages: Vec<RawMessage> = Vec::new();
    let mut parts_by_message: HashMap<String, Vec<RawPart>> = HashMap::new();
    let mut v2_rows: Vec<V2MessageRow> = Vec::new();

    if availability.v1 {
        all_messages = read_v1_messages(conn, &raw_session_id, &mut stats_for_keys);
        for message in &all_messages {
            let parts = read_v1_parts(conn, &message.parts_key, &mut stats_for_keys);
            parts_by_message.insert(message.parts_key.clone(), parts);
        }
    }
    if availability.v2 {
        v2_rows = read_v2_messages(conn, &raw_session_id, &mut stats_for_keys);
    }
    let tail_indices = select_v2_tail(&all_messages, &v2_rows);
    let tail: Vec<V2MessageRow> = tail_indices
        .into_iter()
        .map(|idx| v2_rows[idx].clone())
        .collect();
    let session_updated_at = row
        .time_updated
        .map(normalize_timestamp)
        .or_else(|| row.time_created.map(normalize_timestamp))
        .unwrap_or(0);
    if !all_messages.is_empty() {
        builder.process_v1(&all_messages, &parts_by_message, session_updated_at);
    }
    if !tail.is_empty() {
        builder.process_v2(&tail, session_updated_at);
    }
    builder.stats.message_rows = stats_for_keys.message_rows;
    builder.stats.bad_message_rows = stats_for_keys.bad_message_rows;
    builder.stats.part_rows = stats_for_keys.part_rows;
    builder.stats.bad_part_rows = stats_for_keys.bad_part_rows;

    let time_created = row.time_created.map(normalize_timestamp);
    let time_updated = row.time_updated.map(normalize_timestamp);
    let mut transcript = finish_transcript(
        &label,
        db_path.to_path_buf(),
        OpencodeStorageFormat::Sqlite,
        session_id,
        raw_session_id,
        explicit_title,
        row.directory.clone(),
        row.model.clone(),
        time_created,
        time_updated,
        builder,
    );
    if !warnings_prefix.is_empty() {
        warnings_prefix.append(&mut transcript.warnings);
        transcript.warnings = warnings_prefix;
    }
    transcript
}

// ---------------------------------------------------------------------------
// File-storage parsing (legacy scanner fallback)
// ---------------------------------------------------------------------------

pub(super) fn read_json_file(path: &Path) -> Option<Map<String, Value>> {
    let bytes = std::fs::read(path).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    parse_json_object(&text)
}

pub(super) fn path_stem(path: &Path) -> Option<String> {
    path.file_stem()
        .and_then(|stem| stem.to_str())
        .map(|stem| stem.trim().to_string())
        .filter(|stem| !stem.is_empty())
}

pub(super) fn storage_root_for_session_file(path: &Path) -> Option<PathBuf> {
    // <root>/storage/session/<project>/<session>.json
    path.ancestors().nth(3).map(Path::to_path_buf)
}

pub(super) fn build_file_transcript(path: &Path) -> Result<OpencodeTranscript, String> {
    let Some(record) = read_json_file(path) else {
        return Err(format!(
            "{}: unreadable or non-object session JSON; skipped",
            path.display()
        ));
    };
    let raw_session_id = get_str(&record, &["id"])
        .or_else(|| path_stem(path))
        .ok_or_else(|| format!("{}: session file has no id; skipped", path.display()))?;
    let explicit_title = get_str(&record, &["title"]);
    let cwd = get_str(&record, &["directory"]);
    let time_created = object_time_ms(&record, "created");
    let time_updated = object_time_ms(&record, "updated");
    let label = path.display().to_string();
    let (session_id, id_warning) = fit_session_id(&raw_session_id, &label);
    let warnings_prefix: Vec<String> = id_warning.into_iter().collect();

    let storage_dir = storage_root_for_session_file(path);
    let mut message_files: Vec<PathBuf> = storage_dir
        .as_deref()
        .map(|dir| list_json_files(&dir.join("message").join(&raw_session_id)))
        .unwrap_or_default();
    message_files.sort();

    let mut stats = OpencodeSessionStats::default();
    let mut raw_messages: Vec<(RawMessage, PathBuf)> = Vec::new();
    for message_path in &message_files {
        stats.message_rows += 1;
        let Some(data) = read_json_file(message_path) else {
            stats.bad_message_rows += 1;
            continue;
        };
        let stem = path_stem(message_path).unwrap_or_default();
        let id = get_str(&data, &["id"]).unwrap_or_else(|| stem.clone());
        let time_created = object_time_ms(&data, "created");
        let message = RawMessage::from_map(id, stem, data, time_created);
        if message.role.is_none() {
            stats.bad_message_rows += 1;
            continue;
        }
        raw_messages.push((message, message_path.clone()));
    }
    // Deterministic message order: timestamp (fallback 0), then id.
    raw_messages.sort_by(|a, b| {
        let ta = a.0.time_created.unwrap_or(0);
        let tb = b.0.time_created.unwrap_or(0);
        ta.cmp(&tb).then_with(|| a.0.id.cmp(&b.0.id))
    });
    let messages: Vec<RawMessage> = raw_messages.into_iter().map(|(m, _)| m).collect();
    let mut parts_by_message: HashMap<String, Vec<RawPart>> = HashMap::new();
    if let Some(storage_dir) = storage_dir.as_deref() {
        for message in &messages {
            let mut part_files =
                list_json_files(&storage_dir.join("part").join(&message.parts_key));
            part_files.sort();
            let mut parts = Vec::new();
            for part_path in &part_files {
                stats.part_rows += 1;
                let Some(mut data) = read_json_file(part_path) else {
                    stats.bad_part_rows += 1;
                    continue;
                };
                let id = get_str(&data, &["id"])
                    .or_else(|| path_stem(part_path))
                    .unwrap_or_default();
                if id.is_empty() {
                    stats.bad_part_rows += 1;
                    continue;
                }
                data.insert("id".to_string(), Value::String(id.clone()));
                data.insert("messageID".to_string(), Value::String(message.id.clone()));
                parts.push(RawPart {
                    id,
                    data,
                    time_created: None,
                });
            }
            parts_by_message.insert(message.parts_key.clone(), parts);
        }
    }

    let mut builder = OpencodeBuilder::new(&session_id, None);
    let session_updated_at = time_updated.or(time_created).unwrap_or(0);
    if !messages.is_empty() {
        builder.process_v1(&messages, &parts_by_message, session_updated_at);
    }
    builder.stats.message_rows = stats.message_rows;
    builder.stats.bad_message_rows = stats.bad_message_rows;
    builder.stats.part_rows = stats.part_rows;
    builder.stats.bad_part_rows = stats.bad_part_rows;

    let mut transcript = finish_transcript(
        &label,
        path.to_path_buf(),
        OpencodeStorageFormat::Files,
        session_id,
        raw_session_id,
        explicit_title,
        cwd,
        None,
        time_created,
        time_updated,
        builder,
    );
    if !warnings_prefix.is_empty() {
        let mut prefix = warnings_prefix;
        prefix.append(&mut transcript.warnings);
        transcript.warnings = prefix;
    }
    Ok(transcript)
}

// ---------------------------------------------------------------------------
// Loading / dedupe
// ---------------------------------------------------------------------------

pub(super) fn dedupe_files_transcripts(
    transcripts: Vec<OpencodeTranscript>,
    warnings: &mut Vec<String>,
) -> Vec<OpencodeTranscript> {
    let mut best: HashMap<String, usize> = HashMap::new();
    let mut keep = vec![true; transcripts.len()];
    for (idx, transcript) in transcripts.iter().enumerate() {
        match best.get(&transcript.session_id).copied() {
            None => {
                best.insert(transcript.session_id.clone(), idx);
            }
            Some(prev) => {
                let cur = transcript;
                let old = &transcripts[prev];
                let cur_better = cur.updated_at > old.updated_at
                    || (cur.updated_at == old.updated_at && cur.source < old.source);
                if cur_better {
                    keep[prev] = false;
                    best.insert(transcript.session_id.clone(), idx);
                } else {
                    keep[idx] = false;
                }
            }
        }
    }
    let mut out = Vec::with_capacity(transcripts.len());
    for (idx, transcript) in transcripts.into_iter().enumerate() {
        if keep[idx] {
            out.push(transcript);
        } else {
            warnings.push(format!(
                "duplicate session id `{}`: skipped older session file {}",
                transcript.session_id,
                transcript.source.display()
            ));
        }
    }
    out
}

pub(super) fn load_transcripts(
    scan: &OpencodeScanResult,
    warnings: &mut Vec<String>,
) -> Vec<OpencodeTranscript> {
    let mut transcripts = Vec::new();
    if scan.database {
        let Some(db_path) = scan.files.first() else {
            return transcripts;
        };
        let Some(conn) = open_database_read_only(db_path) else {
            warnings.push(format!(
                "{}: could not open SQLite database read-only; no sessions imported",
                db_path.display()
            ));
            return transcripts;
        };
        let availability = schema_availability(&conn);
        if !availability.v1 && !availability.v2 {
            warnings.push(format!(
                "{}: no recognized OpenCode schema (v1 session/message/part or v2 session_v2/session_message); no sessions imported",
                db_path.display()
            ));
            return transcripts;
        }
        let rows = read_db_session_rows(&conn, availability, warnings);
        for row in rows {
            let transcript = build_db_transcript(db_path, &conn, &row, availability);
            transcripts.push(transcript);
        }
    } else {
        for file in &scan.files {
            match build_file_transcript(file) {
                Ok(transcript) => transcripts.push(transcript),
                Err(warning) => warnings.push(warning),
            }
        }
        transcripts = dedupe_files_transcripts(transcripts, warnings);
    }
    transcripts
}

/// Scan `root` and parse every OpenCode session into a session projection
/// (messages + replay events + diagnostics).
pub fn parse_opencode_transcripts(root: &Path) -> Result<OpencodeParseResult, ImportError> {
    let scan = scan_opencode_sessions(root)?;
    let mut warnings = Vec::new();
    let transcripts = load_transcripts(&scan, &mut warnings);
    Ok(OpencodeParseResult {
        transcripts,
        warnings,
    })
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

/// Synchronous facade for the CLI. Builds a private multi-thread Tokio
/// runtime. Calling it from inside an existing Tokio runtime returns
/// `ImportError::Runtime`; use [`import_opencode_transcripts_async`] there.
pub fn import_opencode_transcripts(
    root: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return Err(ImportError::Runtime(
            "import_opencode_transcripts cannot be called inside a tokio runtime; use import_opencode_transcripts_async"
                .to_string(),
        ));
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|err| ImportError::Runtime(err.to_string()))?;
    runtime.block_on(import_opencode_transcripts_async(root, mysql_url, dry_run))
}

/// Async entry point. When `dry_run` is true the sessions are only scanned
/// and parsed; MySQL is not contacted and nothing is written.
pub async fn import_opencode_transcripts_async(
    root: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    let start = Instant::now();
    let scan = scan_opencode_sessions(root)?;
    let mut warnings: Vec<String> = Vec::new();
    let transcripts = load_transcripts(&scan, &mut warnings);
    for transcript in &transcripts {
        warnings.extend(transcript.warnings.iter().cloned());
    }
    let total_messages: u64 = transcripts.iter().map(|t| t.messages.len() as u64).sum();
    let files_total = Some(scan.files.len());

    if dry_run {
        let mut report = ImportReport {
            sessions_total: transcripts.len() as u64,
            messages_total: total_messages,
            warnings,
            files_total,
            dry_run: true,
            ..Default::default()
        };
        report.duration_ms = start.elapsed().as_millis() as u64;
        return Ok(report);
    }

    let store = Store::connect_and_migrate(mysql_url).await?;
    let mut report = ImportReport {
        sessions_total: transcripts.len() as u64,
        messages_total: total_messages,
        warnings,
        files_total,
        dry_run: false,
        ..Default::default()
    };

    for transcript in &transcripts {
        let session_id = transcript.session_id.clone();
        if session_id.is_empty() || session_id.chars().count() > MAX_ID {
            report.warnings.push(format!(
                "skipped opencode session {} with invalid or oversized session id ({} chars)",
                transcript.source.display(),
                session_id.chars().count()
            ));
            continue;
        }
        let agent = fit_optional(
            Some(OPENCODE_AGENT.to_string()),
            MAX_AGENT,
            "agent",
            &session_id,
            &mut report.warnings,
        );
        let model = fit_optional(
            transcript.model.clone(),
            MAX_MODEL,
            "model",
            &session_id,
            &mut report.warnings,
        );
        let cwd = fit_optional(
            transcript.cwd.clone(),
            MAX_CWD,
            "cwd",
            &session_id,
            &mut report.warnings,
        );
        let title = fit_optional(
            transcript.title.clone(),
            MAX_TITLE,
            "title",
            &session_id,
            &mut report.warnings,
        );
        let created_at = transcript.created_at;
        let updated_at = if transcript.updated_at > 0 {
            transcript.updated_at
        } else {
            created_at
        };
        let metadata = Some(json!({
            "flavor": "opencode",
            "source": OPENCODE_BACKEND,
            "opencodeSessionId": transcript.raw_session_id,
            "format": transcript.format.as_str(),
            "file": transcript.source.display().to_string(),
        }));
        let fields = ImportedSessionFields {
            id: session_id.clone(),
            namespace: "default".to_string(),
            machine_id: None,
            tag: None,
            agent,
            model,
            cwd,
            metadata,
            title,
            created_at,
            updated_at,
        };
        let created_this_run = ensure_imported_session(&store, &fields).await?;
        if created_this_run {
            report.sessions_created += 1;
        } else {
            report.sessions_existing += 1;
        }

        for message in &transcript.messages {
            store
                .insert_message(NewMessage {
                    id: message.id.clone(),
                    session_id: session_id.clone(),
                    seq: message.seq,
                    local_id: message.local_id.clone(),
                    role: Some(message.role.clone()),
                    content: message.content.clone(),
                    created_at: message.created_at,
                })
                .await?;
            report.messages_imported += 1;
        }

        if !transcript.events.is_empty() {
            let outcomes = store
                .append_events(&session_id, transcript.events.clone())
                .await?;
            record_event_outcomes(&mut report, outcomes);
        }

        if created_this_run {
            restore_imported_session_updated_at(&store, &session_id, updated_at).await?;
        }
    }

    report.duration_ms = start.elapsed().as_millis() as u64;
    Ok(report)
}
