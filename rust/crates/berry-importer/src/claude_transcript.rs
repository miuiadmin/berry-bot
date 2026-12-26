//! Claude Code local transcript importer (K-03 first slice).
//!
//! Scans a root directory (the CLI passes `~/.claude/projects`) recursively for
//! `*.jsonl` transcripts and imports them into the Berry MySQL store using the
//! same session / message / replay-event semantics as the legacy SQLite
//! importer (`crate::import`):
//!
//! * **One file = one session.** The session id is the most frequent in-line
//!   `sessionId` (or `session_id`) found in the file; ties break by first
//!   occurrence. When no line carries one, the file stem (`<id>.jsonl`) is
//!   used. A file with several distinct session ids keeps them in the same
//!   file-level session and reports a warning. Ids longer than 64 chars are
//!   hashed to `cl_<32hex>` with a warning.
//! * Transcripts under a `subagents/` directory are sidechains of the parent
//!   session (they reuse the parent's sessionId) and are skipped with a
//!   warning; they are not standalone sessions.
//! * If two files resolve to the same session id, the newest transcript wins
//!   (mtime; path breaks ties) and the others are skipped with a warning.
//! * Every line is parsed independently; malformed / non-JSON lines and
//!   non-conversation line types (`system`, `file-history-snapshot`, `mode`,
//!   `queue-operation`, …) are skipped and counted in aggregated warnings.
//! * `summary` / `ai-title` rows feed the session title (`ai-title` wins,
//!   then `summary`, then the first user text truncated to 80 chars).
//! * `user` rows project text (`message.content` string or `text` blocks)
//!   into the `messages` table (role `user`) and turn `tool_result` blocks
//!   into `tool.completed` / `tool.failed` replay events (paired with the
//!   assistant's `tool_use` for tool name/kind). `isMeta`, `isCompactSummary`
//!   and `isSidechain` rows are skipped (counted in warnings).
//! * `assistant` rows project text into `messages` (role `assistant`) plus a
//!   `message.settled` event (one per assistant line: blocks inside the line
//!   are merged), `thinking` blocks into `thinking.settled`, and `tool_use`
//!   blocks into `tool.started` events.
//!
//! Projection ids:
//! * message id = `clm_<32hex>` = sha256(session_id, row uuid or `line-N`),
//!   globally unique across sessions and stable across re-runs;
//! * `local_id` = `claude:<uuid>` when the row carries a uuid (unique per
//!   session; duplicates are dropped to NULL);
//! * event ids are derived with `berry_protocol::derive_event_id` from
//!   `(session_id, native_item_id = row uuid / tool_use id, event_type)` so a
//!   re-run dedupes every event; event `seq` is assigned by the store.
//!
//! All emitted events are history: `origin = replay`, `source.kind = agent`,
//! `source.agent = "claude"`, `source.backend = "claude-transcript"`,
//! `channel = transcript`, `timestamp` = the row's ISO-8601 timestamp in ms.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Instant;

use berry_protocol::{
    BERRY_EVENT_SCHEMA_VERSION, BerryEvent, BerryEventPayload, Channel, EventIdInput, EventSource,
    Origin, SourceKind, StreamRef, ToolCallRecord, ToolKind, ToolStatus, derive_event_id,
};
use berry_store::{NewMessage, Store};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::decode::{join_parts, non_empty, output_preview, tool_result_output, truthy};
use crate::import::{
    ImportedSessionFields, MAX_AGENT, MAX_CWD, MAX_ID, MAX_LOCAL_ID, MAX_TITLE,
    ensure_imported_session, fit_optional, record_event_outcomes,
    restore_imported_session_updated_at,
};
use crate::{ImportError, ImportReport};

/// `source.agent` stamped on every imported Claude event.
pub const CLAUDE_AGENT: &str = "claude";
/// `source.backend` stamped on every imported Claude event.
pub const CLAUDE_BACKEND: &str = "claude-transcript";

/// Result of [`scan_claude_transcripts`].
#[derive(Debug, Clone, Default)]
pub struct ClaudeScanResult {
    /// Main session transcript files, sorted by path (deterministic order).
    pub files: Vec<PathBuf>,
    /// `*.jsonl` files found under `subagents/` directories (sidechains, not
    /// imported as standalone sessions).
    pub skipped_subagent_files: usize,
}

/// Per-file parsing counters (diagnostics + tests).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClaudeLineStats {
    /// Non-empty lines seen.
    pub lines_total: u64,
    /// Lines that parsed as JSON objects.
    pub lines_parsed: u64,
    /// Non-empty lines that were not valid JSON objects.
    pub bad_lines: u64,
    /// `type:"user"` rows seen (before skip filters).
    pub user_rows: u64,
    /// `type:"assistant"` rows seen (before skip filters).
    pub assistant_rows: u64,
    /// `type:"summary"` rows seen.
    pub summary_rows: u64,
    /// `type:"ai-title"` rows seen.
    pub title_rows: u64,
    /// `type:"system"` rows seen (ignored).
    pub system_rows: u64,
    /// Other non-conversation rows seen (ignored).
    pub ignored_rows: u64,
    /// Content blocks of an unknown/unsupported type (ignored).
    pub ignored_blocks: u64,
    /// `isMeta` rows skipped.
    pub meta_rows_skipped: u64,
    /// `isCompactSummary` rows skipped.
    pub compact_rows_skipped: u64,
    /// `isSidechain` rows skipped.
    pub sidechain_rows_skipped: u64,
    /// Conversation rows whose timestamp was missing/unparseable.
    pub missing_timestamp_rows: u64,
    /// Projected user messages.
    pub user_messages: u64,
    /// Projected assistant messages.
    pub assistant_messages: u64,
    /// `tool_use` blocks → `tool.started` events.
    pub tool_starts: u64,
    /// `tool_result` blocks → `tool.completed` / `tool.failed` events.
    pub tool_results: u64,
}

/// One projected `messages` row extracted from a Claude transcript.
#[derive(Debug, Clone, PartialEq)]
pub struct ClaudeProjectedMessage {
    pub id: String,
    pub role: String,
    pub seq: i64,
    pub local_id: Option<String>,
    pub content: Value,
    pub created_at: i64,
}

/// One parsed Claude transcript file (one session).
#[derive(Debug, Clone)]
pub struct ClaudeTranscript {
    pub path: PathBuf,
    /// Session id actually imported (≤64 chars; hashed when the raw id was
    /// longer).
    pub session_id: String,
    /// Session id before hashing (in-line value or file stem).
    pub raw_session_id: String,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub messages: Vec<ClaudeProjectedMessage>,
    /// Replay events in transcript order (ids deterministic, store assigns
    /// `seq`).
    pub events: Vec<BerryEvent>,
    /// Earliest valid conversation-row timestamp (0 when none).
    pub created_at: i64,
    /// Latest valid conversation-row timestamp (0 when none).
    pub updated_at: i64,
    /// Aggregated diagnostics for this file.
    pub warnings: Vec<String>,
    pub stats: ClaudeLineStats,
}

/// Recursively find `*.jsonl` transcripts under `root`.
///
/// Files under any directory named `subagents` are counted in
/// [`ClaudeScanResult::skipped_subagent_files`] instead of returned. Symlinks
/// are not followed. Files are sorted by path so import order is deterministic.
pub fn scan_claude_transcripts(root: &Path) -> Result<ClaudeScanResult, ImportError> {
    match std::fs::metadata(root) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => {
            return Err(ImportError::Runtime(format!(
                "claude transcript root is not a directory: {}",
                root.display()
            )));
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(ImportError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("claude transcript root not found: {}", root.display()),
            )));
        }
        Err(err) => return Err(ImportError::Io(err)),
    }
    let mut result = ClaudeScanResult::default();
    visit_dir(root, &mut result)?;
    result.files.sort();
    Ok(result)
}

