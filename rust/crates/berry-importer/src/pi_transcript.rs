//! Pi local session importer (K-05 third slice: Parity K-05).
//!
//! Scans a Pi sessions root (the CLI passes `~/.pi/agent/sessions`, or
//! `$PI_CODING_AGENT_SESSION_DIR` / `$PI_CODING_AGENT_DIR/sessions`) and
//! imports the local sessions into the Berry MySQL store using the same
//! session / message / replay-event semantics as
//! [`crate::claude_transcript`], [`crate::codex_transcript`],
//! [`crate::opencode_transcript`] and [`crate::import`].
//!
//! ## On-disk storage (as read by the legacy TS implementation)
//!
//! The legacy local-session importer
//! (`cli/src/modules/common/piSessions.ts`) reads Pi coding-agent session
//! files: **`*.jsonl`** files found recursively under the sessions root (one
//! file per session, e.g. `--work-project--/2026-08-04T01-00-00-000Z_<id>.jsonl`).
//! Each file is a JSONL log whose first `type: "session"` row names the
//! session:
//!
//! * `{type:"session", version, id, timestamp, cwd}` — the session header.
//!   The first record with `type == "session"` supplies the native session id
//!   and `cwd`; a file without one (or with an empty id) is skipped.
//! * Entries are append-only tree nodes (`{type, id, parentId, timestamp, ...}`).
//!   Only the **active leaf ancestry** is imported: the leaf is the last entry
//!   carrying an `id`, and the active path is walked through `parentId` until
//!   a missing/cyclic parent. Entries on abandoned branches are skipped (the
//!   legacy reader's `activeEntryIds` / `leafEntryId` model). Entries without
//!   an `id` are skipped.
//! * Metadata entries on the active path: `session_info` (`name` → title,
//!   last one wins), `model_change` (`modelId`), `thinking_level_change`
//!   (`thinkingLevel`), and the latest assistant `message.model`.
//! * Conversation entries:
//!   - `type:"message"` with `message.role == "user"`: `content` is a string
//!     or blocks (`text`, `image` → `[Image attachment: <mimeType>]`) and is
//!     projected as a `messages` row (`role = "user"`).
//!   - `message.role == "assistant"`: `content` is a string or blocks
//!     (`text`, `thinking`, `toolCall`). Each typed block consumes a block
//!     index (legacy `blockIndex`), used as the stable item suffix. Text
//!     blocks project a `messages` row (`role = "assistant"`) + a
//!     `message.settled` event; `thinking` blocks emit `thinking.settled`;
//!     `toolCall` blocks emit `tool.started` (the tool's `id` /
//!     `toolCallId` is the call id and native item id). The message's
//!     `usage` object (`input`, `output`, `cacheRead`, `cacheWrite`,
//!     `totalTokens`) emits `usage.updated` (state channel); zero/empty usage
//!     is skipped.
//!   - `message.role == "toolResult"`: `toolCallId` pairs with the earlier
//!     `toolCall` (name/kind); `content` is normalised to text output and
//!     `isError` selects `tool.failed` vs `tool.completed`.
//!   - `type:"bashExecution"`: `command` / `output` / `exitCode` project a
//!     `tool.started` + `tool.completed|failed` pair (`callId =
//!     pi-bash-<entryId>`, tool name `bash`, kind Execute).
//!   - `type:"custom_message"` with `display == true`: visible extension
//!     text projects an assistant `messages` row + `message.settled`.
//!   - `type:"compaction"`: `summary` emits `context.compaction.summary`
//!     (state channel, `compactionId = "<entryId>:compaction"`).
//!   - `type:"branch_summary"`: `summary` projects an assistant message +
//!     `message.settled` with the legacy `[Branch summary]` prefix.
//!   - Other entries (`custom`, `label`, unknown types) are metadata/no-ops
//!     and counted in aggregated warnings.
//!
//! Malformed JSON lines, non-object rows and role-less/empty messages are
//! skipped and folded into aggregated warnings (never one warning per row).
//! When two files carry the same session id, the newest file (mtime; path
//! breaks ties) wins and the other is skipped with a warning.
//!
//! ## Ids and event semantics
//!
//! * Session id = the header `id`; ids over 64 chars are hashed to
//!   `pi_<32hex>` with a warning.
//! * Title = explicit `session_info.name`, else the first user text
//!   truncated to 80 chars (ellipsis), else the `cwd` basename, else the first
//!   8 chars of the session id.
//! * Message id = `pim_<32hex>` = sha256(session_id, item_key) where
//!   `item_key` is `"<entry id>:<suffix>"` (`user`, the assistant block index,
//!   `usage`, `custom_message`, `compaction`, `branch_summary`).
//!   `local_id` = `pi:<session id>:<entry id>:<suffix>` (dropped to `NULL`
//!   when longer than 128 chars or duplicated).
//! * Event ids are derived with `berry_protocol::derive_event_id` from
//!   `(session_id, native_item_id, event_type)` where `native_item_id` is the
//!   `"<entry id>:<suffix>"` item key for text/thinking/usage/compaction
//!   events and the tool call id for tool events. A re-run therefore dedupes
//!   every event.
//! * Every emitted event is history: `origin = replay`, `source.kind = agent`,
//!   `source.agent = "pi"`, `source.backend = "pi-transcript"`,
//!   `turn_id = None`, `timestamp` = the native time in ms. Transcript events
//!   (`message.settled`, `thinking.settled`, `tool.*`) use
//!   `channel = transcript`; state events (`usage.updated`,
//!   `context.compaction.summary`) use `channel = state`.
//! * Timestamps accept ISO-8601 strings or numbers; numbers below
//!   `1_000_000_000_000` are treated as seconds and multiplied by 1000
//!   (the legacy `parseTimestamp` rule). Message entries prefer
//!   `message.timestamp` over the entry `timestamp`; a missing timestamp
//!   falls back to the file mtime for the event/message row, while the
//!   session `created_at` / `updated_at` use the parsed timestamps (falling
//!   back to mtime only when the file carries none).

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
use crate::decode::{output_preview, tool_result_output};
use crate::import::{
    ImportedSessionFields, MAX_AGENT, MAX_CWD, MAX_ID, MAX_LOCAL_ID, MAX_MODEL, MAX_TITLE,
    ensure_imported_session, fit_optional, record_event_outcomes,
    restore_imported_session_updated_at,
};
use crate::{ImportError, ImportReport};

/// `source.agent` stamped on every imported Pi event.
pub const PI_AGENT: &str = "pi";
/// `source.backend` stamped on every imported Pi event.
pub const PI_BACKEND: &str = "pi-transcript";

/// Default Pi sessions root, mirroring the legacy `getPiSessionsRoot`:
/// `$PI_CODING_AGENT_SESSION_DIR`, else `$PI_CODING_AGENT_DIR/sessions`, else
/// `~/.pi/agent/sessions`.
pub fn default_pi_root() -> PathBuf {
    if let Ok(direct) = std::env::var("PI_CODING_AGENT_SESSION_DIR") {
        let trimmed = direct.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(agent_home) = std::env::var("PI_CODING_AGENT_DIR") {
        let trimmed = agent_home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("sessions");
        }
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default();
    home.join(".pi").join("agent").join("sessions")
}

/// Result of [`scan_pi_sessions`].
#[derive(Debug, Clone, Default)]
pub struct PiScanResult {
    /// `*.jsonl` session files, sorted by path (deterministic order).
    pub files: Vec<PathBuf>,
}

/// Per-file parsing counters (diagnostics + tests).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PiLineStats {
    /// Non-empty lines seen.
    pub lines_total: u64,
    /// Lines that parsed as JSON objects.
    pub lines_parsed: u64,
    /// Non-empty lines that were not valid JSON objects.
    pub bad_lines: u64,
    /// `type:"session"` header rows seen.
    pub session_header_rows: u64,
    /// Non-session records seen (before the id check).
    pub entries: u64,
    /// Non-session records without a usable `id` (skipped).
    pub entries_without_id: u64,
    /// Known metadata entries (`session_info`, `model_change`,
    /// `thinking_level_change`) on the active path.
    pub metadata_entries: u64,
    /// Entries not on the active leaf ancestry (skipped).
    pub inactive_entries_skipped: u64,
    /// `type:"message"` entries on the active path.
    pub message_rows: u64,
    /// Projected `messages` rows with `role = "user"`.
    pub user_messages: u64,
    /// Projected `messages` rows with `role = "assistant"`.
    pub assistant_messages: u64,
    /// `thinking.settled` events emitted.
    pub thinking_events: u64,
    /// `tool.started` events emitted (assistant tool calls + bash executions).
    pub tool_starts: u64,
    /// `tool.completed` + `tool.failed` events emitted.
    pub tool_results: u64,
    /// `tool.failed` events emitted.
    pub tool_failures: u64,
    /// `bashExecution` entries seen on the active path.
    pub bash_executions: u64,
    /// `usage.updated` events emitted.
    pub usage_events: u64,
    /// Assistant `usage` objects that were zero/empty and skipped.
    pub usage_skipped_zero: u64,
    /// `context.compaction.summary` events emitted.
    pub compactions: u64,
    /// `branch_summary` entries converted.
    pub branch_summaries: u64,
    /// Visible `custom_message` entries converted.
    pub custom_messages: u64,
    /// Assistant blocks with an unknown/empty type or empty text/thinking
    /// content (ignored).
    pub ignored_blocks: u64,
    /// Message rows with an unknown role (ignored).
    pub ignored_roles: u64,
    /// Non-conversation / unknown entries on the active path (ignored).
    pub ignored_entries: u64,
    /// Empty user/assistant/custom/branch messages (ignored).
    pub ignored_empty_messages: u64,
    /// Entries with no parseable timestamp (file mtime used).
    pub missing_timestamps: u64,
    /// Duplicate event ids suppressed within one transcript.
    pub duplicate_events: u64,
    /// Duplicate message ids suppressed within one transcript.
    pub duplicate_messages: u64,
    /// Tool result messages with no matching tool call.
    pub unpaired_tool_results: u64,
    /// Tool call / result ids synthesized because the record carried none.
    pub missing_tool_ids: u64,
}

