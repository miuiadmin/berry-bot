//! OpenCode local session importer (K-05 second slice: Parity K-05).
//!
//! Scans an OpenCode data root (the CLI passes `~/.local/share/opencode`, or
//! `$OPENCODE_HOME` / `$XDG_DATA_HOME/opencode`) and imports the local
//! sessions into the Berry MySQL store using the same session / message /
//! replay-event semantics as [`crate::claude_transcript`],
//! [`crate::codex_transcript`] and [`crate::import`].
//!
//! ## On-disk storage (as read by the legacy TS implementation)
//!
//! The legacy local-session importer (`cli/src/modules/common/opencodeSessions.ts`)
//! reads OpenCode's SQLite database **`<root>/opencode.db`** (read-only). The
//! legacy live storage scanner (`cli/src/opencode/utils/opencodeStorageScanner.ts`)
//! falls back to the JSON file layout under **`<root>/storage/`** when the
//! database is absent. This importer mirrors both, database first:
//!
//! 1. **SQLite `opencode.db`** (preferred; used whenever the file exists and
//!    exposes at least one schema generation):
//!    * v1 schema: `session` (`id`, `title`, `directory`, `time_created`,
//!      `time_updated`, optional `time_archived`), `message` (`id`,
//!      `session_id`, `data` JSON `{role, parentID?, summary?, error?,
//!      providerID?, modelID?, ...}`, `time_created`), `part` (`id`,
//!      `message_id`, `data` JSON, `time_created`).
//!    * v2 schema: `session_v2` (same session fields plus optional `model`),
//!      `session_message` (`id`, `session_id`, `seq`, `type`, `data` JSON,
//!      `time_created`) where `type` is `user` | `assistant` | `synthetic` |
//!      `system` | `compaction` | … and `data` is `{text}` for user-ish rows
//!      or `{content: [{type:"text"|"reasoning"|"tool", ...}]}` for assistant
//!      rows.
//!    * A migrated database has **both** schemas: the v1 rows are the mirrored
//!      prefix, the v2 rows carry the tail. The tail is selected exactly like
//!      the legacy `selectV2Tail`: cut after the last v1 message (by id when
//!      the migration kept ids, otherwise by position over the v1
//!      `user`/`assistant` rows). A session archived in *either* table is
//!      skipped (the legacy list hides archived sessions).
//!    * Merged session fields: the v2 row wins for `title` / `directory` /
//!      `time_updated`; a `NULL` v2 field falls back to the v1 value; `model`
//!      comes from `session_v2.model` only (the legacy summary carries it as
//!      the launch hint).
//! 2. **JSON file storage `<root>/storage/`** (fallback only when no usable
//!    `opencode.db` exists):
//!    * `storage/session/<project>/<session-id>.json` — session metadata
//!      (`id`, `title`, `directory`, `time: {created, updated}`).
//!    * `storage/message/<session-id>/<message-id>.json` — message `role`,
//!      `time.created`, `parentID`, `summary`, `error`, …
//!    * `storage/part/<message-id>/<part-id>.json` — parts (`type` `text` |
//!      `reasoning` | `tool` | `step-start` | `step-finish` | `compaction`,
//!      `text`, `time:{start,end}`, `synthetic`, `tool`/`callID`/`state`, …).
//!
//! `scan_opencode_sessions(root)` reports what the importer will read:
//! `files = [<root>/opencode.db]` with `database = true` in database mode,
//! otherwise the sorted `storage/session/*/*.json` paths in file mode.
//! `ImportReport.files_total` is `scan.files.len()` (so 1 for a database).
//!
//! ## Projection rules (legacy parity)
//!
//! Timestamps: every stored timestamp is normalised by the legacy rule —
//! values below `1_000_000_000_000` are treated as **seconds** and multiplied
//! by 1000, otherwise they are already milliseconds. Missing timestamps carry
//! the previous message timestamp (starting from the session `time_updated`).
//!
//! * **v1 `user` text parts** (`type:"text"`, non-empty, not `ignored`) →
//!   `messages` row (`role = "user"`). The legacy local importer applies no
//!   streaming gate to user text.
//! * **v1 assistant (any non-`user` role) text parts** are gated like the
//!   legacy reader: only a part with `time.end` (a finished part) or
//!   `synthetic: true` is imported; an unfinished streaming part is skipped
//!   (counted in a warning). A visible text part projects a `messages` row
//!   (`role = "assistant"`) **and** a `message.settled` event.
//! * **v1 `reasoning` parts** (non-empty, not `ignored`) → `thinking.settled`
//!   event (no `messages` row, like the Claude/Codex importers).
//! * **v1 `tool` parts** (`tool`/`name`, `callID` fallback part id, `state`):
//!   `pending`/`running` → `tool.started` only (plus an aggregate warning for
//!   the still-unfinished calls); `completed` → `tool.started` +
//!   `tool.completed`; `error` → `tool.started` + `tool.failed`. Tool kinds:
//!   `bash` → Execute, `read` → Read, `edit`/`write`/`patch` → Edit,
//!   `grep`/`glob` → Search, `webfetch` → Fetch, `task` → Subagent, anything
//!   else Other.
//! * **v1 `step-finish` parts** carrying a `tokens` object (`input`, `output`,
//!   `reasoning`, `cache:{read,write}`) → `usage.updated` (zero usage is
//!   skipped). `output` and `reasoning` stay separate (`output_tokens` /
//!   `thought_tokens`); `total_tokens = input + output + reasoning + cache.read
//!   + cache.write`, `context_tokens = input + cache.read + cache.write`,
//!   `model = "<providerID>/<modelID>"` from the owning message when present.
//! * **v1 compaction**: a user message carrying a `compaction` part
//!   (`auto: true|false`) marks a compaction; the single assistant message
//!   with `summary: true` and `parentID` = that user message contributes its
//!   text parts (joined by blank lines) as `context.compaction.summary`; a
//!   summary message carrying `error` yields `context.compaction.failed`.
//!   Without that evidence no compaction event is emitted.
//! * **v2 `session_message` rows**: `user`/`synthetic` with `data.text` →
//!   user `messages` rows; `system` is skipped; `assistant` `content[]` items
//!   of type `text` → assistant `messages` rows + `message.settled` (v2 rows
//!   are already final, so there is no `time.end` gate); `reasoning` items →
//!   `thinking.settled`; `tool` items are **not** imported (legacy v2 parity
//!   is text only); `compaction` rows emit `context.compaction.started`
//!   (`status:"running"`), `context.compaction.summary` (`status:"completed"`
//!   with a `summary` string) or `context.compaction.failed`
//!   (`status:"failed"`/`"error"`).
//!
//! Malformed JSON rows, role-less messages and nameless tool parts are
//! skipped and folded into aggregated warnings (never one warning per row).
//!
//! ## Ids and event semantics
//!
//! * Session id = the native session id; ids over 64 chars are hashed to
//!   `oc_<32hex>` with a warning.
//! * Title = the session `title` when non-empty, else the first user text
//!   truncated to 80 chars.
//! * Message id = `com_<32hex>` = sha256(session_id, item_key) where
//!   `item_key` is `"<message id>:<part id>"` (v1) or
//!   `"<message id>:<message id>:<content index>"` (v2). `local_id` =
//!   `opencode:<session id>:<item_key>` (the legacy `localId` shape; dropped
//!   to `NULL` when longer than 128 chars or duplicated).
//! * Event ids are derived with `berry_protocol::derive_event_id` from
//!   `(session_id, native_item_id, event_type)` where `native_item_id` is the
//!   part id (text/reasoning/usage), the tool `callID` (tools), the v2
//!   `<row id>:<index>` key (v2 content items), or the compaction marker /
//!   v2 row id (compactions). A re-run therefore dedupes every event.
//! * Every emitted event is history: `origin = replay`, `source.kind = agent`,
//!   `source.agent = "opencode"`, `source.backend = "opencode-transcript"`,
//!   `turn_id = None`, `timestamp` = the native time in ms. Transcript
//!   events (`message.settled`, `thinking.settled`, `tool.*`) use
//!   `channel = transcript`; state events (`usage.updated`,
//!   `context.compaction.*`) use `channel = state`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use berry_protocol::{
    BERRY_EVENT_SCHEMA_VERSION, BerryEvent, BerryEventPayload, Channel, EventIdInput, EventSource,
    Origin, SourceKind, StreamRef, ToolCallRecord, ToolKind, ToolStatus, UsageRecord,
    derive_event_id,
};
use berry_store::{NewMessage, Store};
use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, OpenFlags};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::decode::{non_empty, truthy};
use crate::import::{
    ImportedSessionFields, MAX_AGENT, MAX_CWD, MAX_ID, MAX_LOCAL_ID, MAX_MODEL, MAX_TITLE,
    ensure_imported_session, fit_optional, record_event_outcomes,
    restore_imported_session_updated_at,
};
use crate::{ImportError, ImportReport};

/// `source.agent` stamped on every imported OpenCode event.
pub const OPENCODE_AGENT: &str = "opencode";
/// `source.backend` stamped on every imported OpenCode event.
pub const OPENCODE_BACKEND: &str = "opencode-transcript";

/// Default OpenCode data root, mirroring the legacy `getOpencodeSessionsRoot`:
/// `$OPENCODE_HOME`, else `$XDG_DATA_HOME/opencode`, else
/// `~/.local/share/opencode`.
pub fn default_opencode_root() -> PathBuf {
    if let Ok(home) = std::env::var("OPENCODE_HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(data_home) = std::env::var("XDG_DATA_HOME") {
        let trimmed = data_home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("opencode");
        }
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default();
    home.join(".local").join("share").join("opencode")
}

/// Which on-disk OpenCode storage the importer read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum OpencodeStorageFormat {
    /// `<root>/opencode.db` (v1 and/or v2 schema).
    #[default]
    Sqlite,
    /// `<root>/storage/{session,message,part}/...` JSON files.
    Files,
}

impl OpencodeStorageFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sqlite => "sqlite",
            Self::Files => "files",
        }
    }
}

/// Result of [`scan_opencode_sessions`].
#[derive(Debug, Clone, Default)]
pub struct OpencodeScanResult {
    /// Source artifacts the importer will read: `[<root>/opencode.db]` when
    /// the SQLite database is usable, otherwise the sorted
    /// `storage/session/*/*.json` files.
    pub files: Vec<PathBuf>,
    /// True when `files` is the SQLite database.
    pub database: bool,
    /// Storage format of `files`.
    pub format: OpencodeStorageFormat,
}