fn visit_dir(dir: &Path, out: &mut ClaudeScanResult) -> Result<(), ImportError> {
    let mut entries: Vec<(String, PathBuf, std::fs::FileType)> = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        let Ok(entry) = entry else { continue };
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        entries.push((name, entry.path(), file_type));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    for (name, path, file_type) in entries {
        if file_type.is_dir() {
            if name == "subagents" {
                out.skipped_subagent_files += count_jsonl_recursive(&path);
            } else {
                visit_dir(&path, out)?;
            }
        } else if file_type.is_file()
            && path.extension().and_then(|ext| ext.to_str()) == Some("jsonl")
        {
            out.files.push(path);
        }
    }
    Ok(())
}

fn count_jsonl_recursive(dir: &Path) -> usize {
    let mut count = 0;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            count += count_jsonl_recursive(&entry.path());
        } else if file_type.is_file()
            && entry.path().extension().and_then(|ext| ext.to_str()) == Some("jsonl")
        {
            count += 1;
        }
    }
    count
}

fn short_hash(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex::encode(&digest[..16])
}

/// Stable `messages.id` for one projected Claude message: sha256 over
/// `(session_id, item_key)` so ids are unique across sessions (copied rows in
/// resumed transcripts) and stable across runs.
fn make_message_id(session_id: &str, item_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"berry.claude.message.v1");
    hasher.update([0x1f]);
    hasher.update(session_id.as_bytes());
    hasher.update([0x1f]);
    hasher.update(item_key.as_bytes());
    let digest = hasher.finalize();
    format!("clm_{}", hex::encode(&digest[..16]))
}

/// Map a Claude Code tool name to the unified `ToolKind`.
pub fn map_tool_name(name: &str) -> ToolKind {
    match name.trim().to_ascii_lowercase().as_str() {
        "read" | "read_file" | "readfile" | "view" => ToolKind::Read,
        "edit" | "edit_file" | "write" | "write_file" | "create_file" | "multiedit"
        | "str_replace_editor" | "notebookedit" => ToolKind::Edit,
        "bash" | "shell" | "exec" | "execute" | "run_command" | "command" | "terminal" => {
            ToolKind::Execute
        }
        "grep" | "glob" | "search" | "find" | "ripgrep" => ToolKind::Search,
        "webfetch" | "fetch" | "web_fetch" | "http" => ToolKind::Fetch,
        "task" | "agent" | "subagent" => ToolKind::Subagent,
        _ => ToolKind::Other,
    }
}

