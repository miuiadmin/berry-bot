use super::*;

// ---------------------------------------------------------------------------
// Tool kinds + replay event builder
// ---------------------------------------------------------------------------

/// Map a Cursor tool name to the unified `ToolKind`.
///
/// K-04 mapping: `read_file` -> Read, `edit_file`/`reapply` -> Edit,
/// `run_terminal_cmd` -> Execute, `grep_search`/`codebase_search`/
/// `file_search` -> Search, `web_search`/`web_fetch` -> Fetch, else Other.
/// Cursor CLI model-facing spellings (`ReadFile`, `StrReplace`, `Shell`,
/// `Grep`, `ApplyPatch`, ...) are folded in as well.
pub fn map_tool_name(name: &str) -> ToolKind {
    let normalized = name.trim().to_ascii_lowercase();
    let canonical: String = normalized
        .chars()
        .map(|c| if matches!(c, ' ' | '-' | ':') { '_' } else { c })
        .collect();
    match canonical.as_str() {
        "read" | "read_file" | "readfile" | "view" | "view_file" | "open_file" => ToolKind::Read,
        "edit"
        | "edit_file"
        | "editfile"
        | "reapply"
        | "reapply_edit"
        | "write"
        | "write_file"
        | "writefile"
        | "create_file"
        | "strreplace"
        | "str_replace"
        | "str_replace_editor"
        | "strreplace_based_edit_tool"
        | "apply_patch"
        | "applypatch"
        | "patch"
        | "multiedit"
        | "search_replace"
        | "edit_notebook" => ToolKind::Edit,
        "delete" | "delete_file" | "deletefile" | "remove" | "rm" => ToolKind::Delete,
        "move" | "move_file" | "rename" => ToolKind::Move,
        "run_terminal_cmd" | "terminal" | "shell" | "bash" | "exec" | "execute" | "run_command"
        | "command" | "local_shell" | "await_shell" | "write_shell_stdin" => ToolKind::Execute,
        "grep_search" | "codebase_search" | "file_search" | "grep" | "glob" | "search" | "find"
        | "ls" | "list" | "list_dir" | "ripgrep" | "rg" | "tool_search" | "toolsearch" => {
            ToolKind::Search
        }
        "web_search" | "websearch" | "web_fetch" | "webfetch" | "fetch" | "http" => ToolKind::Fetch,
        "task" | "agent" | "subagent" => ToolKind::Subagent,
        "switch_mode" | "switchmode" => ToolKind::SwitchMode,
        _ => ToolKind::Other,
    }
}

#[derive(Debug, Clone)]
pub(super) struct ToolMeta {
    name: Option<String>,
    kind: ToolKind,
}

pub(super) struct CursorBuilder {
    pub(super) session_id: String,
    pub(super) stats: CursorSessionStats,
    pub(super) warnings: Vec<String>,
    pub(super) messages: Vec<CursorProjectedMessage>,
    pub(super) events: Vec<BerryEvent>,
    pub(super) pending_tools: HashMap<String, ToolMeta>,
    pub(super) seen_message_ids: HashSet<String>,
    pub(super) seen_local_ids: HashSet<String>,
    pub(super) seen_event_ids: HashSet<String>,
    pub(super) created_at: i64,
    pub(super) updated_at: i64,
    pub(super) fallback_ts: i64,
    pub(super) first_user_text: Option<String>,
}

impl CursorBuilder {
    pub(super) fn new(session_id: String, seed_created_at: i64, seed_updated_at: i64) -> Self {
        Self {
            session_id,
            stats: CursorSessionStats::default(),
            warnings: Vec::new(),
            messages: Vec::new(),
            events: Vec::new(),
            pending_tools: HashMap::new(),
            seen_message_ids: HashSet::new(),
            seen_local_ids: HashSet::new(),
            seen_event_ids: HashSet::new(),
            created_at: seed_created_at.max(0),
            updated_at: seed_updated_at.max(0),
            fallback_ts: seed_created_at.max(0),
            first_user_text: None,
        }
    }

    pub(super) fn set_fallback_ts(&mut self, ts: i64) {
        if ts > 0 {
            self.fallback_ts = ts;
        }
    }