/// Per-session parsing counters (diagnostics + tests).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OpencodeSessionStats {
    /// v1 `message` rows + v2 `session_message` rows seen.
    pub message_rows: u64,
    /// Message rows whose JSON was malformed or that carried no role.
    pub bad_message_rows: u64,
    /// `part` rows / part files seen.
    pub part_rows: u64,
    /// Part rows whose JSON was malformed.
    pub bad_part_rows: u64,
    pub user_messages: u64,
    pub assistant_messages: u64,
    pub thinking_events: u64,
    pub tool_starts: u64,
    pub tool_results: u64,
    pub tool_failures: u64,
    /// Tool parts that were still `pending` / `running` (started only).
    pub incomplete_tools: u64,
    pub tool_parts_missing_name: u64,
    pub ignored_tool_parts: u64,
    pub usage_events: u64,
    pub usage_skipped_zero: u64,
    pub compactions_started: u64,
    pub compactions_summary: u64,
    pub compactions_failed: u64,
    /// Assistant text parts without `time.end` (streaming gate).
    pub skipped_unfinished_text: u64,
    /// Empty / ignored text parts, step markers, unknown parts.
    pub ignored_parts: u64,
    /// Message rows (v1/v2) that carried no importable content.
    pub ignored_message_rows: u64,
    /// Duplicate event ids suppressed while building the same session.
    pub duplicate_events: u64,
}

/// One projected `messages` row extracted from an OpenCode session.
#[derive(Debug, Clone, PartialEq)]
pub struct OpencodeProjectedMessage {
    pub id: String,
    pub role: String,
    pub seq: i64,
    pub local_id: Option<String>,
    pub content: Value,
    pub created_at: i64,
}

/// One parsed OpenCode session.
#[derive(Debug, Clone)]
pub struct OpencodeTranscript {
    /// `<root>/opencode.db` (SQLite mode) or the session JSON file (files mode).
    pub source: PathBuf,
    pub format: OpencodeStorageFormat,
    /// Session id actually imported (≤64 chars; hashed when the raw id was
    /// longer).
    pub session_id: String,
    /// Session id before hashing.
    pub raw_session_id: String,
    pub cwd: Option<String>,
    pub model: Option<String>,
    pub title: Option<String>,
    pub messages: Vec<OpencodeProjectedMessage>,
    /// Replay events in transcript order (ids deterministic, store assigns
    /// `seq`).
    pub events: Vec<BerryEvent>,
    /// Earliest known timestamp (0 when none).
    pub created_at: i64,
    /// Latest known timestamp (0 when none).
    pub updated_at: i64,
    /// Aggregated diagnostics for this session.
    pub warnings: Vec<String>,
    pub stats: OpencodeSessionStats,
}

/// Result of [`parse_opencode_transcripts`].
#[derive(Debug, Clone, Default)]
pub struct OpencodeParseResult {
    pub transcripts: Vec<OpencodeTranscript>,
    /// Cross-session diagnostics (skipped archived sessions, duplicates, …).
    pub warnings: Vec<String>,
}

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

/// Discover what [`parse_opencode_transcripts`] would read under `root`.
///
/// `root` is the OpenCode data directory (`~/.local/share/opencode`), holding
/// `opencode.db` and/or `storage/`.
pub fn scan_opencode_sessions(root: &Path) -> Result<OpencodeScanResult, ImportError> {
    match std::fs::metadata(root) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => {
            return Err(ImportError::Runtime(format!(
                "opencode data root is not a directory: {}",
                root.display()
            )));
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(ImportError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("opencode data root not found: {}", root.display()),
            )));
        }
        Err(err) => return Err(ImportError::Io(err)),
    }

    let db_path = root.join("opencode.db");
    if db_path.is_file() && database_is_usable(&db_path) {
        return Ok(OpencodeScanResult {
            files: vec![db_path],
            database: true,
            format: OpencodeStorageFormat::Sqlite,
        });
    }

    let mut files = Vec::new();
    let session_root = root.join("storage").join("session");
    for project_dir in sorted_subdirs(&session_root) {
        files.extend(list_json_files(&project_dir));
    }
    files.sort();
    Ok(OpencodeScanResult {
        files,
        database: false,
        format: OpencodeStorageFormat::Files,
    })
}

fn sorted_subdirs(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| entry.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|entry| entry.path())
        .collect();
    dirs.sort();
    dirs
}

fn list_json_files(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| entry.file_type().map(|t| t.is_file()).unwrap_or(false))
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
        })
        .collect();
    files.sort();
    files
}

// ---------------------------------------------------------------------------
// SQLite helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default)]
struct SchemaAvailability {
    v1: bool,
    v2: bool,
}

fn open_database_read_only(path: &Path) -> Option<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags).ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(5000));
    Some(conn)
}

fn table_exists(conn: &Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [table],
        |_| Ok(()),
    )
    .is_ok()
}

fn table_columns(conn: &Connection, table: &str) -> HashSet<String> {
    let mut columns = HashSet::new();
    let sql = format!("PRAGMA table_info({table})");
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return columns;
    };
    let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(1)) else {
        return columns;
    };
    for name in rows.flatten() {
        columns.insert(name);
    }
    columns
}

fn schema_availability(conn: &Connection) -> SchemaAvailability {
    SchemaAvailability {
        v1: table_exists(conn, "session")
            && table_exists(conn, "message")
            && table_exists(conn, "part"),
        v2: table_exists(conn, "session_v2") && table_exists(conn, "session_message"),
    }
}

fn database_is_usable(path: &Path) -> bool {
    let Some(conn) = open_database_read_only(path) else {
        return false;
    };
    let availability = schema_availability(&conn);
    availability.v1 || availability.v2
}

fn column_expr(columns: &HashSet<String>, name: &str) -> String {
    if columns.contains(name) {
        format!("\"{name}\"")
    } else {
        "NULL".to_string()
    }
}

fn sql_string(value: &SqlValue) -> Option<String> {
    match value {
        SqlValue::Text(text) => Some(text.clone()),
        SqlValue::Integer(number) => Some(number.to_string()),
        SqlValue::Real(number) => Some(number.to_string()),
        _ => None,
    }
}

fn sql_text_for_json(value: &SqlValue) -> Option<String> {
    match value {
        SqlValue::Text(text) => Some(text.clone()),
        SqlValue::Blob(bytes) => Some(String::from_utf8_lossy(bytes).into_owned()),
        _ => None,
    }
}