/// One projected `messages` row extracted from a Pi session file.
#[derive(Debug, Clone, PartialEq)]
pub struct PiProjectedMessage {
    pub id: String,
    pub role: String,
    pub seq: i64,
    pub local_id: Option<String>,
    pub content: Value,
    pub created_at: i64,
}

/// One parsed Pi session file.
#[derive(Debug, Clone)]
pub struct PiTranscript {
    /// Path of the session JSONL file.
    pub path: PathBuf,
    /// Session id actually imported (≤64 chars; hashed when the raw id was
    /// longer).
    pub session_id: String,
    /// Session id before hashing.
    pub raw_session_id: String,
    /// File modification time in ms (used for duplicate resolution and as the
    /// timestamp fallback for entries without one).
    pub modified_at: i64,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub model: Option<String>,
    pub thinking_level: Option<String>,
    /// Native leaf entry id (tip of the active path).
    pub leaf_entry_id: Option<String>,
    pub messages: Vec<PiProjectedMessage>,
    /// Replay events in transcript order (ids deterministic, store assigns
    /// `seq`).
    pub events: Vec<BerryEvent>,
    /// Earliest parsed timestamp across the header and active entries
    /// (0 when none).
    pub created_at: i64,
    /// Latest parsed timestamp across the header and active entries
    /// (0 when none).
    pub updated_at: i64,
    /// Aggregated diagnostics for this file.
    pub warnings: Vec<String>,
    pub stats: PiLineStats,
}

/// Result of [`parse_pi_transcripts`].
#[derive(Debug, Clone, Default)]
pub struct PiParseResult {
    pub transcripts: Vec<PiTranscript>,
    /// Cross-file and per-file diagnostics.
    pub warnings: Vec<String>,
    /// Number of `*.jsonl` files discovered by the scan (before parsing).
    pub files_total: usize,
}

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

/// Recursively find `*.jsonl` Pi session files under `root`.
///
/// Symlinks are not followed. Files are sorted by path so import order is
/// deterministic.
pub fn scan_pi_sessions(root: &Path) -> Result<PiScanResult, ImportError> {
    match std::fs::metadata(root) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => {
            return Err(ImportError::Runtime(format!(
                "pi sessions root is not a directory: {}",
                root.display()
            )));
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(ImportError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("pi sessions root not found: {}", root.display()),
            )));
        }
        Err(err) => return Err(ImportError::Io(err)),
    }
    let mut files = Vec::new();
    visit_dir(root, &mut files)?;
    files.sort();
    Ok(PiScanResult { files })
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
                .to_string_lossy()
                .to_ascii_lowercase()
                .ends_with(".jsonl")
        {
            out.push(path);
        }
    }
    Ok(())
}

fn file_mtime_ms(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|dur| dur.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Small extraction helpers
// ---------------------------------------------------------------------------

fn as_trimmed_str(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn get_trimmed(object: &Map<String, Value>, key: &str) -> Option<String> {
    object.get(key).and_then(as_trimmed_str)
}

fn object_trimmed(object: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(value) = object.get(*key).and_then(as_trimmed_str) {
            return Some(value);
        }
    }
    None
}

/// Parse a Pi timestamp value: ISO-8601 strings or numeric ms/seconds.
/// Numbers below `1_000_000_000_000` are treated as seconds and multiplied by
/// 1000 (the legacy TS `parseTimestamp` rule).
pub fn parse_pi_timestamp(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => {
            let raw = number.as_f64()?;
            if !raw.is_finite() || raw <= 0.0 {
                return None;
            }
            let ms = if raw < 1_000_000_000_000.0 {
                raw * 1000.0
            } else {
                raw
            };
            Some(ms.round() as i64)
        }
        Value::String(_) => parse_timestamp_value(value),
        _ => None,
    }
}

fn truncate_ellipsis(value: &str, max: usize) -> String {
    if value.chars().count() <= max {
        return value.to_string();
    }
    if max == 0 {
        return String::new();
    }
    let mut out: String = value.chars().take(max - 1).collect();
    out.push('…');
    out
}

fn short_hash(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex::encode(&digest[..16])
}

/// Stable `messages.id` for one projected Pi message: sha256 over
/// `(session_id, item_key)` so ids are unique across sessions and stable
/// across runs.
fn make_message_id(session_id: &str, item_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"berry.pi.message.v1");
    hasher.update([0x1f]);
    hasher.update(session_id.as_bytes());
    hasher.update([0x1f]);
    hasher.update(item_key.as_bytes());
    let digest = hasher.finalize();
    format!("pim_{}", hex::encode(&digest[..16]))
}

fn fit_pi_session_id(raw_session_id: &str) -> (String, Option<String>) {
    if raw_session_id.chars().count() <= MAX_ID {
        return (raw_session_id.to_string(), None);
    }
    let hashed = format!("pi_{}", short_hash(raw_session_id.as_bytes()));
    let warning = format!("session id exceeded {MAX_ID} chars and was hashed to `{hashed}`");
    (hashed, Some(warning))
}

/// Map a Pi tool name to the unified `ToolKind`.
pub fn map_tool_name(name: &str) -> ToolKind {
    let normalized = name.trim().to_ascii_lowercase();
    let canonical: String = normalized
        .chars()
        .map(|c| if matches!(c, ' ' | '-' | ':') { '_' } else { c })
        .collect();
    match canonical.as_str() {
        "read" | "read_file" | "readfile" | "view" => ToolKind::Read,
        "write" | "write_file" | "create_file" => ToolKind::Write,
        "edit"
        | "edit_file"
        | "multiedit"
        | "apply_patch"
        | "patch"
        | "str_replace_editor"
        | "str_replace_based_edit_tool" => ToolKind::Edit,
        "delete" | "delete_file" | "remove" | "rm" => ToolKind::Delete,
        "move" | "rename" => ToolKind::Move,
        "bash" | "shell" | "exec" | "execute" | "run_command" | "command" | "terminal"
        | "local_shell" => ToolKind::Execute,
        "grep" | "glob" | "search" | "find" | "ls" | "list" | "ripgrep" | "web_search"
        | "websearch" | "tool_search" | "toolsearch" => ToolKind::Search,
        "webfetch" | "fetch" | "web_fetch" | "http" => ToolKind::Fetch,
        "task" | "agent" | "subagent" => ToolKind::Subagent,
        _ => ToolKind::Other,
    }
}

/// Extract user text from a Pi user message `content`: a string or an array
/// of blocks (`text` blocks plus `[Image attachment: <mimeType>]`
/// placeholders, joined by newlines), mirroring the legacy `extractUserText`.
fn extract_user_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(items) => {
            let mut parts: Vec<String> = Vec::new();
            for item in items {
                if let Some(text) = item.as_str() {
                    if !text.is_empty() {
                        parts.push(text.to_string());
                    }
                    continue;
                }
                let Some(block) = item.as_object() else {
                    continue;
                };
                match block.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(text) = block
                            .get("text")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            parts.push(text.to_string());
                        }
                    }
                    Some("image") => {
                        let mime = block
                            .get("mimeType")
                            .or_else(|| block.get("mime_type"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("image");
                        parts.push(format!("[Image attachment: {mime}]"));
                    }
                    _ => {}
                }
            }
            parts.join("\n")
        }
        _ => String::new(),
    }
}

/// Extract prose from a string or an array of string / `text` blocks (the
/// legacy `extractText` used by `custom_message`).
fn extract_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(items) => {
            let mut parts: Vec<String> = Vec::new();
            for item in items {
                if let Some(text) = item.as_str() {
                    if !text.is_empty() {
                        parts.push(text.to_string());
                    }
                    continue;
                }
                let Some(block) = item.as_object() else {
                    continue;
                };
                if block.get("type").and_then(Value::as_str) == Some("text")
                    && let Some(text) = block
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                {
                    parts.push(text.to_string());
                }
            }
            parts.join("\n")
        }
        _ => String::new(),
    }
}

