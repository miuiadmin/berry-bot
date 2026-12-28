//! Codex local rollout/transcript importer (K-05 first slice).
//!
//! Scans a root directory (the CLI passes `~/.codex/sessions`) recursively for
//! `*.jsonl` rollout transcripts (`YYYY/MM/DD/rollout-*.jsonl`) and imports
//! them into the Berry MySQL store using the same session / message / replay
//! event semantics as [`crate::claude_transcript`] and [`crate::import`].
//!
//! ## File format (as written by Codex CLI rollouts)
//!
//! One JSON object per line: `{"timestamp": "<ISO-8601>", "type": "...",
//! "payload": {...}}` where `type` is `session_meta`, `turn_context`,
//! `response_item`, `event_msg` (plus `compacted`, which is ignored).
//!
//! * `session_meta`: `payload.id`, `cwd`, `originator`, `cli_version`,
//!   `source` (an object carrying `subagent` marks a subagent rollout, which is
//!   skipped like the legacy TS reader does). One file = one session.
//! * `turn_context`: updates the session `cwd` / `model` (last non-empty value
//!   wins) and supplies the model stamped on `usage.updated` events.
//! * `response_item` (`payload.type`):
//!   - `message` (role `user` / `assistant`): text from block `text` /
//!     `input_text` / `output_text` or a bare string. `developer` and other
//!     roles are ignored. `user` messages that are Codex-injected context
//!     (`# AGENTS.md instructions…` or a whole `<environment_context>…</…>`
//!     block) are ignored, matching `shouldIgnoreInjectedResponseUserMessage`.
//!   - `reasoning`: text from `summary` / `content` blocks (or `text` /
//!     `message`) → `thinking.settled`; encrypted-only reasoning yields
//!     nothing.
//!   - `function_call`, `custom_tool_call`, `tool_search_call`,
//!     `local_shell_call`: → `tool.started` (arguments parsed from a JSON
//!     string when possible).
//!   - `function_call_output`, `custom_tool_call_output`,
//!     `tool_search_output`, `local_shell_call_output`: → `tool.completed` /
//!     `tool.failed`.
//!   - `web_search_call`: `tool.started` + `tool.completed` (or `tool.failed`)
//!     with a deterministic synthetic call id (`web-search-line-N` when the
//!     row carries no call id).
//!   - anything else is ignored and aggregated into a warning.
//! * `event_msg` (`payload.type`):
//!   - `user_message` / `agent_message`: user / assistant text (mirrored with
//!     the `response_item` copy — see dedupe below).
//!   - `token_count` (`payload.info`): → `usage.updated` (prefers
//!     `last_token_usage` over `total_token_usage`, mapping
//!     input/output/cached/reasoning/total/context tokens, `model_context_window`
//!     and the current turn model; zero-usage or empty-info rows are skipped).
//!   - `exec_command_begin` / `exec_command_end`: → `tool.started` / result
//!     with name `CodexBash`, skipped when a `response_item` tool call with the
//!     same `call_id` exists in the file (no duplicate tool events).
//!   - `task_started` / `turn_started` / `turn_complete` / `task_complete` /
//!     `task_failed` / `turn_aborted`, `agent_reasoning(_delta)`,
//!     `patch_apply_*`, `mcp_tool_call_*`, `web_search_*`,
//!     `context_compacted`, `thread_*`: recorded in stats only, no events
//!     (Codex history uses message/tool events; turn lifecycle is not
//!     replayed). `mcp_tool_call_end` invocation `change_title` is still read
//!     for the session title.
//!   - anything else is ignored and aggregated into a warning.
//!
//! ## Mirrored-message dedupe
//!
//! Codex writes a single operator turn / assistant reply twice: once as
//! `event_msg` and once as `response_item`. The importer mirrors the legacy
//! `deduplicateCodexTranscriptMessages` state machine:
//!
//! * an `event_msg` user message replaces an adjacent mirrored
//!   `response_item` user copy (the `event_msg` copy always wins), and drops
//!   any later `response_item` user copy of the most recent `event_msg` user
//!   message;
//! * an adjacent mirrored `event_msg` / `response_item` pair (user or
//!   assistant) is collapsed to whichever arrived first (for the assistant
//!   mirror, which is normally `event_msg` then `response_item`, the
//!   `event_msg` copy is kept);
//! * adjacent identical messages from the same source are two real turns and
//!   are kept;
//! * any non-message entry (thinking / tool / usage) breaks adjacency and
//!   resets the "recent event user message" marker.
//!
//! ## Failure classification for tool results
//!
//! The legacy reader never marks Codex tool results failed; this importer
//! marks `tool.failed` only on explicit evidence, otherwise `tool.completed`
//! with the output preserved as-is:
//!
//! 1. payload flags: `is_error` / `isError` truthy, a non-empty `error`, or
//!    `status` in `failed|error|cancelled|canceled|declined|interrupted`;
//! 2. output object / JSON string: `success == false`, non-empty `error`,
//!    `exit_code` / `exitCode` non-zero (top-level or under `metadata`), or a
//!    failing `status`; for a JSON string wrapping a further `output` string
//!    the inner text is checked with rule 3;
//! 3. plain text: a `Process exited with code <n>` / `Exit code: <n>` line
//!    with `n != 0`, or the first non-empty line starting with `Error:` or
//!    `apply_patch verification failed`.
//!
//! `exec_command_end` uses the legacy projection rule (`status` failed /
//! cancelled / declined / interrupted, non-zero `exit_code`, or an `error`).
//!
//! ## Ids and event semantics
//!
//! * Session id = first `session_meta.payload.id`; otherwise the UUID embedded
//!   in the file name, otherwise the file stem, otherwise `codex-<16hex>`.
//!   Ids over 64 chars are hashed to `cx_<32hex>` with a warning.
//! * Message id = `cdm_<32hex>` = sha256(session_id, item_key); `local_id` =
//!   `codex:<item_key>` where `item_key` is the item's native `id` when
//!   present, otherwise `line-<N>`.
//! * Event ids are derived with `berry_protocol::derive_event_id` from
//!   `(session_id, native_item_id = call_id or item_key, event_type)`, so a
//!   re-run dedupes every event; event `seq` is assigned by the store.
//! * Every emitted event is history: `origin = replay`, `source.kind = agent`,
//!   `source.agent = "codex"`, `source.backend = "codex-transcript"`,
//!   `channel = transcript`, `turn_id = None`, `timestamp` = the row's
//!   ISO-8601 timestamp in ms (missing timestamps carry the previous row's
//!   timestamp, or 0 before the first valid one).
//! * Title = latest `change_title` title if present, else the first user text
//!   truncated to 80 chars.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Instant;

use berry_protocol::{
    BERRY_EVENT_SCHEMA_VERSION, BerryEvent, BerryEventPayload, Channel, EventIdInput, EventSource,
    Origin, SourceKind, StreamRef, ToolCallRecord, ToolKind, ToolStatus, UsageRecord,
    derive_event_id,
};
use berry_store::{NewMessage, Store};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::claude_transcript::parse_timestamp_value;
use crate::decode::{join_parts, non_empty, output_preview, truthy};
use crate::import::{
    ImportedSessionFields, MAX_AGENT, MAX_CWD, MAX_ID, MAX_LOCAL_ID, MAX_MODEL, MAX_TITLE,
    ensure_imported_session, fit_optional, record_event_outcomes,
    restore_imported_session_updated_at,
};
use crate::{ImportError, ImportReport};

/// `source.agent` stamped on every imported Codex event.
pub const CODEX_AGENT: &str = "codex";
/// `source.backend` stamped on every imported Codex event.
pub const CODEX_BACKEND: &str = "codex-transcript";

/// Result of [`scan_codex_transcripts`].
#[derive(Debug, Clone, Default)]
pub struct CodexScanResult {
    /// `*.jsonl` transcript files, sorted by path (deterministic order).
    pub files: Vec<PathBuf>,
}

/// Per-file parsing counters (diagnostics + tests).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CodexLineStats {
    pub lines_total: u64,
    pub lines_parsed: u64,
    pub bad_lines: u64,
    pub session_meta_rows: u64,
    pub turn_context_rows: u64,
    pub compacted_rows: u64,
    pub response_items: u64,
    pub response_messages: u64,
    pub response_reasoning: u64,
    pub reasoning_empty: u64,
    pub function_calls: u64,
    pub function_call_outputs: u64,
    pub custom_tool_calls: u64,
    pub custom_tool_call_outputs: u64,
    pub tool_search_calls: u64,
    pub tool_search_outputs: u64,
    pub web_search_calls: u64,
    pub local_shell_calls: u64,
    pub injected_user_messages_ignored: u64,
    pub ignored_roles: u64,
    pub event_messages: u64,
    pub user_message_events: u64,
    pub agent_message_events: u64,
    pub token_count_events: u64,
    pub token_count_empty: u64,
    pub usage_skipped_zero: u64,
    pub lifecycle_events: u64,
    pub agent_reasoning_events: u64,
    pub exec_command_events: u64,
    pub exec_command_deduped: u64,
    pub ignored_rows: u64,
    pub ignored_response_items: u64,
    pub ignored_event_msgs: u64,
    pub missing_timestamp_rows: u64,
    pub deduplicated_messages: u64,
    pub user_messages: u64,
    pub assistant_messages: u64,
    pub thinking_messages: u64,
    pub tool_starts: u64,
    pub tool_results: u64,
    pub usage_events: u64,
    pub unpaired_tool_results: u64,
    pub missing_call_ids: u64,
}

/// One projected `messages` row extracted from a Codex transcript.
#[derive(Debug, Clone, PartialEq)]
pub struct CodexProjectedMessage {
    pub id: String,
    pub role: String,
    pub seq: i64,
    pub local_id: Option<String>,
    pub content: Value,
    pub created_at: i64,
}

/// One parsed Codex transcript file (one session).
#[derive(Debug, Clone)]
pub struct CodexTranscript {
    pub path: PathBuf,
    /// Session id actually imported (≤64 chars; hashed when the raw id was
    /// longer).
    pub session_id: String,
    /// Session id before hashing (in-line value, filename UUID or stem).
    pub raw_session_id: String,
    /// True when `session_meta.payload.source` declares a subagent rollout;
    /// the importer skips these files.
    pub is_subagent: bool,
    pub cwd: Option<String>,
    pub model: Option<String>,
    pub originator: Option<String>,
    pub cli_version: Option<String>,
    pub title: Option<String>,
    pub messages: Vec<CodexProjectedMessage>,
    /// Replay events in transcript order (ids deterministic, store assigns
    /// `seq`).
    pub events: Vec<BerryEvent>,
    /// Earliest valid row timestamp (0 when none).
    pub created_at: i64,
    /// Latest valid row timestamp (0 when none).
    pub updated_at: i64,
    /// Aggregated diagnostics for this file.
    pub warnings: Vec<String>,
    pub stats: CodexLineStats,
}

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

/// Recursively find `*.jsonl` rollouts under `root`.
///
/// Symlinks are not followed. Files are sorted by path so import order is
/// deterministic.
pub fn scan_codex_transcripts(root: &Path) -> Result<CodexScanResult, ImportError> {
    match std::fs::metadata(root) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => {
            return Err(ImportError::Runtime(format!(
                "codex transcript root is not a directory: {}",
                root.display()
            )));
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(ImportError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("codex transcript root not found: {}", root.display()),
            )));
        }
        Err(err) => return Err(ImportError::Io(err)),
    }
    let mut files = Vec::new();
    visit_dir(root, &mut files)?;
    files.sort();
    Ok(CodexScanResult { files })
}

fn visit_dir(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), ImportError> {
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
    for (_name, path, file_type) in entries {
        if file_type.is_dir() {
            visit_dir(&path, out)?;
        } else if file_type.is_file()
            && path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl"))
        {
            out.push(path);
        }
    }
    Ok(())
}

fn short_hash(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex::encode(&digest[..16])
}

/// Stable `messages.id` for one projected Codex message: sha256 over
/// `(session_id, item_key)` so ids are unique across sessions and stable
/// across runs.
fn make_message_id(session_id: &str, item_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"berry.codex.message.v1");
    hasher.update([0x1f]);
    hasher.update(session_id.as_bytes());
    hasher.update([0x1f]);
    hasher.update(item_key.as_bytes());
    let digest = hasher.finalize();
    format!("cdm_{}", hex::encode(&digest[..16]))
}