fn make_event(
    session_id: &str,
    native_item_id: &str,
    timestamp: i64,
    payload: BerryEventPayload,
    correlation_id: Option<String>,
) -> BerryEvent {
    let event_type = payload.type_name();
    let event_id = derive_event_id(&EventIdInput {
        session_id,
        agent: None,
        native_session_id: None,
        native_turn_id: None,
        native_item_id: Some(native_item_id),
        event_type,
        revision: None,
    });
    BerryEvent {
        schema_version: BERRY_EVENT_SCHEMA_VERSION,
        event_id,
        session_id: session_id.to_string(),
        turn_id: None,
        epoch: None,
        seq: None,
        timestamp,
        source_seq: None,
        ingested_at: None,
        source: EventSource {
            kind: SourceKind::Agent,
            agent: Some(CLAUDE_AGENT.to_string()),
            backend: Some(CLAUDE_BACKEND.to_string()),
            native_item_id: Some(native_item_id.to_string()),
            ..Default::default()
        },
        parent_event_id: None,
        correlation_id,
        channel: Channel::Transcript,
        origin: Some(Origin::Replay),
        payload,
    }
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct ToolMeta {
    name: Option<String>,
    kind: ToolKind,
}

struct Builder {
    session_id: String,
    stats: ClaudeLineStats,
    warnings: Vec<String>,
    messages: Vec<ClaudeProjectedMessage>,
    events: Vec<BerryEvent>,
    pending_tools: HashMap<String, ToolMeta>,
    seen_message_ids: HashSet<String>,
    seen_local_ids: HashSet<String>,
    created_at: i64,
    updated_at: i64,
    first_user_text: Option<String>,
    first_bad_line: Option<u64>,
    unpaired_tool_results: u64,
    missing_tool_use_ids: u64,
}

impl Builder {
    fn process_line(&mut self, line_no: u64, value: &Value) {
        match value.get("type").and_then(Value::as_str) {
            Some("user") => self.handle_user(line_no, value),
            Some("assistant") => self.handle_assistant(line_no, value),
            // Non-conversation rows are classified in the first pass.
            _ => {}
        }
    }

    fn row_timestamp(&mut self, value: &Value) -> Option<i64> {
        let parsed = value.get("timestamp").and_then(parse_timestamp_value);
        if parsed.is_none() {
            self.stats.missing_timestamp_rows += 1;
        }
        parsed
    }

    fn note_ts(&mut self, ts: i64) {
        if ts > 0 {
            if self.created_at == 0 || ts < self.created_at {
                self.created_at = ts;
            }
            if ts > self.updated_at {
                self.updated_at = ts;
            }
        }
    }

    fn handle_user(&mut self, line_no: u64, value: &Value) {
        self.stats.user_rows += 1;
        if truthy(value.get("isMeta")) {
            self.stats.meta_rows_skipped += 1;
            return;
        }
        if truthy(value.get("isCompactSummary")) {
            self.stats.compact_rows_skipped += 1;
            return;
        }
        if truthy(value.get("isSidechain")) {
            self.stats.sidechain_rows_skipped += 1;
            return;
        }
        let ts = self.row_timestamp(value);
        if let Some(t) = ts {
            self.note_ts(t);
        }
        let timestamp = ts.unwrap_or(0);
        let uuid = value
            .get("uuid")
            .and_then(Value::as_str)
            .and_then(non_empty);
        let item_key = uuid.clone().unwrap_or_else(|| format!("line-{line_no}"));

        let Some(content) = value.get("message").and_then(|m| m.get("content")) else {
            self.stats.ignored_rows += 1;
            return;
        };

        let mut text_parts: Vec<String> = Vec::new();
        let mut tool_events: Vec<BerryEvent> = Vec::new();
        match content {
            Value::String(s) => {
                if let Some(text) = non_empty(s) {
                    text_parts.push(text);
                }
            }
            Value::Array(blocks) => {
                for (idx, block) in blocks.iter().enumerate() {
                    match block.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(text) = block
                                .get("text")
                                .and_then(Value::as_str)
                                .and_then(non_empty)
                            {
                                text_parts.push(text);
                            }
                        }
                        Some("tool_result") => {
                            tool_events
                                .push(self.tool_result_event(block, &item_key, idx, timestamp));
                        }
                        _ => self.stats.ignored_blocks += 1,
                    }
                }
            }
            _ => self.stats.ignored_blocks += 1,
        }

        if let Some(text) = join_parts(text_parts) {
            if self.first_user_text.is_none() {
                self.first_user_text = Some(text.clone());
            }
            self.project_message("user", &text, timestamp, uuid.as_deref(), &item_key);
        }
        self.events.extend(tool_events);
    }

    fn handle_assistant(&mut self, line_no: u64, value: &Value) {
        self.stats.assistant_rows += 1;
        if truthy(value.get("isMeta")) {
            self.stats.meta_rows_skipped += 1;
            return;
        }
        if truthy(value.get("isCompactSummary")) {
            self.stats.compact_rows_skipped += 1;
            return;
        }
        if truthy(value.get("isSidechain")) {
            self.stats.sidechain_rows_skipped += 1;
            return;
        }
        let ts = self.row_timestamp(value);
        if let Some(t) = ts {
            self.note_ts(t);
        }
        let timestamp = ts.unwrap_or(0);
        let uuid = value
            .get("uuid")
            .and_then(Value::as_str)
            .and_then(non_empty);
        let item_key = uuid.clone().unwrap_or_else(|| format!("line-{line_no}"));

        let Some(content) = value.get("message").and_then(|m| m.get("content")) else {
            self.stats.ignored_rows += 1;
            return;
        };

        let mut text_parts: Vec<String> = Vec::new();
        let mut thinking_parts: Vec<String> = Vec::new();
        let mut tool_start_events: Vec<BerryEvent> = Vec::new();
        match content {
            Value::String(s) => {
                if let Some(text) = non_empty(s) {
                    text_parts.push(text);
                }
            }
            Value::Array(blocks) => {
                for (idx, block) in blocks.iter().enumerate() {
                    match block.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(text) = block
                                .get("text")
                                .and_then(Value::as_str)
                                .and_then(non_empty)
                            {
                                text_parts.push(text);
                            }
                        }
                        Some("thinking") => {
                            let thinking = block
                                .get("thinking")
                                .and_then(Value::as_str)
                                .or_else(|| block.get("text").and_then(Value::as_str))
                                .and_then(non_empty);
                            if let Some(thinking) = thinking {
                                thinking_parts.push(thinking);
                            }
                        }
                        Some("tool_use") => {
                            tool_start_events
                                .push(self.tool_start_event(block, &item_key, idx, timestamp));
                        }
                        _ => self.stats.ignored_blocks += 1,
                    }
                }
            }
            _ => self.stats.ignored_blocks += 1,
        }

        // Emit prose before tools so replay order matches the transcript.
        if let Some(text) = join_parts(text_parts) {
            self.project_message("assistant", &text, timestamp, uuid.as_deref(), &item_key);
            let payload = BerryEventPayload::MessageSettled {
                stream: StreamRef::text(format!("legacy-claude-{item_key}")),
                item_id: Some(item_key.clone()),
                final_text: text,
                supersedes_stream_id: None,
            };
            self.events.push(make_event(
                &self.session_id,
                &item_key,
                timestamp,
                payload,
                None,
            ));
        }
        if let Some(thinking) = join_parts(thinking_parts) {
            let payload = BerryEventPayload::ThinkingSettled {
                stream: StreamRef::reasoning(format!("legacy-claude-{item_key}-thinking")),
                item_id: Some(item_key.clone()),
                final_text: thinking,
                supersedes_stream_id: None,
            };
            self.events.push(make_event(
                &self.session_id,
                &item_key,
                timestamp,
                payload,
                None,
            ));
        }
        self.events.extend(tool_start_events);
    }

    fn tool_start_event(
        &mut self,
        block: &Value,
        item_key: &str,
        idx: usize,
        timestamp: i64,
    ) -> BerryEvent {
        let call_id = block
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                self.missing_tool_use_ids += 1;
                format!("claude-tool-{item_key}-{}", idx + 1)
            });
        let name = block
            .get("name")
            .and_then(Value::as_str)
            .and_then(non_empty);
        let kind = name
            .as_deref()
            .map(map_tool_name)
            .unwrap_or(ToolKind::Other);
        let input = block.get("input").cloned();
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
            native_name: name,
            title: None,
            kind,
            status: ToolStatus::InProgress,
            input,
            output: None,
            error: None,
            ..Default::default()
        };
        let correlation = Some(call_id.clone());
        make_event(
            &self.session_id,
            &call_id,
            timestamp,
            BerryEventPayload::ToolStarted { tool: record },
            correlation,
        )
    }

    fn tool_result_event(
        &mut self,
        block: &Value,
        item_key: &str,
        idx: usize,
        timestamp: i64,
    ) -> BerryEvent {
        let call_id = block
            .get("tool_use_id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                self.missing_tool_use_ids += 1;
                format!("claude-tool-{item_key}-{}", idx + 1)
            });
        let meta = self.pending_tools.get(&call_id).cloned();
        if meta.is_none() {
            self.unpaired_tool_results += 1;
        }
        let is_error = truthy(block.get("is_error"));
        let content = block.get("content").cloned().unwrap_or(Value::Null);
        let output = tool_result_output(&content);
        let (status, error) = if is_error {
            (ToolStatus::Failed, Some(output_preview(&output)))
        } else {
            (ToolStatus::Completed, None)
        };
        let name = meta.as_ref().and_then(|m| m.name.clone());
        let kind = meta.as_ref().map(|m| m.kind).unwrap_or(ToolKind::Other);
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
        let payload = if is_error {
            BerryEventPayload::ToolFailed { tool: record }
        } else {
            BerryEventPayload::ToolCompleted { tool: record }
        };
        let correlation = Some(call_id.clone());
        make_event(&self.session_id, &call_id, timestamp, payload, correlation)
    }

    fn project_message(
        &mut self,
        role: &str,
        text: &str,
        created_at: i64,
        uuid: Option<&str>,
        item_key: &str,
    ) {
        let id = make_message_id(&self.session_id, item_key);
        if !self.seen_message_ids.insert(id.clone()) {
            // Duplicate row uuid within one file: keep the first occurrence.
            return;
        }
        let local_id = match uuid {
            Some(uuid) => {
                let lid = format!("claude:{uuid}");
                if lid.chars().count() <= MAX_LOCAL_ID && self.seen_local_ids.insert(lid.clone()) {
                    Some(lid)
                } else {
                    None
                }
            }
            None => None,
        };
        let seq = self.messages.len() as i64 + 1;
        self.messages.push(ClaudeProjectedMessage {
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
    }
}

/// Parse one Claude Code transcript file's content into a session projection.
///
/// `path` is used for the session-id fallback (file stem) and diagnostics
/// labels; the content may be the raw JSONL text with arbitrary bad lines.
pub fn parse_claude_transcript(path: &Path, content: &str) -> ClaudeTranscript {
    let label = path.display().to_string();
    let mut stats = ClaudeLineStats::default();
    let mut first_bad_line: Option<u64> = None;
    let mut session_counts: Vec<(String, u64)> = Vec::new();
    let mut cwd: Option<String> = None;
    let mut ai_title: Option<String> = None;
    let mut summary_title: Option<String> = None;
    let mut ignored_types: BTreeMap<String, u64> = BTreeMap::new();
    // Only conversation rows (`user` / `assistant`) are retained; internal
    // bookkeeping lines are classified and dropped in this first pass.
    let mut rows: Vec<(u64, Value)> = Vec::new();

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

        let inline_sid = parsed
            .get("sessionId")
            .and_then(Value::as_str)
            .and_then(non_empty)
            .or_else(|| {
                parsed
                    .get("session_id")
                    .and_then(Value::as_str)
                    .and_then(non_empty)
            });
        if let Some(sid) = inline_sid {
            if let Some(entry) = session_counts.iter_mut().find(|(key, _)| key == &sid) {
                entry.1 += 1;
            } else {
                session_counts.push((sid, 1));
            }
        }
        if cwd.is_none()
            && let Some(c) = parsed
                .get("cwd")
                .and_then(Value::as_str)
                .and_then(non_empty)
        {
            cwd = Some(c);
        }
        let row_type = parsed
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        match row_type.as_str() {
            "user" | "assistant" => rows.push((line_no, parsed)),
            "summary" => {
                stats.summary_rows += 1;
                if summary_title.is_none()
                    && let Some(title) = parsed
                        .get("summary")
                        .and_then(Value::as_str)
                        .and_then(non_empty)
                {
                    summary_title = Some(title);
                }
            }
            "ai-title" => {
                stats.title_rows += 1;
                if ai_title.is_none()
                    && let Some(title) = parsed
                        .get("aiTitle")
                        .and_then(Value::as_str)
                        .and_then(non_empty)
                {
                    ai_title = Some(title);
                }
            }
            "system" => {
                stats.system_rows += 1;
                *ignored_types.entry("system".to_string()).or_default() += 1;
            }
            other => {
                stats.ignored_rows += 1;
                let key = if other.is_empty() {
                    "<missing>".to_string()
                } else {
                    other.to_string()
                };
                *ignored_types.entry(key).or_default() += 1;
            }
        }
    }

    let mut warnings: Vec<String> = Vec::new();
    let distinct_session_ids = session_counts.len();
    let inline_id = session_counts
        .iter()
        .fold(None::<&(String, u64)>, |best, cur| match best {
            // First occurrence wins ties (strictly greater replaces).
            Some(b) if b.1 >= cur.1 => Some(b),
            _ => Some(cur),
        })
        .map(|(id, _)| id.clone());
    if distinct_session_ids > 1 {
        let sample: Vec<&str> = session_counts
            .iter()
            .take(3)
            .map(|(id, _)| id.as_str())
            .collect();
        warnings.push(format!(
            "{label}: {distinct_session_ids} distinct sessionId values in one file ({sample:?}); using the most frequent `{}`",
            inline_id.as_deref().unwrap_or("")
        ));
    }

    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .map(str::trim)
        .filter(|stem| !stem.is_empty())
        .map(str::to_string);
    let raw_session_id = match inline_id.or(stem) {
        Some(id) => id,
        None => {
            let fallback = format!("claude-{}", short_hash(label.as_bytes()));
            warnings.push(format!(
                "{label}: no in-line sessionId and empty file stem; using synthetic session id `{fallback}`"
            ));
            fallback
        }
    };
    let session_id = if raw_session_id.chars().count() > MAX_ID {
        let hashed = format!("cl_{}", short_hash(raw_session_id.as_bytes()));
        warnings.push(format!(
            "{label}: sessionId exceeded {MAX_ID} chars and was hashed to `{hashed}`"
        ));
        hashed
    } else {
        raw_session_id.clone()
    };

    let mut builder = Builder {
        session_id: session_id.clone(),
        stats,
        warnings,
        messages: Vec::new(),
        events: Vec::new(),
        pending_tools: HashMap::new(),
        seen_message_ids: HashSet::new(),
        seen_local_ids: HashSet::new(),
        created_at: 0,
        updated_at: 0,
        first_user_text: None,
        first_bad_line,
        unpaired_tool_results: 0,
        missing_tool_use_ids: 0,
    };
    for (line_no, value) in &rows {
        builder.process_line(*line_no, value);
    }

    if builder.stats.bad_lines > 0 {
        let first = builder.first_bad_line.unwrap_or(0);
        builder.warnings.push(format!(
            "{label}: {} malformed or non-JSON line(s) skipped (first at line {first})",
            builder.stats.bad_lines
        ));
    }
    let skipped_meta = builder.stats.meta_rows_skipped;
    let skipped_compact = builder.stats.compact_rows_skipped;
    if skipped_meta + skipped_compact > 0 {
        builder.warnings.push(format!(
            "{label}: skipped {skipped_meta} isMeta row(s) and {skipped_compact} isCompactSummary row(s)"
        ));
    }
    if builder.stats.sidechain_rows_skipped > 0 {
        builder.warnings.push(format!(
            "{label}: skipped {} sidechain row(s) (isSidechain=true; subagent content is not imported)",
            builder.stats.sidechain_rows_skipped
        ));
    }
    let ignored_total = builder.stats.ignored_rows + builder.stats.system_rows;
    if ignored_total > 0 {
        let mut types: Vec<(String, u64)> = ignored_types
            .iter()
            .map(|(ty, count)| (ty.clone(), *count))
            .collect();
        types.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let summary: Vec<String> = types
            .iter()
            .take(5)
            .map(|(ty, count)| format!("{ty}={count}"))
            .collect();
        builder.warnings.push(format!(
            "{label}: ignored {ignored_total} non-conversation line(s) (types: {})",
            summary.join(", ")
        ));
    }
    if builder.stats.missing_timestamp_rows > 0 {
        builder.warnings.push(format!(
            "{label}: {} row(s) had a missing or unparseable timestamp; timestamp 0 used",
            builder.stats.missing_timestamp_rows
        ));
    }
    if builder.unpaired_tool_results > 0 || builder.missing_tool_use_ids > 0 {
        builder.warnings.push(format!(
            "{label}: {} tool_result block(s) had no matching tool_use; {} tool id(s) were synthesized",
            builder.unpaired_tool_results, builder.missing_tool_use_ids
        ));
    }
    if builder.created_at == 0 && (!builder.messages.is_empty() || !builder.events.is_empty()) {
        builder.warnings.push(format!(
            "{label}: no parseable conversation timestamps; session timestamps default to 0"
        ));
    }

    let title = ai_title.or(summary_title).or_else(|| {
        builder
            .first_user_text
            .as_deref()
            .map(|text| text.trim().chars().take(80).collect::<String>())
            .map(|title| title.trim().to_string())
            .filter(|title| !title.is_empty())
    });

    ClaudeTranscript {
        path: path.to_path_buf(),
        session_id: builder.session_id.clone(),
        raw_session_id,
        cwd,
        title,
        messages: builder.messages,
        events: builder.events,
        created_at: builder.created_at,
        updated_at: builder.updated_at,
        warnings: builder.warnings,
        stats: builder.stats,
    }
}