fn nonneg_i64(object: &Map<String, Value>, keys: &[&str]) -> Option<i64> {
    for key in keys {
        let Some(value) = object.get(*key) else {
            continue;
        };
        let parsed = match value {
            Value::Number(number) => number
                .as_i64()
                .or_else(|| number.as_f64().map(|f| f.round() as i64)),
            Value::String(text) => text.trim().parse::<i64>().ok(),
            _ => None,
        };
        if let Some(v) = parsed.filter(|v| *v >= 0) {
            return Some(v);
        }
    }
    None
}

/// Build a [`UsageRecord`] from a Pi assistant `message.usage` object
/// (`input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens`).
fn build_usage_record(usage: &Map<String, Value>, model: Option<&str>) -> Option<UsageRecord> {
    let input_tokens = nonneg_i64(usage, &["input", "inputTokens", "input_tokens"]).unwrap_or(0);
    let output_tokens =
        nonneg_i64(usage, &["output", "outputTokens", "output_tokens"]).unwrap_or(0);
    let cache_read_tokens = nonneg_i64(usage, &["cacheRead", "cache_read", "cacheReadTokens"]);
    let cache_creation_tokens =
        nonneg_i64(usage, &["cacheWrite", "cache_write", "cacheWriteTokens"]);
    let thought_tokens = nonneg_i64(
        usage,
        &[
            "reasoning",
            "reasoningTokens",
            "reasoning_tokens",
            "thoughtTokens",
            "thought_tokens",
        ],
    );
    let sum = input_tokens
        + output_tokens
        + cache_read_tokens.unwrap_or(0)
        + cache_creation_tokens.unwrap_or(0)
        + thought_tokens.unwrap_or(0);
    if sum <= 0 {
        return None;
    }
    let total_tokens = nonneg_i64(usage, &["totalTokens", "total_tokens", "total"]).unwrap_or(sum);
    let context_tokens =
        input_tokens + cache_read_tokens.unwrap_or(0) + cache_creation_tokens.unwrap_or(0);
    Some(UsageRecord {
        input_tokens,
        output_tokens,
        total_tokens: Some(total_tokens),
        thought_tokens,
        cache_read_tokens,
        cache_creation_tokens,
        context_tokens: Some(context_tokens),
        context_window: None,
        model: model.map(str::to_string),
        ..Default::default()
    })
}

// ---------------------------------------------------------------------------
// Builder (messages + replay events)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct ToolMeta {
    name: Option<String>,
    kind: ToolKind,
}

struct PiBuilder {
    session_id: String,
    label: String,
    stats: PiLineStats,
    messages: Vec<PiProjectedMessage>,
    events: Vec<BerryEvent>,
    seen_event_ids: HashSet<String>,
    seen_message_ids: HashSet<String>,
    seen_local_ids: HashSet<String>,
    pending_tools: HashMap<String, ToolMeta>,
    created_at: i64,
    updated_at: i64,
    first_user_text: Option<String>,
    current_model: Option<String>,
    ignored_entry_types: BTreeMap<String, u64>,
    fallback_timestamp: i64,
}

impl PiBuilder {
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

    #[allow(clippy::too_many_arguments)]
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
                agent: Some(PI_AGENT.to_string()),
                backend: Some(PI_BACKEND.to_string()),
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

    fn project_message(&mut self, role: &str, text: &str, created_at: i64, item_key: &str) -> bool {
        let id = make_message_id(&self.session_id, item_key);
        if !self.seen_message_ids.insert(id.clone()) {
            self.stats.duplicate_messages += 1;
            return false;
        }
        let candidate = format!("pi:{}:{}", self.session_id, item_key);
        let local_id = if candidate.chars().count() <= MAX_LOCAL_ID
            && self.seen_local_ids.insert(candidate.clone())
        {
            Some(candidate)
        } else {
            None
        };
        let seq = self.messages.len() as i64 + 1;
        self.messages.push(PiProjectedMessage {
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

    fn process_entry(&mut self, record: &Map<String, Value>) {
        let Some(entry_id) = get_trimmed(record, "id") else {
            return;
        };
        let entry_type = record
            .get("type")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let nested = record.get("message").and_then(Value::as_object);
        let parsed_ts = nested
            .and_then(|message| message.get("timestamp"))
            .and_then(parse_pi_timestamp)
            .or_else(|| record.get("timestamp").and_then(parse_pi_timestamp));
        let ts = match parsed_ts {
            Some(ts) => {
                self.note_ts(ts);
                ts
            }
            None => {
                self.stats.missing_timestamps += 1;
                self.fallback_timestamp
            }
        };
        match entry_type {
            "message" => self.handle_message(&entry_id, ts, record),
            "bashExecution" => self.handle_bash_execution(&entry_id, ts, record),
            "custom_message" => self.handle_custom_message(&entry_id, ts, record),
            "compaction" => self.handle_compaction(&entry_id, ts, record),
            "branch_summary" => self.handle_branch_summary(&entry_id, ts, record),
            "session_info" => self.stats.metadata_entries += 1,
            "model_change" => {
                if let Some(model) = get_trimmed(record, "modelId") {
                    self.current_model = Some(model);
                }
                self.stats.metadata_entries += 1;
            }
            "thinking_level_change" => self.stats.metadata_entries += 1,
            other => {
                let key = if other.is_empty() {
                    "<missing>".to_string()
                } else {
                    other.to_string()
                };
                *self.ignored_entry_types.entry(key).or_default() += 1;
                self.stats.ignored_entries += 1;
            }
        }
    }

    fn handle_message(&mut self, entry_id: &str, ts: i64, record: &Map<String, Value>) {
        let Some(message) = record.get("message").and_then(Value::as_object) else {
            self.stats.ignored_roles += 1;
            return;
        };
        self.stats.message_rows += 1;
        let role = message
            .get("role")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        match role {
            "user" => {
                let content = message.get("content").unwrap_or(&Value::Null);
                let text = extract_user_text(content).trim().to_string();
                if text.is_empty() {
                    self.stats.ignored_empty_messages += 1;
                    return;
                }
                if self.first_user_text.is_none() {
                    self.first_user_text = Some(text.clone());
                }
                let item_key = format!("{entry_id}:user");
                self.project_message("user", &text, ts, &item_key);
            }
            "assistant" => self.handle_assistant(entry_id, ts, message),
            "toolResult" => self.handle_tool_result(entry_id, ts, message),
            _ => self.stats.ignored_roles += 1,
        }
    }

    fn handle_assistant(&mut self, entry_id: &str, ts: i64, message: &Map<String, Value>) {
        if let Some(model) = message
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            self.current_model = Some(model.to_string());
        }
        let blocks: Vec<Value> = match message.get("content") {
            Some(Value::Array(items)) => items.clone(),
            Some(Value::String(text)) => vec![json!({"type": "text", "text": text})],
            _ => Vec::new(),
        };
        let mut block_index: usize = 0;
        for raw_block in &blocks {
            let Some(block) = raw_block.as_object() else {
                self.stats.ignored_blocks += 1;
                continue;
            };
            let Some(block_type) = block
                .get("type")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                self.stats.ignored_blocks += 1;
                continue;
            };
            let suffix = block_index.to_string();
            block_index += 1;
            let item_key = format!("{entry_id}:{suffix}");
            match block_type {
                "text" => {
                    let text = block
                        .get("text")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let Some(text) = text else {
                        self.stats.ignored_blocks += 1;
                        continue;
                    };
                    self.project_message("assistant", text, ts, &item_key);
                    let payload = BerryEventPayload::MessageSettled {
                        stream: StreamRef::text(format!("legacy-pi-{entry_id}-{suffix}")),
                        item_id: Some(item_key.clone()),
                        final_text: text.to_string(),
                        supersedes_stream_id: None,
                    };
                    self.push_event(&item_key, ts, Channel::Transcript, payload, None);
                }
                "thinking" => {
                    let thinking = block
                        .get("thinking")
                        .and_then(Value::as_str)
                        .or_else(|| block.get("text").and_then(Value::as_str))
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let Some(thinking) = thinking else {
                        self.stats.ignored_blocks += 1;
                        continue;
                    };
                    self.stats.thinking_events += 1;
                    let payload = BerryEventPayload::ThinkingSettled {
                        stream: StreamRef::reasoning(format!(
                            "legacy-pi-{entry_id}-{suffix}-thinking"
                        )),
                        item_id: Some(item_key.clone()),
                        final_text: thinking.to_string(),
                        supersedes_stream_id: None,
                    };
                    self.push_event(&item_key, ts, Channel::Transcript, payload, None);
                }
                "toolCall" | "tool_call" | "toolUse" | "tool_use" => {
                    self.handle_tool_call(block, entry_id, &suffix, ts);
                }
                _ => self.stats.ignored_blocks += 1,
            }
        }
        self.handle_usage(entry_id, ts, message);
    }

    fn handle_tool_call(
        &mut self,
        block: &Map<String, Value>,
        entry_id: &str,
        suffix: &str,
        ts: i64,
    ) {
        let call_id = match object_trimmed(block, &["id", "toolCallId", "tool_call_id"]) {
            Some(id) => id,
            None => {
                self.stats.missing_tool_ids += 1;
                format!("pi-tool-{entry_id}-{suffix}")
            }
        };
        let name = object_trimmed(block, &["name", "toolName", "tool_name"]);
        let kind = name
            .as_deref()
            .map(map_tool_name)
            .unwrap_or(ToolKind::Other);
        let input = ["arguments", "args", "input"]
            .iter()
            .find_map(|key| block.get(*key).filter(|value| !value.is_null()).cloned())
            .unwrap_or_else(|| json!({}));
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
            input: Some(input),
            output: None,
            error: None,
            ..Default::default()
        };
        self.push_event(
            &call_id,
            ts,
            Channel::Transcript,
            BerryEventPayload::ToolStarted { tool: record },
            Some(call_id.clone()),
        );
    }

