use super::*;

pub(super) fn dedupe_entries(entries: Vec<Entry>, stats: &mut CodexLineStats) -> Vec<Entry> {
    let mut deduped: Vec<Entry> = Vec::with_capacity(entries.len());
    let mut recent_event_user_key: Option<String> = None;
    for entry in entries {
        let user_key = entry.user_key();
        let is_event_user = matches!(
            entry,
            Entry::UserMessage {
                source: EntrySource::EventMsg,
                ..
            }
        );
        if is_event_user && let Some(key) = user_key.clone() {
            let replace = deduped.last().is_some_and(|prev| {
                matches!(
                    prev,
                    Entry::UserMessage {
                        source: EntrySource::ResponseItem,
                        ..
                    }
                ) && prev.adjacent_key().as_deref() == Some(key.as_str())
            });
            if replace {
                deduped.pop();
                stats.deduplicated_messages += 1;
            }
            deduped.push(entry);
            recent_event_user_key = Some(key);
            continue;
        }
        if matches!(
            entry,
            Entry::UserMessage {
                source: EntrySource::ResponseItem,
                ..
            }
        ) && let Some(key) = user_key
            && recent_event_user_key.as_deref() == Some(key.as_str())
        {
            stats.deduplicated_messages += 1;
            continue;
        }
        if let Some(prev) = deduped.last() {
            let prev_source = prev.entry_source();
            let cur_source = entry.entry_source();
            if prev_source.is_some()
                && cur_source.is_some()
                && prev_source != cur_source
                && prev.adjacent_key() == entry.adjacent_key()
            {
                stats.deduplicated_messages += 1;
                recent_event_user_key = None;
                continue;
            }
        }
        deduped.push(entry);
        recent_event_user_key = None;
    }
    deduped
}

#[derive(Debug, Clone)]
pub(super) struct ToolMeta {
    name: Option<String>,
    kind: ToolKind,
}

pub(super) struct Materializer<'a> {
    session_id: &'a str,
    messages: Vec<CodexProjectedMessage>,
    events: Vec<BerryEvent>,
    pending_tools: HashMap<String, ToolMeta>,
    seen_message_ids: HashSet<String>,
    seen_local_ids: HashSet<String>,
    stats: &'a mut CodexLineStats,
}