// ---------------------------------------------------------------------------
// Timestamp parsing (ISO-8601 → Unix ms, no extra dependency)
// ---------------------------------------------------------------------------

/// Parse a transcript row's `timestamp` value: numeric ms or an ISO-8601
/// string (`2025-07-19T22:21:00.576Z`, `…+08:00`, fractional seconds).
pub fn parse_timestamp_value(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => number.as_i64().filter(|ms| *ms > 0),
        Value::String(text) => parse_iso8601_ms(text),
        _ => None,
    }
}

fn parse_iso8601_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    let bytes = s.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let number = |range: std::ops::Range<usize>| -> Option<i64> {
        let slice = s.get(range)?;
        if !slice.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        slice.parse::<i64>().ok()
    };
    let year = number(0..4)?;
    let month = number(5..7)?;
    let day = number(8..10)?;
    let hour = number(11..13)?;
    let minute = number(14..16)?;
    let second = number(17..19)?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let mut idx = 19;
    let mut millis = 0i64;
    if bytes.get(idx) == Some(&b'.') {
        idx += 1;
        let start = idx;
        while idx < bytes.len() && bytes[idx].is_ascii_digit() {
            idx += 1;
        }
        if idx == start {
            return None;
        }
        let frac = &s[start..idx];
        let mut digits: String = frac.chars().take(3).collect();
        while digits.len() < 3 {
            digits.push('0');
        }
        millis = digits.parse::<i64>().ok()?;
    }
    let mut offset_minutes = 0i64;
    let rest = &s[idx..];
    match rest {
        "" | "Z" | "z" => {}
        other => {
            let (sign, body) = if let Some(body) = other.strip_prefix('+') {
                (1i64, body)
            } else {
                (-1i64, other.strip_prefix('-')?)
            };
            let digits_only = |slice: &str| -> Option<i64> {
                if !slice.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                slice.parse::<i64>().ok()
            };
            let body_bytes = body.as_bytes();
            let (hours, minutes) = if body_bytes.len() == 5 && body_bytes[2] == b':' {
                (digits_only(&body[0..2])?, digits_only(&body[3..5])?)
            } else if body_bytes.len() == 4 {
                (digits_only(&body[0..2])?, digits_only(&body[2..4])?)
            } else {
                return None;
            };
            if hours > 23 || minutes > 59 {
                return None;
            }
            offset_minutes = sign * (hours * 60 + minutes);
        }
    }
    let days = days_from_civil(year, month as u32, day as u32);
    let seconds = days
        .checked_mul(86_400)?
        .checked_add(hour * 3600 + minute * 60 + second)?;
    let ms = seconds.checked_mul(1000)?.checked_add(millis)?;
    Some(ms - offset_minutes * 60_000)
}