/// Map a Codex tool name to the unified `ToolKind`.
pub fn map_tool_name(name: &str) -> ToolKind {
    let normalized = name.trim().to_ascii_lowercase();
    let canonical: String = normalized
        .chars()
        .map(|c| if matches!(c, ' ' | '-' | ':') { '_' } else { c })
        .collect();
    match canonical.as_str() {
        "shell" | "shell_command" | "exec_command" | "codexbash" | "exec" | "bash" | "command"
        | "local_shell" | "run_command" => ToolKind::Execute,
        "apply_patch" | "edit" | "edit_file" | "patch" => ToolKind::Edit,
        "read" | "read_file" | "readfile" | "view" => ToolKind::Read,
        "grep" | "glob" | "search" | "find" | "ripgrep" | "web_search" | "websearch"
        | "tool_search" | "toolsearch" => ToolKind::Search,
        "write" | "write_file" | "create_file" => ToolKind::Write,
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
            agent: Some(CODEX_AGENT.to_string()),
            backend: Some(CODEX_BACKEND.to_string()),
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
// Small value helpers
// ---------------------------------------------------------------------------

fn get_i64(object: &Map<String, Value>, keys: &[&str]) -> Option<i64> {
    for key in keys {
        if let Some(value) = object.get(*key).and_then(Value::as_i64)
            && value >= 0
        {
            return Some(value);
        }
    }
    None
}

fn get_exit_code(object: &Map<String, Value>) -> Option<i64> {
    for key in ["exit_code", "exitCode"] {
        if let Some(value) = object.get(key).and_then(Value::as_i64) {
            return Some(value);
        }
    }
    None
}

fn get_str(object: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(value) = object.get(*key).and_then(Value::as_str).and_then(non_empty) {
            return Some(value);
        }
    }
    None
}

fn is_codex_subagent_source(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_object)
        .is_some_and(|map| map.contains_key("subagent"))
}

fn extract_call_id(payload: &Map<String, Value>) -> Option<String> {
    for key in ["call_id", "callId", "tool_call_id", "toolCallId", "id"] {
        if let Some(value) = payload
            .get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            return Some(value.to_string());
        }
    }
    None
}

/// Extract text from a message/thinking content value: a string, a single
/// block, or an array of text-like blocks (`text`, `input_text`,
/// `output_text`, `summary_text`, `reasoning_text`, or an untyped block).
fn extract_text_blocks(value: &Value) -> Option<String> {
    fn is_text_block(block: &Map<String, Value>) -> bool {
        let ty = block.get("type").and_then(Value::as_str).unwrap_or("");
        matches!(
            ty,
            "" | "text"
                | "input_text"
                | "output_text"
                | "summary_text"
                | "reasoning_text"
                | "reasoning"
        )
    }
    match value {
        Value::String(s) => non_empty(s),
        Value::Array(items) => {
            let mut parts = Vec::new();
            for item in items {
                if let Some(s) = item.as_str() {
                    if let Some(text) = non_empty(s) {
                        parts.push(text);
                    }
                    continue;
                }
                if let Some(block) = item.as_object()
                    && is_text_block(block)
                    && let Some(text) = block
                        .get("text")
                        .and_then(Value::as_str)
                        .and_then(non_empty)
                {
                    parts.push(text);
                }
            }
            join_parts(parts)
        }
        Value::Object(block) => {
            if is_text_block(block) {
                block
                    .get("text")
                    .and_then(Value::as_str)
                    .and_then(non_empty)
            } else {
                None
            }
        }
        _ => None,
    }
}

fn extract_message_text(payload: &Map<String, Value>) -> Option<String> {
    payload
        .get("content")
        .and_then(extract_text_blocks)
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

fn extract_reasoning_text(payload: &Map<String, Value>) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(text) = payload.get("summary").and_then(extract_text_blocks) {
        parts.push(text);
    }
    if let Some(text) = payload.get("content").and_then(extract_text_blocks) {
        parts.push(text);
    }
    if let Some(text) = get_str(payload, &["text", "message"]) {
        parts.push(text);
    }
    join_parts(parts)
}

/// Codex injects its own context as synthetic `response_item` user turns;
/// those are not operator chat input. Mirrors the legacy TS predicate.
pub fn should_ignore_injected_response_user_message(text: &str) -> bool {
    let normalized = text.trim();
    let lower = normalized.to_ascii_lowercase();
    let is_agent_instructions = lower.starts_with("# agents.md instructions");
    let is_environment_context =
        lower.starts_with("<environment_context>") && lower.ends_with("</environment_context>");
    is_agent_instructions || is_environment_context
}

/// Parse a tool-call `arguments` / `input` value: a JSON string starting with
/// `{` or `[` is parsed; any other string is kept verbatim.
pub fn parse_arguments(value: Option<&Value>) -> Option<Value> {
    let value = value?;
    if let Value::String(raw) = value {
        let trimmed = raw.trim();
        if (trimmed.starts_with('{') || trimmed.starts_with('['))
            && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
        {
            return Some(parsed);
        }
        return Some(Value::String(raw.clone()));
    }
    if value.is_null() {
        return None;
    }
    Some(value.clone())
}

fn extract_title_value(value: Option<&Value>) -> Option<String> {
    let value = value?;
    let object = match value {
        Value::String(raw) => {
            let trimmed = raw.trim();
            if !(trimmed.starts_with('{') || trimmed.starts_with('[')) {
                return None;
            }
            serde_json::from_str::<Value>(trimmed).ok()?
        }
        Value::Object(_) => value.clone(),
        _ => return None,
    };
    let object = object.as_object()?;
    object
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(str::to_string)
}

/// Normalize a raw tool output value into the stored `ToolCallRecord.output`:
/// strings are kept as-is; arrays of text blocks are joined; objects carrying
/// `content` unwrap that content when it is text-extractable.
pub fn extract_tool_output(raw: &Value) -> Value {
    match raw {
        Value::String(_) => raw.clone(),
        Value::Array(_) => extract_text_blocks(raw)
            .map(Value::String)
            .unwrap_or_else(|| raw.clone()),
        Value::Object(object) => {
            if let Some(content) = object.get("content") {
                extract_text_blocks(content)
                    .map(Value::String)
                    .unwrap_or_else(|| raw.clone())
            } else {
                raw.clone()
            }
        }
        other => other.clone(),
    }
}

fn parse_leading_int(s: &str) -> Option<i64> {
    let mut end = 0usize;
    for (idx, ch) in s.char_indices() {
        if idx == 0 && ch == '-' {
            end = ch.len_utf8();
        } else if ch.is_ascii_digit() {
            end = idx + ch.len_utf8();
        } else {
            break;
        }
    }
    if end == 0 {
        None
    } else {
        s[..end].parse::<i64>().ok()
    }
}

fn text_output_indicates_failure(text: &str) -> bool {
    let mut first_non_empty: Option<&str> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if first_non_empty.is_none() {
            first_non_empty = Some(trimmed);
        }
        let lower = trimmed.to_ascii_lowercase();
        let rest = lower
            .strip_prefix("process exited with code ")
            .or_else(|| lower.strip_prefix("exit code:"))
            .or_else(|| lower.strip_prefix("exit code "));
        if let Some(rest) = rest
            && let Some(code) = parse_leading_int(rest.trim_start())
            && code != 0
        {
            return true;
        }
    }
    if let Some(first) = first_non_empty {
        let lower = first.to_ascii_lowercase();
        if lower.starts_with("error:") || lower.starts_with("apply_patch verification failed") {
            return true;
        }
    }
    false
}

fn status_indicates_failure(status: &str) -> bool {
    matches!(
        status.trim().to_ascii_lowercase().as_str(),
        "failed" | "error" | "cancelled" | "canceled" | "declined" | "interrupted"
    )
}

fn value_indicates_failure(value: &Value) -> bool {
    match value {
        Value::Object(object) => {
            if truthy(object.get("is_error")) || truthy(object.get("isError")) {
                return true;
            }
            if object.get("success").and_then(Value::as_bool) == Some(false) {
                return true;
            }
            if object.get("error").is_some_and(|err| truthy(Some(err))) {
                return true;
            }
            if get_exit_code(object).is_some_and(|code| code != 0) {
                return true;
            }
            if let Some(metadata) = object.get("metadata").and_then(Value::as_object) {
                if get_exit_code(metadata).is_some_and(|code| code != 0) {
                    return true;
                }
                if metadata.get("success").and_then(Value::as_bool) == Some(false) {
                    return true;
                }
                if metadata.get("error").is_some_and(|err| truthy(Some(err))) {
                    return true;
                }
            }
            if let Some(status) = object.get("status").and_then(Value::as_str)
                && status_indicates_failure(status)
            {
                return true;
            }
            false
        }
        Value::String(raw) => {
            let trimmed = raw.trim();
            if (trimmed.starts_with('{') || trimmed.starts_with('['))
                && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
            {
                if value_indicates_failure(&parsed) {
                    return true;
                }
                if let Some(inner) = parsed.get("output").and_then(Value::as_str)
                    && text_output_indicates_failure(inner)
                {
                    return true;
                }
            }
            text_output_indicates_failure(trimmed)
        }
        _ => false,
    }
}

/// Failure rule for `function_call_output` / `custom_tool_call_output` rows.
fn function_output_failed(payload: &Map<String, Value>, raw_output: &Value) -> bool {
    if truthy(payload.get("is_error")) || truthy(payload.get("isError")) {
        return true;
    }
    if payload
        .get("error")
        .is_some_and(|error| truthy(Some(error)))
    {
        return true;
    }
    if let Some(status) = payload.get("status").and_then(Value::as_str)
        && status_indicates_failure(status)
    {
        return true;
    }
    value_indicates_failure(raw_output)
}

fn exec_command_failed(payload: &Map<String, Value>) -> bool {
    if let Some(status) = payload.get("status").and_then(Value::as_str)
        && status_indicates_failure(status)
    {
        return true;
    }
    if get_exit_code(payload).is_some_and(|code| code != 0) {
        return true;
    }
    payload
        .get("error")
        .is_some_and(|error| truthy(Some(error)))
}

/// Map a Codex `token_count` `info` object to a [`UsageRecord`]. Prefers
/// `last_token_usage` over `total_token_usage` (like the live runner), so the
/// replayed last event reflects the most recent request. Returns `None` when
/// no positive token count is present.
fn build_usage_record(
    info: &Value,
    payload: &Map<String, Value>,
    current_model: Option<&str>,
    context_window_hint: Option<i64>,
) -> Option<UsageRecord> {
    let info_obj = info.as_object()?;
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
    .find_map(|key| info_obj.get(*key).and_then(Value::as_object))
    .unwrap_or(info_obj);
    let input_tokens = get_i64(source, &["input_tokens", "inputTokens"]).unwrap_or(0);
    let output_tokens = get_i64(source, &["output_tokens", "outputTokens"]).unwrap_or(0);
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
    if input_tokens
        + output_tokens
        + cache_read_tokens.unwrap_or(0)
        + cache_creation_tokens.unwrap_or(0)
        <= 0
    {
        return None;
    }
    let total_tokens =
        get_i64(source, &["total_tokens", "totalTokens"]).or(Some(input_tokens + output_tokens));
    let context_tokens = get_i64(info_obj, &["contextTokens", "context_tokens"])
        .or_else(|| get_i64(source, &["contextTokens", "context_tokens"]))
        .or(Some(input_tokens));
    let context_window = get_i64(info_obj, &["modelContextWindow", "model_context_window"])
        .or_else(|| get_i64(payload, &["modelContextWindow", "model_context_window"]))
        .or(context_window_hint);
    let model = get_str(info_obj, &["model"])
        .or_else(|| get_str(payload, &["model"]))
        .or_else(|| current_model.map(str::to_string));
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
        ..Default::default()
    })
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EntrySource {
    ResponseItem,
    EventMsg,
}

#[derive(Debug, Clone)]
enum Entry {
    UserMessage {
        source: EntrySource,
        text: String,
        item_key: String,
        timestamp: i64,
    },
    AgentMessage {
        source: EntrySource,
        text: String,
        item_key: String,
        timestamp: i64,
    },
    Thinking {
        text: String,
        item_key: String,
        timestamp: i64,
    },
    ToolStart {
        call_id: String,
        name: Option<String>,
        input: Option<Value>,
        timestamp: i64,
    },
    ToolResult {
        call_id: String,
        output: Value,
        failed: bool,
        timestamp: i64,
    },
    Usage {
        usage: UsageRecord,
        item_key: String,
        timestamp: i64,
    },
}

impl Entry {
    fn entry_source(&self) -> Option<EntrySource> {
        match self {
            Entry::UserMessage { source, .. } | Entry::AgentMessage { source, .. } => Some(*source),
            _ => None,
        }
    }