fn sql_number(value: &SqlValue) -> Option<f64> {
    match value {
        SqlValue::Integer(number) => Some(*number as f64),
        SqlValue::Real(number) => Some(*number),
        SqlValue::Text(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    }
}

fn sql_is_null(value: &SqlValue) -> bool {
    matches!(value, SqlValue::Null)
}

#[derive(Debug, Clone)]
struct DbSessionRecord {
    id: String,
    title: Option<String>,
    directory: Option<String>,
    time_created: Option<f64>,
    time_updated: Option<f64>,
    archived: bool,
    model: Option<String>,
}

fn read_session_table(conn: &Connection, table: &str, with_model: bool) -> Vec<DbSessionRecord> {
    let columns = table_columns(conn, table);
    if columns.is_empty() {
        return Vec::new();
    }
    let model_expr = if with_model {
        column_expr(&columns, "model")
    } else {
        "NULL".to_string()
    };
    let sql = format!(
        "SELECT \"id\", {}, {}, {}, {}, {}, {} FROM \"{table}\"",
        column_expr(&columns, "title"),
        column_expr(&columns, "directory"),
        column_expr(&columns, "time_created"),
        column_expr(&columns, "time_updated"),
        column_expr(&columns, "time_archived"),
        model_expr,
    );
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([], |row| {
        Ok((
            row.get::<_, SqlValue>(0)?,
            row.get::<_, SqlValue>(1)?,
            row.get::<_, SqlValue>(2)?,
            row.get::<_, SqlValue>(3)?,
            row.get::<_, SqlValue>(4)?,
            row.get::<_, SqlValue>(5)?,
            row.get::<_, SqlValue>(6)?,
        ))
    }) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for row in rows.flatten() {
        let Some(id) = sql_string(&row.0)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let title = sql_string(&row.1).and_then(|s| non_empty(&s));
        let directory = sql_string(&row.2).and_then(|s| non_empty(s.trim()));
        let time_created = sql_number(&row.3);
        let time_updated = sql_number(&row.4);
        let archived = !sql_is_null(&row.5);
        let model = sql_string(&row.6).and_then(|s| non_empty(s.trim()));
        out.push(DbSessionRecord {
            id,
            title,
            directory,
            time_created,
            time_updated,
            archived,
            model,
        });
    }
    out
}

fn read_db_session_rows(
    conn: &Connection,
    availability: SchemaAvailability,
    warnings: &mut Vec<String>,
) -> Vec<DbSessionRecord> {
    let v1 = if availability.v1 {
        read_session_table(conn, "session", false)
    } else {
        Vec::new()
    };
    let v2 = if availability.v2 {
        read_session_table(conn, "session_v2", true)
    } else {
        Vec::new()
    };
    let mut archived_ids: HashSet<String> = HashSet::new();
    for row in v1.iter().chain(v2.iter()) {
        if row.archived {
            archived_ids.insert(row.id.clone());
        }
    }

    struct Merged {
        v1: Option<DbSessionRecord>,
        v2: Option<DbSessionRecord>,
    }
    let mut merged: HashMap<String, Merged> = HashMap::new();
    for row in v1 {
        if archived_ids.contains(&row.id) {
            continue;
        }
        let entry = merged
            .entry(row.id.clone())
            .or_insert(Merged { v1: None, v2: None });
        entry.v1 = Some(row);
    }
    for row in v2 {
        if archived_ids.contains(&row.id) {
            continue;
        }
        let entry = merged
            .entry(row.id.clone())
            .or_insert(Merged { v1: None, v2: None });
        entry.v2 = Some(row);
    }

    let mut rows: Vec<DbSessionRecord> = merged
        .into_iter()
        .map(|(id, entry)| {
            let v1 = entry.v1;
            let v2 = entry.v2;
            DbSessionRecord {
                id,
                title: v2
                    .as_ref()
                    .and_then(|r| r.title.clone())
                    .or_else(|| v1.as_ref().and_then(|r| r.title.clone())),
                directory: v2
                    .as_ref()
                    .and_then(|r| r.directory.clone())
                    .or_else(|| v1.as_ref().and_then(|r| r.directory.clone())),
                time_created: v2
                    .as_ref()
                    .and_then(|r| r.time_created)
                    .or_else(|| v1.as_ref().and_then(|r| r.time_created)),
                time_updated: v2
                    .as_ref()
                    .and_then(|r| r.time_updated)
                    .or_else(|| v1.as_ref().and_then(|r| r.time_updated)),
                archived: false,
                model: v2.as_ref().and_then(|r| r.model.clone()),
            }
        })
        .collect();
    if !archived_ids.is_empty() {
        warnings.push(format!(
            "skipped {} archived OpenCode session(s) (`time_archived` set in session/session_v2)",
            archived_ids.len()
        ));
    }
    rows.sort_by(|a, b| {
        let ta = a.time_updated.map(normalize_timestamp).unwrap_or(0);
        let tb = b.time_updated.map(normalize_timestamp).unwrap_or(0);
        tb.cmp(&ta).then_with(|| a.id.cmp(&b.id))
    });
    rows
}

fn parse_json_object(raw: &str) -> Option<Map<String, Value>> {
    match serde_json::from_str::<Value>(raw) {
        Ok(Value::Object(map)) => Some(map),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Raw row / part shapes shared by the DB and file readers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct RawMessage {
    /// Native message id (JSON `id`, else the file stem / SQL column).
    id: String,
    /// Key under which this message's parts are stored (`storage/part/<key>/`
    /// in file mode, the SQL id in database mode).
    parts_key: String,
    role: Option<String>,
    data: Map<String, Value>,
    time_created: Option<i64>,
    summary: bool,
    parent_id: Option<String>,
    error: Option<Value>,
}

impl RawMessage {
    fn from_map(
        id: String,
        parts_key: String,
        mut data: Map<String, Value>,
        time_created: Option<i64>,
    ) -> Self {
        let role = get_str(&data, &["role"]);
        let summary = truthy(data.get("summary"));
        let parent_id = get_str(&data, &["parentID", "parentId"]);
        let error = data.get("error").filter(|v| !v.is_null()).cloned();
        // Normalise the identity fields so downstream lookups see the real id.
        data.insert("id".to_string(), Value::String(id.clone()));
        Self {
            id,
            parts_key,
            role,
            data,
            time_created,
            summary,
            parent_id,
            error,
        }
    }
}

#[derive(Debug, Clone)]
struct RawPart {
    id: String,
    data: Map<String, Value>,
    time_created: Option<i64>,
}

#[derive(Debug, Clone)]
struct V2MessageRow {
    id: String,
    seq: i64,
    row_type: String,
    data: Option<Map<String, Value>>,
    time_created: Option<i64>,
}

fn read_v1_messages(
    conn: &Connection,
    session_id: &str,
    stats: &mut OpencodeSessionStats,
) -> Vec<RawMessage> {
    let columns = table_columns(conn, "message");
    let time_expr = column_expr(&columns, "time_created");
    let sql = format!(
        "SELECT \"id\", \"data\", {time_expr} FROM \"message\" WHERE \"session_id\" = ?1 ORDER BY {time_expr} ASC, \"id\" ASC"
    );
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([session_id], |row| {
        Ok((
            row.get::<_, SqlValue>(0)?,
            row.get::<_, SqlValue>(1)?,
            row.get::<_, SqlValue>(2)?,
        ))
    }) else {
        return Vec::new();
    };
    let mut messages = Vec::new();
    for row in rows.flatten() {
        stats.message_rows += 1;
        let Some(id) = sql_string(&row.0)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        else {
            stats.bad_message_rows += 1;
            continue;
        };
        let Some(data) = sql_text_for_json(&row.1).and_then(|raw| parse_json_object(&raw)) else {
            stats.bad_message_rows += 1;
            continue;
        };
        let time_created = sql_number(&row.2).map(normalize_timestamp);
        let message = RawMessage::from_map(id.clone(), id, data, time_created);
        if message.role.is_none() {
            stats.bad_message_rows += 1;
            continue;
        }
        messages.push(message);
    }
    messages
}

fn read_v1_parts(
    conn: &Connection,
    message_id: &str,
    stats: &mut OpencodeSessionStats,
) -> Vec<RawPart> {
    let columns = table_columns(conn, "part");
    let time_expr = column_expr(&columns, "time_created");
    let sql = format!(
        "SELECT \"id\", \"data\", {time_expr} FROM \"part\" WHERE \"message_id\" = ?1 ORDER BY {time_expr} ASC, \"id\" ASC"
    );
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([message_id], |row| {
        Ok((
            row.get::<_, SqlValue>(0)?,
            row.get::<_, SqlValue>(1)?,
            row.get::<_, SqlValue>(2)?,
        ))
    }) else {
        return Vec::new();
    };
    let mut parts = Vec::new();
    for row in rows.flatten() {
        stats.part_rows += 1;
        let Some(id) = sql_string(&row.0)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        else {
            stats.bad_part_rows += 1;
            continue;
        };
        let Some(mut data) = sql_text_for_json(&row.1).and_then(|raw| parse_json_object(&raw))
        else {
            stats.bad_part_rows += 1;
            continue;
        };
        data.insert("id".to_string(), Value::String(id.clone()));
        data.insert(
            "messageID".to_string(),
            Value::String(message_id.to_string()),
        );
        let time_created = sql_number(&row.2).map(normalize_timestamp);
        parts.push(RawPart {
            id,
            data,
            time_created,
        });
    }
    parts
}

fn read_v2_messages(
    conn: &Connection,
    session_id: &str,
    stats: &mut OpencodeSessionStats,
) -> Vec<V2MessageRow> {
    let columns = table_columns(conn, "session_message");
    let time_expr = column_expr(&columns, "time_created");
    let sql = format!(
        "SELECT \"id\", \"seq\", \"type\", \"data\", {time_expr} FROM \"session_message\" WHERE \"session_id\" = ?1 ORDER BY \"seq\" ASC, \"id\" ASC"
    );
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([session_id], |row| {
        Ok((
            row.get::<_, SqlValue>(0)?,
            row.get::<_, SqlValue>(1)?,
            row.get::<_, SqlValue>(2)?,
            row.get::<_, SqlValue>(3)?,
            row.get::<_, SqlValue>(4)?,
        ))
    }) else {
        return Vec::new();
    };
    let mut messages = Vec::new();
    for row in rows.flatten() {
        stats.message_rows += 1;
        let Some(id) = sql_string(&row.0)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        else {
            stats.bad_message_rows += 1;
            continue;
        };
        let seq = match &row.1 {
            SqlValue::Integer(n) => *n,
            SqlValue::Real(f) => *f as i64,
            other => sql_string(other)
                .and_then(|s| s.trim().parse::<i64>().ok())
                .unwrap_or(0),
        };
        let row_type = sql_string(&row.2)
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        let data = sql_text_for_json(&row.3).and_then(|raw| parse_json_object(&raw));
        if data.is_none() {
            stats.bad_message_rows += 1;
        }
        let time_created = sql_number(&row.4).map(normalize_timestamp);
        messages.push(V2MessageRow {
            id,
            seq,
            row_type,
            data,
            time_created,
        });
    }
    messages
}

// ---------------------------------------------------------------------------
// Small value helpers
// ---------------------------------------------------------------------------

/// Normalise an OpenCode timestamp: values below 1e12 are seconds and are
/// multiplied by 1000; otherwise they are already milliseconds.
fn normalize_timestamp(raw: f64) -> i64 {
    let ms = if raw < 1_000_000_000_000.0 {
        raw * 1000.0
    } else {
        raw
    };
    ms.round() as i64
}

fn value_as_f64(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    }
    .filter(|v| v.is_finite())
}

fn get_f64(object: &Map<String, Value>, key: &str) -> Option<f64> {
    object.get(key).and_then(value_as_f64)
}

fn get_str(object: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(text) = object.get(*key).and_then(Value::as_str) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Read `object.time.<field>` as normalised ms.
fn object_time_ms(object: &Map<String, Value>, field: &str) -> Option<i64> {
    let time = object.get("time")?.as_object()?;
    get_f64(time, field).map(normalize_timestamp)
}

fn error_text(value: Option<&Value>) -> Option<String> {
    let value = value?;
    if value.is_null() {
        return None;
    }
    match value {
        Value::String(text) => non_empty(text).map(|s| s.trim().to_string()),
        Value::Object(map) => map
            .get("message")
            .and_then(Value::as_str)
            .and_then(non_empty)
            .map(|s| s.trim().to_string())
            .or_else(|| {
                map.get("name")
                    .and_then(Value::as_str)
                    .and_then(non_empty)
                    .map(|s| s.trim().to_string())
            })
            .or_else(|| Some(value.to_string())),
        other => Some(other.to_string()),
    }
}

fn parse_maybe_json(value: Option<&Value>) -> Option<Value> {
    let value = value?;
    match value {
        Value::Null => None,
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return None;
            }
            let looks_like_json = (trimmed.starts_with('{') && trimmed.ends_with('}'))
                || (trimmed.starts_with('[') && trimmed.ends_with(']'));
            if looks_like_json && let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
                return Some(parsed);
            }
            Some(value.clone())
        }
        other => Some(other.clone()),
    }
}

fn usable_tool_input(value: Option<Value>) -> Option<Value> {
    let value = value?;
    match &value {
        Value::Null => None,
        Value::Object(map) if map.is_empty() => None,
        Value::String(text) if text.trim().is_empty() => None,
        _ => Some(value),
    }
}

// ---------------------------------------------------------------------------
// Ids / tool mapping
// ---------------------------------------------------------------------------

fn short_hash(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex::encode(&digest[..16])
}

/// Fit a native session id into the 64-char `sessions.id` column: an
/// oversized id is hashed to `oc_<32hex>` and a warning is returned.
fn fit_session_id(raw_session_id: &str, label: &str) -> (String, Option<String>) {
    let raw = raw_session_id.trim();
    if raw.chars().count() > MAX_ID {
        let hashed = format!("oc_{}", short_hash(raw.as_bytes()));
        let warning =
            format!("{label}: session id exceeded {MAX_ID} chars and was hashed to `{hashed}`");
        (hashed, Some(warning))
    } else {
        (raw.to_string(), None)
    }
}

/// Stable `messages.id` for one projected OpenCode message: sha256 over
/// `(session_id, item_key)` so ids are unique across sessions and stable
/// across runs.
fn make_message_id(session_id: &str, item_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"berry.opencode.message.v1");
    hasher.update([0x1f]);
    hasher.update(session_id.as_bytes());
    hasher.update([0x1f]);
    hasher.update(item_key.as_bytes());
    let digest = hasher.finalize();
    format!("com_{}", hex::encode(&digest[..16]))
}

/// Map an OpenCode tool name to the unified `ToolKind`.
///
/// `bash` → Execute, `read` → Read, `edit`/`write`/`patch` → Edit,
/// `grep`/`glob` → Search, `webfetch` → Fetch, `task` → Subagent, else Other.
pub fn map_tool_name(name: &str) -> ToolKind {
    let normalized = name.trim().to_ascii_lowercase();
    let canonical: String = normalized
        .chars()
        .map(|c| if matches!(c, ' ' | '-' | ':') { '_' } else { c })
        .collect();
    match canonical.as_str() {
        "bash" | "shell" | "command" | "exec" | "execute" | "run_command" => ToolKind::Execute,
        "read" | "read_file" | "readfile" | "view" => ToolKind::Read,
        "edit" | "write" | "patch" | "apply_patch" | "edit_file" | "write_file" => ToolKind::Edit,
        "grep" | "glob" | "search" | "find" | "ripgrep" => ToolKind::Search,
        "webfetch" | "fetch" | "web_fetch" | "http" => ToolKind::Fetch,
        "task" | "agent" | "subagent" => ToolKind::Subagent,
        _ => ToolKind::Other,
    }
}

