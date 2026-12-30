use super::*;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/// Parse one Pi session JSONL file's content into a session projection.
///
/// Returns `None` when the file carries no `type:"session"` header with a
/// non-empty `id`. `path` is used for the id fallback diagnostics labels and
/// the mtime timestamp fallback.
pub fn parse_pi_transcript(path: &Path, content: &str) -> Option<PiTranscript> {
    let label = path.display().to_string();
    let fallback_timestamp = file_mtime_ms(path);
    let mut stats = PiLineStats::default();
    let mut first_bad_line: Option<u64> = None;
    let mut records: Vec<Map<String, Value>> = Vec::new();

    for (index, raw_line) in content.lines().enumerate() {
        let line_no = index as u64 + 1;
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        stats.lines_total += 1;
        let parsed: Value = match serde_json::from_str::<Value>(trimmed) {
            Ok(value) if value.is_object() => value,
            Ok(_) => {
                stats.bad_lines += 1;
                if first_bad_line.is_none() {
                    first_bad_line = Some(line_no);
                }
                continue;
            }
            Err(_) => {
                stats.bad_lines += 1;
                if first_bad_line.is_none() {
                    first_bad_line = Some(line_no);
                }
                continue;
            }
        };
        stats.lines_parsed += 1;
        let Some(object) = parsed.as_object() else {
            stats.bad_lines += 1;
            if first_bad_line.is_none() {
                first_bad_line = Some(line_no);
            }
            continue;
        };
        records.push(object.clone());
    }

    let header = records
        .iter()
        .find(|record| record.get("type").and_then(Value::as_str) == Some("session"))?;
    let raw_session_id = get_trimmed(header, "id")?;
    let cwd = get_trimmed(header, "cwd");
    let header_timestamp = header.get("timestamp").and_then(parse_pi_timestamp);
    let (session_id, hashed_warning) = fit_pi_session_id(&raw_session_id);

    let mut nodes: HashMap<String, &Map<String, Value>> = HashMap::new();
    let mut ordered_ids: Vec<String> = Vec::new();
    for record in &records {
        if record.get("type").and_then(Value::as_str) == Some("session") {
            stats.session_header_rows += 1;
            continue;
        }
        stats.entries += 1;
        let Some(id) = get_trimmed(record, "id") else {
            stats.entries_without_id += 1;
            continue;
        };
        nodes.insert(id.clone(), record);
        ordered_ids.push(id);
    }

    let leaf_entry_id = ordered_ids.last().cloned();
    let mut active_path: HashSet<String> = HashSet::new();
    let mut cursor = leaf_entry_id.clone();
    while let Some(id) = cursor {
        if !active_path.insert(id.clone()) {
            break;
        }
        cursor = nodes
            .get(&id)
            .and_then(|record| get_trimmed(record, "parentId"));
    }
    let active_ordered: Vec<String> = {
        let mut seen = HashSet::new();
        ordered_ids
            .iter()
            .filter(|id| active_path.contains(*id) && seen.insert((*id).clone()))
            .cloned()
            .collect()
    };
    stats.inactive_entries_skipped =
        (ordered_ids.len().saturating_sub(active_ordered.len())) as u64;

    // Metadata pass over the active path: explicit title, model, thinking
    // level (last value wins, matching the legacy reader).
    let mut explicit_title: Option<String> = None;
    let mut model: Option<String> = None;
    let mut thinking_level: Option<String> = None;
    for id in &active_ordered {
        let Some(record) = nodes.get(id).copied() else {
            continue;
        };
        let record_type = record
            .get("type")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        match record_type {
            "session_info" => {
                if let Some(name) = get_trimmed(record, "name") {
                    explicit_title = Some(name);
                }
            }
            "model_change" => {
                if let Some(model_id) = get_trimmed(record, "modelId") {
                    model = Some(model_id);
                }
            }
            "thinking_level_change" => {
                if let Some(level) = get_trimmed(record, "thinkingLevel") {
                    thinking_level = Some(level);
                }
            }
            "message" => {
                if let Some(nested) = record.get("message").and_then(Value::as_object)
                    && nested.get("role").and_then(Value::as_str).map(str::trim)
                        == Some("assistant")
                    && let Some(nested_model) = nested
                        .get("model")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                {
                    model = Some(nested_model.to_string());
                }
            }
            _ => {}
        }
    }

    let mut builder = PiBuilder {
        session_id: session_id.clone(),
        label: label.clone(),
        stats,
        messages: Vec::new(),
        events: Vec::new(),
        seen_event_ids: HashSet::new(),
        seen_message_ids: HashSet::new(),
        seen_local_ids: HashSet::new(),
        pending_tools: HashMap::new(),
        created_at: 0,
        updated_at: 0,
        first_user_text: None,
        current_model: None,
        ignored_entry_types: BTreeMap::new(),
        fallback_timestamp,
    };
    if let Some(ts) = header_timestamp {
        builder.note_ts(ts);
    }
    for id in &active_ordered {
        if let Some(record) = nodes.get(id).copied() {
            builder.process_entry(record);
        }
    }

    let title = explicit_title
        .or_else(|| {
            builder
                .first_user_text
                .as_deref()
                .map(|text| truncate_ellipsis(text, 80))
                .map(|text| text.trim().to_string())
                .filter(|text| !text.is_empty())
        })
        .or_else(|| {
            cwd.as_deref().and_then(|cwd| {
                let base = Path::new(cwd)
                    .file_name()
                    .and_then(|name| name.to_str())
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
                    .map(str::to_string);
                base.or_else(|| Some(cwd.to_string()))
            })
        })
        .or_else(|| Some(session_id.chars().take(8).collect::<String>()));

    let warnings = builder.format_warnings(hashed_warning, first_bad_line);

    let created_at = builder.created_at;
    let updated_at = builder.updated_at;
    let (created_at, updated_at) = if created_at == 0 && updated_at == 0 {
        (fallback_timestamp, fallback_timestamp)
    } else {
        (created_at, updated_at)
    };

    Some(PiTranscript {
        path: path.to_path_buf(),
        session_id,
        raw_session_id,
        modified_at: fallback_timestamp,
        cwd,
        title,
        model,
        thinking_level,
        leaf_entry_id,
        messages: builder.messages,
        events: builder.events,
        created_at,
        updated_at,
        warnings,
        stats: builder.stats,
    })
}