impl Materializer<'_> {
    fn project_message(&mut self, role: &str, text: &str, created_at: i64, item_key: &str) -> bool {
        let id = make_message_id(self.session_id, item_key);
        if !self.seen_message_ids.insert(id.clone()) {
            return false;
        }
        let lid = format!("codex:{item_key}");
        let local_id =
            if lid.chars().count() <= MAX_LOCAL_ID && self.seen_local_ids.insert(lid.clone()) {
                Some(lid)
            } else {
                None
            };
        let seq = self.messages.len() as i64 + 1;
        self.messages.push(CodexProjectedMessage {
            id,
            role: role.to_string(),
            seq,
            local_id,
            content: json!({"type": "text", "text": text}),
            created_at,
        });
        true
    }

    fn handle(&mut self, entry: Entry) {
        match entry {
            Entry::UserMessage {
                text,
                item_key,
                timestamp,
                ..
            } => {
                if self.project_message("user", &text, timestamp, &item_key) {
                    self.stats.user_messages += 1;
                }
            }
            Entry::AgentMessage {
                text,
                item_key,
                timestamp,
                ..
            } => {
                if self.project_message("assistant", &text, timestamp, &item_key) {
                    self.stats.assistant_messages += 1;
                }
                let payload = BerryEventPayload::MessageSettled {
                    stream: StreamRef::text(format!("legacy-codex-{item_key}")),
                    item_id: Some(item_key.clone()),
                    final_text: text,
                    supersedes_stream_id: None,
                };
                self.events.push(make_event(
                    self.session_id,
                    &item_key,
                    timestamp,
                    payload,
                    None,
                ));
            }
            Entry::Thinking {
                text,
                item_key,
                timestamp,
            } => {
                self.stats.thinking_messages += 1;
                let payload = BerryEventPayload::ThinkingSettled {
                    stream: StreamRef::reasoning(format!("legacy-codex-{item_key}-thinking")),
                    item_id: Some(item_key.clone()),
                    final_text: text,
                    supersedes_stream_id: None,
                };
                self.events.push(make_event(
                    self.session_id,
                    &item_key,
                    timestamp,
                    payload,
                    None,
                ));
            }
            Entry::ToolStart {
                call_id,
                name,
                input,
                timestamp,
            } => {
                let kind = name
                    .as_deref()
                    .map(map_tool_name)
                    .unwrap_or(ToolKind::Other);
                self.pending_tools.insert(
                    call_id.clone(),
                    ToolMeta {
                        name: name.clone(),
                        kind,
                    },
                );
                self.stats.tool_starts += 1;
                let record = ToolCallRecord {
                    call_id: call_id.clone(),
                    native_call_id: Some(call_id.clone()),
                    name: name.clone(),
                    native_name: name.clone(),
                    title: name,
                    kind,
                    status: ToolStatus::InProgress,
                    input,
                    output: None,
                    error: None,
                    ..Default::default()
                };
                let correlation = Some(call_id.clone());
                self.events.push(make_event(
                    self.session_id,
                    &call_id,
                    timestamp,
                    BerryEventPayload::ToolStarted { tool: record },
                    correlation,
                ));
            }
            Entry::ToolResult {
                call_id,
                output,
                failed,
                timestamp,
            } => {
                let meta = self.pending_tools.get(&call_id).cloned();
                if meta.is_none() {
                    self.stats.unpaired_tool_results += 1;
                }
                let name = meta.as_ref().and_then(|m| m.name.clone());
                let kind = meta.as_ref().map(|m| m.kind).unwrap_or(ToolKind::Other);
                let status = if failed {
                    ToolStatus::Failed
                } else {
                    ToolStatus::Completed
                };
                let error = if failed {
                    Some(output_preview(&output))
                } else {
                    None
                };
                let record = ToolCallRecord {
                    call_id: call_id.clone(),
                    native_call_id: Some(call_id.clone()),
                    name: name.clone(),
                    native_name: name,
                    title: None,
                    kind,
                    status,
                    input: None,
                    output: Some(output),
                    error,
                    ..Default::default()
                };
                self.stats.tool_results += 1;
                let payload = if failed {
                    BerryEventPayload::ToolFailed { tool: record }
                } else {
                    BerryEventPayload::ToolCompleted { tool: record }
                };
                let correlation = Some(call_id.clone());
                self.events.push(make_event(
                    self.session_id,
                    &call_id,
                    timestamp,
                    payload,
                    correlation,
                ));
            }
            Entry::Usage {
                usage,
                item_key,
                timestamp,
            } => {
                self.stats.usage_events += 1;
                self.events.push(make_event(
                    self.session_id,
                    &item_key,
                    timestamp,
                    BerryEventPayload::UsageUpdated { usage },
                    None,
                ));
            }
        }
    }
}

/// Find a UUID-looking token (8-4-4-4-12 hex) in a file name.
pub(super) fn infer_uuid_from_path(path: &Path) -> Option<String> {
    let text = path.to_string_lossy();
    let bytes = text.as_bytes();
    if bytes.len() < 36 {
        return None;
    }
    for start in 0..=(bytes.len() - 36) {
        let slice = &bytes[start..start + 36];
        let pattern_ok = slice.iter().enumerate().all(|(idx, byte)| {
            if matches!(idx, 8 | 13 | 18 | 23) {
                *byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        });
        if !pattern_ok {
            continue;
        }
        let prev_ok = start == 0 || !bytes[start - 1].is_ascii_hexdigit();
        let next_ok = start + 36 == bytes.len() || !bytes[start + 36].is_ascii_hexdigit();
        if prev_ok && next_ok {
            return Some(String::from_utf8_lossy(slice).into_owned());
        }
    }
    None
}

pub(super) fn summarize_counts(map: &BTreeMap<String, u64>) -> String {
    let mut items: Vec<(&String, &u64)> = map.iter().collect();
    items.sort_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.cmp(b.0)));
    items
        .iter()
        .take(5)
        .map(|(key, count)| format!("{key}={count}"))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Parse one Codex rollout transcript file's content into a session