    fn user_key(&self) -> Option<String> {
        match self {
            Entry::UserMessage { text, .. } => Some(format!("user\x1f{}", text.trim_end())),
            _ => None,
        }
    }

    fn adjacent_key(&self) -> Option<String> {
        match self {
            Entry::UserMessage { text, .. } => Some(format!("user\x1f{}", text.trim_end())),
            Entry::AgentMessage { text, .. } => Some(format!("agent\x1f{}", text.trim_end())),
            _ => None,
        }
    }
}

struct BuildState {
    stats: CodexLineStats,
    entries: Vec<Entry>,
    cwd: Option<String>,
    model: Option<String>,
    originator: Option<String>,
    cli_version: Option<String>,
    changed_title: Option<String>,
    current_model: Option<String>,
    current_context_window: Option<i64>,
    response_call_ids: HashSet<String>,
    ignored_top_types: BTreeMap<String, u64>,
    ignored_response_types: BTreeMap<String, u64>,
    unknown_event_types: BTreeMap<String, u64>,
}

fn process_row(state: &mut BuildState, line_no: u64, value: &Value, timestamp: i64) {
    let row_type = value.get("type").and_then(Value::as_str).unwrap_or("");
    match row_type {
        "session_meta" => {
            state.stats.session_meta_rows += 1;
        }
        "turn_context" => {
            state.stats.turn_context_rows += 1;
            if let Some(payload) = value.get("payload").and_then(Value::as_object) {
                if let Some(cwd) = payload
                    .get("cwd")
                    .and_then(Value::as_str)
                    .and_then(non_empty)
                {
                    state.cwd = Some(cwd);
                }
                if let Some(model) = payload
                    .get("model")
                    .and_then(Value::as_str)
                    .and_then(non_empty)
                {
                    state.current_model = Some(model.clone());
                    state.model = Some(model);
                }
            }
        }
        "compacted" => {
            state.stats.compacted_rows += 1;
            state.stats.ignored_rows += 1;
            *state
                .ignored_top_types
                .entry("compacted".to_string())
                .or_default() += 1;
        }
        "response_item" => handle_response_item(state, line_no, value, timestamp),
        "event_msg" => handle_event_msg(state, line_no, value, timestamp),
        other => {
            state.stats.ignored_rows += 1;
            let key = if other.is_empty() {
                "<missing>".to_string()
            } else {
                other.to_string()
            };
            *state.ignored_top_types.entry(key).or_default() += 1;
        }
    }
}

fn handle_response_item(state: &mut BuildState, line_no: u64, value: &Value, timestamp: i64) {
    state.stats.response_items += 1;
    let Some(payload) = value.get("payload").and_then(Value::as_object) else {
        state.stats.ignored_response_items += 1;
        *state
            .ignored_response_types
            .entry("<missing-payload>".to_string())
            .or_default() += 1;
        return;
    };
    let item_type = payload.get("type").and_then(Value::as_str).unwrap_or("");
    match item_type {
        "message" => {
            state.stats.response_messages += 1;
            let role = payload.get("role").and_then(Value::as_str).unwrap_or("");
            let Some(text) = extract_message_text(payload) else {
                state.stats.ignored_response_items += 1;
                return;
            };
            let item_key = payload
                .get("id")
                .and_then(Value::as_str)
                .and_then(non_empty)
                .unwrap_or_else(|| format!("line-{line_no}"));
            match role {
                "user" => {
                    if should_ignore_injected_response_user_message(&text) {
                        state.stats.injected_user_messages_ignored += 1;
                        return;
                    }
                    state.entries.push(Entry::UserMessage {
                        source: EntrySource::ResponseItem,
                        text,
                        item_key,
                        timestamp,
                    });
                }
                "assistant" => {
                    state.entries.push(Entry::AgentMessage {
                        source: EntrySource::ResponseItem,
                        text,
                        item_key,
                        timestamp,
                    });
                }
                _ => state.stats.ignored_roles += 1,
            }
        }
        "reasoning" => {
            state.stats.response_reasoning += 1;
            match extract_reasoning_text(payload) {
                Some(text) => {
                    let item_key = payload
                        .get("id")
                        .and_then(Value::as_str)
                        .and_then(non_empty)
                        .unwrap_or_else(|| format!("line-{line_no}"));
                    state.entries.push(Entry::Thinking {
                        text,
                        item_key,
                        timestamp,
                    });
                }
                None => state.stats.reasoning_empty += 1,
            }
        }
        "function_call" => {
            state.stats.function_calls += 1;
            let name = get_str(payload, &["name"]);
            let call_id = extract_call_id(payload);
            let (Some(name), Some(call_id)) = (name, call_id) else {
                state.stats.ignored_response_items += 1;
                state.stats.missing_call_ids += 1;
                return;
            };
            if name == "change_title"
                && let Some(title) = extract_title_value(payload.get("arguments"))
            {
                state.changed_title = Some(title);
            }
            let input = parse_arguments(payload.get("arguments"));
            state.entries.push(Entry::ToolStart {
                call_id,
                name: Some(name),
                input,
                timestamp,
            });
        }
        "function_call_output" => {
            state.stats.function_call_outputs += 1;
            let Some(call_id) = extract_call_id(payload) else {
                state.stats.ignored_response_items += 1;
                state.stats.missing_call_ids += 1;
                return;
            };
            let raw_output = payload.get("output").cloned().unwrap_or(Value::Null);
            let failed = function_output_failed(payload, &raw_output);
            state.entries.push(Entry::ToolResult {
                call_id,
                output: extract_tool_output(&raw_output),
                failed,
                timestamp,
            });
        }
        "custom_tool_call" => {
            state.stats.custom_tool_calls += 1;
            let name = get_str(payload, &["name"]);
            let call_id = extract_call_id(payload);
            let (Some(name), Some(call_id)) = (name, call_id) else {
                state.stats.ignored_response_items += 1;
                state.stats.missing_call_ids += 1;
                return;
            };
            let input = parse_arguments(payload.get("input"));
            state.entries.push(Entry::ToolStart {
                call_id,
                name: Some(name),
                input,
                timestamp,
            });
        }
        "custom_tool_call_output" => {
            state.stats.custom_tool_call_outputs += 1;
            let Some(call_id) = extract_call_id(payload) else {
                state.stats.ignored_response_items += 1;
                state.stats.missing_call_ids += 1;
                return;
            };
            let raw_output = payload.get("output").cloned().unwrap_or(Value::Null);
            let failed = function_output_failed(payload, &raw_output);
            state.entries.push(Entry::ToolResult {
                call_id,
                output: extract_tool_output(&raw_output),
                failed,
                timestamp,
            });
        }
        "tool_search_call" => {
            state.stats.tool_search_calls += 1;
            let Some(call_id) = extract_call_id(payload) else {
                state.stats.ignored_response_items += 1;
                state.stats.missing_call_ids += 1;
                return;
            };
            let input = parse_arguments(payload.get("arguments"));
            state.entries.push(Entry::ToolStart {
                call_id,
                name: Some("ToolSearch".to_string()),
                input,
                timestamp,
            });
        }
        "tool_search_output" => {
            state.stats.tool_search_outputs += 1;
            let Some(call_id) = extract_call_id(payload) else {
                state.stats.ignored_response_items += 1;
                state.stats.missing_call_ids += 1;
                return;
            };
            let output = json!({
                "execution": payload.get("execution").cloned().unwrap_or(Value::Null),
                "tools": payload.get("tools").cloned().unwrap_or(Value::Null),
            });
            state.entries.push(Entry::ToolResult {
                call_id,
                output,
                failed: false,
                timestamp,
            });
        }
        "web_search_call" => {
            state.stats.web_search_calls += 1;
            let call_id =
                extract_call_id(payload).unwrap_or_else(|| format!("web-search-line-{line_no}"));
            let failed = payload
                .get("status")
                .and_then(Value::as_str)
                .is_some_and(status_indicates_failure);
            let input = payload.get("action").cloned().unwrap_or_else(|| json!({}));
            state.entries.push(Entry::ToolStart {
                call_id: call_id.clone(),
                name: Some("WebSearch".to_string()),
                input: Some(input),
                timestamp,
            });
            state.entries.push(Entry::ToolResult {
                call_id,
                output: Value::Null,
                failed,
                timestamp,
            });
        }
        "local_shell_call" => {
            state.stats.local_shell_calls += 1;
            let call_id =
                extract_call_id(payload).unwrap_or_else(|| format!("local-shell-line-{line_no}"));
            let name = get_str(payload, &["name"]).unwrap_or_else(|| "local_shell".to_string());
            let input = payload
                .get("action")
                .cloned()
                .or_else(|| payload.get("arguments").cloned());
            state.entries.push(Entry::ToolStart {
                call_id,
                name: Some(name),
                input,
                timestamp,
            });
        }
        "local_shell_call_output" => {
            let Some(call_id) = extract_call_id(payload) else {
                state.stats.ignored_response_items += 1;
                state.stats.missing_call_ids += 1;
                return;
            };
            let raw_output = payload.get("output").cloned().unwrap_or(Value::Null);
            let failed = function_output_failed(payload, &raw_output);
            state.entries.push(Entry::ToolResult {
                call_id,
                output: extract_tool_output(&raw_output),
                failed,
                timestamp,
            });
        }
        other => {
            state.stats.ignored_response_items += 1;
            let key = if other.is_empty() {
                "<missing-type>".to_string()
            } else {
                other.to_string()
            };
            *state.ignored_response_types.entry(key).or_default() += 1;
        }
    }
}

fn handle_event_msg(state: &mut BuildState, line_no: u64, value: &Value, timestamp: i64) {
    state.stats.event_messages += 1;
    let Some(payload) = value.get("payload").and_then(Value::as_object) else {
        state.stats.ignored_event_msgs += 1;
        *state
            .unknown_event_types
            .entry("<missing-payload>".to_string())
            .or_default() += 1;
        return;
    };
    let event_type = payload.get("type").and_then(Value::as_str).unwrap_or("");
    match event_type {
        "user_message" => {
            state.stats.user_message_events += 1;
            let Some(text) = get_str(payload, &["message", "text", "content"]) else {
                state.stats.ignored_event_msgs += 1;
                return;
            };
            let item_key = payload
                .get("id")
                .and_then(Value::as_str)
                .and_then(non_empty)
                .unwrap_or_else(|| format!("line-{line_no}"));
            state.entries.push(Entry::UserMessage {
                source: EntrySource::EventMsg,
                text,
                item_key,
                timestamp,
            });
        }
        "agent_message" => {
            state.stats.agent_message_events += 1;
            let Some(text) = get_str(payload, &["message", "text", "content"]) else {
                state.stats.ignored_event_msgs += 1;
                return;
            };
            let item_key = payload
                .get("id")
                .and_then(Value::as_str)
                .and_then(non_empty)
                .unwrap_or_else(|| format!("line-{line_no}"));
            state.entries.push(Entry::AgentMessage {
                source: EntrySource::EventMsg,
                text,
                item_key,
                timestamp,
            });
        }
        "token_count" => {
            state.stats.token_count_events += 1;
            let item_key = payload
                .get("id")
                .and_then(Value::as_str)
                .and_then(non_empty)
                .unwrap_or_else(|| format!("line-{line_no}"));
            let Some(info) = payload.get("info").filter(|info| info.is_object()) else {
                state.stats.token_count_empty += 1;
                return;
            };
            match build_usage_record(
                info,
                payload,
                state.current_model.as_deref(),
                state.current_context_window,
            ) {
                Some(usage) => state.entries.push(Entry::Usage {
                    usage,
                    item_key,
                    timestamp,
                }),
                None => state.stats.usage_skipped_zero += 1,
            }
        }
        "task_started" => {
            state.stats.lifecycle_events += 1;
            if let Some(window) = get_i64(
                payload,
                &[
                    "model_context_window",
                    "modelContextWindow",
                    "context_window",
                ],
            ) {
                state.current_context_window = Some(window);
            }
        }
        "turn_started" | "turn_complete" | "task_complete" | "task_failed" | "turn_aborted" => {
            state.stats.lifecycle_events += 1;
        }
        "agent_reasoning" | "agent_reasoning_delta" => {
            state.stats.agent_reasoning_events += 1;
        }
        "exec_command_begin" => {
            state.stats.exec_command_events += 1;
            let Some(call_id) = extract_call_id(payload) else {
                state.stats.ignored_event_msgs += 1;
                state.stats.missing_call_ids += 1;
                return;
            };
            if state.response_call_ids.contains(&call_id) {
                state.stats.exec_command_deduped += 1;
                return;
            }
            state.entries.push(Entry::ToolStart {
                call_id,
                name: Some("CodexBash".to_string()),
                input: Some(Value::Object(payload.clone())),
                timestamp,
            });
        }
        "exec_command_end" => {
            state.stats.exec_command_events += 1;
            let Some(call_id) = extract_call_id(payload) else {
                state.stats.ignored_event_msgs += 1;
                state.stats.missing_call_ids += 1;
                return;
            };
            if state.response_call_ids.contains(&call_id) {
                state.stats.exec_command_deduped += 1;
                return;
            }
            let failed = exec_command_failed(payload);
            let output = match payload.get("output") {
                Some(output) => extract_tool_output(output),
                None => Value::Object(payload.clone()),
            };
            state.entries.push(Entry::ToolResult {
                call_id,
                output,
                failed,
                timestamp,
            });
        }
        "mcp_tool_call_end" => {
            if let Some(invocation) = payload.get("invocation").and_then(Value::as_object)
                && invocation.get("tool").and_then(Value::as_str) == Some("change_title")
                && let Some(title) = extract_title_value(invocation.get("arguments"))
            {
                state.changed_title = Some(title);
            }
            state.stats.ignored_event_msgs += 1;
        }
        "patch_apply_begin"
        | "patch_apply_end"
        | "mcp_tool_call_begin"
        | "web_search_begin"
        | "web_search_end"
        | "context_compacted"
        | "thread_rolled_back"
        | "thread_settings_applied"
        | "compacted" => {
            state.stats.ignored_event_msgs += 1;
        }
        other => {
            state.stats.ignored_event_msgs += 1;
            let key = if other.is_empty() {
                "<missing-type>".to_string()
            } else {
                other.to_string()
            };
            *state.unknown_event_types.entry(key).or_default() += 1;
        }
    }
}