// ---------------------------------------------------------------------------
// Usage projection
// ---------------------------------------------------------------------------

fn nonneg_i64(object: &Map<String, Value>, key: &str) -> Option<i64> {
    match object.get(key)? {
        Value::Number(number) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|f| f.round() as i64))
            .filter(|v| *v >= 0),
        Value::String(text) => text.trim().parse::<i64>().ok().filter(|v| *v >= 0),
        _ => None,
    }
}

fn message_model(data: &Map<String, Value>) -> Option<String> {
    let provider = data
        .get("providerID")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let model = data
        .get("modelID")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match (provider, model) {
        (Some(provider), Some(model)) => Some(format!("{provider}/{model}")),
        (None, Some(model)) => Some(model.to_string()),
        (Some(provider), None) => Some(provider.to_string()),
        (None, None) => None,
    }
}

/// Build a `UsageRecord` from an OpenCode `step-finish` `tokens` object
/// (`input`, `output`, `reasoning`, `cache:{read, write}`).
fn build_usage_record(
    tokens: &Map<String, Value>,
    message_data: &Map<String, Value>,
    session_model: Option<&str>,
) -> Option<UsageRecord> {
    let input = nonneg_i64(tokens, "input").unwrap_or(0);
    let output = nonneg_i64(tokens, "output").unwrap_or(0);
    let reasoning = nonneg_i64(tokens, "reasoning");
    let cache = tokens.get("cache").and_then(Value::as_object);
    let cache_read = cache.and_then(|c| nonneg_i64(c, "read"));
    let cache_write = cache.and_then(|c| nonneg_i64(c, "write"));
    let total = input
        + output
        + reasoning.unwrap_or(0)
        + cache_read.unwrap_or(0)
        + cache_write.unwrap_or(0);
    if total <= 0 {
        return None;
    }
    let context_tokens = input + cache_read.unwrap_or(0) + cache_write.unwrap_or(0);
    Some(UsageRecord {
        input_tokens: input,
        output_tokens: output,
        total_tokens: Some(total),
        thought_tokens: reasoning,
        cache_read_tokens: cache_read,
        cache_creation_tokens: cache_write,
        context_tokens: Some(context_tokens),
        context_window: None,
        model: message_model(message_data).or_else(|| session_model.map(str::to_string)),
        ..Default::default()
    })
}