/// projection. `path` is used for the session-id fallback (filename UUID /
/// file stem) and diagnostics labels; the content may be the raw JSONL text
/// with arbitrary bad lines.
pub fn parse_codex_transcript(path: &Path, content: &str) -> CodexTranscript {
    let label = path.display().to_string();
    let mut stats = CodexLineStats::default();
    let mut first_bad_line: Option<u64> = None;
    let mut rows: Vec<(u64, Value, i64)> = Vec::new();
    let mut session_meta_id: Option<String> = None;
    let mut meta_cwd: Option<String> = None;
    let mut originator: Option<String> = None;
    let mut cli_version: Option<String> = None;
    let mut is_subagent = false;
    let mut response_call_ids: HashSet<String> = HashSet::new();
    let mut min_ts = 0i64;
    let mut max_ts = 0i64;
    let mut last_valid_ts = 0i64;

    for (index, raw_line) in content.lines().enumerate() {
        let line_no = index as u64 + 1;
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        stats.lines_total += 1;
        let parsed: Value = match serde_json::from_str::<Value>(trimmed) {
            Ok(value) if value.is_object() => value,
            _ => {
                stats.bad_lines += 1;
                if first_bad_line.is_none() {
                    first_bad_line = Some(line_no);
                }
                continue;
            }
        };
        stats.lines_parsed += 1;
        let valid_ts = parsed.get("timestamp").and_then(parse_timestamp_value);
        let timestamp = match valid_ts {
            Some(ts) => {
                if min_ts == 0 || ts < min_ts {
                    min_ts = ts;
                }
                if ts > max_ts {
                    max_ts = ts;
                }
                last_valid_ts = ts;
                ts
            }
            None => {
                stats.missing_timestamp_rows += 1;
                last_valid_ts
            }
        };
        let row_type = parsed.get("type").and_then(Value::as_str).unwrap_or("");
        if row_type == "session_meta" {
            if let Some(payload) = parsed.get("payload").and_then(Value::as_object) {
                if is_codex_subagent_source(payload.get("source")) {
                    is_subagent = true;
                }
                if session_meta_id.is_none() {
                    session_meta_id = get_str(payload, &["id"]);
                }
                if meta_cwd.is_none() {
                    meta_cwd = get_str(payload, &["cwd"]);
                }
                if originator.is_none() {
                    originator = get_str(payload, &["originator"]);
                }
                if cli_version.is_none() {
                    cli_version = get_str(payload, &["cli_version"]);
                }
            }
        } else if row_type == "response_item"
            && let Some(payload) = parsed.get("payload").and_then(Value::as_object)
        {
            let item_type = payload.get("type").and_then(Value::as_str).unwrap_or("");
            if matches!(
                item_type,
                "function_call"
                    | "function_call_output"
                    | "custom_tool_call"
                    | "custom_tool_call_output"
                    | "tool_search_call"
                    | "tool_search_output"
                    | "web_search_call"
                    | "local_shell_call"
                    | "local_shell_call_output"
            ) && let Some(call_id) = extract_call_id(payload)
            {
                response_call_ids.insert(call_id);
            }
        }
        rows.push((line_no, parsed, timestamp));
    }

    let mut warnings: Vec<String> = Vec::new();
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .map(str::trim)
        .filter(|stem| !stem.is_empty())
        .map(str::to_string);
    let raw_session_id = match session_meta_id
        .or_else(|| infer_uuid_from_path(path))
        .or(stem)
    {
        Some(id) => id,
        None => {
            let fallback = format!("codex-{}", short_hash(label.as_bytes()));
            warnings.push(format!(
                "{label}: no session id in session_meta, file name or stem; using synthetic session id `{fallback}`"
            ));
            fallback
        }
    };
    let session_id = if raw_session_id.chars().count() > MAX_ID {
        let hashed = format!("cx_{}", short_hash(raw_session_id.as_bytes()));
        warnings.push(format!(
            "{label}: session id exceeded {MAX_ID} chars and was hashed to `{hashed}`"
        ));
        hashed
    } else {
        raw_session_id.clone()
    };

    let mut state = BuildState {
        stats,
        entries: Vec::new(),
        cwd: meta_cwd,
        model: None,
        originator,
        cli_version,
        changed_title: None,
        current_model: None,
        current_context_window: None,
        response_call_ids,
        ignored_top_types: BTreeMap::new(),
        ignored_response_types: BTreeMap::new(),
        unknown_event_types: BTreeMap::new(),
    };
    for (line_no, value, timestamp) in &rows {
        process_row(&mut state, *line_no, value, *timestamp);
    }

    let entries = std::mem::take(&mut state.entries);
    let deduped = dedupe_entries(entries, &mut state.stats);
    let first_user_text = deduped.iter().find_map(|entry| match entry {
        Entry::UserMessage { text, .. } => Some(text.clone()),
        _ => None,
    });
    let mut materializer = Materializer {
        session_id: &session_id,
        messages: Vec::new(),
        events: Vec::new(),
        pending_tools: HashMap::new(),
        seen_message_ids: HashSet::new(),
        seen_local_ids: HashSet::new(),
        stats: &mut state.stats,
    };
    for entry in deduped {
        materializer.handle(entry);
    }
    let messages = materializer.messages;
    let events = materializer.events;

    if state.stats.bad_lines > 0 {
        let first = first_bad_line.unwrap_or(0);
        warnings.push(format!(
            "{label}: {} malformed or non-JSON line(s) skipped (first at line {first})",
            state.stats.bad_lines
        ));
    }
    if state.stats.missing_timestamp_rows > 0 {
        warnings.push(format!(
            "{label}: {} row(s) had a missing or unparseable timestamp; carried the previous row timestamp (0 before the first valid timestamp)",
            state.stats.missing_timestamp_rows
        ));
    }
    if state.stats.deduplicated_messages > 0 {
        warnings.push(format!(
            "{label}: collapsed {} mirrored event_msg/response_item duplicate message(s)",
            state.stats.deduplicated_messages
        ));
    }
    if state.stats.ignored_rows > 0 {
        let summary = summarize_counts(&state.ignored_top_types);
        warnings.push(format!(
            "{label}: ignored {} non-conversation line(s) (types: {summary})",
            state.stats.ignored_rows
        ));
    }
    let unsupported_response: u64 = state.ignored_response_types.values().sum();
    if unsupported_response > 0 {
        let summary = summarize_counts(&state.ignored_response_types);
        warnings.push(format!(
            "{label}: ignored {unsupported_response} unsupported response_item row(s) (types: {summary})"
        ));
    }
    let unsupported_events: u64 = state.unknown_event_types.values().sum();
    if unsupported_events > 0 {
        let summary = summarize_counts(&state.unknown_event_types);
        warnings.push(format!(
            "{label}: ignored {unsupported_events} unsupported event_msg row(s) (types: {summary})"
        ));
    }
    if state.stats.missing_call_ids > 0 {
        warnings.push(format!(
            "{label}: {} tool item(s) were missing a name or call_id and were skipped",
            state.stats.missing_call_ids
        ));
    }
    if state.stats.unpaired_tool_results > 0 {
        warnings.push(format!(
            "{label}: {} tool result(s) had no matching tool call; stored with kind=other and no name",
            state.stats.unpaired_tool_results
        ));
    }
    if state.stats.token_count_empty > 0 {
        warnings.push(format!(
            "{label}: skipped {} token_count row(s) with null/empty info",
            state.stats.token_count_empty
        ));
    }
    if state.stats.usage_skipped_zero > 0 {
        warnings.push(format!(
            "{label}: skipped {} token_count row(s) with zero/unparseable usage",
            state.stats.usage_skipped_zero
        ));
    }
    if min_ts == 0 && (!messages.is_empty() || !events.is_empty()) {
        warnings.push(format!(
            "{label}: no parseable row timestamps; session timestamps default to 0"
        ));
    }

    let title = state.changed_title.or_else(|| {
        first_user_text
            .as_deref()
            .map(|text| text.trim().chars().take(80).collect::<String>())
            .map(|title| title.trim().to_string())
            .filter(|title| !title.is_empty())
    });

    CodexTranscript {
        path: path.to_path_buf(),
        session_id,
        raw_session_id,
        is_subagent,
        cwd: state.cwd,
        model: state.model,
        originator: state.originator,
        cli_version: state.cli_version,
        title,
        messages,
        events,
        created_at: min_ts,
        updated_at: max_ts,
        warnings,
        stats: state.stats,
    }
}