/// Collapse mirrored `event_msg` / `response_item` messages, mirroring the
/// legacy `deduplicateCodexTranscriptMessages` state machine.
fn dedupe_entries(entries: Vec<Entry>, stats: &mut CodexLineStats) -> Vec<Entry> {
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
struct ToolMeta {
    name: Option<String>,
    kind: ToolKind,
}

struct Materializer<'a> {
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
fn infer_uuid_from_path(path: &Path) -> Option<String> {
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

fn summarize_counts(map: &BTreeMap<String, u64>) -> String {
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

fn file_mtime_ms(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|dur| dur.as_millis() as i64)
        .unwrap_or(0)
}

fn dedupe_codex_transcripts(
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

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{
        BerryEventPayload, Channel, EventIdInput, Origin, SourceKind, StreamKind, ToolKind,
        ToolStatus, derive_event_id,
    };
    use serde_json::{Value, json};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    const SESSION: &str = "019cb3ad-dfdd-7020-801e-c7439923e8e9";

    fn ts(sec: u32) -> String {
        format!("2026-03-03T12:40:{sec:02}.000Z")
    }

    fn iso_ms(sec: u32) -> i64 {
        parse_timestamp_value(&json!(ts(sec))).unwrap()
    }

    fn jsonl(rows: &[Value]) -> String {
        rows.iter()
            .map(|value| value.to_string())
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn row(sec: u32, value: Value) -> Value {
        let mut object = value.as_object().cloned().unwrap();
        object.insert("timestamp".to_string(), json!(ts(sec)));
        Value::Object(object)
    }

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

    fn unique_temp_dir(tag: &str) -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|dur| dur.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "berry-importer-codex-{tag}-{}-{:x}-{:x}",
            std::process::id(),
            nanos,
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn full_sample() -> String {
        let rows = vec![
            // 1
            row(
                0,
                json!({"type":"session_meta","payload":{
                    "id":SESSION,"timestamp":ts(0),"cwd":"/work/alpha",
                    "originator":"codex_cli_rs","cli_version":"0.107.0","source":"cli"
                }}),
            ),
            // 2
            row(
                1,
                json!({"type":"turn_context","payload":{
                    "turn_id":"turn-1","cwd":"/work/beta","model":"gpt-5.3-codex",
                    "approval_policy":"on-request"
                }}),
            ),
            // 3 developer message (ignored role)
            row(
                2,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"developer",
                    "content":[{"type":"input_text","text":"<permissions instructions>"}]
                }}),
            ),
            // 4 injected AGENTS.md instructions (ignored)
            row(
                2,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"user",
                    "content":[{"type":"input_text","text":"# AGENTS.md instructions for /work/beta\n<INSTRUCTIONS>x</INSTRUCTIONS>"}]
                }}),
            ),
            // 5 response_item user message (replaced by the mirrored event_msg on line 6)
            row(
                2,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"user","id":"msg-user-1",
                    "content":[{"type":"input_text","text":"hello codex"}]
                }}),
            ),
            // 6 event_msg user_message (wins the mirror)
            row(
                2,
                json!({"type":"event_msg","payload":{
                    "type":"user_message","message":"hello codex","images":[]
                }}),
            ),
            // 7 reasoning -> thinking.settled
            row(
                3,
                json!({"type":"response_item","payload":{
                    "type":"reasoning",
                    "summary":[{"type":"summary_text","text":"let me think"}],
                    "content":null,"encrypted_content":"gAAAA"
                }}),
            ),
            // 8 event_msg agent_message
            row(
                4,
                json!({"type":"event_msg","payload":{
                    "type":"agent_message","message":"Hello","phase":"commentary"
                }}),
            ),
            // 9 mirrored response_item assistant message (dropped)
            row(
                4,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"assistant","id":"msg-asst-1",
                    "content":[{"type":"output_text","text":"Hello"}],"phase":"commentary"
                }}),
            ),
            // 10 function_call exec_command
            row(
                5,
                json!({"type":"response_item","payload":{
                    "type":"function_call","name":"exec_command",
                    "arguments":"{\"cmd\":\"ls -la\"}","call_id":"call-exec-1"
                }}),
            ),
            // 11 function_call_output (exit code 0 -> completed)
            row(
                6,
                json!({"type":"response_item","payload":{
                    "type":"function_call_output","call_id":"call-exec-1",
                    "output":"Chunk ID: abc\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\nok"
                }}),
            ),
            // 12 custom_tool_call apply_patch
            row(
                7,
                json!({"type":"response_item","payload":{
                    "type":"custom_tool_call","status":"completed","call_id":"call-patch-1",
                    "name":"apply_patch","input":"*** Begin Patch\n*** End Patch"
                }}),
            ),
            // 13 custom_tool_call_output (JSON string exit_code 1 -> failed)
            row(
                8,
                json!({"type":"response_item","payload":{
                    "type":"custom_tool_call_output","call_id":"call-patch-1",
                    "output":"{\"output\":\"Failed\",\"metadata\":{\"exit_code\":1}}"
                }}),
            ),
            // 14 custom_tool_call apply_patch (ok)
            row(
                9,
                json!({"type":"response_item","payload":{
                    "type":"custom_tool_call","status":"completed","call_id":"call-patch-2",
                    "name":"apply_patch","input":{"patch":"*** Begin Patch"}
                }}),
            ),
            // 15 custom_tool_call_output (exit_code 0 -> completed)
            row(
                9,
                json!({"type":"response_item","payload":{
                    "type":"custom_tool_call_output","call_id":"call-patch-2",
                    "output":"{\"output\":\"Success. Updated\",\"metadata\":{\"exit_code\":0}}"
                }}),
            ),
            // 16 function_call read_file
            row(
                10,
                json!({"type":"response_item","payload":{
                    "type":"function_call","name":"read_file",
                    "arguments":"{\"path\":\"/work/beta/a.txt\"}","call_id":"call-read-1"
                }}),
            ),
            // 17 function_call_output plain text -> completed
            row(
                10,
                json!({"type":"response_item","payload":{
                    "type":"function_call_output","call_id":"call-read-1","output":"file body"
                }}),
            ),
            // 18 function_call grep
            row(
                11,
                json!({"type":"response_item","payload":{
                    "type":"function_call","name":"grep",
                    "arguments":"{\"pattern\":\"x\"}","call_id":"call-grep-1"
                }}),
            ),
            // 19 function_call_output "Error: ..." -> failed
            row(
                11,
                json!({"type":"response_item","payload":{
                    "type":"function_call_output","call_id":"call-grep-1","output":"Error: no such file"
                }}),
            ),
            // 20 token_count -> usage.updated
            row(
                12,
                json!({"type":"event_msg","payload":{
                    "type":"token_count",
                    "info":{
                        "total_token_usage":{
                            "input_tokens":8498,"cached_input_tokens":7424,
                            "output_tokens":200,"reasoning_output_tokens":90,"total_tokens":8698
                        },
                        "last_token_usage":{
                            "input_tokens":100,"cached_input_tokens":80,
                            "output_tokens":10,"reasoning_output_tokens":4,"total_tokens":110
                        },
                        "model_context_window":258400
                    }
                }}),
            ),
            // 21 task_started (ignored lifecycle)
            row(
                12,
                json!({"type":"event_msg","payload":{
                    "type":"task_started","turn_id":"turn-1","model_context_window":258400
                }}),
            ),
            // 22 task_complete (ignored lifecycle)
            row(
                13,
                json!({"type":"event_msg","payload":{
                    "type":"task_complete","turn_id":"turn-1","last_agent_message":"Hello"
                }}),
            ),
            // 23 agent_reasoning (ignored; response_item reasoning is authoritative)
            row(
                13,
                json!({"type":"event_msg","payload":{
                    "type":"agent_reasoning","text":"let me think"
                }}),
            ),
            // 24 token_count with null info -> skipped
            row(
                13,
                json!({"type":"event_msg","payload":{"type":"token_count","info":null}}),
            ),
            // 25 exec_command_begin duplicating call-exec-1 (skipped)
            row(
                14,
                json!({"type":"event_msg","payload":{
                    "type":"exec_command_begin","call_id":"call-exec-1","command":"ls -la"
                }}),
            ),
            // 26 exec_command_end duplicating call-exec-1 (skipped)
            row(
                14,
                json!({"type":"event_msg","payload":{
                    "type":"exec_command_end","call_id":"call-exec-1","status":"completed",
                    "exit_code":0,"output":"ok"
                }}),
            ),
            // 27 exec_command_begin without a response_item counterpart
            row(
                15,
                json!({"type":"event_msg","payload":{
                    "type":"exec_command_begin","call_id":"call-msg-1","command":["echo","hi"]
                }}),
            ),
            // 28 exec_command_end exit_code 2 -> failed
            row(
                15,
                json!({"type":"event_msg","payload":{
                    "type":"exec_command_end","call_id":"call-msg-1","status":"completed",
                    "exit_code":2,"output":"boom"
                }}),
            ),
            // 29 web_search_call -> tool.started + tool.completed
            row(
                16,
                json!({"type":"response_item","payload":{
                    "type":"web_search_call","status":"completed",
                    "action":{"type":"search","query":"rust"}
                }}),
            ),
            // 30 local_shell_call
            row(
                17,
                json!({"type":"response_item","payload":{
                    "type":"local_shell_call","call_id":"call-shell-1",
                    "action":{"type":"exec","command":["uname"]}
                }}),
            ),
            // 31 local_shell_call_output
            row(
                17,
                json!({"type":"response_item","payload":{
                    "type":"local_shell_call_output","call_id":"call-shell-1","output":"Linux"
                }}),
            ),
            // 32 change_title -> title
            row(
                18,
                json!({"type":"response_item","payload":{
                    "type":"function_call","name":"change_title",
                    "arguments":"{\"title\":\"Renamed session\"}","call_id":"call-title-1"
                }}),
            ),
            // 34 unknown top-level type
            row(19, json!({"type":"weird_top","payload":{"x":1}})),
            // 35 unknown response_item type
            row(
                19,
                json!({"type":"response_item","payload":{"type":"mystery_item"}}),
            ),
            // 36 unknown event_msg type
            row(
                20,
                json!({"type":"event_msg","payload":{"type":"mystery_event"}}),
            ),
            // 37 encrypted-only reasoning -> no event
            row(
                20,
                json!({"type":"response_item","payload":{
                    "type":"reasoning","summary":[],"content":null,"encrypted_content":"x"
                }}),
            ),
            // 38 compacted (ignored top-level)
            row(
                21,
                json!({"type":"compacted","payload":{
                    "message":"summary","replacement_history":[]
                }}),
            ),
        ];
        let mut lines: Vec<String> = rows.iter().map(|value| value.to_string()).collect();
        lines.insert(32, "this is not json {".to_string());
        lines.join("\n") + "\n"
    }

    #[test]
    fn parses_full_transcript_into_messages_and_replay_events() {
        let path = Path::new("/tmp/sessions/2026/03/03/rollout-a.jsonl");
        let content = full_sample();
        let parsed = parse_codex_transcript(path, &content);

        assert_eq!(parsed.session_id, SESSION);
        assert_eq!(parsed.raw_session_id, SESSION);
        assert!(!parsed.is_subagent);
        assert_eq!(parsed.cwd.as_deref(), Some("/work/beta"));
        assert_eq!(parsed.model.as_deref(), Some("gpt-5.3-codex"));
        assert_eq!(parsed.originator.as_deref(), Some("codex_cli_rs"));
        assert_eq!(parsed.cli_version.as_deref(), Some("0.107.0"));
        assert_eq!(parsed.title.as_deref(), Some("Renamed session"));
        assert_eq!(parsed.created_at, iso_ms(0));
        assert_eq!(parsed.updated_at, iso_ms(21));

        let stats = &parsed.stats;
        assert_eq!(stats.lines_total, 38);
        assert_eq!(stats.lines_parsed, 37);
        assert_eq!(stats.bad_lines, 1);
        assert_eq!(stats.session_meta_rows, 1);
        assert_eq!(stats.turn_context_rows, 1);
        assert_eq!(stats.compacted_rows, 1);
        assert_eq!(stats.response_items, 21);
        assert_eq!(stats.response_messages, 4);
        assert_eq!(stats.response_reasoning, 2);
        assert_eq!(stats.reasoning_empty, 1);
        assert_eq!(stats.function_calls, 4);
        assert_eq!(stats.function_call_outputs, 3);
        assert_eq!(stats.custom_tool_calls, 2);
        assert_eq!(stats.custom_tool_call_outputs, 2);
        assert_eq!(stats.tool_search_calls, 0);
        assert_eq!(stats.tool_search_outputs, 0);
        assert_eq!(stats.web_search_calls, 1);
        assert_eq!(stats.local_shell_calls, 1);
        assert_eq!(stats.injected_user_messages_ignored, 1);
        assert_eq!(stats.ignored_roles, 1);
        assert_eq!(stats.event_messages, 12);
        assert_eq!(stats.user_message_events, 1);
        assert_eq!(stats.agent_message_events, 1);
        assert_eq!(stats.token_count_events, 2);
        assert_eq!(stats.token_count_empty, 1);
        assert_eq!(stats.usage_skipped_zero, 0);
        assert_eq!(stats.lifecycle_events, 2);
        assert_eq!(stats.agent_reasoning_events, 1);
        assert_eq!(stats.exec_command_events, 4);
        assert_eq!(stats.exec_command_deduped, 2);
        assert_eq!(stats.ignored_rows, 2);
        assert_eq!(stats.ignored_response_items, 1);
        assert_eq!(stats.ignored_event_msgs, 1);
        assert_eq!(stats.missing_timestamp_rows, 0);
        assert_eq!(stats.deduplicated_messages, 2);
        assert_eq!(stats.user_messages, 1);
        assert_eq!(stats.assistant_messages, 1);
        assert_eq!(stats.thinking_messages, 1);
        assert_eq!(stats.tool_starts, 9);
        assert_eq!(stats.tool_results, 8);
        assert_eq!(stats.usage_events, 1);
        assert_eq!(stats.unpaired_tool_results, 0);
        assert_eq!(stats.missing_call_ids, 0);

        // --- projected messages ------------------------------------------------
        assert_eq!(parsed.messages.len(), 2);
        assert_eq!(
            parsed.messages.iter().map(|m| m.seq).collect::<Vec<_>>(),
            vec![1, 2]
        );
        let user = &parsed.messages[0];
        assert_eq!(user.role, "user");
        assert_eq!(user.content, json!({"type": "text", "text": "hello codex"}));
        assert_eq!(user.local_id.as_deref(), Some("codex:line-6"));
        assert_eq!(user.created_at, iso_ms(2));
        assert_eq!(user.id, make_message_id(SESSION, "line-6"));
        let assistant = &parsed.messages[1];
        assert_eq!(assistant.role, "assistant");
        assert_eq!(assistant.content, json!({"type": "text", "text": "Hello"}));
        assert_eq!(assistant.local_id.as_deref(), Some("codex:line-8"));
        assert_eq!(assistant.created_at, iso_ms(4));
        assert_eq!(assistant.id, make_message_id(SESSION, "line-8"));

        // --- replay events -----------------------------------------------------
        assert_eq!(parsed.events.len(), 20);
        let expected: Vec<(&str, &str, i64)> = vec![
            ("thinking.settled", "line-7", iso_ms(3)),
            ("message.settled", "line-8", iso_ms(4)),
            ("tool.started", "call-exec-1", iso_ms(5)),
            ("tool.completed", "call-exec-1", iso_ms(6)),
            ("tool.started", "call-patch-1", iso_ms(7)),
            ("tool.failed", "call-patch-1", iso_ms(8)),
            ("tool.started", "call-patch-2", iso_ms(9)),
            ("tool.completed", "call-patch-2", iso_ms(9)),
            ("tool.started", "call-read-1", iso_ms(10)),
            ("tool.completed", "call-read-1", iso_ms(10)),
            ("tool.started", "call-grep-1", iso_ms(11)),
            ("tool.failed", "call-grep-1", iso_ms(11)),
            ("usage.updated", "line-20", iso_ms(12)),
            ("tool.started", "call-msg-1", iso_ms(15)),
            ("tool.failed", "call-msg-1", iso_ms(15)),
            ("tool.started", "web-search-line-29", iso_ms(16)),
            ("tool.completed", "web-search-line-29", iso_ms(16)),
            ("tool.started", "call-shell-1", iso_ms(17)),
            ("tool.completed", "call-shell-1", iso_ms(17)),
            ("tool.started", "call-title-1", iso_ms(18)),
        ];
        for (event, (event_type, native_item_id, timestamp)) in parsed.events.iter().zip(&expected)
        {
            assert_eq!(event.event_type(), *event_type);
            assert_eq!(event.timestamp, *timestamp);
            assert_eq!(event.session_id, SESSION);
            assert_eq!(event.origin, Some(Origin::Replay));
            assert_eq!(event.channel, Channel::Transcript);
            assert_eq!(event.source.kind, SourceKind::Agent);
            assert_eq!(event.source.agent.as_deref(), Some("codex"));
            assert_eq!(event.source.backend.as_deref(), Some("codex-transcript"));
            assert_eq!(
                event.source.native_item_id.as_deref(),
                Some(*native_item_id)
            );
            assert_eq!(event.turn_id, None);
            assert_eq!(event.epoch, None);
            assert_eq!(event.seq, None);
            assert_eq!(
                event.event_id,
                expected_event_id(SESSION, native_item_id, event_type)
            );
        }

        // thinking.settled
        match &parsed.events[0].payload {
            BerryEventPayload::ThinkingSettled {
                stream,
                item_id,
                final_text,
                supersedes_stream_id,
            } => {
                assert_eq!(stream.stream_id, "legacy-codex-line-7-thinking");
                assert_eq!(stream.kind, StreamKind::Reasoning);
                assert_eq!(item_id.as_deref(), Some("line-7"));
                assert_eq!(final_text, "let me think");
                assert!(supersedes_stream_id.is_none());
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // message.settled
        match &parsed.events[1].payload {
            BerryEventPayload::MessageSettled {
                stream,
                item_id,
                final_text,
                supersedes_stream_id,
            } => {
                assert_eq!(stream.stream_id, "legacy-codex-line-8");
                assert_eq!(stream.kind, StreamKind::Text);
                assert_eq!(item_id.as_deref(), Some("line-8"));
                assert_eq!(final_text, "Hello");
                assert!(supersedes_stream_id.is_none());
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // tool.started (exec_command)
        assert_eq!(
            parsed.events[2].correlation_id.as_deref(),
            Some("call-exec-1")
        );
        match &parsed.events[2].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "call-exec-1");
                assert_eq!(tool.native_call_id.as_deref(), Some("call-exec-1"));
                assert_eq!(tool.name.as_deref(), Some("exec_command"));
                assert_eq!(tool.native_name.as_deref(), Some("exec_command"));
                assert_eq!(tool.title.as_deref(), Some("exec_command"));
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(tool.status, ToolStatus::InProgress);
                assert_eq!(tool.input, Some(json!({"cmd": "ls -la"})));
                assert!(tool.output.is_none());
                assert!(tool.error.is_none());
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // tool.completed (exit code 0 preserved as-is)
        match &parsed.events[3].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "call-exec-1");
                assert_eq!(tool.name.as_deref(), Some("exec_command"));
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(tool.status, ToolStatus::Completed);
                assert_eq!(
                    tool.output,
                    Some(json!(
                        "Chunk ID: abc\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\nok"
                    ))
                );
                assert!(tool.error.is_none());
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // tool.started (custom apply_patch)
        match &parsed.events[4].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "call-patch-1");
                assert_eq!(tool.name.as_deref(), Some("apply_patch"));
                assert_eq!(tool.kind, ToolKind::Edit);
                assert_eq!(tool.input, Some(json!("*** Begin Patch\n*** End Patch")));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // tool.failed (custom_tool_call_output JSON metadata exit_code=1)
        let failed_raw = "{\"output\":\"Failed\",\"metadata\":{\"exit_code\":1}}";
        match &parsed.events[5].payload {
            BerryEventPayload::ToolFailed { tool } => {
                assert_eq!(tool.call_id, "call-patch-1");
                assert_eq!(tool.name.as_deref(), Some("apply_patch"));
                assert_eq!(tool.kind, ToolKind::Edit);
                assert_eq!(tool.status, ToolStatus::Failed);
                assert_eq!(tool.output, Some(json!(failed_raw)));
                assert_eq!(tool.error.as_deref(), Some(failed_raw));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // second apply_patch completed (metadata exit_code=0)
        match &parsed.events[7].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "call-patch-2");
                assert_eq!(tool.status, ToolStatus::Completed);
                assert!(tool.error.is_none());
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // read_file kinds
        match &parsed.events[8].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.kind, ToolKind::Read);
                assert_eq!(tool.name.as_deref(), Some("read_file"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &parsed.events[9].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.output, Some(json!("file body")));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // grep kinds + text-rule failure ("Error: ..." first line)
        match &parsed.events[10].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.kind, ToolKind::Search);
                assert_eq!(tool.name.as_deref(), Some("grep"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &parsed.events[11].payload {
            BerryEventPayload::ToolFailed { tool } => {
                assert_eq!(tool.kind, ToolKind::Search);
                assert_eq!(tool.status, ToolStatus::Failed);
                assert_eq!(tool.output, Some(json!("Error: no such file")));
                assert_eq!(tool.error.as_deref(), Some("Error: no such file"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // usage.updated mapping (prefers last_token_usage)
        match &parsed.events[12].payload {
            BerryEventPayload::UsageUpdated { usage } => {
                assert_eq!(usage.input_tokens, 100);
                assert_eq!(usage.output_tokens, 10);
                assert_eq!(usage.total_tokens, Some(110));
                assert_eq!(usage.thought_tokens, Some(4));
                assert_eq!(usage.cache_read_tokens, Some(80));
                assert_eq!(usage.cache_creation_tokens, None);
                assert_eq!(usage.context_tokens, Some(100));
                assert_eq!(usage.context_window, Some(258_400));
                assert_eq!(usage.model.as_deref(), Some("gpt-5.3-codex"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // exec_command_begin/end mapped once (response_item copy deduped)
        match &parsed.events[13].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "call-msg-1");
                assert_eq!(tool.name.as_deref(), Some("CodexBash"));
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(
                    tool.input.as_ref().unwrap()["command"],
                    json!(["echo", "hi"])
                );
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &parsed.events[14].payload {
            BerryEventPayload::ToolFailed { tool } => {
                assert_eq!(tool.call_id, "call-msg-1");
                assert_eq!(tool.status, ToolStatus::Failed);
                assert_eq!(tool.output, Some(json!("boom")));
                assert_eq!(tool.error.as_deref(), Some("boom"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // web_search_call -> started + completed
        match &parsed.events[15].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "web-search-line-29");
                assert_eq!(tool.name.as_deref(), Some("WebSearch"));
                assert_eq!(tool.kind, ToolKind::Search);
                assert_eq!(tool.input, Some(json!({"type": "search", "query": "rust"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &parsed.events[16].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "web-search-line-29");
                assert_eq!(tool.status, ToolStatus::Completed);
                assert_eq!(tool.output, Some(Value::Null));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // local_shell_call
        match &parsed.events[17].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "call-shell-1");
                assert_eq!(tool.name.as_deref(), Some("local_shell"));
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(
                    tool.input,
                    Some(json!({"type": "exec", "command": ["uname"]}))
                );
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &parsed.events[18].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.output, Some(json!("Linux")));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &parsed.events[19].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "call-title-1");
                assert_eq!(tool.name.as_deref(), Some("change_title"));
                assert_eq!(tool.kind, ToolKind::Other);
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // Aggregated diagnostics.
        let warnings = &parsed.warnings;
        let joined = warnings.join("\n");
        assert!(
            joined.contains("malformed or non-JSON line(s) skipped (first at line 33)"),
            "warnings: {joined}"
        );
        assert!(
            joined.contains("collapsed 2 mirrored event_msg/response_item duplicate message(s)"),
            "warnings: {joined}"
        );
        assert!(
            joined.contains("ignored 2 non-conversation line(s) (types: compacted=1, weird_top=1)"),
            "warnings: {joined}"
        );
        assert!(
            joined.contains("ignored 1 unsupported response_item row(s) (types: mystery_item=1)"),
            "warnings: {joined}"
        );
        assert!(
            joined.contains("ignored 1 unsupported event_msg row(s) (types: mystery_event=1)"),
            "warnings: {joined}"
        );
        assert!(
            joined.contains("skipped 1 token_count row(s) with null/empty info"),
            "warnings: {joined}"
        );

        // Parsing is deterministic: ids and event ids are stable across runs.
        let again = parse_codex_transcript(path, &content);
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
    fn mirrored_message_dedupe_rules() {
        let path = Path::new("/tmp/p/dedupe.jsonl");

        // response_item first, event_msg mirrors it -> event_msg replaces it.
        let response_then_event = jsonl(&[
            row(
                0,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"user","id":"msg-r",
                    "content":[{"type":"input_text","text":"same"}]
                }}),
            ),
            row(
                0,
                json!({"type":"event_msg","payload":{
                    "type":"user_message","message":"same\n"
                }}),
            ),
        ]);
        let parsed = parse_codex_transcript(path, &response_then_event);
        assert_eq!(parsed.messages.len(), 1);
        assert_eq!(parsed.messages[0].role, "user");
        assert_eq!(
            parsed.messages[0].content,
            json!({"type": "text", "text": "same\n"})
        );
        assert_eq!(parsed.messages[0].local_id.as_deref(), Some("codex:line-2"));
        assert_eq!(parsed.stats.deduplicated_messages, 1);
        assert_eq!(parsed.stats.user_messages, 1);

        // event_msg first, response_item mirrors it -> response_item dropped.
        let event_then_response = jsonl(&[
            row(
                0,
                json!({"type":"event_msg","payload":{"type":"user_message","message":"same"}}),
            ),
            row(
                0,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"user","id":"msg-r",
                    "content":[{"type":"input_text","text":"same"}]
                }}),
            ),
        ]);
        let parsed = parse_codex_transcript(path, &event_then_response);
        assert_eq!(parsed.messages.len(), 1);
        assert_eq!(parsed.messages[0].local_id.as_deref(), Some("codex:line-1"));
        assert_eq!(parsed.stats.deduplicated_messages, 1);

        // Every response_item copy of the most recent event user message drops.
        let repeat = jsonl(&[
            row(
                0,
                json!({"type":"event_msg","payload":{"type":"user_message","message":"repeat"}}),
            ),
            row(
                0,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"user","content":"repeat"
                }}),
            ),
            row(
                0,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"user","content":"repeat"
                }}),
            ),
        ]);
        let parsed = parse_codex_transcript(path, &repeat);
        assert_eq!(parsed.messages.len(), 1);
        assert_eq!(parsed.messages[0].local_id.as_deref(), Some("codex:line-1"));
        assert_eq!(parsed.stats.deduplicated_messages, 2);

        // Adjacent duplicates from the same source are two real turns.
        let same_source = jsonl(&[
            row(
                0,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"user","content":[{"type":"input_text","text":"same"}]
                }}),
            ),
            row(
                1,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"user","content":[{"type":"input_text","text":"same"}]
                }}),
            ),
        ]);
        let parsed = parse_codex_transcript(path, &same_source);
        assert_eq!(parsed.messages.len(), 2);
        assert_eq!(
            parsed
                .messages
                .iter()
                .map(|m| m.local_id.clone().unwrap())
                .collect::<Vec<_>>(),
            vec!["codex:line-1", "codex:line-2"]
        );
        assert_eq!(parsed.stats.deduplicated_messages, 0);

        // A later response_item user turn that repeats earlier text is kept
        // once an assistant message breaks the adjacency.
        let later_repeat = jsonl(&[
            row(
                0,
                json!({"type":"event_msg","payload":{"type":"user_message","message":"repeat"}}),
            ),
            row(
                0,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"user","content":"repeat"
                }}),
            ),
            row(
                1,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"assistant","id":"msg-a",
                    "content":[{"type":"output_text","text":"answer"}]
                }}),
            ),
            row(
                2,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"user","content":"repeat"
                }}),
            ),
        ]);
        let parsed = parse_codex_transcript(path, &later_repeat);
        assert_eq!(
            parsed
                .messages
                .iter()
                .map(|m| m.role.as_str())
                .collect::<Vec<_>>(),
            vec!["user", "assistant", "user"]
        );
        assert_eq!(parsed.stats.deduplicated_messages, 1);
        assert_eq!(parsed.events.len(), 1);
        assert_eq!(parsed.events[0].event_type(), "message.settled");

        // Mirrored assistant pair: event_msg first keeps event_msg.
        let agent_event_first = jsonl(&[
            row(
                0,
                json!({"type":"event_msg","payload":{"type":"agent_message","message":"reply"}}),
            ),
            row(
                0,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"assistant","id":"msg-a",
                    "content":[{"type":"output_text","text":"reply"}]
                }}),
            ),
        ]);
        let parsed = parse_codex_transcript(path, &agent_event_first);
        assert_eq!(parsed.messages.len(), 1);
        assert_eq!(parsed.messages[0].local_id.as_deref(), Some("codex:line-1"));
        assert_eq!(parsed.events.len(), 1);
        assert_eq!(
            parsed.events[0].source.native_item_id.as_deref(),
            Some("line-1")
        );
        assert_eq!(parsed.stats.deduplicated_messages, 1);

        // Mirrored assistant pair: response_item first keeps response_item.
        let agent_response_first = jsonl(&[
            row(
                0,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"assistant","id":"msg-a",
                    "content":[{"type":"output_text","text":"reply"}]
                }}),
            ),
            row(
                0,
                json!({"type":"event_msg","payload":{"type":"agent_message","message":"reply"}}),
            ),
        ]);
        let parsed = parse_codex_transcript(path, &agent_response_first);
        assert_eq!(parsed.messages.len(), 1);
        assert_eq!(parsed.messages[0].local_id.as_deref(), Some("codex:msg-a"));
        assert_eq!(parsed.events.len(), 1);
        assert_eq!(
            parsed.events[0].source.native_item_id.as_deref(),
            Some("msg-a")
        );
        assert_eq!(parsed.stats.deduplicated_messages, 1);

        // Distinct assistant messages from the same source are kept.
        let distinct_agent = jsonl(&[
            row(
                0,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"assistant","id":"msg-a","content":[{"type":"output_text","text":"one"}]
                }}),
            ),
            row(
                1,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"assistant","id":"msg-b","content":[{"type":"output_text","text":"two"}]
                }}),
            ),
        ]);
        let parsed = parse_codex_transcript(path, &distinct_agent);
        assert_eq!(parsed.messages.len(), 2);
        assert_eq!(parsed.events.len(), 2);
        assert_eq!(parsed.stats.deduplicated_messages, 0);

        // Injected context filtering applies to response_item user messages only.
        let injected = jsonl(&[
            row(
                0,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"user",
                    "content":[{"type":"input_text","text":"# AGENTS.md instructions for /repo\n<INSTRUCTIONS>x</INSTRUCTIONS>"}]
                }}),
            ),
            row(
                0,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"user",
                    "content":"<environment_context>\n<cwd>/repo</cwd>\n</environment_context>"
                }}),
            ),
            row(
                0,
                json!({"type":"event_msg","payload":{
                    "type":"user_message","message":"# AGENTS.md instructions for /repo\n<INSTRUCTIONS>x</INSTRUCTIONS>"
                }}),
            ),
            row(
                1,
                json!({"type":"response_item","payload":{
                    "type":"message","role":"user",
                    "content":"Please inspect this block:\n<environment_context>\n</environment_context>\nend"
                }}),
            ),
        ]);
        let parsed = parse_codex_transcript(path, &injected);
        assert_eq!(parsed.stats.injected_user_messages_ignored, 2);
        assert_eq!(parsed.messages.len(), 2);
        assert_eq!(parsed.messages[0].local_id.as_deref(), Some("codex:line-3"));
        assert!(
            parsed.messages[0].content["text"]
                .as_str()
                .unwrap()
                .starts_with("# AGENTS.md instructions")
        );
        assert_eq!(parsed.messages[1].local_id.as_deref(), Some("codex:line-4"));
    }

    #[test]
    fn injected_response_user_message_predicate() {
        assert!(should_ignore_injected_response_user_message(
            "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>ignore</INSTRUCTIONS>"
        ));
        assert!(should_ignore_injected_response_user_message(
            "# agents.md instructions for /repo"
        ));
        assert!(should_ignore_injected_response_user_message(
            "<environment_context>\n  <current_date>2026-07-07</current_date>\n</environment_context>"
        ));
        assert!(should_ignore_injected_response_user_message(
            "<ENVIRONMENT_CONTEXT>\n</ENVIRONMENT_CONTEXT>"
        ));
        assert!(!should_ignore_injected_response_user_message(
            "normal user message"
        ));
        assert!(!should_ignore_injected_response_user_message(
            "Please inspect this transcript block:\n<environment_context>\n</environment_context>\nThis is part of my prompt."
        ));
        assert!(!should_ignore_injected_response_user_message(
            "<environment_context>\n<current_date>2026-07-07</current_date>"
        ));
    }

    #[test]
    fn session_id_falls_back_to_filename_uuid_then_stem_then_synthetic() {
        let content = jsonl(&[row(
            0,
            json!({"type":"event_msg","payload":{"type":"user_message","message":"hi"}}),
        )]);
        let uuid_path = Path::new(
            "/tmp/sessions/2026/06/27/rollout-2026-06-27T19-27-44-019cb3ad-dfdd-7020-801e-c7439923e8e9.jsonl",
        );
        let parsed = parse_codex_transcript(uuid_path, &content);
        assert_eq!(parsed.raw_session_id, SESSION);
        assert_eq!(parsed.session_id, SESSION);

        let stem_path = Path::new("/tmp/sessions/project/abc-123.jsonl");
        let parsed = parse_codex_transcript(stem_path, &content);
        assert_eq!(parsed.raw_session_id, "abc-123");
        assert_eq!(parsed.session_id, "abc-123");

        let synthetic = parse_codex_transcript(Path::new("/"), &content);
        assert!(synthetic.session_id.starts_with("codex-"));
        assert_eq!(synthetic.session_id.len(), "codex-".len() + 32);
        assert!(
            synthetic
                .warnings
                .iter()
                .any(|w| w.contains("synthetic session id")),
            "warnings: {:?}",
            synthetic.warnings
        );
    }

    #[test]
    fn oversized_session_id_is_hashed_with_warning() {
        let long_id = "s".repeat(80);
        let content = jsonl(&[
            row(0, json!({"type":"session_meta","payload":{"id":long_id}})),
            row(
                0,
                json!({"type":"event_msg","payload":{"type":"user_message","message":"hi"}}),
            ),
        ]);
        let parsed = parse_codex_transcript(Path::new("/tmp/p/rollout.jsonl"), &content);
        assert_eq!(parsed.raw_session_id, long_id);
        assert!(parsed.session_id.starts_with("cx_"));
        assert_eq!(parsed.session_id.len(), 35);
        assert!(
            parsed
                .warnings
                .iter()
                .any(|w| w.contains("exceeded 64 chars") && w.contains("hashed")),
            "warnings: {:?}",
            parsed.warnings
        );
        let again = parse_codex_transcript(Path::new("/tmp/p/rollout.jsonl"), &content);
        assert_eq!(parsed.session_id, again.session_id);
    }

    #[test]
    fn subagent_source_is_detected() {
        let subagent = jsonl(&[
            row(
                0,
                json!({"type":"session_meta","payload":{
                    "id":"sub-1","source":{"subagent":"review"},"cwd":"/w"
                }}),
            ),
            row(
                0,
                json!({"type":"event_msg","payload":{"type":"user_message","message":"hi"}}),
            ),
        ]);
        let parsed = parse_codex_transcript(Path::new("/tmp/p/sub.jsonl"), &subagent);
        assert!(parsed.is_subagent);

        let cli = jsonl(&[
            row(
                0,
                json!({"type":"session_meta","payload":{"id":"cli-1","source":"cli"}}),
            ),
            row(
                0,
                json!({"type":"event_msg","payload":{"type":"user_message","message":"hi"}}),
            ),
        ]);
        assert!(!parse_codex_transcript(Path::new("/tmp/p/cli.jsonl"), &cli).is_subagent);

        let other_object = jsonl(&[
            row(
                0,
                json!({"type":"session_meta","payload":{"id":"o-1","source":{"other":1}}}),
            ),
            row(
                0,
                json!({"type":"event_msg","payload":{"type":"user_message","message":"hi"}}),
            ),
        ]);
        assert!(!parse_codex_transcript(Path::new("/tmp/p/o.jsonl"), &other_object).is_subagent);
    }

    #[test]
    fn title_prefers_changed_title_then_first_user_text_truncated() {
        let long_prompt = "p".repeat(120);
        let fallback = jsonl(&[
            row(
                0,
                json!({"type":"session_meta","payload":{"id":"s1","cwd":"/w"}}),
            ),
            row(
                0,
                json!({"type":"event_msg","payload":{"type":"user_message","message":long_prompt}}),
            ),
        ]);
        let parsed = parse_codex_transcript(Path::new("/tmp/p/fb.jsonl"), &fallback);
        assert_eq!(parsed.title.as_deref(), Some("p".repeat(80).as_str()));

        let changed = jsonl(&[
            row(
                0,
                json!({"type":"session_meta","payload":{"id":"s2","cwd":"/w"}}),
            ),
            row(
                0,
                json!({"type":"event_msg","payload":{"type":"user_message","message":"first prompt"}}),
            ),
            row(
                1,
                json!({"type":"response_item","payload":{
                    "type":"function_call","name":"change_title",
                    "arguments":"{\"title\":\"First title\"}","call_id":"call-t-1"
                }}),
            ),
            row(
                2,
                json!({"type":"response_item","payload":{
                    "type":"function_call","name":"change_title",
                    "arguments":{"title":"Second title"},"call_id":"call-t-2"
                }}),
            ),
            row(
                3,
                json!({"type":"event_msg","payload":{
                    "type":"mcp_tool_call_end",
                    "invocation":{"tool":"change_title","arguments":{"title":"Via MCP"}}
                }}),
            ),
        ]);
        let parsed = parse_codex_transcript(Path::new("/tmp/p/title.jsonl"), &changed);
        assert_eq!(parsed.title.as_deref(), Some("Via MCP"));

        let no_title = jsonl(&[
            row(
                0,
                json!({"type":"session_meta","payload":{"id":"s3","cwd":"/w"}}),
            ),
            row(
                0,
                json!({"type":"event_msg","payload":{"type":"agent_message","message":"reply"}}),
            ),
        ]);
        assert_eq!(
            parse_codex_transcript(Path::new("/tmp/p/none.jsonl"), &no_title).title,
            None
        );
    }

    #[test]
    fn tool_names_map_to_unified_kinds() {
        assert_eq!(map_tool_name("shell"), ToolKind::Execute);
        assert_eq!(map_tool_name("exec_command"), ToolKind::Execute);
        assert_eq!(map_tool_name("CodexBash"), ToolKind::Execute);
        assert_eq!(map_tool_name("exec"), ToolKind::Execute);
        assert_eq!(map_tool_name("apply_patch"), ToolKind::Edit);
        assert_eq!(map_tool_name("edit"), ToolKind::Edit);
        assert_eq!(map_tool_name("read_file"), ToolKind::Read);
        assert_eq!(map_tool_name("Read"), ToolKind::Read);
        assert_eq!(map_tool_name("grep"), ToolKind::Search);
        assert_eq!(map_tool_name("search"), ToolKind::Search);
        assert_eq!(map_tool_name("web_search"), ToolKind::Search);
        assert_eq!(map_tool_name("update_plan"), ToolKind::Other);
        assert_eq!(map_tool_name(""), ToolKind::Other);
    }

    #[test]
    fn arguments_and_outputs_are_normalized() {
        assert_eq!(
            parse_arguments(Some(&json!("{\"cmd\":\"ls\"}"))),
            Some(json!({"cmd": "ls"}))
        );
        assert_eq!(parse_arguments(Some(&json!("[1,2]"))), Some(json!([1, 2])));
        assert_eq!(
            parse_arguments(Some(&json!("{not json"))),
            Some(json!("{not json"))
        );
        assert_eq!(
            parse_arguments(Some(&json!("*** Begin Patch"))),
            Some(json!("*** Begin Patch"))
        );
        assert_eq!(
            parse_arguments(Some(&json!({"a": 1}))),
            Some(json!({"a": 1}))
        );
        assert_eq!(parse_arguments(None), None);
        assert_eq!(parse_arguments(Some(&Value::Null)), None);

        assert_eq!(extract_tool_output(&json!("plain")), json!("plain"));
        assert_eq!(
            extract_tool_output(&json!({"content": "body"})),
            json!("body")
        );
        assert_eq!(
            extract_tool_output(&json!({
                "content":[{"type":"input_text","text":"a"},{"type":"input_text","text":"b"}]
            })),
            json!("a\nb")
        );
        assert_eq!(
            extract_tool_output(&json!([
                {"type":"input_text","text":"line1"},{"type":"input_text","text":"line2"}
            ])),
            json!("line1\nline2")
        );
        assert_eq!(
            extract_tool_output(&json!({"execution":"ok","tools":[1]})),
            json!({"execution": "ok", "tools": [1]})
        );
        assert_eq!(
            extract_tool_output(&json!([{"type": "input_image"}, 5])),
            json!([{"type": "input_image"}, 5])
        );
    }

    #[test]
    fn failure_rules_cover_payload_text_and_json_metadata() {
        // Plain-text exit code lines.
        assert!(!text_output_indicates_failure(
            "Chunk ID: f68270\nWall time: 0.85 seconds\nProcess exited with code 0\nOriginal token count: 798\nOutput:\nok"
        ));
        assert!(text_output_indicates_failure(
            "Chunk ID: abc\nWall time: 0.1 seconds\nProcess exited with code 1\nOutput:\nboom"
        ));
        assert!(!text_output_indicates_failure("Exit code: 0\nOutput:\nok"));
        assert!(text_output_indicates_failure("Exit code: 1\nOutput:\nboom"));
        assert!(text_output_indicates_failure("exit code:2"));
        assert!(!text_output_indicates_failure("exit code 0 ok"));
        assert!(text_output_indicates_failure("Error: no such file"));
        assert!(text_output_indicates_failure(
            "apply_patch verification failed: nope"
        ));
        assert!(!text_output_indicates_failure("Success. Updated files"));

        // JSON string outputs (custom_tool_call_output encoding).
        assert!(!value_indicates_failure(&json!(
            "{\"output\":\"Success. Updated\",\"metadata\":{\"exit_code\":0}}"
        )));
        assert!(value_indicates_failure(&json!(
            "{\"output\":\"Failed\",\"metadata\":{\"exit_code\":1}}"
        )));
        assert!(value_indicates_failure(&json!({
            "output":"Failed","metadata":{"exit_code":1}
        })));
        assert!(value_indicates_failure(&json!({
            "output":"Failed","metadata":{"exitCode":-1}
        })));
        assert!(value_indicates_failure(&json!({"success": false})));
        assert!(value_indicates_failure(&json!({"error": "bad"})));
        assert!(value_indicates_failure(&json!({"exit_code": 3})));
        assert!(value_indicates_failure(&json!({"status": "failed"})));
        assert!(!value_indicates_failure(&json!({"content": "text"})));

        // Payload flags override the output text.
        let ok_payload = json!({"type":"function_call_output","call_id":"c","output":"ok"});
        assert!(!function_output_failed(
            ok_payload.as_object().unwrap(),
            &json!("ok")
        ));
        let err_payload =
            json!({"type":"function_call_output","call_id":"c","output":"ok","is_error":true});
        assert!(function_output_failed(
            err_payload.as_object().unwrap(),
            &json!("ok")
        ));
        let status_payload =
            json!({"type":"function_call_output","call_id":"c","output":"ok","status":"cancelled"});
        assert!(function_output_failed(
            status_payload.as_object().unwrap(),
            &json!("ok")
        ));

        // exec_command_end failure rule.
        let good = json!({"status":"completed","exit_code":0,"output":"ok"});
        assert!(!exec_command_failed(good.as_object().unwrap()));
        let bad = json!({"status":"completed","exit_code":2,"output":"boom"});
        assert!(exec_command_failed(bad.as_object().unwrap()));
        let cancelled = json!({"status":"cancelled"});
        assert!(exec_command_failed(cancelled.as_object().unwrap()));
        let errored = json!({"error":"nope"});
        assert!(exec_command_failed(errored.as_object().unwrap()));
    }

    #[test]
    fn reasoning_text_extraction_handles_summary_content_and_empty() {
        let summary_and_content = json!({
            "type":"reasoning",
            "summary":[{"type":"summary_text","text":"a"},{"type":"summary_text","text":"b"}],
            "content":[{"type":"reasoning_text","text":"c"}]
        });
        assert_eq!(
            extract_reasoning_text(summary_and_content.as_object().unwrap()).as_deref(),
            Some("a\nb\nc")
        );
        let text_only = json!({"type":"reasoning","text":"only"});
        assert_eq!(
            extract_reasoning_text(text_only.as_object().unwrap()).as_deref(),
            Some("only")
        );
        let encrypted =
            json!({"type":"reasoning","summary":[],"content":null,"encrypted_content":"x"});
        assert_eq!(extract_reasoning_text(encrypted.as_object().unwrap()), None);
        let empty = json!({"type":"reasoning","summary":[{"type":"summary_text","text":""}]});
        assert_eq!(extract_reasoning_text(empty.as_object().unwrap()), None);
    }

    #[test]
    fn usage_record_mapping_prefers_last_and_maps_all_fields() {
        let payload = json!({"type":"token_count"});
        let payload_obj = payload.as_object().unwrap();

        let info = json!({
            "total_token_usage":{
                "input_tokens":8498,"cached_input_tokens":7424,"output_tokens":200,
                "reasoning_output_tokens":90,"total_tokens":8698
            },
            "last_token_usage":{
                "input_tokens":100,"cached_input_tokens":80,"output_tokens":10,
                "reasoning_output_tokens":4,"total_tokens":110
            },
            "model_context_window":258400
        });
        let usage = build_usage_record(&info, payload_obj, Some("gpt-5.3-codex"), None).unwrap();
        assert_eq!(usage.input_tokens, 100);
        assert_eq!(usage.output_tokens, 10);
        assert_eq!(usage.total_tokens, Some(110));
        assert_eq!(usage.thought_tokens, Some(4));
        assert_eq!(usage.cache_read_tokens, Some(80));
        assert_eq!(usage.cache_creation_tokens, None);
        assert_eq!(usage.context_tokens, Some(100));
        assert_eq!(usage.context_window, Some(258_400));
        assert_eq!(usage.model.as_deref(), Some("gpt-5.3-codex"));

        // Falls back to total_token_usage when last is absent; context window
        // hint comes from task_started when info lacks model_context_window.
        let info_total_only = json!({
            "total_token_usage":{
                "input_tokens":500,"cached_input_tokens":300,"output_tokens":20,
                "reasoning_output_tokens":5,"total_tokens":520
            }
        });
        let usage = build_usage_record(
            &info_total_only,
            payload_obj,
            Some("gpt-5.4"),
            Some(128_000),
        )
        .unwrap();
        assert_eq!(usage.input_tokens, 500);
        assert_eq!(usage.output_tokens, 20);
        assert_eq!(usage.total_tokens, Some(520));
        assert_eq!(usage.thought_tokens, Some(5));
        assert_eq!(usage.cache_read_tokens, Some(300));
        assert_eq!(usage.context_tokens, Some(500));
        assert_eq!(usage.context_window, Some(128_000));
        assert_eq!(usage.model.as_deref(), Some("gpt-5.4"));

        // Info itself as source, cache write tokens, model / window precedence.
        let info_flat = json!({
            "input_tokens":5,"output_tokens":2,"cache_write_input_tokens":3,
            "model":"info-model","model_context_window":64000
        });
        let payload_with_model = json!({"type":"token_count","model_context_window":32000});
        let usage = build_usage_record(
            &info_flat,
            payload_with_model.as_object().unwrap(),
            Some("turn-model"),
            Some(1),
        )
        .unwrap();
        assert_eq!(usage.input_tokens, 5);
        assert_eq!(usage.output_tokens, 2);
        assert_eq!(usage.total_tokens, Some(7));
        assert_eq!(usage.cache_creation_tokens, Some(3));
        assert_eq!(usage.cache_read_tokens, None);
        assert_eq!(usage.model.as_deref(), Some("info-model"));
        assert_eq!(usage.context_window, Some(64_000));

        let payload_model_only = json!({"type":"token_count","model_context_window":32000});
        let info_no_model = json!({"input_tokens":1,"output_tokens":1});
        let usage = build_usage_record(
            &info_no_model,
            payload_model_only.as_object().unwrap(),
            Some("turn-model"),
            Some(1),
        )
        .unwrap();
        assert_eq!(usage.model.as_deref(), Some("turn-model"));
        assert_eq!(usage.context_window, Some(32_000));

        // Zero or unparseable usage yields None.
        let zero = json!({
            "last_token_usage":{"input_tokens":0,"output_tokens":0,"cached_input_tokens":0},
            "total_token_usage":{},
            "model_context_window":258400
        });
        assert!(build_usage_record(&zero, payload_obj, None, None).is_none());
        assert!(
            build_usage_record(&json!({"model_context_window": 1}), payload_obj, None, None)
                .is_none()
        );
    }

    #[test]
    fn token_count_context_window_hint_tracks_task_started() {
        let content = jsonl(&[
            row(
                0,
                json!({"type":"session_meta","payload":{"id":"s1","cwd":"/w"}}),
            ),
            row(
                0,
                json!({"type":"turn_context","payload":{"model":"gpt-5.3-codex"}}),
            ),
            row(
                1,
                json!({"type":"event_msg","payload":{"type":"task_started","model_context_window":200000}}),
            ),
            row(
                2,
                json!({"type":"event_msg","payload":{
                    "type":"token_count",
                    "info":{"last_token_usage":{"input_tokens":10,"output_tokens":2}}
                }}),
            ),
            row(
                3,
                json!({"type":"event_msg","payload":{
                    "type":"token_count",
                    "info":{"last_token_usage":{"input_tokens":0,"output_tokens":0}}
                }}),
            ),
        ]);
        let parsed = parse_codex_transcript(Path::new("/tmp/p/usage.jsonl"), &content);
        assert_eq!(parsed.events.len(), 1);
        match &parsed.events[0].payload {
            BerryEventPayload::UsageUpdated { usage } => {
                assert_eq!(usage.context_window, Some(200_000));
                assert_eq!(usage.model.as_deref(), Some("gpt-5.3-codex"));
                assert_eq!(usage.context_tokens, Some(10));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(parsed.stats.token_count_events, 2);
        assert_eq!(parsed.stats.usage_skipped_zero, 1);
        assert!(
            parsed
                .warnings
                .iter()
                .any(|w| w.contains("zero/unparseable usage")),
            "warnings: {:?}",
            parsed.warnings
        );
    }

    #[test]
    fn web_search_error_status_and_tool_search_mapping() {
        let content = jsonl(&[
            row(0, json!({"type":"session_meta","payload":{"id":"s1"}})),
            row(
                1,
                json!({"type":"response_item","payload":{
                    "type":"web_search_call","status":"failed","action":{"type":"search","query":"q"}
                }}),
            ),
            row(
                2,
                json!({"type":"response_item","payload":{
                    "type":"tool_search_call","call_id":"ts-1","arguments":"{\"query\":\"files\"}"
                }}),
            ),
            row(
                2,
                json!({"type":"response_item","payload":{
                    "type":"tool_search_output","call_id":"ts-1","execution":"succeeded",
                    "tools":[{"name":"read_file"}]
                }}),
            ),
            row(
                3,
                json!({"type":"response_item","payload":{
                    "type":"function_call_output","call_id":"ghost","output":"orphan"
                }}),
            ),
        ]);
        let parsed = parse_codex_transcript(Path::new("/tmp/p/tools.jsonl"), &content);
        let types: Vec<&str> = parsed.events.iter().map(|e| e.event_type()).collect();
        assert_eq!(
            types,
            vec![
                "tool.started",
                "tool.failed",
                "tool.started",
                "tool.completed",
                "tool.completed"
            ]
        );
        match &parsed.events[0].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "web-search-line-2");
                assert_eq!(tool.name.as_deref(), Some("WebSearch"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &parsed.events[1].payload {
            BerryEventPayload::ToolFailed { tool } => {
                assert_eq!(tool.call_id, "web-search-line-2");
                assert_eq!(tool.error.as_deref(), Some("tool failed"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &parsed.events[2].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "ts-1");
                assert_eq!(tool.name.as_deref(), Some("ToolSearch"));
                assert_eq!(tool.kind, ToolKind::Search);
                assert_eq!(tool.input, Some(json!({"query": "files"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &parsed.events[3].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "ts-1");
                assert_eq!(tool.name.as_deref(), Some("ToolSearch"));
                assert_eq!(
                    tool.output,
                    Some(json!({"execution": "succeeded", "tools": [{"name": "read_file"}]}))
                );
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &parsed.events[4].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "ghost");
                assert_eq!(tool.name, None);
                assert_eq!(tool.kind, ToolKind::Other);
                assert_eq!(tool.output, Some(json!("orphan")));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(parsed.stats.unpaired_tool_results, 1);
        assert!(
            parsed
                .warnings
                .iter()
                .any(|w| w.contains("had no matching tool call")),
            "warnings: {:?}",
            parsed.warnings
        );
    }

    #[test]
    fn missing_timestamps_and_odd_rows_are_tolerated() {
        let content = [
            json!({
                "type":"event_msg","payload":{"type":"user_message","message":"no ts yet"}
            })
            .to_string(),
            String::new(),
            json!({
                "timestamp":ts(5),"type":"event_msg","payload":{"type":"user_message","message":"with ts"}
            })
            .to_string(),
            json!({
                "type":"event_msg","payload":{"type":"user_message","message":"carries previous"}
            })
            .to_string(),
            json!({
                "timestamp":"bogus","type":"response_item","payload":{
                    "type":"message","role":"assistant","content":[{"type":"output_text","text":"reply"}]
                }
            })
            .to_string(),
        ]
        .join("\n");
        let parsed = parse_codex_transcript(Path::new("/tmp/p/odd.jsonl"), &content);
        assert_eq!(parsed.stats.missing_timestamp_rows, 3);
        assert_eq!(parsed.stats.lines_total, 4);
        assert_eq!(parsed.created_at, iso_ms(5));
        assert_eq!(parsed.updated_at, iso_ms(5));
        assert_eq!(parsed.messages.len(), 4);
        assert_eq!(parsed.messages[0].created_at, 0);
        assert_eq!(parsed.messages[1].created_at, iso_ms(5));
        assert_eq!(parsed.messages[2].created_at, iso_ms(5));
        assert_eq!(parsed.messages[3].created_at, iso_ms(5));
        assert_eq!(parsed.events.len(), 1);
        assert_eq!(parsed.events[0].timestamp, iso_ms(5));
        assert!(
            parsed
                .warnings
                .iter()
                .any(|w| w.contains("missing or unparseable timestamp")),
            "warnings: {:?}",
            parsed.warnings
        );

        // No parseable timestamps at all -> 0 with warning.
        let no_ts = jsonl(&[row(
            0,
            json!({"type":"event_msg","payload":{"type":"user_message","message":"hi"}}),
        )])
        .replace(&format!("\"timestamp\":\"{}\",", ts(0)), "");
        let parsed = parse_codex_transcript(Path::new("/tmp/p/nots.jsonl"), &no_ts);
        assert_eq!(parsed.created_at, 0);
        assert_eq!(parsed.updated_at, 0);
        assert!(
            parsed
                .warnings
                .iter()
                .any(|w| w.contains("session timestamps default to 0")),
            "warnings: {:?}",
            parsed.warnings
        );
    }

    #[test]
    fn scan_recurses_and_sorts_jsonl_files() {
        let root = unique_temp_dir("scan");
        std::fs::create_dir_all(root.join("2026/03/04")).unwrap();
        std::fs::create_dir_all(root.join("2026/03/03")).unwrap();
        std::fs::write(root.join("2026/03/03/rollout-b.jsonl"), "").unwrap();
        std::fs::write(root.join("2026/03/03/rollout-a.jsonl"), "").unwrap();
        std::fs::write(root.join("2026/03/04/nested.jsonl"), "").unwrap();
        std::fs::write(root.join("2026/03/04/UPPER.JSONL"), "").unwrap();
        std::fs::write(root.join("2026/03/04/notes.txt"), "").unwrap();
        std::fs::write(root.join("session_index.jsonl"), "").unwrap();

        let scan = scan_codex_transcripts(&root).unwrap();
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
                "2026/03/03/rollout-a.jsonl",
                "2026/03/03/rollout-b.jsonl",
                "2026/03/04/UPPER.JSONL",
                "2026/03/04/nested.jsonl",
                "session_index.jsonl"
            ]
        );

        let missing = root.join("does-not-exist");
        let err = scan_codex_transcripts(&missing).unwrap_err();
        assert!(matches!(err, ImportError::Io(_)));

        let file_path = root.join("2026/03/04/notes.txt");
        let err = scan_codex_transcripts(&file_path).unwrap_err();
        assert!(matches!(err, ImportError::Runtime(_)));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn dry_run_skips_subagents_and_dedupes_duplicate_sessions() {
        let root = unique_temp_dir("dryrun");
        let new_dir = root.join("2026/03/03");
        let old_dir = root.join("2026/03/02");
        std::fs::create_dir_all(&new_dir).unwrap();
        std::fs::create_dir_all(&old_dir).unwrap();

        let body_a = jsonl(&[
            row(
                0,
                json!({"type":"session_meta","payload":{"id":"codex-a","cwd":"/w","originator":"o","cli_version":"1"}}),
            ),
            row(
                0,
                json!({"type":"event_msg","payload":{"type":"user_message","message":"hello a"}}),
            ),
            row(
                1,
                json!({"type":"event_msg","payload":{"type":"agent_message","message":"reply a"}}),
            ),
        ]);
        let body_b = jsonl(&[
            row(
                0,
                json!({"type":"session_meta","payload":{"id":"codex-b","cwd":"/w"}}),
            ),
            row(
                0,
                json!({"type":"event_msg","payload":{"type":"user_message","message":"hello b"}}),
            ),
        ]) + "\nnot json";
        let subagent = jsonl(&[
            row(
                0,
                json!({"type":"session_meta","payload":{"id":"codex-sub","source":{"subagent":"x"}}}),
            ),
            row(
                0,
                json!({"type":"event_msg","payload":{"type":"user_message","message":"sub"}}),
            ),
        ]);
        let newer = new_dir.join("rollout-a.jsonl");
        let older = old_dir.join("rollout-a-old.jsonl");
        std::fs::write(&newer, &body_a).unwrap();
        std::fs::write(&older, &body_a).unwrap();
        std::fs::write(new_dir.join("rollout-b.jsonl"), &body_b).unwrap();
        std::fs::write(new_dir.join("rollout-sub.jsonl"), &subagent).unwrap();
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
            .block_on(import_codex_transcripts_async(
                &root,
                "mysql://root:root@127.0.0.1:1/unused",
                true,
            ))
            .unwrap();
        assert!(report.dry_run);
        assert_eq!(report.files_total, Some(4));
        assert_eq!(report.sessions_total, 2);
        assert_eq!(report.sessions_created, 0);
        assert_eq!(report.sessions_existing, 0);
        assert_eq!(report.messages_total, 3);
        assert_eq!(report.messages_imported, 0);
        assert_eq!(report.events_created, 0);
        assert_eq!(report.events_deduplicated, 0);
        let warnings = report.warnings.join("\n");
        assert!(
            warnings.contains("skipped 1 subagent transcript file(s)"),
            "warnings: {warnings}"
        );
        assert!(
            warnings.contains("duplicate session id `codex-a`")
                && warnings.contains(&older.display().to_string()),
            "warnings: {warnings}"
        );
        assert!(
            warnings.contains("malformed or non-JSON line(s) skipped"),
            "warnings: {warnings}"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn nested_runtime_is_rejected_for_sync_facade() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let err = rt
            .block_on(async {
                import_codex_transcripts(
                    Path::new("/tmp/does-not-matter"),
                    "mysql://root:root@127.0.0.1:1/x",
                    true,
                )
            })
            .unwrap_err();
        assert!(matches!(err, ImportError::Runtime(_)));
    }
}