mod import;
pub use import::{
    import_opencode_transcripts, import_opencode_transcripts_async, parse_opencode_transcripts,
};

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{
        BerryEventPayload, Channel, EventIdInput, Origin, SourceKind, StreamKind, ToolKind,
        ToolStatus, derive_event_id,
    };
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static ROOT_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempRoot {
        path: PathBuf,
    }

    impl TempRoot {
        fn new(tag: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let path = std::env::temp_dir().join(format!(
                "berry-opencode-unit-{tag}-{}-{:x}-{:x}",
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

    fn create_v1_db(conn: &Connection) {
        conn.execute_batch(
            "CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, \
                 time_created REAL, time_updated REAL, time_archived REAL);
             CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created REAL);
             CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT, time_created REAL);",
        )
        .expect("create v1 schema");
    }

    fn create_v2_tables(conn: &Connection) {
        conn.execute_batch(
            "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, workspace_id TEXT, \
                 parent_id TEXT, fork_session_id TEXT, fork_boundary INTEGER, slug TEXT, \
                 directory TEXT, path TEXT, title TEXT, version TEXT, model TEXT, \
                 time_created REAL, time_updated REAL, time_archived REAL);
             CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, \
                 type TEXT, data TEXT, time_created REAL);",
        )
        .expect("create v2 schema");
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_v1_session(
        conn: &Connection,
        id: &str,
        title: Option<&str>,
        directory: Option<&str>,
        created: f64,
        updated: f64,
        archived: Option<f64>,
    ) {
        conn.execute(
            "INSERT INTO session (id, title, directory, time_created, time_updated, time_archived) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![id, title, directory, created, updated, archived],
        )
        .expect("insert v1 session");
    }

    fn insert_v1_message_raw(conn: &Connection, id: &str, session_id: &str, data: &str, time: f64) {
        conn.execute(
            "INSERT INTO message (id, session_id, data, time_created) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![id, session_id, data, time],
        )
        .expect("insert v1 message");
    }

    fn insert_v1_message(conn: &Connection, id: &str, session_id: &str, data: Value, time: f64) {
        insert_v1_message_raw(conn, id, session_id, &data.to_string(), time);
    }

    fn insert_v1_part_raw(conn: &Connection, id: &str, message_id: &str, data: &str, time: f64) {
        conn.execute(
            "INSERT INTO part (id, message_id, data, time_created) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![id, message_id, data, time],
        )
        .expect("insert v1 part");
    }

    fn insert_v1_part(conn: &Connection, id: &str, message_id: &str, data: Value, time: f64) {
        insert_v1_part_raw(conn, id, message_id, &data.to_string(), time);
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_v2_session(
        conn: &Connection,
        id: &str,
        title: Option<&str>,
        directory: Option<&str>,
        model: Option<&str>,
        created: f64,
        updated: f64,
        archived: Option<f64>,
    ) {
        conn.execute(
            "INSERT INTO session_v2 (id, directory, title, model, time_created, time_updated, time_archived) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![id, directory, title, model, created, updated, archived],
        )
        .expect("insert v2 session");
    }

    fn insert_v2_message_raw(
        conn: &Connection,
        id: &str,
        session_id: &str,
        seq: i64,
        row_type: &str,
        data: &str,
        time: f64,
    ) {
        conn.execute(
            "INSERT INTO session_message (id, session_id, seq, type, data, time_created) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![id, session_id, seq, row_type, data, time],
        )
        .expect("insert v2 message");
    }

    fn insert_v2_message(
        conn: &Connection,
        id: &str,
        session_id: &str,
        seq: i64,
        row_type: &str,
        data: Value,
        time: f64,
    ) {
        insert_v2_message_raw(conn, id, session_id, seq, row_type, &data.to_string(), time);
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

    fn parse_one(root: &Path) -> (OpencodeTranscript, Vec<String>) {
        let parsed = parse_opencode_transcripts(root).expect("parse opencode");
        assert_eq!(parsed.transcripts.len(), 1, "expected one transcript");
        let mut warnings = parsed.warnings.clone();
        warnings.extend(parsed.transcripts[0].warnings.iter().cloned());
        (parsed.transcripts[0].clone(), warnings)
    }

    #[test]
    fn normalize_timestamp_treats_small_values_as_seconds() {
        assert_eq!(normalize_timestamp(2_000.0), 2_000_000);
        assert_eq!(normalize_timestamp(1_752_963_660.0), 1_752_963_660_000);
        assert_eq!(normalize_timestamp(1_752_963_660_500.0), 1_752_963_660_500);
        assert_eq!(normalize_timestamp(0.0), 0);
    }

    #[test]
    fn tool_names_map_to_unified_kinds() {
        assert_eq!(map_tool_name("bash"), ToolKind::Execute);
        assert_eq!(map_tool_name("BASH"), ToolKind::Execute);
        assert_eq!(map_tool_name("read"), ToolKind::Read);
        assert_eq!(map_tool_name("edit"), ToolKind::Edit);
        assert_eq!(map_tool_name("write"), ToolKind::Edit);
        assert_eq!(map_tool_name("patch"), ToolKind::Edit);
        assert_eq!(map_tool_name("grep"), ToolKind::Search);
        assert_eq!(map_tool_name("glob"), ToolKind::Search);
        assert_eq!(map_tool_name("webfetch"), ToolKind::Fetch);
        assert_eq!(map_tool_name("task"), ToolKind::Subagent);
        assert_eq!(map_tool_name("berry_change_title"), ToolKind::Other);
    }

    #[test]
    fn tool_input_helpers_parse_json_strings_and_drop_empty_inputs() {
        assert_eq!(
            parse_maybe_json(Some(&json!("{\"a\":1}"))),
            Some(json!({"a": 1}))
        );
        assert_eq!(
            parse_maybe_json(Some(&json!("plain text"))),
            Some(json!("plain text"))
        );
        assert_eq!(parse_maybe_json(Some(&json!("   "))), None);
        assert_eq!(parse_maybe_json(Some(&Value::Null)), None);
        assert_eq!(usable_tool_input(Some(json!({}))), None);
        assert_eq!(usable_tool_input(Some(json!(""))), None);
        assert_eq!(usable_tool_input(Some(Value::Null)), None);
        assert_eq!(
            usable_tool_input(Some(json!({"command": "ls"}))),
            Some(json!({"command": "ls"}))
        );
    }

    #[test]
    fn parses_v1_session_text_reasoning_tools_usage_and_bad_rows() {
        const T0: f64 = 1_700_000_000_000.0;
        let root = TempRoot::new("v1");
        let db_path = root.path().join("opencode.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            create_v1_db(&conn);
            insert_v1_session(
                &conn,
                "ses_alpha",
                Some("Alpha title"),
                Some("/work/alpha"),
                T0,
                T0 + 5_000.0,
                None,
            );
            // m1: user message
            insert_v1_message(
                &conn,
                "m1",
                "ses_alpha",
                json!({"role": "user"}),
                T0 + 1_000.0,
            );
            insert_v1_part(
                &conn,
                "p1",
                "m1",
                json!({"type": "text", "text": "hello alpha"}),
                T0 + 1_000.0,
            );
            // m2: assistant message with reasoning, text, streaming text,
            // synthetic text, tool parts and a step-finish usage part.
            insert_v1_message(
                &conn,
                "m2",
                "ses_alpha",
                json!({"role": "assistant", "providerID": "anthropic", "modelID": "claude-sonnet-4"}),
                T0 + 2_000.0,
            );
            insert_v1_part(
                &conn,
                "p3",
                "m2",
                json!({"type": "reasoning", "text": "thinking hard",
                    "time": {"start": T0 as i64 + 2_100, "end": T0 as i64 + 2_900}}),
                T0 + 2_100.0,
            );
            insert_v1_part(
                &conn,
                "p4",
                "m2",
                json!({"type": "text", "text": "answer part",
                    "time": {"start": T0 as i64 + 2_150, "end": T0 as i64 + 3_000}}),
                T0 + 2_150.0,
            );
            insert_v1_part(
                &conn,
                "p5",
                "m2",
                json!({"type": "text", "text": "streaming partial"}),
                T0 + 2_200.0,
            );
            insert_v1_part(
                &conn,
                "p6",
                "m2",
                json!({"type": "text", "text": "synthetic note", "synthetic": true}),
                T0 + 3_100.0,
            );
            insert_v1_part(
                &conn,
                "p7",
                "m2",
                json!({"type": "tool", "tool": "bash", "callID": "call-bash-1",
                    "state": {"status": "completed", "input": {"command": "echo hi"},
                        "output": "hi", "title": "Run echo",
                        "time": {"start": T0 as i64 + 2_200, "end": T0 as i64 + 2_800}}}),
                T0 + 2_200.0,
            );
            insert_v1_part(
                &conn,
                "p8",
                "m2",
                json!({"type": "tool", "tool": "read", "callID": "call-read-1",
                    "state": {"status": "error", "input": {"filePath": "/x"},
                        "error": "ENOENT: nope",
                        "time": {"start": T0 as i64 + 2_250, "end": T0 as i64 + 2_260}}}),
                T0 + 2_250.0,
            );
            insert_v1_part(
                &conn,
                "p9",
                "m2",
                json!({"type": "tool", "tool": "grep", "callID": "call-grep-1",
                    "state": {"status": "running", "input": {"pattern": "foo"},
                        "time": {"start": T0 as i64 + 2_270}}}),
                T0 + 2_270.0,
            );
            insert_v1_part(
                &conn,
                "p10",
                "m2",
                json!({"type": "tool", "tool": "edit", "callID": "call-edit-1",
                    "state": {"status": "completed", "input": {"filePath": "/a", "oldString": "x", "newString": "y"},
                        "output": "ok", "time": {"start": T0 as i64 + 2_300, "end": T0 as i64 + 2_400}}}),
                T0 + 2_300.0,
            );
            insert_v1_part(
                &conn,
                "p11",
                "m2",
                json!({"type": "tool", "tool": "task", "callID": "call-task-1",
                    "state": {"status": "completed", "input": {"prompt": "go"},
                        "output": {"summary": "done"},
                        "time": {"start": T0 as i64 + 2_500, "end": T0 as i64 + 2_600}}}),
                T0 + 2_500.0,
            );
            insert_v1_part(
                &conn,
                "p12",
                "m2",
                json!({"type": "step-finish", "reason": "stop",
                    "tokens": {"input": 100, "output": 20, "reasoning": 5,
                        "cache": {"read": 50, "write": 10}}}),
                T0 + 3_200.0,
            );
            insert_v1_part_raw(&conn, "p13", "m2", "{not json", T0 + 3_300.0);
            insert_v1_part(
                &conn,
                "p14",
                "m2",
                json!({"type": "tool", "callID": "call-noname", "state": {"status": "completed"}}),
                T0 + 3_400.0,
            );
            insert_v1_part(
                &conn,
                "p15",
                "m2",
                json!({"type": "reasoning", "text": "   "}),
                T0 + 3_500.0,
            );
            insert_v1_part(
                &conn,
                "p16",
                "m2",
                json!({"type": "step-start"}),
                T0 + 3_600.0,
            );
            // Malformed message JSON row and a role-less message row.
            insert_v1_message_raw(&conn, "m3", "ses_alpha", "{bad json", T0 + 4_000.0);
            insert_v1_message(
                &conn,
                "m4",
                "ses_alpha",
                json!({"modelID": "x"}),
                T0 + 4_500.0,
            );
        }

        let scan = scan_opencode_sessions(root.path()).unwrap();
        assert!(scan.database);
        assert_eq!(scan.files, vec![db_path.clone()]);
        assert_eq!(scan.format, OpencodeStorageFormat::Sqlite);

        let (transcript, warnings) = parse_one(root.path());
        assert_eq!(transcript.session_id, "ses_alpha");
        assert_eq!(transcript.raw_session_id, "ses_alpha");
        assert_eq!(transcript.cwd.as_deref(), Some("/work/alpha"));
        assert_eq!(transcript.title.as_deref(), Some("Alpha title"));
        assert_eq!(transcript.model, None);
        assert_eq!(transcript.created_at, T0 as i64);
        assert_eq!(transcript.updated_at, T0 as i64 + 5_000);
        assert_eq!(transcript.source, db_path);
        assert_eq!(transcript.format, OpencodeStorageFormat::Sqlite);

        // --- projected messages ------------------------------------------------
        let texts: Vec<(&str, &str)> = transcript
            .messages
            .iter()
            .map(|m| (m.role.as_str(), m.content["text"].as_str().unwrap()))
            .collect();
        assert_eq!(
            texts,
            vec![
                ("user", "hello alpha"),
                ("assistant", "answer part"),
                ("assistant", "synthetic note"),
            ]
        );
        assert_eq!(
            transcript
                .messages
                .iter()
                .map(|m| m.seq)
                .collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        assert_eq!(
            transcript.messages[0].local_id.as_deref(),
            Some("opencode:ses_alpha:m1:p1")
        );
        assert_eq!(
            transcript.messages[1].local_id.as_deref(),
            Some("opencode:ses_alpha:m2:p4")
        );
        assert_eq!(
            transcript.messages[2].local_id.as_deref(),
            Some("opencode:ses_alpha:m2:p6")
        );
        assert_eq!(
            transcript.messages[0].id,
            make_message_id("ses_alpha", "m1:p1")
        );
        assert!(transcript.messages[0].id.starts_with("com_"));
        assert_eq!(transcript.messages.len(), 3);
        assert_eq!(transcript.messages[0].created_at, T0 as i64 + 1_000);
        assert_eq!(transcript.messages[1].created_at, T0 as i64 + 2_000);
        assert_eq!(transcript.messages[2].created_at, T0 as i64 + 2_000);

        // --- replay events -----------------------------------------------------
        let types: Vec<&str> = transcript.events.iter().map(|e| e.event_type()).collect();
        assert_eq!(
            types,
            vec![
                "thinking.settled",
                "message.settled",
                "tool.started",
                "tool.completed",
                "tool.started",
                "tool.failed",
                "tool.started",
                "tool.started",
                "tool.completed",
                "tool.started",
                "tool.completed",
                "message.settled",
                "usage.updated",
            ]
        );
        for event in &transcript.events {
            assert_eq!(event.origin, Some(Origin::Replay));
            assert_eq!(event.source.kind, SourceKind::Agent);
            assert_eq!(event.source.agent.as_deref(), Some("opencode"));
            assert_eq!(event.source.backend.as_deref(), Some("opencode-transcript"));
            assert_eq!(event.session_id, "ses_alpha");
            assert!(event.turn_id.is_none());
            assert!(event.epoch.is_none());
            assert!(event.seq.is_none());
        }
        assert_eq!(transcript.events[0].channel, Channel::Transcript);
        assert_eq!(transcript.events[12].channel, Channel::State);

        let thinking = &transcript.events[0];
        assert_eq!(
            thinking.event_id,
            expected_event_id("ses_alpha", "p3", "thinking.settled")
        );
        assert_eq!(thinking.source.native_item_id.as_deref(), Some("p3"));
        assert_eq!(thinking.timestamp, T0 as i64 + 2_900);
        match &thinking.payload {
            BerryEventPayload::ThinkingSettled {
                stream,
                item_id,
                final_text,
                supersedes_stream_id,
            } => {
                assert_eq!(stream.stream_id, "legacy-opencode-p3-thinking");
                assert_eq!(stream.kind, StreamKind::Reasoning);
                assert_eq!(item_id.as_deref(), Some("p3"));
                assert_eq!(final_text, "thinking hard");
                assert!(supersedes_stream_id.is_none());
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        let settled = &transcript.events[1];
        assert_eq!(
            settled.event_id,
            expected_event_id("ses_alpha", "p4", "message.settled")
        );
        assert_eq!(settled.timestamp, T0 as i64 + 3_000);
        match &settled.payload {
            BerryEventPayload::MessageSettled {
                stream,
                item_id,
                final_text,
                ..
            } => {
                assert_eq!(stream.stream_id, "legacy-opencode-p4");
                assert_eq!(stream.kind, StreamKind::Text);
                assert_eq!(item_id.as_deref(), Some("p4"));
                assert_eq!(final_text, "answer part");
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // bash completed
        let bash_start = &transcript.events[2];
        assert_eq!(
            bash_start.event_id,
            expected_event_id("ses_alpha", "call-bash-1", "tool.started")
        );
        assert_eq!(bash_start.correlation_id.as_deref(), Some("call-bash-1"));
        assert_eq!(bash_start.timestamp, T0 as i64 + 2_200);
        match &bash_start.payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "call-bash-1");
                assert_eq!(tool.native_call_id.as_deref(), Some("call-bash-1"));
                assert_eq!(tool.name.as_deref(), Some("bash"));
                assert_eq!(tool.native_name.as_deref(), Some("bash"));
                assert_eq!(tool.title.as_deref(), Some("Run echo"));
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(tool.status, ToolStatus::InProgress);
                assert_eq!(tool.input, Some(json!({"command": "echo hi"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        let bash_done = &transcript.events[3];
        assert_eq!(
            bash_done.event_id,
            expected_event_id("ses_alpha", "call-bash-1", "tool.completed")
        );
        assert_eq!(bash_done.timestamp, T0 as i64 + 2_800);
        match &bash_done.payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "call-bash-1");
                assert_eq!(tool.name.as_deref(), Some("bash"));
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(tool.status, ToolStatus::Completed);
                assert_eq!(tool.output, Some(json!("hi")));
                assert!(tool.error.is_none());
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // read error
        match &transcript.events[4].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.kind, ToolKind::Read);
                assert_eq!(tool.status, ToolStatus::InProgress);
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        let read_failed = &transcript.events[5];
        assert_eq!(
            read_failed.event_id,
            expected_event_id("ses_alpha", "call-read-1", "tool.failed")
        );
        assert_eq!(read_failed.timestamp, T0 as i64 + 2_260);
        match &read_failed.payload {
            BerryEventPayload::ToolFailed { tool } => {
                assert_eq!(tool.call_id, "call-read-1");
                assert_eq!(tool.kind, ToolKind::Read);
                assert_eq!(tool.status, ToolStatus::Failed);
                assert_eq!(tool.error.as_deref(), Some("ENOENT: nope"));
                assert_eq!(tool.output, Some(json!("ENOENT: nope")));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // grep running (unfinished → started only)
        match &transcript.events[6].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "call-grep-1");
                assert_eq!(tool.kind, ToolKind::Search);
                assert_eq!(tool.status, ToolStatus::InProgress);
                assert_eq!(tool.input, Some(json!({"pattern": "foo"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // edit completed
        match &transcript.events[7].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.kind, ToolKind::Edit);
                assert_eq!(
                    tool.input,
                    Some(json!({"filePath": "/a", "oldString": "x", "newString": "y"}))
                );
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &transcript.events[8].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "call-edit-1");
                assert_eq!(tool.kind, ToolKind::Edit);
                assert_eq!(tool.output, Some(json!("ok")));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // task completed (Subagent)
        match &transcript.events[9].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.kind, ToolKind::Subagent);
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &transcript.events[10].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "call-task-1");
                assert_eq!(tool.kind, ToolKind::Subagent);
                assert_eq!(tool.output, Some(json!({"summary": "done"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // synthetic assistant text settled event (falls back to part row ts)
        let synthetic = &transcript.events[11];
        assert_eq!(
            synthetic.event_id,
            expected_event_id("ses_alpha", "p6", "message.settled")
        );
        assert_eq!(synthetic.timestamp, T0 as i64 + 3_100);
        match &synthetic.payload {
            BerryEventPayload::MessageSettled { final_text, .. } => {
                assert_eq!(final_text, "synthetic note");
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        let usage_event = &transcript.events[12];
        assert_eq!(
            usage_event.event_id,
            expected_event_id("ses_alpha", "p12", "usage.updated")
        );
        assert_eq!(usage_event.timestamp, T0 as i64 + 3_200);
        assert_eq!(usage_event.source.native_item_id.as_deref(), Some("p12"));
        match &usage_event.payload {
            BerryEventPayload::UsageUpdated { usage } => {
                assert_eq!(usage.input_tokens, 100);
                assert_eq!(usage.output_tokens, 20);
                assert_eq!(usage.thought_tokens, Some(5));
                assert_eq!(usage.cache_read_tokens, Some(50));
                assert_eq!(usage.cache_creation_tokens, Some(10));
                assert_eq!(usage.total_tokens, Some(185));
                assert_eq!(usage.context_tokens, Some(160));
                assert_eq!(usage.context_window, None);
                assert_eq!(usage.model.as_deref(), Some("anthropic/claude-sonnet-4"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // --- stats + warnings ---------------------------------------------------
        assert_eq!(transcript.stats.message_rows, 4);
        assert_eq!(transcript.stats.bad_message_rows, 2);
        assert_eq!(transcript.stats.bad_part_rows, 1);
        assert_eq!(transcript.stats.user_messages, 1);
        assert_eq!(transcript.stats.assistant_messages, 2);
        assert_eq!(transcript.stats.thinking_events, 1);
        assert_eq!(transcript.stats.tool_starts, 5);
        assert_eq!(transcript.stats.tool_results, 4);
        assert_eq!(transcript.stats.tool_failures, 1);
        assert_eq!(transcript.stats.incomplete_tools, 1);
        assert_eq!(transcript.stats.tool_parts_missing_name, 1);
        assert_eq!(transcript.stats.usage_events, 1);
        assert_eq!(transcript.stats.skipped_unfinished_text, 1);
        let joined = warnings.join("\n");
        assert!(
            joined.contains("2 message row(s) had malformed JSON or a missing role"),
            "warnings: {joined}"
        );
        assert!(
            joined.contains("1 part row(s) had malformed JSON"),
            "warnings: {joined}"
        );
        assert!(
            joined.contains("skipped 1 unfinished assistant text part(s)"),
            "warnings: {joined}"
        );
        assert!(
            joined.contains("1 tool part(s) were still pending/running"),
            "warnings: {joined}"
        );
        assert!(
            joined.contains("1 tool part(s) lacked a tool name"),
            "warnings: {joined}"
        );
    }

    #[test]
    fn oversized_session_id_is_hashed_and_title_falls_back_to_first_user_text() {
        let root = TempRoot::new("longid");
        let db_path = root.path().join("opencode.db");
        let raw_id = "s".repeat(80);
        let long_text = "a".repeat(100);
        {
            let conn = Connection::open(&db_path).unwrap();
            create_v1_db(&conn);
            insert_v1_session(
                &conn,
                &raw_id,
                Some("  "),
                Some("/work/long"),
                1_000.0,
                2_000.0,
                None,
            );
            insert_v1_message(&conn, "m1", &raw_id, json!({"role": "user"}), 1_100.0);
            insert_v1_part(
                &conn,
                "p1",
                "m1",
                json!({"type": "text", "text": long_text}),
                1_100.0,
            );
        }
        let (transcript, warnings) = parse_one(root.path());
        let expected_session = format!("oc_{}", short_hash(raw_id.as_bytes()));
        assert_eq!(expected_session.chars().count(), 35);
        assert_eq!(transcript.session_id, expected_session);
        assert_eq!(transcript.raw_session_id, raw_id);
        assert_eq!(transcript.title.as_deref(), Some("a".repeat(80).as_str()));
        assert_eq!(transcript.created_at, 1_000_000);
        assert_eq!(transcript.updated_at, 2_000_000);
        assert_eq!(
            transcript.messages[0].id,
            make_message_id(&expected_session, "m1:p1")
        );
        assert_eq!(
            transcript.messages[0].local_id.as_deref(),
            Some(format!("opencode:{expected_session}:m1:p1").as_str())
        );
        let joined = warnings.join("\n");
        assert!(
            joined.contains("session id exceeded 64 chars and was hashed to"),
            "warnings: {joined}"
        );
        // A user-only session projects messages without replay events.
        assert!(transcript.events.is_empty());
    }

    #[test]
    fn v2_only_session_imports_text_and_compaction_and_skips_system_tools() {
        const T0: f64 = 1_700_000_000_000.0;
        let root = TempRoot::new("v2");
        let db_path = root.path().join("opencode.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            create_v2_tables(&conn);
            insert_v2_session(
                &conn,
                "ses_v2",
                Some("V2 title"),
                Some("/work/v2"),
                Some("anthropic/claude-sonnet-4"),
                T0,
                T0 + 9_000.0,
                None,
            );
            insert_v2_message(
                &conn,
                "v2-m1",
                "ses_v2",
                1,
                "user",
                json!({"text": "v2 question"}),
                T0 + 1_000.0,
            );
            insert_v2_message(
                &conn,
                "v2-m2",
                "ses_v2",
                2,
                "assistant",
                json!({"content": [
                    {"type": "text", "text": "v2 answer"},
                    {"type": "tool", "id": "tool-1", "name": "read", "state": {}, "time": {"start": T0 as i64 + 2_000}},
                    {"type": "reasoning", "text": "v2 think"}
                ]}),
                T0 + 2_000.0,
            );
            insert_v2_message(
                &conn,
                "v2-m3",
                "ses_v2",
                3,
                "synthetic",
                json!({"text": "synthetic note"}),
                T0 + 2_500.0,
            );
            insert_v2_message(
                &conn,
                "v2-m4",
                "ses_v2",
                4,
                "system",
                json!({"text": "SYSTEM PROMPT"}),
                T0 + 2_600.0,
            );
            insert_v2_message(
                &conn,
                "v2-m5",
                "ses_v2",
                5,
                "compaction",
                json!({"status": "running", "reason": "auto"}),
                T0 + 3_000.0,
            );
            insert_v2_message(
                &conn,
                "v2-m6",
                "ses_v2",
                6,
                "compaction",
                json!({"status": "completed", "reason": "auto", "summary": "Native summary"}),
                T0 + 4_000.0,
            );
            insert_v2_message(
                &conn,
                "v2-m7",
                "ses_v2",
                7,
                "compaction",
                json!({"status": "failed", "error": {"message": "boom"}}),
                T0 + 5_000.0,
            );
            insert_v2_message(
                &conn,
                "v2-m8",
                "ses_v2",
                8,
                "compaction",
                json!({"status": "completed"}),
                T0 + 5_500.0,
            );
            insert_v2_message(
                &conn,
                "v2-m9",
                "ses_v2",
                9,
                "user",
                json!({"text": "v2 follow up"}),
                T0 + 6_000.0,
            );
        }
        let (transcript, _warnings) = parse_one(root.path());
        assert_eq!(transcript.session_id, "ses_v2");
        assert_eq!(transcript.title.as_deref(), Some("V2 title"));
        assert_eq!(transcript.cwd.as_deref(), Some("/work/v2"));
        assert_eq!(
            transcript.model.as_deref(),
            Some("anthropic/claude-sonnet-4")
        );
        assert_eq!(transcript.created_at, T0 as i64);
        assert_eq!(transcript.updated_at, T0 as i64 + 9_000);

        let texts: Vec<(&str, &str)> = transcript
            .messages
            .iter()
            .map(|m| (m.role.as_str(), m.content["text"].as_str().unwrap()))
            .collect();
        assert_eq!(
            texts,
            vec![
                ("user", "v2 question"),
                ("assistant", "v2 answer"),
                ("user", "synthetic note"),
                ("user", "v2 follow up"),
            ]
        );
        assert_eq!(
            transcript.messages[0].local_id.as_deref(),
            Some("opencode:ses_v2:v2-m1:v2-m1:0")
        );
        assert_eq!(
            transcript.messages[1].local_id.as_deref(),
            Some("opencode:ses_v2:v2-m2:v2-m2:0")
        );
        assert_eq!(
            transcript.messages[2].local_id.as_deref(),
            Some("opencode:ses_v2:v2-m3:v2-m3:0")
        );
        assert_eq!(
            transcript.messages[3].local_id.as_deref(),
            Some("opencode:ses_v2:v2-m9:v2-m9:0")
        );
        assert_eq!(
            transcript.messages[0].id,
            make_message_id("ses_v2", "v2-m1:v2-m1:0")
        );
        assert_eq!(transcript.messages[1].created_at, T0 as i64 + 2_000);

        let types: Vec<&str> = transcript.events.iter().map(|e| e.event_type()).collect();
        assert_eq!(
            types,
            vec![
                "message.settled",
                "thinking.settled",
                "context.compaction.started",
                "context.compaction.summary",
                "context.compaction.failed",
            ]
        );
        assert_eq!(transcript.events[0].channel, Channel::Transcript);
        assert_eq!(transcript.events[1].channel, Channel::Transcript);
        assert_eq!(transcript.events[2].channel, Channel::State);
        assert_eq!(transcript.events[3].channel, Channel::State);
        assert_eq!(transcript.events[4].channel, Channel::State);
        assert_eq!(
            transcript.events[0].event_id,
            expected_event_id("ses_v2", "v2-m2:0", "message.settled")
        );
        assert_eq!(
            transcript.events[1].event_id,
            expected_event_id("ses_v2", "v2-m2:2", "thinking.settled")
        );
        assert_eq!(transcript.events[2].timestamp, T0 as i64 + 3_000);
        match &transcript.events[2].payload {
            BerryEventPayload::CompactionStarted {
                compaction_id,
                trigger,
                ..
            } => {
                assert_eq!(compaction_id.as_deref(), Some("v2-m5"));
                assert_eq!(trigger.as_deref(), Some("auto"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &transcript.events[3].payload {
            BerryEventPayload::CompactionSummary {
                compaction_id,
                summary,
                ..
            } => {
                assert_eq!(compaction_id.as_deref(), Some("v2-m6"));
                assert_eq!(summary, "Native summary");
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &transcript.events[4].payload {
            BerryEventPayload::CompactionFailed {
                compaction_id,
                error,
                ..
            } => {
                assert_eq!(compaction_id.as_deref(), Some("v2-m7"));
                assert_eq!(error, "boom");
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(transcript.stats.user_messages, 3);
        assert_eq!(transcript.stats.assistant_messages, 1);
        assert_eq!(transcript.stats.thinking_events, 1);
        // system row + summary-less compaction row
        assert_eq!(transcript.stats.ignored_message_rows, 2);
    }

    #[test]
    fn migrated_session_keeps_v1_prefix_and_v2_tail_matching_or_positional() {
        const T0: f64 = 1_700_000_000_000.0;
        let root = TempRoot::new("migrated");
        let db_path = root.path().join("opencode.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            create_v1_db(&conn);
            create_v2_tables(&conn);

            // ses_mig: the migration kept the message ids.
            insert_v1_session(
                &conn,
                "ses_mig",
                Some("Migrated"),
                Some("/work/mig"),
                T0,
                T0 + 10_000.0,
                None,
            );
            insert_v1_message(&conn, "m1", "ses_mig", json!({"role": "user"}), T0 + 0.0);
            insert_v1_part(
                &conn,
                "part-1",
                "m1",
                json!({"type": "text", "text": "old question"}),
                T0 + 0.0,
            );
            insert_v1_message(
                &conn,
                "m2",
                "ses_mig",
                json!({"role": "assistant"}),
                T0 + 1_000.0,
            );
            insert_v1_part(
                &conn,
                "part-2",
                "m2",
                json!({"type": "text", "text": "old answer", "time": {"start": T0 as i64 + 1_000, "end": T0 as i64 + 1_100}}),
                T0 + 1_000.0,
            );
            insert_v2_session(
                &conn,
                "ses_mig",
                Some("Migrated v2"),
                Some("/work/mig"),
                Some("m-2"),
                T0,
                T0 + 10_000.0,
                None,
            );
            // NOTE: v2-m1/v2-m2 ids mirror m1/m2.
            insert_v2_message(
                &conn,
                "m1",
                "ses_mig",
                1,
                "user",
                json!({"text": "old question"}),
                T0 + 0.0,
            );
            insert_v2_message(
                &conn,
                "m2",
                "ses_mig",
                2,
                "assistant",
                json!({"content": [{"type": "text", "text": "old answer"}]}),
                T0 + 1_000.0,
            );
            insert_v2_message(
                &conn,
                "m3",
                "ses_mig",
                3,
                "user",
                json!({"text": "new question"}),
                T0 + 2_000.0,
            );
            insert_v2_message(
                &conn,
                "m4",
                "ses_mig",
                4,
                "assistant",
                json!({"content": [{"type": "text", "text": "new answer"}]}),
                T0 + 3_000.0,
            );

            // ses_restamped: ids changed; prefix aligns by position and the
            // non-chat v1 system row must not inflate the mirror count.
            insert_v1_session(
                &conn,
                "ses_restamped",
                Some("Restamped"),
                Some("/work/rs"),
                T0,
                T0 + 20_000.0,
                None,
            );
            insert_v1_message(
                &conn,
                "r1",
                "ses_restamped",
                json!({"role": "user"}),
                T0 + 0.0,
            );
            insert_v1_part(
                &conn,
                "rpart-1",
                "r1",
                json!({"type": "text", "text": "old question"}),
                T0 + 0.0,
            );
            insert_v1_message(
                &conn,
                "r-sys",
                "ses_restamped",
                json!({"role": "system"}),
                T0 + 500.0,
            );
            insert_v1_message(
                &conn,
                "r2",
                "ses_restamped",
                json!({"role": "assistant"}),
                T0 + 1_000.0,
            );
            insert_v1_part(
                &conn,
                "rpart-2",
                "r2",
                json!({"type": "text", "text": "old answer", "time": {"start": T0 as i64 + 1_000, "end": T0 as i64 + 1_100}}),
                T0 + 1_000.0,
            );
            insert_v2_session(
                &conn,
                "ses_restamped",
                Some("Restamped v2"),
                Some("/work/rs"),
                None,
                T0 + 5_000.0,
                T0 + 20_000.0,
                None,
            );
            insert_v2_message(
                &conn,
                "x1",
                "ses_restamped",
                1,
                "user",
                json!({"text": "old question"}),
                T0 + 5_000.0,
            );
            insert_v2_message(
                &conn,
                "x2",
                "ses_restamped",
                2,
                "assistant",
                json!({"content": [{"type": "text", "text": "old answer"}]}),
                T0 + 5_100.0,
            );
            insert_v2_message(
                &conn,
                "x3",
                "ses_restamped",
                3,
                "user",
                json!({"text": "new question"}),
                T0 + 5_200.0,
            );
            insert_v2_message(
                &conn,
                "x4",
                "ses_restamped",
                4,
                "assistant",
                json!({"content": [{"type": "text", "text": "new answer"}]}),
                T0 + 5_300.0,
            );
        }
        let parsed = parse_opencode_transcripts(root.path()).unwrap();
        assert_eq!(parsed.transcripts.len(), 2);
        // Ordered by modifiedAt desc: restamped (T0+20s) came after mig in
        // sorting only because of the tie on updated time; check by id.
        let mig = parsed
            .transcripts
            .iter()
            .find(|t| t.session_id == "ses_mig")
            .unwrap();
        let mig_texts: Vec<&str> = mig
            .messages
            .iter()
            .map(|m| m.content["text"].as_str().unwrap())
            .collect();
        assert_eq!(
            mig_texts,
            vec!["old question", "old answer", "new question", "new answer"]
        );
        assert_eq!(
            mig.messages[0].local_id.as_deref(),
            Some("opencode:ses_mig:m1:part-1")
        );
        assert_eq!(
            mig.messages[2].local_id.as_deref(),
            Some("opencode:ses_mig:m3:m3:0")
        );
        assert_eq!(
            mig.messages[3].local_id.as_deref(),
            Some("opencode:ses_mig:m4:m4:0")
        );
        assert_eq!(mig.title.as_deref(), Some("Migrated v2"));
        assert_eq!(mig.model.as_deref(), Some("m-2"));
        assert_eq!(
            mig.events
                .iter()
                .map(|e| e.event_type())
                .collect::<Vec<_>>(),
            vec!["message.settled", "message.settled"]
        );

        let restamped = parsed
            .transcripts
            .iter()
            .find(|t| t.session_id == "ses_restamped")
            .unwrap();
        let rs_texts: Vec<&str> = restamped
            .messages
            .iter()
            .map(|m| m.content["text"].as_str().unwrap())
            .collect();
        assert_eq!(
            rs_texts,
            vec!["old question", "old answer", "new question", "new answer"]
        );
        assert_eq!(
            restamped.messages[2].local_id.as_deref(),
            Some("opencode:ses_restamped:x3:x3:0")
        );
        assert_eq!(restamped.title.as_deref(), Some("Restamped v2"));
        assert_eq!(restamped.model, None);
    }

    #[test]
    fn archived_sessions_in_either_table_are_skipped() {
        const T0: f64 = 1_700_000_000_000.0;
        let root = TempRoot::new("archived");
        let db_path = root.path().join("opencode.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            create_v1_db(&conn);
            create_v2_tables(&conn);
            insert_v1_session(
                &conn,
                "ses_live",
                Some("Live"),
                Some("/live"),
                T0,
                T0 + 1_000.0,
                None,
            );
            insert_v1_message(&conn, "l1", "ses_live", json!({"role": "user"}), T0 + 100.0);
            insert_v1_part(
                &conn,
                "lp1",
                "l1",
                json!({"type": "text", "text": "live q"}),
                T0 + 100.0,
            );
            // archived in v1 only; the v2 row is not archived.
            insert_v1_session(
                &conn,
                "ses_arch_v1",
                Some("Arch v1"),
                Some("/a1"),
                T0,
                T0 + 2_000.0,
                Some(T0 + 2_500.0),
            );
            insert_v1_message(
                &conn,
                "a1",
                "ses_arch_v1",
                json!({"role": "user"}),
                T0 + 100.0,
            );
            insert_v1_part(
                &conn,
                "ap1",
                "a1",
                json!({"type": "text", "text": "archived q"}),
                T0 + 100.0,
            );
            insert_v2_session(
                &conn,
                "ses_arch_v1",
                Some("Arch v1"),
                Some("/a1"),
                None,
                T0,
                T0 + 2_000.0,
                None,
            );
            // archived in v2 only; the v1 row is still active.
            insert_v1_session(
                &conn,
                "ses_arch_v2",
                Some("Arch v2"),
                Some("/a2"),
                T0,
                T0 + 3_000.0,
                None,
            );
            insert_v2_session(
                &conn,
                "ses_arch_v2",
                Some("Arch v2"),
                Some("/a2"),
                None,
                T0,
                T0 + 3_000.0,
                Some(T0 + 3_500.0),
            );
            // v2-only archived.
            insert_v2_session(
                &conn,
                "ses_arch_v2_only",
                Some("Arch v2 only"),
                Some("/a3"),
                None,
                T0,
                T0 + 4_000.0,
                Some(T0 + 4_500.0),
            );
        }
        let parsed = parse_opencode_transcripts(root.path()).unwrap();
        assert_eq!(parsed.transcripts.len(), 1);
        assert_eq!(parsed.transcripts[0].session_id, "ses_live");
        let joined = parsed.warnings.join("\n");
        assert!(
            joined.contains("skipped 3 archived OpenCode session(s)"),
            "warnings: {joined}"
        );
    }

    #[test]
    fn v1_compaction_marker_and_summary_message_emit_state_events() {
        const T0: f64 = 1_700_000_000_000.0;
        let root = TempRoot::new("compact-v1");
        let db_path = root.path().join("opencode.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            create_v1_db(&conn);
            insert_v1_session(
                &conn,
                "ses_c",
                Some("Compacted"),
                Some("/work/c"),
                T0,
                T0 + 9_000.0,
                None,
            );
            insert_v1_message(&conn, "mu", "ses_c", json!({"role": "user"}), T0 + 1_000.0);
            insert_v1_part(
                &conn,
                "cu",
                "mu",
                json!({"type": "compaction", "auto": true}),
                T0 + 1_000.0,
            );
            insert_v1_message(
                &conn,
                "msum",
                "ses_c",
                json!({"role": "assistant", "summary": true, "parentID": "mu", "finish": "stop"}),
                T0 + 2_000.0,
            );
            insert_v1_part(
                &conn,
                "s1",
                "msum",
                json!({"type": "text", "text": "First", "time": {"start": T0 as i64 + 2_100, "end": T0 as i64 + 2_200}}),
                T0 + 2_100.0,
            );
            insert_v1_part(
                &conn,
                "s2",
                "msum",
                json!({"type": "text", "text": "Second", "time": {"start": T0 as i64 + 2_300, "end": T0 as i64 + 2_400}}),
                T0 + 2_300.0,
            );
            // failed compaction: marker + summary message carrying an error.
            insert_v1_message(&conn, "mu2", "ses_c", json!({"role": "user"}), T0 + 3_000.0);
            insert_v1_part(
                &conn,
                "cu2",
                "mu2",
                json!({"type": "compaction", "auto": false}),
                T0 + 3_000.0,
            );
            insert_v1_message(
                &conn,
                "mfail",
                "ses_c",
                json!({"role": "assistant", "summary": true, "parentID": "mu2", "error": {"message": "interrupted"}}),
                T0 + 4_000.0,
            );
        }
        let (transcript, _) = parse_one(root.path());
        let compaction: Vec<&BerryEvent> = transcript
            .events
            .iter()
            .filter(|e| e.event_type().starts_with("context.compaction."))
            .collect();
        assert_eq!(compaction.len(), 2, "events: {:?}", transcript.events);
        let summary = compaction
            .iter()
            .find(|e| e.event_type() == "context.compaction.summary")
            .unwrap();
        assert_eq!(summary.channel, Channel::State);
        assert_eq!(summary.origin, Some(Origin::Replay));
        assert_eq!(
            summary.event_id,
            expected_event_id("ses_c", "mu", "context.compaction.summary")
        );
        assert_eq!(summary.timestamp, T0 as i64 + 2_000);
        match &summary.payload {
            BerryEventPayload::CompactionSummary {
                compaction_id,
                summary,
                ..
            } => {
                assert_eq!(compaction_id.as_deref(), Some("mu"));
                assert_eq!(summary, "First\n\nSecond");
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        let failed = compaction
            .iter()
            .find(|e| e.event_type() == "context.compaction.failed")
            .unwrap();
        assert_eq!(
            failed.event_id,
            expected_event_id("ses_c", "mu2", "context.compaction.failed")
        );
        match &failed.payload {
            BerryEventPayload::CompactionFailed {
                compaction_id,
                error,
                ..
            } => {
                assert_eq!(compaction_id.as_deref(), Some("mu2"));
                assert_eq!(error, "interrupted");
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        // The summary message text parts are still imported as assistant
        // messages (legacy collectTextParts behavior).
        let texts: Vec<&str> = transcript
            .messages
            .iter()
            .map(|m| m.content["text"].as_str().unwrap())
            .collect();
        assert_eq!(texts, vec!["First", "Second"]);
    }

    #[test]
    fn file_storage_fallback_parses_session_message_and_part_json() {
        let root = TempRoot::new("files");
        root.write(
            "storage/session/proj1/ses_file.json",
            &json!({
                "id": "ses_file",
                "projectID": "proj1",
                "directory": "/work/file",
                "title": "File title",
                "time": {"created": 1_000.0, "updated": 2_000.0}
            })
            .to_string(),
        );
        root.write("storage/session/proj1/broken.json", "{not json");
        root.write(
            "storage/message/ses_file/msg-u.json",
            &json!({"id": "msg-u", "sessionID": "ses_file", "role": "user", "time": {"created": 1_100.0}}).to_string(),
        );
        root.write(
            "storage/part/msg-u/prt-u.json",
            &json!({"id": "prt-u", "sessionID": "ses_file", "messageID": "msg-u", "type": "text", "text": "file question"}).to_string(),
        );
        root.write(
            "storage/message/ses_file/msg-a.json",
            &json!({"id": "msg-a", "sessionID": "ses_file", "role": "assistant", "time": {"created": 1_200.0}}).to_string(),
        );
        root.write(
            "storage/part/msg-a/prt-r.json",
            &json!({"id": "prt-r", "type": "reasoning", "text": "file thinking", "time": {"start": 1_210.0, "end": 1_250.0}}).to_string(),
        );
        root.write(
            "storage/part/msg-a/prt-t.json",
            &json!({"id": "prt-t", "type": "text", "text": "file answer", "time": {"start": 1_260.0, "end": 1_300.0}}).to_string(),
        );
        root.write(
            "storage/part/msg-a/prt-tool.json",
            &json!({"id": "prt-tool", "type": "tool", "tool": "bash", "callID": "call-file",
                "state": {"status": "completed", "input": {"command": "ls"}, "output": "a.txt",
                    "time": {"start": 1_270.0, "end": 1_290.0}}})
            .to_string(),
        );
        root.write("storage/part/msg-a/prt-bad.json", "{oops");

        let scan = scan_opencode_sessions(root.path()).unwrap();
        assert!(!scan.database);
        assert_eq!(scan.format, OpencodeStorageFormat::Files);
        assert_eq!(
            scan.files,
            vec![
                root.path().join("storage/session/proj1/broken.json"),
                root.path().join("storage/session/proj1/ses_file.json"),
            ]
        );

        let parsed = parse_opencode_transcripts(root.path()).unwrap();
        assert_eq!(parsed.transcripts.len(), 1);
        let transcript = &parsed.transcripts[0];
        assert_eq!(transcript.session_id, "ses_file");
        assert_eq!(transcript.title.as_deref(), Some("File title"));
        assert_eq!(transcript.cwd.as_deref(), Some("/work/file"));
        assert_eq!(transcript.format, OpencodeStorageFormat::Files);
        // seconds → ms
        assert_eq!(transcript.created_at, 1_000_000);
        assert_eq!(transcript.updated_at, 2_000_000);

        let texts: Vec<(&str, &str)> = transcript
            .messages
            .iter()
            .map(|m| (m.role.as_str(), m.content["text"].as_str().unwrap()))
            .collect();
        assert_eq!(
            texts,
            vec![("user", "file question"), ("assistant", "file answer")]
        );
        assert_eq!(
            transcript.messages[1].local_id.as_deref(),
            Some("opencode:ses_file:msg-a:prt-t")
        );
        let types: Vec<&str> = transcript.events.iter().map(|e| e.event_type()).collect();
        assert_eq!(
            types,
            vec![
                "thinking.settled",
                "message.settled",
                "tool.started",
                "tool.completed",
            ]
        );
        assert_eq!(transcript.events[0].timestamp, 1_250_000);
        assert_eq!(transcript.events[1].timestamp, 1_300_000);
        assert_eq!(transcript.events[2].timestamp, 1_270_000);
        assert_eq!(transcript.events[3].timestamp, 1_290_000);
        match &transcript.events[3].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "call-file");
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(tool.output, Some(json!("a.txt")));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(transcript.stats.bad_part_rows, 1);
        let all = parsed
            .warnings
            .iter()
            .chain(transcript.warnings.iter())
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            all.contains("unreadable or non-object session JSON"),
            "warnings: {all}"
        );
        assert!(
            all.contains("1 part row(s) had malformed JSON"),
            "warnings: {all}"
        );
    }

    #[test]
    fn scan_handles_missing_empty_and_unusable_roots() {
        let missing = TempRoot::new("missing");
        let missing_root = missing.path().join("does-not-exist");
        assert!(scan_opencode_sessions(&missing_root).is_err());

        let empty = TempRoot::new("empty");
        let scan = scan_opencode_sessions(empty.path()).unwrap();
        assert!(scan.files.is_empty());
        assert!(!scan.database);

        // A zero-byte opencode.db is not a usable database; without storage
        // files the scan reports nothing.
        let blank = TempRoot::new("blank");
        std::fs::write(blank.path().join("opencode.db"), "").unwrap();
        let scan = scan_opencode_sessions(blank.path()).unwrap();
        assert!(scan.files.is_empty());
        assert!(!scan.database);

        // With storage files present next to an unusable db, the file layout
        // is used.
        blank.write(
            "storage/session/p/ses_x.json",
            &json!({"id": "ses_x", "directory": "/x", "time": {"created": 1.0, "updated": 2.0}})
                .to_string(),
        );
        let scan = scan_opencode_sessions(blank.path()).unwrap();
        assert_eq!(
            scan.files,
            vec![blank.path().join("storage/session/p/ses_x.json")]
        );
        assert!(!scan.database);

        // A root that is a file is rejected.
        let file_root = TempRoot::new("rootfile");
        let file = file_root.write("not-a-dir", "x");
        assert!(scan_opencode_sessions(&file).is_err());
    }

    #[test]
    fn multiple_sessions_aggregate_sorted_by_updated_desc() {
        const T0: f64 = 1_700_000_000_000.0;
        let root = TempRoot::new("multi");
        let db_path = root.path().join("opencode.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            create_v1_db(&conn);
            insert_v1_session(
                &conn,
                "ses_old",
                Some("Old"),
                Some("/old"),
                T0,
                T0 + 1_000.0,
                None,
            );
            insert_v1_message(&conn, "o1", "ses_old", json!({"role": "user"}), T0 + 500.0);
            insert_v1_part(
                &conn,
                "op1",
                "o1",
                json!({"type": "text", "text": "old q"}),
                T0 + 500.0,
            );
            insert_v1_session(&conn, "ses_new", None, Some("/new"), T0, T0 + 5_000.0, None);
            insert_v1_message(
                &conn,
                "n1",
                "ses_new",
                json!({"role": "user"}),
                T0 + 4_000.0,
            );
            insert_v1_part(
                &conn,
                "np1",
                "n1",
                json!({"type": "text", "text": "new q"}),
                T0 + 4_000.0,
            );
            insert_v1_message(
                &conn,
                "n2",
                "ses_new",
                json!({"role": "assistant"}),
                T0 + 4_500.0,
            );
            insert_v1_part(
                &conn,
                "np2",
                "n2",
                json!({"type": "text", "text": "new a", "time": {"start": T0 as i64 + 4_500, "end": T0 as i64 + 4_600}}),
                T0 + 4_500.0,
            );
        }
        let parsed = parse_opencode_transcripts(root.path()).unwrap();
        assert_eq!(parsed.transcripts.len(), 2);
        assert_eq!(parsed.transcripts[0].session_id, "ses_new");
        assert_eq!(parsed.transcripts[1].session_id, "ses_old");
        // No explicit title on ses_new → first user text fallback.
        assert_eq!(parsed.transcripts[0].title.as_deref(), Some("new q"));
        assert_eq!(parsed.transcripts[0].messages.len(), 2);
        assert_eq!(parsed.transcripts[0].events.len(), 1);
        assert_eq!(parsed.transcripts[1].messages.len(), 1);
    }
}