    fn handle_tool_result(&mut self, entry_id: &str, ts: i64, message: &Map<String, Value>) {
        let call_id = match object_trimmed(message, &["toolCallId", "tool_call_id"]) {
            Some(id) => id,
            None => {
                self.stats.missing_tool_ids += 1;
                format!("pi-tool-{entry_id}")
            }
        };
        let meta = self.pending_tools.get(&call_id).cloned();
        if meta.is_none() {
            self.stats.unpaired_tool_results += 1;
        }
        let name = meta
            .as_ref()
            .and_then(|m| m.name.clone())
            .or_else(|| object_trimmed(message, &["toolName", "tool_name"]));
        let kind = meta.as_ref().map(|m| m.kind).unwrap_or_else(|| {
            name.as_deref()
                .map(map_tool_name)
                .unwrap_or(ToolKind::Other)
        });
        let content = message.get("content").cloned().unwrap_or(Value::Null);
        let output = tool_result_output(&content);
        let is_error = message
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let (status, error) = if is_error {
            self.stats.tool_failures += 1;
            (ToolStatus::Failed, Some(output_preview(&output)))
        } else {
            (ToolStatus::Completed, None)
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
        let payload = if is_error {
            BerryEventPayload::ToolFailed { tool: record }
        } else {
            BerryEventPayload::ToolCompleted { tool: record }
        };
        self.push_event(
            &call_id,
            ts,
            Channel::Transcript,
            payload,
            Some(call_id.clone()),
        );
    }

    fn handle_usage(&mut self, entry_id: &str, ts: i64, message: &Map<String, Value>) {
        let Some(usage) = message.get("usage").and_then(Value::as_object) else {
            return;
        };
        let message_model = message
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let model = message_model.or_else(|| self.current_model.clone());
        match build_usage_record(usage, model.as_deref()) {
            Some(record) => {
                self.stats.usage_events += 1;
                let item_key = format!("{entry_id}:usage");
                self.push_event(
                    &item_key,
                    ts,
                    Channel::State,
                    BerryEventPayload::UsageUpdated { usage: record },
                    None,
                );
            }
            None => self.stats.usage_skipped_zero += 1,
        }
    }

    fn handle_bash_execution(&mut self, entry_id: &str, ts: i64, record: &Map<String, Value>) {
        let command = record
            .get("command")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let output = record.get("output").cloned().unwrap_or_else(|| json!(""));
        let exit_code = record.get("exitCode").and_then(|value| match value {
            Value::Number(number) => number
                .as_i64()
                .or_else(|| number.as_f64().map(|f| f.round() as i64)),
            _ => None,
        });
        let is_error = exit_code.unwrap_or(0) != 0;
        let call_id = format!("pi-bash-{entry_id}");
        self.stats.bash_executions += 1;
        self.stats.tool_starts += 1;
        let started = ToolCallRecord {
            call_id: call_id.clone(),
            native_call_id: Some(call_id.clone()),
            name: Some("bash".to_string()),
            native_name: Some("bash".to_string()),
            title: None,
            kind: ToolKind::Execute,
            status: ToolStatus::InProgress,
            input: Some(json!({"command": command})),
            output: None,
            error: None,
            ..Default::default()
        };
        self.push_event(
            &call_id,
            ts,
            Channel::Transcript,
            BerryEventPayload::ToolStarted { tool: started },
            Some(call_id.clone()),
        );
        let (status, error) = if is_error {
            self.stats.tool_failures += 1;
            (ToolStatus::Failed, Some(output_preview(&output)))
        } else {
            (ToolStatus::Completed, None)
        };
        let finished = ToolCallRecord {
            call_id: call_id.clone(),
            native_call_id: Some(call_id.clone()),
            name: Some("bash".to_string()),
            native_name: Some("bash".to_string()),
            title: None,
            kind: ToolKind::Execute,
            status,
            input: None,
            output: Some(output),
            error,
            ..Default::default()
        };
        self.stats.tool_results += 1;
        let payload = if is_error {
            BerryEventPayload::ToolFailed { tool: finished }
        } else {
            BerryEventPayload::ToolCompleted { tool: finished }
        };
        self.push_event(
            &call_id,
            ts,
            Channel::Transcript,
            payload,
            Some(call_id.clone()),
        );
    }

    fn handle_custom_message(&mut self, entry_id: &str, ts: i64, record: &Map<String, Value>) {
        let displayed = record
            .get("display")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !displayed {
            *self
                .ignored_entry_types
                .entry("custom_message(hidden)".to_string())
                .or_default() += 1;
            self.stats.ignored_entries += 1;
            return;
        }
        let content = record.get("content").cloned().unwrap_or(Value::Null);
        let text = extract_text(&content).trim().to_string();
        if text.is_empty() {
            self.stats.ignored_empty_messages += 1;
            return;
        }
        let item_key = format!("{entry_id}:custom_message");
        self.stats.custom_messages += 1;
        self.project_message("assistant", &text, ts, &item_key);
        let payload = BerryEventPayload::MessageSettled {
            stream: StreamRef::text(format!("legacy-pi-{entry_id}-custom_message")),
            item_id: Some(item_key.clone()),
            final_text: text,
            supersedes_stream_id: None,
        };
        self.push_event(&item_key, ts, Channel::Transcript, payload, None);
    }

    fn handle_compaction(&mut self, entry_id: &str, ts: i64, record: &Map<String, Value>) {
        let Some(summary) = get_trimmed(record, "summary") else {
            *self
                .ignored_entry_types
                .entry("compaction(empty)".to_string())
                .or_default() += 1;
            self.stats.ignored_entries += 1;
            return;
        };
        let item_key = format!("{entry_id}:compaction");
        self.stats.compactions += 1;
        let payload = BerryEventPayload::CompactionSummary {
            compaction_id: Some(item_key.clone()),
            summary,
        };
        self.push_event(&item_key, ts, Channel::State, payload, None);
    }

    fn handle_branch_summary(&mut self, entry_id: &str, ts: i64, record: &Map<String, Value>) {
        let Some(summary) = get_trimmed(record, "summary") else {
            *self
                .ignored_entry_types
                .entry("branch_summary(empty)".to_string())
                .or_default() += 1;
            self.stats.ignored_entries += 1;
            return;
        };
        let text = format!("[Branch summary]\n\n{summary}");
        let item_key = format!("{entry_id}:branch_summary");
        self.stats.branch_summaries += 1;
        self.project_message("assistant", &text, ts, &item_key);
        let payload = BerryEventPayload::MessageSettled {
            stream: StreamRef::text(format!("legacy-pi-{entry_id}-branch_summary")),
            item_id: Some(item_key.clone()),
            final_text: text,
            supersedes_stream_id: None,
        };
        self.push_event(&item_key, ts, Channel::Transcript, payload, None);
    }

    fn format_warnings(
        &self,
        hashed_warning: Option<String>,
        first_bad_line: Option<u64>,
    ) -> Vec<String> {
        let label = &self.label;
        let stats = &self.stats;
        let mut warnings: Vec<String> = Vec::new();
        if let Some(warning) = hashed_warning {
            warnings.push(format!("{label}: {warning}"));
        }
        if stats.bad_lines > 0 {
            warnings.push(format!(
                "{label}: {} malformed or non-JSON line(s) skipped (first at line {})",
                stats.bad_lines,
                first_bad_line.unwrap_or(0)
            ));
        }
        if stats.entries_without_id > 0 {
            warnings.push(format!(
                "{label}: {} non-session record(s) without an id were skipped",
                stats.entries_without_id
            ));
        }
        if stats.inactive_entries_skipped > 0 {
            warnings.push(format!(
                "{label}: skipped {} Pi entries not on the active leaf branch",
                stats.inactive_entries_skipped
            ));
        }
        if stats.ignored_blocks > 0 {
            warnings.push(format!(
                "{label}: ignored {} assistant content block(s) with unknown type or empty content",
                stats.ignored_blocks
            ));
        }
        if stats.ignored_roles > 0 {
            warnings.push(format!(
                "{label}: ignored {} message row(s) with an unknown role",
                stats.ignored_roles
            ));
        }
        if stats.ignored_entries > 0 {
            let mut types: Vec<(String, u64)> = self
                .ignored_entry_types
                .iter()
                .map(|(name, count)| (name.clone(), *count))
                .collect();
            types.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            let summary: Vec<String> = types
                .iter()
                .take(5)
                .map(|(name, count)| format!("{name}={count}"))
                .collect();
            warnings.push(format!(
                "{label}: ignored {} non-conversation entry(s) (types: {})",
                stats.ignored_entries,
                summary.join(", ")
            ));
        }
        if stats.ignored_empty_messages > 0 {
            warnings.push(format!(
                "{label}: ignored {} empty message entry(ies)",
                stats.ignored_empty_messages
            ));
        }
        if stats.missing_timestamps > 0 {
            warnings.push(format!(
                "{label}: {} entry(ies) had no parseable timestamp; file modified time used",
                stats.missing_timestamps
            ));
        }
        if stats.duplicate_events > 0 {
            warnings.push(format!(
                "{label}: suppressed {} duplicate event id(s) within the transcript",
                stats.duplicate_events
            ));
        }
        if stats.duplicate_messages > 0 {
            warnings.push(format!(
                "{label}: suppressed {} duplicate message id(s) within the transcript",
                stats.duplicate_messages
            ));
        }
        if stats.unpaired_tool_results > 0 || stats.missing_tool_ids > 0 {
            warnings.push(format!(
                "{label}: {} tool result(s) had no matching tool call; {} tool id(s) were synthesized",
                stats.unpaired_tool_results, stats.missing_tool_ids
            ));
        }
        if stats.usage_skipped_zero > 0 {
            warnings.push(format!(
                "{label}: skipped {} assistant usage record(s) with zero usage",
                stats.usage_skipped_zero
            ));
        }
        warnings
    }
}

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

fn dedupe_pi_transcripts(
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

fn build_session_metadata(transcript: &PiTranscript) -> Value {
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

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{
        BerryEventPayload, Channel, EventIdInput, Origin, SourceKind, StreamKind, ToolKind,
        ToolStatus, derive_event_id,
    };
    use serde_json::{Value, json};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    static ROOT_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempRoot {
        path: PathBuf,
    }

    impl TempRoot {
        fn new(tag: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|dur| dur.as_nanos())
                .unwrap_or(0);
            let path = std::env::temp_dir().join(format!(
                "berry-pi-unit-{tag}-{}-{:x}-{:x}",
                std::process::id(),
                nanos,
                ROOT_COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&path).expect("create temp root");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }

        fn write(&self, relative: &str, content: &str) -> PathBuf {
            let full = self.path.join(relative);
            if let Some(parent) = full.parent() {
                std::fs::create_dir_all(parent).expect("create fixture dirs");
            }
            std::fs::write(&full, content).expect("write fixture");
            full
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn iso_ms(value: &str) -> i64 {
        parse_timestamp_value(&json!(value)).expect("parse iso timestamp")
    }

    fn expected_event_id(session_id: &str, native_item_id: &str, event_type: &str) -> String {
        derive_event_id(&EventIdInput {
            session_id,
            agent: None,
            native_session_id: None,
            native_turn_id: None,
            native_item_id: Some(native_item_id),
            event_type,
            revision: None,
        })
    }

    fn jsonl(rows: &[Value]) -> String {
        rows.iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn full_fixture() -> String {
        let mut lines = jsonl(&[
            json!({"type":"session","version":3,"id":"pi-session-1",
                   "timestamp":"2026-08-04T01:00:00Z","cwd":"/tmp/project"}),
            json!({"type":"model_change","id":"m0","parentId":null,
                   "timestamp":"2026-08-04T01:00:00.500Z","provider":"newapi","modelId":"gpt-5.6"}),
            json!({"type":"thinking_level_change","id":"t0","parentId":"m0",
                   "timestamp":"2026-08-04T01:00:00.600Z","thinkingLevel":"high"}),
            json!({"type":"message","id":"user-1","parentId":"t0",
                   "timestamp":"2026-08-04T01:00:01Z",
                   "message":{"role":"user","content":[{"type":"text","text":"first prompt"}]}}),
            json!({"type":"message","id":"old-branch","parentId":"user-1",
                   "timestamp":"2026-08-04T01:00:02Z",
                   "message":{"role":"assistant","content":[{"type":"text","text":"old branch"}]}}),
            json!({"type":"message","id":"assistant-1","parentId":"user-1",
                   "timestamp":"2026-08-04T01:00:03Z",
                   "message":{"role":"assistant","model":"gpt-5.6","content":[
                       {"type":"thinking","thinking":"reasoning"},
                       {"type":"text","text":"answer"},
                       {"type":"toolCall","id":"tool-1","name":"read","arguments":{"path":"a.ts"}}
                   ],"usage":{"input":10,"output":5,"cacheRead":2,"cacheWrite":1,"totalTokens":18}}}),
            json!({"type":"message","id":"tool-result-1","parentId":"assistant-1",
                   "timestamp":"2026-08-04T01:00:04Z",
                   "message":{"role":"toolResult","toolCallId":"tool-1",
                              "content":[{"type":"text","text":"ok"}],"isError":false}}),
            json!({"type":"bashExecution","id":"bash-1","parentId":"tool-result-1",
                   "timestamp":"2026-08-04T01:00:04.500Z","command":"ls","output":"a.ts","exitCode":0}),
            json!({"type":"bashExecution","id":"bash-2","parentId":"bash-1",
                   "timestamp":"2026-08-04T01:00:04.700Z","command":"false","output":"boom","exitCode":2}),
            json!({"type":"custom_message","id":"custom-1","parentId":"bash-2",
                   "timestamp":"2026-08-04T01:00:05Z","display":true,
                   "customType":"workflow-result","content":"visible extension result"}),
            json!({"type":"custom_message","id":"custom-hidden","parentId":"custom-1",
                   "timestamp":"2026-08-04T01:00:05.100Z","display":false,"content":"hidden"}),
            json!({"type":"compaction","id":"compact-1","parentId":"custom-hidden",
                   "timestamp":"2026-08-04T01:00:06Z","summary":"condensed context"}),
            json!({"type":"branch_summary","id":"branch-1","parentId":"compact-1",
                   "timestamp":"2026-08-04T01:00:06.500Z","summary":"old branch saw X"}),
            json!({"type":"session_info","id":"info-1","parentId":"branch-1",
                   "timestamp":"2026-08-04T01:00:07Z","name":"Imported Pi session"}),
            json!({"type":"label","id":"lbl-1","parentId":"info-1",
                   "timestamp":"2026-08-04T01:00:07.500Z","label":"x"}),
            json!({"type":"label","parentId":"lbl-1","label":"no id"}),
        ]);
        lines.push_str("\n{broken\n");
        lines
    }

    #[test]
    fn parses_full_session_into_messages_and_replay_events() {
        let label = PathBuf::from("/tmp/berry-pi-unit.jsonl");
        let transcript =
            parse_pi_transcript(&label, &full_fixture()).expect("fixture carries a session header");
        let t0 = iso_ms("2026-08-04T01:00:00Z");
        assert_eq!(transcript.session_id, "pi-session-1");
        assert_eq!(transcript.raw_session_id, "pi-session-1");
        assert_eq!(transcript.cwd.as_deref(), Some("/tmp/project"));
        assert_eq!(transcript.title.as_deref(), Some("Imported Pi session"));
        assert_eq!(transcript.model.as_deref(), Some("gpt-5.6"));
        assert_eq!(transcript.thinking_level.as_deref(), Some("high"));
        assert_eq!(transcript.leaf_entry_id.as_deref(), Some("lbl-1"));
        assert_eq!(transcript.created_at, t0);
        assert_eq!(transcript.updated_at, t0 + 7_500);

        // Messages: user, assistant text (block suffix 1), visible custom
        // message, branch summary. Abandoned branch and hidden custom message
        // stay out.
        assert_eq!(transcript.messages.len(), 4);
        assert_eq!(
            transcript
                .messages
                .iter()
                .map(|m| m.seq)
                .collect::<Vec<_>>(),
            vec![1, 2, 3, 4]
        );
        assert_eq!(transcript.messages[0].role, "user");
        assert_eq!(
            transcript.messages[0].content,
            json!({"type": "text", "text": "first prompt"})
        );
        assert_eq!(
            transcript.messages[0].local_id.as_deref(),
            Some("pi:pi-session-1:user-1:user")
        );
        assert_eq!(transcript.messages[0].created_at, t0 + 1_000);
        assert_eq!(
            transcript.messages[0].id,
            make_message_id("pi-session-1", "user-1:user")
        );
        assert!(transcript.messages[0].id.starts_with("pim_"));
        assert_eq!(transcript.messages[1].role, "assistant");
        assert_eq!(
            transcript.messages[1].content,
            json!({"type": "text", "text": "answer"})
        );
        assert_eq!(
            transcript.messages[1].local_id.as_deref(),
            Some("pi:pi-session-1:assistant-1:1")
        );
        assert_eq!(transcript.messages[1].created_at, t0 + 3_000);
        assert_eq!(transcript.messages[2].role, "assistant");
        assert_eq!(
            transcript.messages[2].content,
            json!({"type": "text", "text": "visible extension result"})
        );
        assert_eq!(
            transcript.messages[2].local_id.as_deref(),
            Some("pi:pi-session-1:custom-1:custom_message")
        );
        assert_eq!(transcript.messages[2].created_at, t0 + 5_000);
        assert_eq!(transcript.messages[3].role, "assistant");
        assert_eq!(
            transcript.messages[3].content,
            json!({"type": "text", "text": "[Branch summary]\n\nold branch saw X"})
        );
        assert_eq!(
            transcript.messages[3].local_id.as_deref(),
            Some("pi:pi-session-1:branch-1:branch_summary")
        );
        assert_eq!(transcript.messages[3].created_at, t0 + 6_500);
        assert!(
            transcript
                .messages
                .iter()
                .all(|m| !m.content.to_string().contains("old branch\"")),
            "abandoned branch must not be imported"
        );

        // Events: deterministic order, ids derived from native item ids.
        let expected_types = [
            "thinking.settled",
            "message.settled",
            "tool.started",
            "usage.updated",
            "tool.completed",
            "tool.started",
            "tool.completed",
            "tool.started",
            "tool.failed",
            "message.settled",
            "context.compaction.summary",
            "message.settled",
        ];
        let expected_items = [
            "assistant-1:0",
            "assistant-1:1",
            "tool-1",
            "assistant-1:usage",
            "tool-1",
            "pi-bash-bash-1",
            "pi-bash-bash-1",
            "pi-bash-bash-2",
            "pi-bash-bash-2",
            "custom-1:custom_message",
            "compact-1:compaction",
            "branch-1:branch_summary",
        ];
        let expected_ts = [
            t0 + 3_000,
            t0 + 3_000,
            t0 + 3_000,
            t0 + 3_000,
            t0 + 4_000,
            t0 + 4_500,
            t0 + 4_500,
            t0 + 4_700,
            t0 + 4_700,
            t0 + 5_000,
            t0 + 6_000,
            t0 + 6_500,
        ];
        assert_eq!(transcript.events.len(), expected_types.len());
        for (idx, event) in transcript.events.iter().enumerate() {
            assert_eq!(event.event_type(), expected_types[idx], "event {idx}");
            assert_eq!(event.timestamp, expected_ts[idx], "event {idx}");
            assert_eq!(event.session_id, "pi-session-1");
            assert!(event.turn_id.is_none());
            assert_eq!(event.origin, Some(Origin::Replay));
            assert_eq!(event.source.kind, SourceKind::Agent);
            assert_eq!(event.source.agent.as_deref(), Some("pi"));
            assert_eq!(event.source.backend.as_deref(), Some("pi-transcript"));
            assert_eq!(
                event.source.native_item_id.as_deref(),
                Some(expected_items[idx]),
                "event {idx}"
            );
            assert_eq!(
                event.event_id,
                expected_event_id("pi-session-1", expected_items[idx], expected_types[idx]),
                "event {idx}"
            );
        }
        assert_eq!(transcript.events[3].channel, Channel::State);
        assert_eq!(transcript.events[10].channel, Channel::State);
        for idx in [0, 1, 2, 4, 5, 6, 7, 8, 9, 11] {
            assert_eq!(transcript.events[idx].channel, Channel::Transcript);
        }

        match &transcript.events[0].payload {
            BerryEventPayload::ThinkingSettled {
                stream,
                item_id,
                final_text,
                ..
            } => {
                assert_eq!(stream.stream_id, "legacy-pi-assistant-1-0-thinking");
                assert_eq!(stream.kind, StreamKind::Reasoning);
                assert_eq!(item_id.as_deref(), Some("assistant-1:0"));
                assert_eq!(final_text, "reasoning");
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &transcript.events[1].payload {
            BerryEventPayload::MessageSettled {
                stream,
                item_id,
                final_text,
                ..
            } => {
                assert_eq!(stream.stream_id, "legacy-pi-assistant-1-1");
                assert_eq!(stream.kind, StreamKind::Text);
                assert_eq!(item_id.as_deref(), Some("assistant-1:1"));
                assert_eq!(final_text, "answer");
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(
            transcript.events[2].correlation_id.as_deref(),
            Some("tool-1")
        );
        match &transcript.events[2].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "tool-1");
                assert_eq!(tool.native_call_id.as_deref(), Some("tool-1"));
                assert_eq!(tool.name.as_deref(), Some("read"));
                assert_eq!(tool.native_name.as_deref(), Some("read"));
                assert_eq!(tool.kind, ToolKind::Read);
                assert_eq!(tool.status, ToolStatus::InProgress);
                assert_eq!(tool.input, Some(json!({"path": "a.ts"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &transcript.events[3].payload {
            BerryEventPayload::UsageUpdated { usage } => {
                assert_eq!(usage.input_tokens, 10);
                assert_eq!(usage.output_tokens, 5);
                assert_eq!(usage.cache_read_tokens, Some(2));
                assert_eq!(usage.cache_creation_tokens, Some(1));
                assert_eq!(usage.total_tokens, Some(18));
                assert_eq!(usage.context_tokens, Some(13));
                assert_eq!(usage.thought_tokens, None);
                assert_eq!(usage.model.as_deref(), Some("gpt-5.6"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &transcript.events[4].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "tool-1");
                assert_eq!(tool.name.as_deref(), Some("read"));
                assert_eq!(tool.kind, ToolKind::Read);
                assert_eq!(tool.status, ToolStatus::Completed);
                assert_eq!(tool.output, Some(json!("ok")));
                assert!(tool.error.is_none());
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &transcript.events[5].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "pi-bash-bash-1");
                assert_eq!(tool.name.as_deref(), Some("bash"));
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(tool.input, Some(json!({"command": "ls"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &transcript.events[6].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "pi-bash-bash-1");
                assert_eq!(tool.status, ToolStatus::Completed);
                assert_eq!(tool.output, Some(json!("a.ts")));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &transcript.events[7].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "pi-bash-bash-2");
                assert_eq!(tool.input, Some(json!({"command": "false"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &transcript.events[8].payload {
            BerryEventPayload::ToolFailed { tool } => {
                assert_eq!(tool.call_id, "pi-bash-bash-2");
                assert_eq!(tool.status, ToolStatus::Failed);
                assert_eq!(tool.output, Some(json!("boom")));
                assert_eq!(tool.error.as_deref(), Some("boom"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &transcript.events[9].payload {
            BerryEventPayload::MessageSettled {
                stream,
                item_id,
                final_text,
                ..
            } => {
                assert_eq!(stream.stream_id, "legacy-pi-custom-1-custom_message");
                assert_eq!(item_id.as_deref(), Some("custom-1:custom_message"));
                assert_eq!(final_text, "visible extension result");
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &transcript.events[10].payload {
            BerryEventPayload::CompactionSummary {
                compaction_id,
                summary,
            } => {
                assert_eq!(compaction_id.as_deref(), Some("compact-1:compaction"));
                assert_eq!(summary, "condensed context");
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &transcript.events[11].payload {
            BerryEventPayload::MessageSettled {
                stream,
                item_id,
                final_text,
                ..
            } => {
                assert_eq!(stream.stream_id, "legacy-pi-branch-1-branch_summary");
                assert_eq!(item_id.as_deref(), Some("branch-1:branch_summary"));
                assert_eq!(final_text, "[Branch summary]\n\nold branch saw X");
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // Stats and aggregated warnings.
        let stats = &transcript.stats;
        assert_eq!(stats.bad_lines, 1);
        assert_eq!(stats.session_header_rows, 1);
        assert_eq!(stats.entries, 15);
        assert_eq!(stats.entries_without_id, 1);
        assert_eq!(stats.inactive_entries_skipped, 1);
        assert_eq!(stats.metadata_entries, 3);
        assert_eq!(stats.user_messages, 1);
        assert_eq!(stats.assistant_messages, 3);
        assert_eq!(stats.thinking_events, 1);
        assert_eq!(stats.tool_starts, 3);
        assert_eq!(stats.tool_results, 3);
        assert_eq!(stats.tool_failures, 1);
        assert_eq!(stats.bash_executions, 2);
        assert_eq!(stats.usage_events, 1);
        assert_eq!(stats.usage_skipped_zero, 0);
        assert_eq!(stats.compactions, 1);
        assert_eq!(stats.branch_summaries, 1);
        assert_eq!(stats.custom_messages, 1);
        assert_eq!(stats.ignored_entries, 2);
        assert_eq!(stats.ignored_blocks, 0);
        assert_eq!(stats.ignored_roles, 0);
        assert_eq!(stats.missing_timestamps, 0);
        assert_eq!(stats.duplicate_events, 0);
        assert_eq!(stats.unpaired_tool_results, 0);
        assert_eq!(stats.missing_tool_ids, 0);

        let warnings = transcript.warnings.join("\n");
        assert!(
            warnings.contains("1 malformed or non-JSON line(s) skipped (first at line 17)"),
            "warnings: {warnings}"
        );
        assert!(
            warnings.contains("1 non-session record(s) without an id were skipped"),
            "warnings: {warnings}"
        );
        assert!(
            warnings.contains("skipped 1 Pi entries not on the active leaf branch"),
            "warnings: {warnings}"
        );
        assert!(
            warnings.contains("ignored 2 non-conversation entry(s)"),
            "warnings: {warnings}"
        );
        assert!(
            warnings.contains("custom_message(hidden)=1") && warnings.contains("label=1"),
            "warnings: {warnings}"
        );
    }

    #[test]
    fn projects_user_images_assistant_string_content_and_skips_zero_usage() {
        let content = jsonl(&[
            json!({"type":"session","id":"pi-two","timestamp":"2026-08-05T00:00:00Z","cwd":"/tmp/proj"}),
            json!({"type":"message","id":"u1","parentId":null,"timestamp":"2026-08-05T00:00:01Z",
            "message":{"role":"user","content":[
                {"type":"image","mimeType":"image/png","data":"base64"},
                {"type":"text","text":"caption"}
            ]}}),
            json!({"type":"message","id":"u2","parentId":"u1","timestamp":"2026-08-05T00:00:01.500Z",
                   "message":{"role":"user","content":[{"type":"text","text":"   "}]}}),
            json!({"type":"message","id":"a1","parentId":"u2","timestamp":"2026-08-05T00:00:02Z",
                   "message":{"role":"assistant","model":"m-1","content":"plain reply",
                              "usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":0}}}),
        ]);
        let transcript =
            parse_pi_transcript(Path::new("/tmp/pi-two.jsonl"), &content).expect("header");
        let t0 = iso_ms("2026-08-05T00:00:00Z");
        assert_eq!(transcript.session_id, "pi-two");
        assert_eq!(
            transcript.title.as_deref(),
            Some("[Image attachment: image/png]\ncaption")
        );
        assert_eq!(transcript.model.as_deref(), Some("m-1"));
        assert_eq!(transcript.messages.len(), 2);
        assert_eq!(
            transcript.messages[0].content,
            json!({"type": "text", "text": "[Image attachment: image/png]\ncaption"})
        );
        assert_eq!(
            transcript.messages[0].local_id.as_deref(),
            Some("pi:pi-two:u1:user")
        );
        assert_eq!(transcript.messages[1].role, "assistant");
        assert_eq!(
            transcript.messages[1].content,
            json!({"type": "text", "text": "plain reply"})
        );
        assert_eq!(
            transcript.messages[1].local_id.as_deref(),
            Some("pi:pi-two:a1:0")
        );
        assert_eq!(transcript.messages[1].created_at, t0 + 2_000);
        assert_eq!(transcript.events.len(), 1);
        assert_eq!(transcript.events[0].event_type(), "message.settled");
        assert_eq!(
            transcript.events[0].event_id,
            expected_event_id("pi-two", "a1:0", "message.settled")
        );
        assert_eq!(transcript.stats.usage_skipped_zero, 1);
        assert_eq!(transcript.stats.usage_events, 0);
        assert_eq!(transcript.stats.ignored_empty_messages, 1);
        let warnings = transcript.warnings.join("\n");
        assert!(
            warnings.contains("skipped 1 assistant usage record(s) with zero usage"),
            "warnings: {warnings}"
        );
        assert!(
            warnings.contains("ignored 1 empty message entry(ies)"),
            "warnings: {warnings}"
        );
    }

    #[test]
    fn handles_unknown_blocks_roles_and_synthesized_tool_ids() {
        let content = jsonl(&[
            json!({"type":"session","id":"edge","timestamp":"2026-08-06T00:00:00Z","cwd":"/w"}),
            json!({"type":"message","id":"u1","parentId":null,"timestamp":"2026-08-06T00:00:01Z",
                   "message":{"role":"user","content":"hi"}}),
            json!({"type":"message","id":"a1","parentId":"u1","timestamp":"2026-08-06T00:00:02Z",
            "message":{"role":"assistant","content":[
                {"type":"text","text":"   "},
                {"type":"mystery","x":1},
                {"type":"toolCall","name":"bash","arguments":null},
                {"type":"text","text":"after"}
            ]}}),
            json!({"type":"message","id":"tr1","parentId":"a1","timestamp":"2026-08-06T00:00:03Z",
                   "message":{"role":"toolResult","toolName":"bash","content":"failed","isError":true}}),
            json!({"type":"custom_message","id":"cm1","parentId":"tr1",
                   "timestamp":"2026-08-06T00:00:04Z","display":true,
                   "content":[{"type":"text","text":"part1"},{"type":"text","text":"part2"},"rawstr"]}),
            json!({"type":"compaction","id":"cp1","parentId":"cm1",
                   "timestamp":"2026-08-06T00:00:05Z","summary":"   "}),
            json!({"type":"branch_summary","id":"bs1","parentId":"cp1",
                   "timestamp":"2026-08-06T00:00:06Z"}),
            json!({"type":"message","id":"sys1","parentId":"bs1","timestamp":"2026-08-06T00:00:07Z",
                   "message":{"role":"system","content":"x"}}),
            json!({"type":"message","id":"bad1","parentId":"sys1","timestamp":"2026-08-06T00:00:08Z"}),
        ]);
        let transcript =
            parse_pi_transcript(Path::new("/tmp/pi-edge.jsonl"), &content).expect("header");
        let stats = &transcript.stats;
        assert_eq!(stats.ignored_blocks, 2);
        assert_eq!(stats.ignored_roles, 2);
        assert_eq!(stats.ignored_entries, 2);
        assert_eq!(stats.missing_tool_ids, 2);
        assert_eq!(stats.unpaired_tool_results, 1);
        assert_eq!(stats.custom_messages, 1);
        assert_eq!(stats.compactions, 0);
        assert_eq!(stats.branch_summaries, 0);

        assert_eq!(transcript.messages.len(), 3);
        assert_eq!(
            transcript.messages[0].content,
            json!({"type": "text", "text": "hi"})
        );
        assert_eq!(
            transcript.messages[1].local_id.as_deref(),
            Some("pi:edge:a1:3")
        );
        assert_eq!(
            transcript.messages[2].content,
            json!({"type": "text", "text": "part1\npart2\nrawstr"})
        );
        assert_eq!(
            transcript.messages[2].local_id.as_deref(),
            Some("pi:edge:cm1:custom_message")
        );

        let types: Vec<&str> = transcript.events.iter().map(|e| e.event_type()).collect();
        assert_eq!(
            types,
            vec![
                "tool.started",
                "message.settled",
                "tool.failed",
                "message.settled"
            ]
        );
        let items: Vec<Option<&str>> = transcript
            .events
            .iter()
            .map(|e| e.source.native_item_id.as_deref())
            .collect();
        assert_eq!(
            items,
            vec![
                Some("pi-tool-a1-2"),
                Some("a1:3"),
                Some("pi-tool-tr1"),
                Some("cm1:custom_message")
            ]
        );
        match &transcript.events[0].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "pi-tool-a1-2");
                assert_eq!(tool.name.as_deref(), Some("bash"));
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(tool.input, Some(json!({})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &transcript.events[2].payload {
            BerryEventPayload::ToolFailed { tool } => {
                assert_eq!(tool.call_id, "pi-tool-tr1");
                assert_eq!(tool.name.as_deref(), Some("bash"));
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(tool.output, Some(json!("failed")));
                assert_eq!(tool.error.as_deref(), Some("failed"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        let warnings = transcript.warnings.join("\n");
        assert!(
            warnings.contains(
                "1 tool result(s) had no matching tool call; 2 tool id(s) were synthesized"
            ),
            "warnings: {warnings}"
        );
        assert!(
            warnings.contains("ignored 2 assistant content block(s)"),
            "warnings: {warnings}"
        );
        assert!(
            warnings.contains("ignored 2 message row(s) with an unknown role"),
            "warnings: {warnings}"
        );
        assert!(
            warnings.contains("compaction(empty)=1")
                && warnings.contains("branch_summary(empty)=1"),
            "warnings: {warnings}"
        );
    }

    #[test]
    fn title_fallbacks_hashed_ids_and_missing_timestamp_fallback() {
        let root = TempRoot::new("titles");

        // Long id → hashed `pi_<32hex>`; missing timestamps fall back to mtime.
        let long_id = "x".repeat(80);
        let long_file = root.write(
            "a/long.jsonl",
            &jsonl(&[
                json!({"type":"session","id":long_id}),
                json!({"type":"message","id":"u1","parentId":null,
                       "message":{"role":"user","content":"short prompt"}}),
            ]),
        );
        let long_transcript =
            parse_pi_transcript(&long_file, &std::fs::read_to_string(&long_file).unwrap())
                .expect("header");
        assert_eq!(long_transcript.session_id.len(), 35);
        assert!(long_transcript.session_id.starts_with("pi_"));
        assert_eq!(long_transcript.raw_session_id, long_id);
        assert!(long_transcript.created_at > 0);
        assert_eq!(long_transcript.created_at, long_transcript.modified_at);
        assert_eq!(long_transcript.updated_at, long_transcript.modified_at);
        assert_eq!(long_transcript.stats.missing_timestamps, 1);
        assert_eq!(
            long_transcript.messages[0].created_at,
            long_transcript.modified_at
        );
        assert_eq!(long_transcript.title.as_deref(), Some("short prompt"));
        let warnings = long_transcript.warnings.join("\n");
        assert!(warnings.contains("hashed to `pi_"), "warnings: {warnings}");
        assert!(
            warnings.contains("1 entry(ies) had no parseable timestamp; file modified time used"),
            "warnings: {warnings}"
        );

        // No user text → cwd basename.
        let cwd_content = jsonl(&[json!({"type":"session","id":"abcdef0123456789",
                   "timestamp":"2026-08-07T00:00:00Z","cwd":"/home/user/proj"})]);
        let cwd_transcript =
            parse_pi_transcript(Path::new("/tmp/pi-cwd.jsonl"), &cwd_content).expect("header");
        assert_eq!(cwd_transcript.title.as_deref(), Some("proj"));
        assert_eq!(cwd_transcript.session_id, "abcdef0123456789");
        assert_eq!(cwd_transcript.leaf_entry_id, None);
        assert_eq!(cwd_transcript.created_at, iso_ms("2026-08-07T00:00:00Z"));

        // No cwd and no user text → first 8 chars of the session id.
        let id_only = jsonl(&[json!({"type":"session","id":"abcdef0123456789"})]);
        let id_transcript =
            parse_pi_transcript(Path::new("/tmp/pi-id.jsonl"), &id_only).expect("header");
        assert_eq!(id_transcript.title.as_deref(), Some("abcdef01"));

        // First user text longer than 80 chars → ellipsis at 80 chars.
        let long_text = "a".repeat(120);
        let text_fixture = jsonl(&[
            json!({"type":"session","id":"long-title","timestamp":"2026-08-07T00:00:00Z"}),
            json!({"type":"message","id":"u1","parentId":null,"timestamp":"2026-08-07T00:00:01Z",
                   "message":{"role":"user","content":long_text}}),
        ]);
        let text_transcript =
            parse_pi_transcript(Path::new("/tmp/pi-long.jsonl"), &text_fixture).expect("header");
        let title = text_transcript.title.as_deref().unwrap();
        assert_eq!(title.chars().count(), 80);
        assert!(title.ends_with('…'));
        assert_eq!(title.chars().take(79).collect::<String>(), "a".repeat(79));

        // No session header → None.
        let no_header = jsonl(&[json!({
            "type":"message","id":"u1","message":{"role":"user","content":"hi"}
        })]);
        assert!(parse_pi_transcript(Path::new("/tmp/pi-none.jsonl"), &no_header).is_none());
        assert!(
            parse_pi_transcript(
                Path::new("/tmp/pi-none.jsonl"),
                &jsonl(&[json!({"type":"session","id":"   "})])
            )
            .is_none()
        );
    }

    #[test]
    fn last_metadata_value_wins_and_nested_message_timestamp_is_preferred() {
        let t0_ms = 1_785_805_200_000i64;
        let nested_ms = t0_ms + 5_000;
        let content = jsonl(&[
            json!({"type":"session","id":"meta","timestamp":1_785_805_200i64,"cwd":"/w"}),
            json!({"type":"model_change","id":"m1","parentId":null,
                   "timestamp":"2026-08-04T01:00:01Z","modelId":"model-a"}),
            json!({"type":"thinking_level_change","id":"l1","parentId":"m1",
                   "timestamp":"2026-08-04T01:00:02Z","thinkingLevel":"low"}),
            json!({"type":"thinking_level_change","id":"l2","parentId":"l1",
                   "timestamp":"2026-08-04T01:00:03Z","thinkingLevel":"medium"}),
            json!({"type":"message","id":"a1","parentId":"l2",
                   "timestamp":"2026-08-04T01:00:02Z",
                   "message":{"role":"assistant","model":"model-b","timestamp":nested_ms,
                              "content":[{"type":"text","text":"hello"}]}}),
            json!({"type":"model_change","id":"m2","parentId":"a1",
                   "timestamp":"2026-08-04T01:00:06Z","modelId":"model-c"}),
        ]);
        let transcript =
            parse_pi_transcript(Path::new("/tmp/pi-meta.jsonl"), &content).expect("header");
        assert_eq!(transcript.model.as_deref(), Some("model-c"));
        assert_eq!(transcript.thinking_level.as_deref(), Some("medium"));
        assert_eq!(transcript.created_at, t0_ms);
        assert_eq!(transcript.updated_at, t0_ms + 6_000);
        assert_eq!(transcript.messages[0].created_at, nested_ms);
        assert_eq!(transcript.events[0].timestamp, nested_ms);
        assert_eq!(transcript.stats.missing_timestamps, 0);
        assert_eq!(transcript.leaf_entry_id.as_deref(), Some("m2"));
    }

    #[test]
    fn parses_timestamps_in_seconds_milliseconds_and_iso() {
        assert_eq!(
            parse_pi_timestamp(&json!(1_785_805_200i64)),
            Some(1_785_805_200_000)
        );
        assert_eq!(
            parse_pi_timestamp(&json!(1_785_805_200_123i64)),
            Some(1_785_805_200_123)
        );
        assert_eq!(
            parse_pi_timestamp(&json!("2026-08-04T01:00:00Z")),
            Some(1_785_805_200_000)
        );
        assert_eq!(
            parse_pi_timestamp(&json!("2026-08-04T01:00:00.500Z")),
            Some(1_785_805_200_500)
        );
        assert_eq!(parse_pi_timestamp(&json!(0)), None);
        assert_eq!(parse_pi_timestamp(&json!(-5)), None);
        assert_eq!(parse_pi_timestamp(&json!("not-a-date")), None);
        assert_eq!(parse_pi_timestamp(&Value::Null), None);
    }

    #[test]
    fn scans_recursively_dedupes_by_newest_mtime_and_skips_missing_headers() {
        let root = TempRoot::new("scan");
        let set_mtime = |path: &Path, secs: u64| {
            let file = std::fs::File::options()
                .write(true)
                .open(path)
                .expect("open for mtime");
            let time = UNIX_EPOCH + Duration::from_secs(secs);
            file.set_times(std::fs::FileTimes::new().set_modified(time))
                .expect("set mtime");
        };
        let same_old = root.write(
            "bucket-a/one.jsonl",
            &jsonl(&[
                json!({"type":"session","id":"same","timestamp":"2026-08-04T01:00:00Z"}),
                json!({"type":"message","id":"u1","parentId":null,
                       "message":{"role":"user","content":"old"}}),
            ]),
        );
        let same_new = root.write(
            "bucket-b/two.jsonl",
            &jsonl(&[
                json!({"type":"session","id":"same","timestamp":"2026-08-04T01:00:00Z"}),
                json!({"type":"message","id":"u1","parentId":null,
                       "message":{"role":"user","content":"new"}}),
            ]),
        );
        let other = root.write(
            "bucket-c/three.jsonl",
            &jsonl(&[
                json!({"type":"session","id":"other","timestamp":"2026-08-04T02:00:00Z"}),
                json!({"type":"message","id":"u1","parentId":null,
                       "message":{"role":"user","content":"other prompt"}}),
            ]),
        );
        root.write(
            "bucket-d/nohdr.jsonl",
            "{not json}\n{\"type\":\"message\"}\n",
        );
        root.write("bucket-e/notes.txt", "not a transcript");
        root.write(
            "bucket-f/UPPER.JSONL",
            &jsonl(&[
                json!({"type":"session","id":"upper","timestamp":"2026-08-04T03:00:00Z"}),
                json!({"type":"message","id":"u1","parentId":null,
                       "message":{"role":"user","content":"upper prompt"}}),
            ]),
        );
        set_mtime(&same_old, 1_700_000_000);
        set_mtime(&same_new, 1_700_000_100);
        set_mtime(&other, 1_700_000_050);
        let upper = root.path().join("bucket-f/UPPER.JSONL");
        set_mtime(&upper, 1_700_000_060);

        let scan = scan_pi_sessions(root.path()).expect("scan root");
        assert_eq!(scan.files.len(), 5);
        let mut sorted = scan.files.clone();
        sorted.sort();
        assert_eq!(scan.files, sorted);
        assert!(!scan.files.iter().any(|p| p.ends_with("notes.txt")));

        let parsed = parse_pi_transcripts(root.path()).expect("parse root");
        assert_eq!(parsed.files_total, 5);
        assert_eq!(parsed.transcripts.len(), 3);
        let same = parsed
            .transcripts
            .iter()
            .find(|t| t.session_id == "same")
            .expect("same session");
        assert_eq!(same.title.as_deref(), Some("new"));
        assert_eq!(same.path, same_new);
        assert!(
            parsed
                .transcripts
                .iter()
                .any(|t| t.session_id == "other" && t.title.as_deref() == Some("other prompt"))
        );
        assert!(
            parsed
                .transcripts
                .iter()
                .any(|t| t.session_id == "upper" && t.title.as_deref() == Some("upper prompt"))
        );
        let warnings = parsed.warnings.join("\n");
        assert!(
            warnings.contains("duplicate session id `same`: skipped transcript"),
            "warnings: {warnings}"
        );
        assert!(
            warnings.contains("skipped 1 Pi transcript file(s) with no session header id"),
            "warnings: {warnings}"
        );

        assert!(scan_pi_sessions(&root.path().join("missing")).is_err());
        let file_root = root.write("not-a-dir.jsonl", "{}");
        assert!(scan_pi_sessions(&file_root).is_err());
    }
}