    pub(super) fn note_ts(&mut self, ts: i64) {
        if ts > 0 {
            if self.created_at == 0 || ts < self.created_at {
                self.created_at = ts;
            }
            if ts > self.updated_at {
                self.updated_at = ts;
            }
        }
    }

    pub(super) fn note_first_user_text(&mut self, text: &str) {
        if self.first_user_text.is_none() {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                self.first_user_text = Some(trimmed.to_string());
            }
        }
    }

    pub(super) fn project_message(
        &mut self,
        role: &str,
        text: &str,
        created_at: i64,
        item_key: &str,
    ) -> bool {
        let id = make_message_id(&self.session_id, item_key);
        if !self.seen_message_ids.insert(id.clone()) {
            return false;
        }
        let lid = format!("cursor:{}:{}", self.session_id, item_key);
        let local_id =
            if lid.chars().count() <= MAX_LOCAL_ID && self.seen_local_ids.insert(lid.clone()) {
                Some(lid)
            } else {
                None
            };
        let seq = self.messages.len() as i64 + 1;
        self.messages.push(CursorProjectedMessage {
            id,
            role: role.to_string(),
            seq,
            local_id,
            content: json!({"type": "text", "text": text}),
            created_at,
        });
        match role {
            "user" => self.stats.user_messages += 1,
            "assistant" => self.stats.assistant_messages += 1,
            _ => {}
        }
        true
    }

    pub(super) fn push_event(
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
                agent: Some(CURSOR_AGENT.to_string()),
                backend: Some(CURSOR_BACKEND.to_string()),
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

    pub(super) fn emit_message_settled(&mut self, item_key: &str, timestamp: i64, text: &str) {
        let payload = BerryEventPayload::MessageSettled {
            stream: StreamRef::text(format!("legacy-cursor-{item_key}")),
            item_id: Some(item_key.to_string()),
            final_text: text.to_string(),
            supersedes_stream_id: None,
        };
        self.push_event(item_key, timestamp, Channel::Transcript, payload, None);
    }

    pub(super) fn emit_thinking(&mut self, item_key: &str, timestamp: i64, text: &str) {
        self.stats.thinking_events += 1;
        let payload = BerryEventPayload::ThinkingSettled {
            stream: StreamRef::reasoning(format!("legacy-cursor-{item_key}-thinking")),
            item_id: Some(item_key.to_string()),
            final_text: text.to_string(),
            supersedes_stream_id: None,
        };
        self.push_event(item_key, timestamp, Channel::Transcript, payload, None);
    }

    pub(super) fn emit_tool_start(
        &mut self,
        call_id: &str,
        name: Option<String>,
        input: Value,
        timestamp: i64,
    ) {
        let kind = name
            .as_deref()
            .map(map_tool_name)
            .unwrap_or(ToolKind::Other);
        self.pending_tools.insert(
            call_id.to_string(),
            ToolMeta {
                name: name.clone(),
                kind,
            },
        );
        self.stats.tool_starts += 1;
        let record = ToolCallRecord {
            call_id: call_id.to_string(),
            native_call_id: Some(call_id.to_string()),
            name: name.clone(),
            native_name: name,
            title: None,
            kind,
            status: ToolStatus::InProgress,
            input: Some(input),
            output: None,
            error: None,
            ..Default::default()
        };
        self.push_event(
            call_id,
            timestamp,
            Channel::Transcript,
            BerryEventPayload::ToolStarted { tool: record },
            Some(call_id.to_string()),
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn emit_tool_finish(
        &mut self,
        call_id: &str,
        fallback_name: Option<String>,
        timestamp: i64,
        failed: bool,
        output: Option<Value>,
        error: Option<String>,
    ) {
        let meta = self.pending_tools.remove(call_id);
        if meta.is_none() {
            self.stats.unpaired_tool_results += 1;
        }
        let name = meta.as_ref().and_then(|m| m.name.clone()).or(fallback_name);
        let kind = meta.as_ref().map(|m| m.kind).unwrap_or_else(|| {
            name.as_deref()
                .map(map_tool_name)
                .unwrap_or(ToolKind::Other)
        });
        let (status, error_text) = if failed {
            self.stats.tool_failures += 1;
            (
                ToolStatus::Failed,
                Some(error.unwrap_or_else(|| {
                    output
                        .as_ref()
                        .map(output_preview)
                        .unwrap_or_else(|| "tool failed".to_string())
                })),
            )
        } else {
            self.stats.tool_completions += 1;
            (ToolStatus::Completed, None)
        };
        let record = ToolCallRecord {
            call_id: call_id.to_string(),
            native_call_id: Some(call_id.to_string()),
            name: name.clone(),
            native_name: name,
            title: None,
            kind,
            status,
            input: None,
            output,
            error: error_text,
            ..Default::default()
        };
        let payload = if failed {
            BerryEventPayload::ToolFailed { tool: record }
        } else {
            BerryEventPayload::ToolCompleted { tool: record }
        };
        self.push_event(
            call_id,
            timestamp,
            Channel::Transcript,
            payload,
            Some(call_id.to_string()),
        );
    }

    pub(super) fn finalize_warnings(&mut self) {
        let s = &self.stats;
        if s.bad_blobs > 0 {
            self.warnings.push(format!(
                "{} blob(s) were missing or failed to decode; skipped",
                s.bad_blobs
            ));
        }
        if s.ignored_prompt_messages > 0 {
            self.warnings.push(format!(
                "ignored {} prompt message(s) with an unsupported role",
                s.ignored_prompt_messages
            ));
        }
        if s.context_items > 0 {
            self.warnings.push(format!(
                "skipped {} user context item(s) (harness blocks, not user turns)",
                s.context_items
            ));
        }
        if s.malformed_bubbles > 0 {
            self.warnings.push(format!(
                "skipped {} malformed bubble(s) / cursorDiskKV row(s)",
                s.malformed_bubbles
            ));
        }
        if s.ignored_bubbles > 0 {
            self.warnings.push(format!(
                "ignored {} bubble(s) with an unsupported or missing type",
                s.ignored_bubbles
            ));
        }
        if s.code_blocks_ignored > 0 {
            self.warnings.push(format!(
                "ignored code blocks on {} bubble(s)",
                s.code_blocks_ignored
            ));
        }
        if s.error_bubbles > 0 {
            self.warnings
                .push(format!("ignored {} error bubble(s)", s.error_bubbles));
        }
        if s.missing_tool_ids > 0 {
            self.warnings.push(format!(
                "{} tool call(s) carried no native id; synthetic ids used",
                s.missing_tool_ids
            ));
        }
        if s.unpaired_tool_results > 0 {
            self.warnings.push(format!(
                "{} tool result(s) named no pending tool call",
                s.unpaired_tool_results
            ));
        }
        if s.duplicate_events > 0 {
            self.warnings.push(format!(
                "deduplicated {} duplicate event(s) within the session",
                s.duplicate_events
            ));
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn finish(
        mut self,
        path: PathBuf,
        kind: CursorStoreKind,
        raw_session_id: String,
        cwd: Option<String>,
        explicit_title: Option<String>,
        model: Option<String>,
        metadata: Value,
        file_mtime: i64,
        extra_warnings: Vec<String>,
    ) -> CursorTranscript {
        self.finalize_warnings();
        let mut warnings = extra_warnings;
        warnings.extend(self.warnings);
        let title = explicit_title
            .map(|title| title.trim().to_string())
            .filter(|title| !title.is_empty() && title != CURSOR_DEFAULT_COMPOSER_NAME)
            .or_else(|| {
                self.first_user_text
                    .as_ref()
                    .map(|text| crate::import::truncate_chars(text.trim(), MAX_TITLE_TEXT_CHARS))
                    .map(|text| text.trim().to_string())
                    .filter(|title| !title.is_empty())
            });
        let created_at = if self.created_at > 0 {
            self.created_at
        } else {
            self.fallback_ts.max(file_mtime)
        };
        let updated_at = if self.updated_at > 0 {
            self.updated_at.max(created_at)
        } else {
            created_at
        };
        CursorTranscript {
            path,
            kind,
            raw_session_id,
            session_id: self.session_id,
            cwd,
            title,
            model,
            metadata,
            messages: self.messages,
            events: self.events,
            created_at,
            updated_at,
            warnings,
            stats: self.stats,
        }
    }
}

pub(super) fn build_cursor_metadata(
    kind: CursorStoreKind,
    path: &Path,
    raw_session_id: &str,
    workspace_hash: Option<&str>,
) -> Value {
    let mut metadata = Map::new();
    metadata.insert("flavor".to_string(), json!("cursor"));
    metadata.insert("source".to_string(), json!(CURSOR_BACKEND));
    metadata.insert("store".to_string(), json!(kind.as_str()));
    metadata.insert("file".to_string(), json!(path.display().to_string()));
    metadata.insert("cursorSessionId".to_string(), json!(raw_session_id));
    if let Some(hash) = workspace_hash {
        metadata.insert("workspaceHash".to_string(), json!(hash));
    }
    Value::Object(metadata)
}

pub(super) fn parse_maybe_json_value(value: &Value) -> Value {
    match value {
        Value::String(text) => {
            let trimmed = text.trim();
            if (trimmed.starts_with('{') || trimmed.starts_with('['))
                && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
            {
                return parsed;
            }
            value.clone()
        }
        other => other.clone(),
    }
}

pub(super) fn parse_tool_former_value(value: &Value) -> Option<Value> {
    match value {
        Value::Object(_) | Value::Array(_) => Some(value.clone()),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.starts_with('{') || trimmed.starts_with('[') {
                serde_json::from_str::<Value>(trimmed).ok()
            } else {
                None
            }
        }
        _ => None,
    }
}

pub(super) fn classify_tool_outcome(outcome: Option<&Value>) -> Option<(bool, Option<String>)> {
    let outcome = outcome?;
    if let Value::String(text) = outcome {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return None;
        }
        if (trimmed.starts_with('{') || trimmed.starts_with('['))
            && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
        {
            return classify_tool_outcome(Some(&parsed));
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.contains("error")
            || lower.contains("fail")
            || lower.contains("reject")
            || lower.contains("denied")
        {
            return Some((true, Some(trimmed.to_string())));
        }
        return Some((false, None));
    }
    let object = outcome.as_object()?;
    if truthy(object.get("aborted")) {
        return Some((true, Some("aborted".to_string())));
    }
    const ERROR_KEYS: [&str; 14] = [
        "failure",
        "rejected",
        "permissionDenied",
        "timeout",
        "spawnError",
        "error",
        "fileNotFound",
        "notFile",
        "invalidFile",
        "fileBusy",
        "readPermissionDenied",
        "writePermissionDenied",
        "toolNotFound",
        "serverNotFound",
    ];
    for key in ERROR_KEYS {
        if let Some(inner) = object.get(key)
            && !inner.is_null()
        {
            let detail = outcome_error_text(inner).unwrap_or_else(|| key.to_string());
            return Some((true, Some(detail)));
        }
    }
    if let Some(success) = object.get("success") {
        if let Some(mcp) = success.get("mcp")
            && truthy(mcp.get("isError"))
        {
            let detail =
                outcome_error_text(success).unwrap_or_else(|| "mcp tool error".to_string());
            return Some((true, Some(detail)));
        }
        if truthy(success.get("isError")) {
            let detail = outcome_error_text(success).unwrap_or_else(|| "tool error".to_string());
            return Some((true, Some(detail)));
        }
        return Some((false, None));
    }
    None
}

pub(super) fn outcome_error_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => non_empty(text),
        Value::Object(object) => {
            for key in [
                "reason",
                "error",
                "message",
                "errorMessage",
                "detail",
                "denialKind",
                "denial_kind",
            ] {
                if let Some(found) = object.get(key)
                    && let Some(text) = outcome_error_text(found)
                {
                    return Some(text);
                }
            }
            None
        }
        other => non_empty(&other.to_string()),
    }
}

pub(super) fn cursor_outcome_from_part(part: &Map<String, Value>) -> Option<Value> {
    let provider = part.get("providerOptions").and_then(Value::as_object);
    if let Some(cursor) = provider
        .and_then(|p| p.get("cursor"))
        .and_then(Value::as_object)
        && let Some(high) = cursor.get("highLevelToolCallResult")
    {
        if let Some(output) = high.get("output") {
            return Some(output.clone());
        }
        return Some(high.clone());
    }
    for key in [
        "highLevelToolCallResult",
        "cursorToolOutcome",
        "toolOutcome",
    ] {
        if let Some(value) = part.get(key) {
            if let Some(output) = value.get("output") {
                return Some(output.clone());
            }
            return Some(value.clone());
        }
    }
    None
}