/// Howard Hinnant's `days_from_civil`: days since 1970-01-01.
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if month > 2 {
        month as i64 - 3
    } else {
        month as i64 + 9
    };
    let doy = (153 * mp + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

// ---------------------------------------------------------------------------
// Import orchestration
// ---------------------------------------------------------------------------

fn file_mtime_ms(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|dur| dur.as_millis() as i64)
        .unwrap_or(0)
}

fn dedupe_transcripts(
    transcripts: Vec<ClaudeTranscript>,
    warnings: &mut Vec<String>,
) -> Vec<ClaudeTranscript> {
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
/// `ImportError::Runtime`; use [`import_claude_transcripts_async`] there.
pub fn import_claude_transcripts(
    root: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return Err(ImportError::Runtime(
            "import_claude_transcripts cannot be called inside a tokio runtime; use import_claude_transcripts_async"
                .to_string(),
        ));
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|err| ImportError::Runtime(err.to_string()))?;
    runtime.block_on(import_claude_transcripts_async(root, mysql_url, dry_run))
}

/// Async entry point. When `dry_run` is true the transcripts are only scanned
/// and counted; MySQL is not contacted and nothing is written.
pub async fn import_claude_transcripts_async(
    root: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    let start = Instant::now();
    let scan = scan_claude_transcripts(root)?;
    let mut warnings: Vec<String> = Vec::new();
    if scan.skipped_subagent_files > 0 {
        warnings.push(format!(
            "skipped {} subagent transcript file(s) under subagents/ (sidechains are not standalone sessions)",
            scan.skipped_subagent_files
        ));
    }
    let mut transcripts: Vec<ClaudeTranscript> = Vec::with_capacity(scan.files.len());
    for file in &scan.files {
        let bytes = std::fs::read(file)?;
        let content = String::from_utf8_lossy(&bytes);
        let transcript = parse_claude_transcript(file, &content);
        warnings.extend(transcript.warnings.iter().cloned());
        transcripts.push(transcript);
    }
    transcripts = dedupe_transcripts(transcripts, &mut warnings);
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
            Some(CLAUDE_AGENT.to_string()),
            MAX_AGENT,
            "agent",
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
            "flavor": "claude",
            "source": "claude-transcript",
            "file": transcript.path.display().to_string(),
        }));
        let fields = ImportedSessionFields {
            id: session_id.clone(),
            namespace: "default".to_string(),
            machine_id: None,
            tag: None,
            agent,
            model: None,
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

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{
        BerryEventPayload, Channel, EventIdInput, Origin, SourceKind, StreamKind, ToolKind,
        ToolStatus, derive_event_id,
    };
    use serde_json::{Value, json};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    const T0: i64 = 1_752_963_660_000;
    const T1: &str = "2025-07-19T22:21:01.000Z";
    const T2: &str = "2025-07-19T22:21:02.000Z";
    const T3: &str = "2025-07-19T22:21:03.000Z";
    const T4: &str = "2025-07-19T22:21:04.000Z";
    const T5: &str = "2025-07-19T22:21:05.000Z";

    fn expected_event_id(session_id: &str, item: &str, event_type: &str) -> String {
        derive_event_id(&EventIdInput {
            session_id,
            agent: None,
            native_session_id: None,
            native_turn_id: None,
            native_item_id: Some(item),
            event_type,
            revision: None,
        })
    }

    fn jsonl(rows: &[Value]) -> String {
        rows.iter()
            .map(|value| value.to_string())
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn unique_temp_dir(tag: &str) -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|dur| dur.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "berry-importer-claude-{tag}-{}-{:x}-{:x}",
            std::process::id(),
            nanos,
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn full_sample() -> String {
        let rows = vec![
            json!({"type":"summary","summary":"Fix the widget","leafUuid":"leaf-1"}),
            json!({
                "type":"user","sessionId":"sess-abc","cwd":"/work/proj","uuid":"u-1",
                "parentUuid":null,"isSidechain":false,"timestamp":"2025-07-19T22:21:00.000Z",
                "message":{"role":"user","content":"say lol"}
            }),
            json!({
                "type":"assistant","sessionId":"sess-abc","cwd":"/work/proj","uuid":"u-2",
                "parentUuid":"u-1","isSidechain":false,"timestamp":T1,
                "message":{"id":"msg_1","role":"assistant","content":[
                    {"type":"thinking","thinking":"let me think"},
                    {"type":"text","text":"Hello"},
                    {"type":"tool_use","id":"toolu_1","name":"Read",
                     "input":{"file_path":"/work/proj/a.txt"}}
                ]}
            }),
            json!({
                "type":"user","sessionId":"sess-abc","cwd":"/work/proj","uuid":"u-3",
                "parentUuid":"u-2","isSidechain":false,"timestamp":T2,
                "message":{"role":"user","content":[{
                    "type":"tool_result","tool_use_id":"toolu_1",
                    "content":[{"type":"text","text":"file body"}],"is_error":false
                }]}
            }),
            json!({
                "type":"assistant","sessionId":"sess-abc","cwd":"/work/proj","uuid":"u-4",
                "parentUuid":"u-3","isSidechain":false,"timestamp":T3,
                "message":{"id":"msg_2","role":"assistant","content":[
                    {"type":"tool_use","id":"toolu_2","name":"Bash",
                     "input":{"command":"ls"}}
                ]}
            }),
            json!({
                "type":"user","sessionId":"sess-abc","cwd":"/work/proj","uuid":"u-5",
                "parentUuid":"u-4","isSidechain":false,"timestamp":T4,
                "message":{"role":"user","content":[{
                    "type":"tool_result","tool_use_id":"toolu_2","content":"boom","is_error":true
                }]}
            }),
            json!({
                "type":"assistant","sessionId":"sess-abc","cwd":"/work/proj","uuid":"u-6",
                "parentUuid":"u-5","isSidechain":false,"timestamp":T5,
                "message":{"id":"msg_3","role":"assistant","content":[
                    {"type":"text","text":"All done"}
                ]}
            }),
            json!({"type":"user","sessionId":"sess-abc","uuid":"u-meta","isMeta":true,
                "timestamp":"2025-07-19T22:21:06.000Z",
                "message":{"role":"user","content":"meta prompt"}}),
            json!({"type":"user","sessionId":"sess-abc","uuid":"u-compact","isCompactSummary":true,
                "timestamp":"2025-07-19T22:21:07.000Z",
                "message":{"role":"user","content":"compacted summary"}}),
            json!({"type":"user","sessionId":"sess-abc","uuid":"u-side-u","isSidechain":true,
                "timestamp":"2025-07-19T22:21:08.000Z",
                "message":{"role":"user","content":"sidechain prompt"}}),
            json!({"type":"assistant","sessionId":"sess-abc","uuid":"u-side-a","isSidechain":true,
                "timestamp":"2025-07-19T22:21:09.000Z",
                "message":{"role":"assistant","content":[{"type":"text","text":"sidechain reply"}]}}),
            json!({"type":"system","sessionId":"sess-abc","uuid":"sys-1",
                "subtype":"stop_hook_summary","timestamp":"2025-07-19T22:21:10.000Z"}),
            json!({"type":"queue-operation","sessionId":"sess-abc","operation":"enqueue"}),
        ];
        // Blank line + a malformed JSON line to exercise tolerance.
        format!("{}\n\nthis is not json {{\n", jsonl(&rows))
    }

    #[test]
    fn parses_full_transcript_into_messages_and_replay_events() {
        let path = Path::new("/tmp/projects/proj-a/transcript.jsonl");
        let content = full_sample();
        let parsed = parse_claude_transcript(path, &content);

        assert_eq!(parsed.session_id, "sess-abc");
        assert_eq!(parsed.raw_session_id, "sess-abc");
        assert_eq!(parsed.cwd.as_deref(), Some("/work/proj"));
        assert_eq!(parsed.title.as_deref(), Some("Fix the widget"));
        assert_eq!(parsed.created_at, T0);
        assert_eq!(
            parsed.updated_at,
            parse_iso8601_ms(T5).unwrap(),
            "updated_at is the latest conversation timestamp"
        );

        let stats = &parsed.stats;
        assert_eq!(stats.lines_total, 14);
        assert_eq!(stats.lines_parsed, 13);
        assert_eq!(stats.bad_lines, 1);
        assert_eq!(stats.user_rows, 6);
        assert_eq!(stats.assistant_rows, 4);
        assert_eq!(stats.summary_rows, 1);
        assert_eq!(stats.title_rows, 0);
        assert_eq!(stats.system_rows, 1);
        assert_eq!(stats.ignored_rows, 1);
        assert_eq!(stats.meta_rows_skipped, 1);
        assert_eq!(stats.compact_rows_skipped, 1);
        assert_eq!(stats.sidechain_rows_skipped, 2);
        assert_eq!(stats.missing_timestamp_rows, 0);
        assert_eq!(stats.user_messages, 1);
        assert_eq!(stats.assistant_messages, 2);
        assert_eq!(stats.tool_starts, 2);
        assert_eq!(stats.tool_results, 2);

        // --- projected messages ---------------------------------------------
        assert_eq!(parsed.messages.len(), 3);
        let ids: Vec<i64> = parsed.messages.iter().map(|m| m.seq).collect();
        assert_eq!(ids, vec![1, 2, 3]);
        assert_eq!(parsed.messages[0].role, "user");
        assert_eq!(
            parsed.messages[0].content,
            json!({"type": "text", "text": "say lol"})
        );
        assert_eq!(parsed.messages[0].local_id.as_deref(), Some("claude:u-1"));
        assert_eq!(parsed.messages[0].created_at, T0);
        assert_eq!(parsed.messages[0].id, make_message_id("sess-abc", "u-1"));

        assert_eq!(parsed.messages[1].role, "assistant");
        assert_eq!(
            parsed.messages[1].content,
            json!({"type": "text", "text": "Hello"})
        );
        assert_eq!(parsed.messages[1].local_id.as_deref(), Some("claude:u-2"));
        assert_eq!(parsed.messages[1].created_at, parse_iso8601_ms(T1).unwrap());
        assert_eq!(parsed.messages[1].id, make_message_id("sess-abc", "u-2"));

        assert_eq!(parsed.messages[2].role, "assistant");
        assert_eq!(
            parsed.messages[2].content,
            json!({"type": "text", "text": "All done"})
        );
        assert_eq!(parsed.messages[2].local_id.as_deref(), Some("claude:u-6"));
        assert_eq!(parsed.messages[2].id, make_message_id("sess-abc", "u-6"));

        // --- replay events ---------------------------------------------------
        assert_eq!(parsed.events.len(), 7);
        let types: Vec<&str> = parsed.events.iter().map(|e| e.event_type()).collect();
        assert_eq!(
            types,
            vec![
                "message.settled",
                "thinking.settled",
                "tool.started",
                "tool.completed",
                "tool.started",
                "tool.failed",
                "message.settled",
            ]
        );
        for event in &parsed.events {
            assert_eq!(event.session_id, "sess-abc");
            assert_eq!(event.origin, Some(Origin::Replay));
            assert_eq!(event.channel, Channel::Transcript);
            assert_eq!(event.source.kind, SourceKind::Agent);
            assert_eq!(event.source.agent.as_deref(), Some("claude"));
            assert_eq!(event.source.backend.as_deref(), Some("claude-transcript"));
            assert_eq!(event.turn_id, None);
            assert_eq!(event.epoch, None);
            assert_eq!(event.seq, None);
        }

        let settled = &parsed.events[0];
        assert_eq!(
            settled.event_id,
            expected_event_id("sess-abc", "u-2", "message.settled")
        );
        assert_eq!(settled.timestamp, parse_iso8601_ms(T1).unwrap());
        assert_eq!(settled.source.native_item_id.as_deref(), Some("u-2"));
        match &settled.payload {
            BerryEventPayload::MessageSettled {
                stream,
                item_id,
                final_text,
                supersedes_stream_id,
            } => {
                assert_eq!(stream.stream_id, "legacy-claude-u-2");
                assert_eq!(stream.kind, StreamKind::Text);
                assert_eq!(item_id.as_deref(), Some("u-2"));
                assert_eq!(final_text, "Hello");
                assert!(supersedes_stream_id.is_none());
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        let thinking = &parsed.events[1];
        assert_eq!(
            thinking.event_id,
            expected_event_id("sess-abc", "u-2", "thinking.settled")
        );
        assert_eq!(thinking.timestamp, parse_iso8601_ms(T1).unwrap());
        match &thinking.payload {
            BerryEventPayload::ThinkingSettled {
                stream,
                item_id,
                final_text,
                ..
            } => {
                assert_eq!(stream.stream_id, "legacy-claude-u-2-thinking");
                assert_eq!(stream.kind, StreamKind::Reasoning);
                assert_eq!(item_id.as_deref(), Some("u-2"));
                assert_eq!(final_text, "let me think");
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        let read_start = &parsed.events[2];
        assert_eq!(
            read_start.event_id,
            expected_event_id("sess-abc", "toolu_1", "tool.started")
        );
        assert_eq!(read_start.correlation_id.as_deref(), Some("toolu_1"));
        assert_eq!(read_start.timestamp, parse_iso8601_ms(T1).unwrap());
        match &read_start.payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "toolu_1");
                assert_eq!(tool.native_call_id.as_deref(), Some("toolu_1"));
                assert_eq!(tool.name.as_deref(), Some("Read"));
                assert_eq!(tool.kind, ToolKind::Read);
                assert_eq!(tool.status, ToolStatus::InProgress);
                assert_eq!(tool.input, Some(json!({"file_path": "/work/proj/a.txt"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        let read_done = &parsed.events[3];
        assert_eq!(
            read_done.event_id,
            expected_event_id("sess-abc", "toolu_1", "tool.completed")
        );
        assert_eq!(read_done.correlation_id.as_deref(), Some("toolu_1"));
        assert_eq!(read_done.timestamp, parse_iso8601_ms(T2).unwrap());
        match &read_done.payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "toolu_1");
                assert_eq!(tool.name.as_deref(), Some("Read"));
                assert_eq!(tool.kind, ToolKind::Read);
                assert_eq!(tool.status, ToolStatus::Completed);
                assert_eq!(tool.output, Some(json!("file body")));
                assert!(tool.error.is_none());
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        let bash_start = &parsed.events[4];
        assert_eq!(bash_start.timestamp, parse_iso8601_ms(T3).unwrap());
        match &bash_start.payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "toolu_2");
                assert_eq!(tool.name.as_deref(), Some("Bash"));
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(tool.input, Some(json!({"command": "ls"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        let bash_failed = &parsed.events[5];
        assert_eq!(
            bash_failed.event_id,
            expected_event_id("sess-abc", "toolu_2", "tool.failed")
        );
        assert_eq!(bash_failed.timestamp, parse_iso8601_ms(T4).unwrap());
        match &bash_failed.payload {
            BerryEventPayload::ToolFailed { tool } => {
                assert_eq!(tool.call_id, "toolu_2");
                assert_eq!(tool.name.as_deref(), Some("Bash"));
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(tool.status, ToolStatus::Failed);
                assert_eq!(tool.output, Some(json!("boom")));
                assert_eq!(tool.error.as_deref(), Some("boom"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        let done = &parsed.events[6];
        assert_eq!(
            done.event_id,
            expected_event_id("sess-abc", "u-6", "message.settled")
        );
        assert_eq!(done.timestamp, parse_iso8601_ms(T5).unwrap());
        match &done.payload {
            BerryEventPayload::MessageSettled {
                stream, final_text, ..
            } => {
                assert_eq!(stream.stream_id, "legacy-claude-u-6");
                assert_eq!(final_text, "All done");
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // Aggregated diagnostics.
        let warnings = &parsed.warnings;
        assert!(
            warnings
                .iter()
                .any(|w| w.contains("malformed or non-JSON line(s) skipped (first at line 15)")),
            "warnings: {warnings:?}"
        );
        assert!(
            warnings
                .iter()
                .any(|w| w.contains("skipped 1 isMeta row(s) and 1 isCompactSummary row(s)")),
            "warnings: {warnings:?}"
        );
        assert!(
            warnings
                .iter()
                .any(|w| w.contains("skipped 2 sidechain row(s)")),
            "warnings: {warnings:?}"
        );
        assert!(
            warnings
                .iter()
                .any(|w| w.contains("ignored 2 non-conversation line(s)")),
            "warnings: {warnings:?}"
        );

        // Parsing is deterministic: ids and event ids are stable across runs.
        let again = parse_claude_transcript(path, &content);
        assert_eq!(
            parsed
                .messages
                .iter()
                .map(|m| m.id.clone())
                .collect::<Vec<_>>(),
            again
                .messages
                .iter()
                .map(|m| m.id.clone())
                .collect::<Vec<_>>()
        );
        assert_eq!(
            parsed
                .events
                .iter()
                .map(|e| e.event_id.clone())
                .collect::<Vec<_>>(),
            again
                .events
                .iter()
                .map(|e| e.event_id.clone())
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn session_id_uses_majority_inline_value_and_warns_on_conflict() {
        let content = jsonl(&[
            json!({"type":"user","sessionId":"major-sess","uuid":"a","timestamp":T1,
                "message":{"role":"user","content":"one"}}),
            json!({"type":"assistant","sessionId":"minor-sess","uuid":"b","timestamp":T2,
                "message":{"role":"assistant","content":[{"type":"text","text":"two"}]}}),
            json!({"type":"user","sessionId":"major-sess","uuid":"c","timestamp":T3,
                "message":{"role":"user","content":"three"}}),
        ]);
        let parsed = parse_claude_transcript(Path::new("/tmp/p/x.jsonl"), &content);
        assert_eq!(parsed.session_id, "major-sess");
        assert!(
            parsed
                .warnings
                .iter()
                .any(|w| w.contains("2 distinct sessionId values") && w.contains("major-sess")),
            "warnings: {:?}",
            parsed.warnings
        );

        // Ties break by first occurrence.
        let tie = jsonl(&[
            json!({"type":"user","sessionId":"first-sess","uuid":"a","timestamp":T1,
                "message":{"role":"user","content":"one"}}),
            json!({"type":"user","sessionId":"second-sess","uuid":"b","timestamp":T2,
                "message":{"role":"user","content":"two"}}),
        ]);
        let parsed_tie = parse_claude_transcript(Path::new("/tmp/p/y.jsonl"), &tie);
        assert_eq!(parsed_tie.session_id, "first-sess");
    }

    #[test]
    fn session_id_falls_back_to_file_stem() {
        let content = jsonl(&[json!({
            "type":"user","uuid":"a","timestamp":T1,
            "message":{"role":"user","content":"no sessionId here"}
        })]);
        let parsed =
            parse_claude_transcript(Path::new("/tmp/projects/project-a/abc-123.jsonl"), &content);
        assert_eq!(parsed.session_id, "abc-123");
        assert_eq!(parsed.raw_session_id, "abc-123");
        assert!(
            !parsed
                .warnings
                .iter()
                .any(|w| w.contains("distinct sessionId"))
        );
    }

    #[test]
    fn oversized_session_id_is_hashed_with_warning() {
        let long_id = "s".repeat(80);
        let content = jsonl(&[json!({
            "type":"user","sessionId": long_id,"uuid":"a","timestamp":T1,
            "message":{"role":"user","content":"hi"}
        })]);
        let parsed = parse_claude_transcript(Path::new("/tmp/p/dup.jsonl"), &content);
        assert_eq!(parsed.raw_session_id, long_id);
        assert!(parsed.session_id.starts_with("cl_"));
        assert_eq!(parsed.session_id.len(), 35);
        assert!(parsed.session_id.chars().count() <= 64);
        assert!(
            parsed
                .warnings
                .iter()
                .any(|w| w.contains("exceeded 64 chars") && w.contains("hashed")),
            "warnings: {:?}",
            parsed.warnings
        );
        // Deterministic across runs.
        let again = parse_claude_transcript(Path::new("/tmp/p/dup.jsonl"), &content);
        assert_eq!(parsed.session_id, again.session_id);
    }

    #[test]
    fn title_prefers_ai_title_then_summary_then_first_user_text() {
        let ai = jsonl(&[
            json!({"type":"summary","summary":"Summary title","leafUuid":"l"}),
            json!({"type":"ai-title","aiTitle":"AI title","sessionId":"s1"}),
            json!({"type":"user","sessionId":"s1","uuid":"u1","timestamp":T1,
                "message":{"role":"user","content":"first prompt"}}),
        ]);
        let parsed = parse_claude_transcript(Path::new("/tmp/p/ai.jsonl"), &ai);
        assert_eq!(parsed.title.as_deref(), Some("AI title"));
        assert_eq!(parsed.stats.summary_rows, 1);
        assert_eq!(parsed.stats.title_rows, 1);

        let summary_only = jsonl(&[
            json!({"type":"summary","summary":"Summary title","leafUuid":"l"}),
            json!({"type":"user","sessionId":"s1","uuid":"u1","timestamp":T1,
                "message":{"role":"user","content":"first prompt"}}),
        ]);
        let parsed = parse_claude_transcript(Path::new("/tmp/p/sum.jsonl"), &summary_only);
        assert_eq!(parsed.title.as_deref(), Some("Summary title"));

        let long_prompt = "p".repeat(120);
        let fallback = jsonl(&[json!({
            "type":"user","sessionId":"s1","uuid":"u1","timestamp":T1,
            "message":{"role":"user","content": long_prompt}
        })]);
        let parsed = parse_claude_transcript(Path::new("/tmp/p/fb.jsonl"), &fallback);
        let expected = "p".repeat(80);
        assert_eq!(parsed.title.as_deref(), Some(expected.as_str()));
    }

    #[test]
    fn tool_names_map_to_unified_kinds() {
        assert_eq!(map_tool_name("Read"), ToolKind::Read);
        assert_eq!(map_tool_name("Edit"), ToolKind::Edit);
        assert_eq!(map_tool_name("Write"), ToolKind::Edit);
        assert_eq!(map_tool_name("MultiEdit"), ToolKind::Edit);
        assert_eq!(map_tool_name("Bash"), ToolKind::Execute);
        assert_eq!(map_tool_name("Grep"), ToolKind::Search);
        assert_eq!(map_tool_name("Glob"), ToolKind::Search);
        assert_eq!(map_tool_name("WebFetch"), ToolKind::Fetch);
        assert_eq!(map_tool_name("Task"), ToolKind::Subagent);
        assert_eq!(map_tool_name("Agent"), ToolKind::Subagent);
        assert_eq!(map_tool_name("LS"), ToolKind::Other);
        assert_eq!(map_tool_name(""), ToolKind::Other);
    }

    #[test]
    fn unpaired_tool_result_still_emits_completed_with_warning() {
        let content = jsonl(&[json!({
            "type":"user","sessionId":"s1","uuid":"u1","timestamp":T1,
            "message":{"role":"user","content":[{
                "type":"tool_result","tool_use_id":"ghost","content":"orphan output","is_error":false
            }]}
        })]);
        let parsed = parse_claude_transcript(Path::new("/tmp/p/orphan.jsonl"), &content);
        assert!(parsed.messages.is_empty());
        assert_eq!(parsed.events.len(), 1);
        assert_eq!(parsed.events[0].event_type(), "tool.completed");
        match &parsed.events[0].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "ghost");
                assert_eq!(tool.name, None);
                assert_eq!(tool.kind, ToolKind::Other);
                assert_eq!(tool.output, Some(json!("orphan output")));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert!(
            parsed
                .warnings
                .iter()
                .any(|w| w.contains("had no matching tool_use")),
            "warnings: {:?}",
            parsed.warnings
        );
    }

    #[test]
    fn timestamp_parser_handles_iso_forms_and_numbers() {
        assert_eq!(
            parse_timestamp_value(&json!("2025-07-19T22:21:00.000Z")),
            Some(1_752_963_660_000)
        );
        assert_eq!(
            parse_timestamp_value(&json!("2025-07-19T22:21:00Z")),
            Some(1_752_963_660_000)
        );
        assert_eq!(
            parse_timestamp_value(&json!("2025-07-19T22:21:00.576Z")),
            Some(1_752_963_660_576)
        );
        assert_eq!(
            parse_timestamp_value(&json!("2025-07-19T22:21:00.123456Z")),
            Some(1_752_963_660_123)
        );
        assert_eq!(
            parse_timestamp_value(&json!("2025-07-19T22:21:00+08:00")),
            Some(1_752_934_860_000)
        );
        assert_eq!(
            parse_timestamp_value(&json!("2025-07-19T22:21:00-05:30")),
            Some(1_752_983_460_000)
        );
        assert_eq!(
            parse_timestamp_value(&json!("2024-02-29T00:00:00Z")),
            Some(1_709_164_800_000)
        );
        assert_eq!(
            parse_timestamp_value(&json!(1_752_963_660_000i64)),
            Some(1_752_963_660_000)
        );
        assert_eq!(parse_timestamp_value(&json!("not a timestamp")), None);
        assert_eq!(parse_timestamp_value(&json!("")), None);
        assert_eq!(parse_timestamp_value(&json!(0)), None);
        assert_eq!(parse_timestamp_value(&Value::Null), None);
    }

    #[test]
    fn missing_timestamps_and_odd_blocks_are_tolerated() {
        let content = jsonl(&[
            json!({
                "type":"user","sessionId":"s1","uuid":"u1",
                "message":{"role":"user","content":[{"type":"text","text":"array text"}]}
            }),
            json!({
                "type":"assistant","sessionId":"s1","uuid":"u2","timestamp":"bogus",
                "message":{"role":"assistant","content":[{"type":"image","whatever":true}]}
            }),
            json!({"type":"assistant","sessionId":"s1","uuid":"u3","timestamp":T1}),
            json!({"type":"user","sessionId":"s1","uuid":"u4","timestamp":T1,
                "message":{"role":"user","content":{"weird":true}}}),
        ]);
        let parsed = parse_claude_transcript(Path::new("/tmp/p/odd.jsonl"), &content);
        assert_eq!(parsed.messages.len(), 1);
        assert_eq!(
            parsed.messages[0].content,
            json!({"type": "text", "text": "array text"})
        );
        assert_eq!(parsed.messages[0].created_at, 0);
        assert_eq!(parsed.stats.missing_timestamp_rows, 2);
        assert_eq!(parsed.stats.ignored_blocks, 2);
        assert_eq!(parsed.stats.ignored_rows, 1);
        assert!(parsed.events.is_empty());
        assert!(
            parsed
                .warnings
                .iter()
                .any(|w| w.contains("missing or unparseable timestamp")),
            "warnings: {:?}",
            parsed.warnings
        );
    }

    #[test]
    fn scan_recurses_and_skips_subagents_and_non_jsonl() {
        let root = unique_temp_dir("scan");
        std::fs::create_dir_all(root.join("project-a/nested")).unwrap();
        std::fs::create_dir_all(root.join("project-b/session-x/subagents")).unwrap();
        std::fs::write(root.join("project-a/s1.jsonl"), "").unwrap();
        std::fs::write(root.join("project-a/nested/s2.jsonl"), "").unwrap();
        std::fs::write(root.join("project-a/notes.txt"), "").unwrap();
        std::fs::write(root.join("project-b/s3.jsonl"), "").unwrap();
        std::fs::write(root.join("project-b/session-x/subagents/agent-1.jsonl"), "").unwrap();
        std::fs::write(root.join("project-b/session-x/subagents/agent-2.jsonl"), "").unwrap();
        std::fs::write(
            root.join("project-b/session-x/subagents/agent-2.meta.json"),
            "{}",
        )
        .unwrap();

        let scan = scan_claude_transcripts(&root).unwrap();
        let relative: Vec<String> = scan
            .files
            .iter()
            .map(|p| {
                p.strip_prefix(&root)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert_eq!(
            relative,
            vec![
                "project-a/nested/s2.jsonl",
                "project-a/s1.jsonl",
                "project-b/s3.jsonl"
            ]
        );
        assert_eq!(scan.skipped_subagent_files, 2);

        let missing = root.join("does-not-exist");
        let err = scan_claude_transcripts(&missing).unwrap_err();
        assert!(matches!(err, ImportError::Io(_)));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn duplicate_session_ids_keep_newest_transcript_in_dry_run() {
        let root = unique_temp_dir("dedupe");
        std::fs::create_dir_all(root.join("a")).unwrap();
        std::fs::create_dir_all(root.join("b")).unwrap();
        let older = root.join("a/same.jsonl");
        let newer = root.join("b/same.jsonl");
        let line = jsonl(&[json!({
            "type":"user","sessionId":"dup-sess","uuid":"u1","timestamp":T1,
            "message":{"role":"user","content":"hello"}
        })]);
        std::fs::write(&older, &line).unwrap();
        std::fs::write(&newer, &line).unwrap();
        let old_time = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let new_time = UNIX_EPOCH + Duration::from_secs(1_700_000_100);
        std::fs::File::options()
            .write(true)
            .open(&older)
            .unwrap()
            .set_modified(old_time)
            .unwrap();
        std::fs::File::options()
            .write(true)
            .open(&newer)
            .unwrap()
            .set_modified(new_time)
            .unwrap();

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let report = rt
            .block_on(import_claude_transcripts_async(
                &root,
                "mysql://root:root@127.0.0.1:1/unused",
                true,
            ))
            .unwrap();
        assert!(report.dry_run);
        assert_eq!(report.files_total, Some(2));
        assert_eq!(report.sessions_total, 1);
        assert!(
            report.warnings.iter().any(|w| {
                w.contains("duplicate session id `dup-sess`")
                    && w.contains(&older.display().to_string())
            }),
            "warnings: {:?}",
            report.warnings
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn dry_run_rejects_nested_runtime_for_sync_facade() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let err = rt
            .block_on(async {
                import_claude_transcripts(
                    Path::new("/tmp/does-not-matter"),
                    "mysql://root:root@127.0.0.1:1/x",
                    true,
                )
            })
            .unwrap_err();
        assert!(matches!(err, ImportError::Runtime(_)));
    }
}