// ---------------------------------------------------------------------------
// Import orchestration
// ---------------------------------------------------------------------------

pub(super) fn file_mtime_ms(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|dur| dur.as_millis() as i64)
        .unwrap_or(0)
}

pub(super) fn dedupe_codex_transcripts(
    transcripts: Vec<CodexTranscript>,
    warnings: &mut Vec<String>,
) -> Vec<CodexTranscript> {
    let mtimes: Vec<i64> = transcripts.iter().map(|t| file_mtime_ms(&t.path)).collect();
    let mut keep = vec![true; transcripts.len()];
    let mut best: HashMap<String, usize> = HashMap::new();
    for (idx, transcript) in transcripts.iter().enumerate() {
        match best.get(&transcript.session_id).copied() {
            None => {
                best.insert(transcript.session_id.clone(), idx);
            }
            Some(prev) => {
                let cur_better = mtimes[idx] > mtimes[prev]
                    || (mtimes[idx] == mtimes[prev] && transcript.path < transcripts[prev].path);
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
                "duplicate session id `{}`: skipped older transcript {}",
                transcript.session_id,
                transcript.path.display()
            ));
        }
    }
    out
}

/// Synchronous facade for the CLI. Builds a private multi-thread Tokio
/// runtime. Calling it from inside an existing Tokio runtime returns
/// `ImportError::Runtime`; use [`import_codex_transcripts_async`] there.
pub fn import_codex_transcripts(
    root: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return Err(ImportError::Runtime(
            "import_codex_transcripts cannot be called inside a tokio runtime; use import_codex_transcripts_async"
                .to_string(),
        ));
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|err| ImportError::Runtime(err.to_string()))?;
    runtime.block_on(import_codex_transcripts_async(root, mysql_url, dry_run))
}