pub(super) fn dedupe_pi_transcripts(
    transcripts: Vec<PiTranscript>,
    warnings: &mut Vec<String>,
) -> Vec<PiTranscript> {
    let mut winners: HashMap<String, usize> = HashMap::new();
    for (idx, transcript) in transcripts.iter().enumerate() {
        match winners.get(&transcript.session_id).copied() {
            None => {
                winners.insert(transcript.session_id.clone(), idx);
            }
            Some(prev) => {
                let cur_better = transcript.modified_at > transcripts[prev].modified_at
                    || (transcript.modified_at == transcripts[prev].modified_at
                        && transcript.path < transcripts[prev].path);
                if cur_better {
                    winners.insert(transcript.session_id.clone(), idx);
                }
            }
        }
    }
    let mut out = Vec::with_capacity(transcripts.len());
    for (idx, transcript) in transcripts.into_iter().enumerate() {
        if winners.get(&transcript.session_id).copied() == Some(idx) {
            out.push(transcript);
        } else {
            warnings.push(format!(
                "duplicate session id `{}`: skipped transcript {}",
                transcript.session_id,
                transcript.path.display()
            ));
        }
    }
    out
}

/// Scan and parse Pi sessions under `root`.
pub fn parse_pi_transcripts(root: &Path) -> Result<PiParseResult, ImportError> {
    let scan = scan_pi_sessions(root)?;
    let files_total = scan.files.len();
    let mut warnings: Vec<String> = Vec::new();
    let mut transcripts: Vec<PiTranscript> = Vec::new();
    let mut missing_header = 0usize;
    for file in &scan.files {
        let bytes = std::fs::read(file)?;
        let content = String::from_utf8_lossy(&bytes);
        match parse_pi_transcript(file, &content) {
            Some(transcript) => {
                warnings.extend(transcript.warnings.iter().cloned());
                transcripts.push(transcript);
            }
            None => missing_header += 1,
        }
    }
    if missing_header > 0 {
        warnings.push(format!(
            "skipped {missing_header} Pi transcript file(s) with no session header id"
        ));
    }
    let transcripts = dedupe_pi_transcripts(transcripts, &mut warnings);
    Ok(PiParseResult {
        transcripts,
        warnings,
        files_total,
    })
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

pub(super) fn build_session_metadata(transcript: &PiTranscript) -> Value {
    let mut metadata = serde_json::Map::new();
    metadata.insert("flavor".to_string(), json!("pi"));
    metadata.insert("source".to_string(), json!(PI_BACKEND));
    metadata.insert("piSessionId".to_string(), json!(transcript.raw_session_id));
    metadata.insert(
        "file".to_string(),
        json!(transcript.path.display().to_string()),
    );
    if let Some(level) = &transcript.thinking_level {
        metadata.insert("thinkingLevel".to_string(), json!(level));
    }
    if let Some(leaf) = &transcript.leaf_entry_id {
        metadata.insert("leafEntryId".to_string(), json!(leaf));
    }
    Value::Object(metadata)
}

/// Synchronous facade for the CLI. Builds a private multi-thread Tokio
/// runtime. Calling it from inside an existing Tokio runtime returns
/// `ImportError::Runtime`; use [`import_pi_transcripts_async`] there.
pub fn import_pi_transcripts(
    root: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return Err(ImportError::Runtime(
            "import_pi_transcripts cannot be called inside a tokio runtime; use import_pi_transcripts_async"
                .to_string(),
        ));
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|err| ImportError::Runtime(err.to_string()))?;
    runtime.block_on(import_pi_transcripts_async(root, mysql_url, dry_run))
}

/// Async entry point. When `dry_run` is true the transcripts are only scanned
/// and counted; MySQL is not contacted and nothing is written.
pub async fn import_pi_transcripts_async(
    root: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    let start = Instant::now();
    let parsed = parse_pi_transcripts(root)?;
    let transcripts = parsed.transcripts;
    let warnings = parsed.warnings;
    let files_total = Some(parsed.files_total);
    let total_messages: u64 = transcripts.iter().map(|t| t.messages.len() as u64).sum();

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
                "skipped Pi session {} with invalid or oversized session id ({} chars)",
                transcript.path.display(),
                session_id.chars().count()
            ));
            continue;
        }
        let agent = fit_optional(
            Some(PI_AGENT.to_string()),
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
        let metadata = Some(build_session_metadata(transcript));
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