/// Async entry point. When `dry_run` is true the transcripts are only scanned
/// and counted; MySQL is not contacted and nothing is written.
pub async fn import_codex_transcripts_async(
    root: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    let start = Instant::now();
    let scan = scan_codex_transcripts(root)?;
    let mut warnings: Vec<String> = Vec::new();
    let mut transcripts: Vec<CodexTranscript> = Vec::with_capacity(scan.files.len());
    let mut subagent_count = 0usize;
    for file in &scan.files {
        let bytes = std::fs::read(file)?;
        let content = String::from_utf8_lossy(&bytes);
        let transcript = parse_codex_transcript(file, &content);
        if transcript.is_subagent {
            subagent_count += 1;
            continue;
        }
        warnings.extend(transcript.warnings.iter().cloned());
        transcripts.push(transcript);
    }
    if subagent_count > 0 {
        warnings.push(format!(
            "skipped {subagent_count} subagent transcript file(s) (session_meta source declares a subagent)"
        ));
    }
    transcripts = dedupe_codex_transcripts(transcripts, &mut warnings);
    let total_messages: u64 = transcripts.iter().map(|t| t.messages.len() as u64).sum();

    if dry_run {
        let mut report = ImportReport {
            sessions_total: transcripts.len() as u64,
            messages_total: total_messages,
            warnings,
            files_total: Some(scan.files.len()),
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
        files_total: Some(scan.files.len()),
        dry_run: false,
        ..Default::default()
    };

    for transcript in &transcripts {
        let session_id = transcript.session_id.clone();
        if session_id.is_empty() || session_id.chars().count() > MAX_ID {
            report.warnings.push(format!(
                "skipped transcript {} with invalid or oversized session id ({} chars)",
                transcript.path.display(),
                session_id.chars().count()
            ));
            continue;
        }
        let agent = fit_optional(
            Some(CODEX_AGENT.to_string()),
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
            "flavor": "codex",
            "source": "codex-transcript",
            "originator": transcript.originator,
            "cli_version": transcript.cli_version,
            "file": transcript.path.display().to_string(),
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
