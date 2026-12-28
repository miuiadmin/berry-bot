//! Read-only access to the legacy Berry/Hapi SQLite database.
//!
//! The legacy schema went through 42 migration steps, so a real database in the
//! wild may lack columns that the latest shape has. Columns are therefore
//! detected with `PRAGMA table_info(...)` and every missing optional column
//! falls back to a documented default instead of failing the query.
//!
//! `messages.content` stores JSON either as plain TEXT or (for payloads ≥ 256
//! chars, see the legacy `contentCodec.ts`) as a zstd-compressed BLOB. Both
//! forms are decoded here.

use std::collections::{HashMap, HashSet};
use std::io::Cursor;
use std::path::{Path, PathBuf};

use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags, Row};
use serde_json::Value;

use crate::{
    ImportError, LegacyMessageStateGroup, LegacyMessageStates, LegacySessionStates,
    LegacyStateCounts,
};

/// Reasons the old hub wrote when it archived a session by itself — when its
/// runner went away or it restarted. They say what became of the old
/// runner, not what the owner wanted: an import leaves those sessions active.
pub(crate) const HUB_OWN_ARCHIVE_REASONS: &[&str] = &["Hub restart", "Session crashed"];

/// Columns we know how to map from the legacy `sessions` table. Missing ones
/// are tolerated; their absence is reported once as a warning.
const EXPECTED_SESSION_COLUMNS: &[&str] = &[
    "id",
    "tag",
    "namespace",
    "machine_id",
    "created_at",
    "updated_at",
    "metadata",
    "model",
    "seq",
];

/// Columns we know how to map from the legacy `messages` table.
const EXPECTED_MESSAGE_COLUMNS: &[&str] = &[
    "id",
    "session_id",
    "seq",
    "local_id",
    "content",
    "created_at",
    "invoked_at",
    "delivery_state",
    "scheduled_at",
];

/// One row of the legacy `sessions` table mapped to the fields the importer
/// needs. `title`, `agent` and `cwd` are extracted from `metadata` for
/// convenience (legacy sessions have no dedicated title/agent/cwd columns).
#[derive(Debug, Clone, PartialEq)]
pub struct LegacySession {
    pub id: String,
    pub tag: Option<String>,
    pub namespace: Option<String>,
    pub machine_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub metadata: Option<Value>,
    pub metadata_raw: Option<String>,
    pub title: Option<String>,
    pub agent: Option<String>,
    pub cwd: Option<String>,
    pub model: Option<String>,
    pub last_user_message_at: Option<i64>,
    pub seq: i64,
    pub pruned_before_seq: Option<i64>,
    /// The old hub's project pin (`sessions.pinned = 1`).
    pub pinned: bool,
    /// The old hub's global pin (`sessions.global_pinned = 1`); the new hub
    /// keeps it in `metadata.globalPinned`.
    pub global_pinned: bool,
}

/// One row of the legacy `machines` table. A machine exists in the old
/// installation so its sessions can name it; importing it as an offline
/// machine keeps those sessions pointing at a row the hub knows, with the
/// name the person gave it. `runner_version` is the version of the runner
/// that last registered it.
#[derive(Debug, Clone, PartialEq)]
pub struct LegacyMachine {
    pub id: String,
    pub namespace: Option<String>,
    pub name: Option<String>,
    pub runner_version: Option<String>,
    pub created_at: i64,
}

/// One row of the legacy `messages` table.
#[derive(Debug, Clone, PartialEq)]
pub struct LegacyMessage {
    pub id: String,
    pub session_id: String,
    pub seq: i64,
    pub local_id: Option<String>,
    /// Parsed JSON content, or `Value::String(raw)` when the stored text was
    /// not valid JSON. For an undecodable compressed blob a placeholder string
    /// is used and `content_undecodable` is set.
    pub content: Value,
    pub content_undecodable: bool,
    pub created_at: i64,
    pub invoked_at: Option<i64>,
    pub delivery_state: Option<String>,
    pub scheduled_at: Option<i64>,
}

/// One row of the legacy `session_tasks` table: a task that prompts a
/// session on its own — repeating every `interval_ms`, or once. `items` is
/// the stored JSON: an array of prompt strings. `state` is `active` or
/// `paused`; a task with a `pending_local_id` has a prompt of its own still
/// unsettled in the session.
#[derive(Debug, Clone, PartialEq)]
pub struct LegacyTask {
    pub id: String,
    pub session_id: String,
    pub kind: Option<String>,
    pub state: Option<String>,
    pub items: Option<Value>,
    pub interval_ms: Option<i64>,
    pub max_runs: Option<i64>,
    pub run_count: i64,
    pub next_run_at: Option<i64>,
    pub start_at: Option<i64>,
    pub pending_local_id: Option<String>,
    pub pending_since: Option<i64>,
    pub pending_session_id: Option<String>,
    pub last_run_at: Option<i64>,
    pub last_consumed_at: Option<i64>,
    pub last_error: Option<String>,
    pub waiting_reason: Option<String>,
    pub deadline_at: Option<i64>,
    pub created_at: Option<i64>,
    pub updated_at: Option<i64>,
}

/// One row of the legacy `session_task_runs` table: one dispatch of a task.
#[derive(Debug, Clone, PartialEq)]
pub struct LegacyTaskRun {
    pub id: String,
    pub session_id: String,
    pub task_id: String,
    pub task_kind: Option<String>,
    pub run_number: i64,
    pub local_id: Option<String>,
    pub outcome: Option<String>,
    pub scheduled_for: Option<i64>,
    pub recorded_at: i64,
    pub taken_at: Option<i64>,
    pub detail: Option<String>,
    pub preview: Option<String>,
}

/// Read-only handle over a legacy SQLite file.
pub struct LegacyReader {
    conn: Connection,
    session_columns: HashSet<String>,
    message_columns: HashSet<String>,
    machine_columns: HashSet<String>,
    task_columns: HashSet<String>,
    task_run_columns: HashSet<String>,
    has_sessions_table: bool,
    has_messages_table: bool,
    has_message_epochs_table: bool,
    has_machines_table: bool,
    has_tasks_table: bool,
    has_task_runs_table: bool,
    warnings: Vec<String>,
}

impl std::fmt::Debug for LegacyReader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LegacyReader")
            .field("session_columns", &self.session_columns)
            .field("message_columns", &self.message_columns)
            .field("machine_columns", &self.machine_columns)
            .field("has_sessions_table", &self.has_sessions_table)
            .field("has_messages_table", &self.has_messages_table)
            .field("has_message_epochs_table", &self.has_message_epochs_table)
            .field("has_machines_table", &self.has_machines_table)
            .field("has_tasks_table", &self.has_tasks_table)
            .field("warnings", &self.warnings)
            .finish()
    }
}

impl LegacyReader {
    /// Open a legacy SQLite database read-only. Errors if the file does not
    /// exist.
    pub fn open(path: &Path) -> Result<Self, ImportError> {
        match std::fs::metadata(path) {
            Ok(meta) if meta.is_file() => {}
            Ok(_) => return Err(ImportError::SqliteNotFound(path.to_path_buf())),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Err(ImportError::SqliteNotFound(path.to_path_buf()));
            }
            Err(err) => return Err(ImportError::Io(err)),
        }
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        Self::from_connection(conn, &path.display().to_string())
    }

    /// Build a reader over an existing connection (used by unit tests and by
    /// `open`). The connection is expected to be read-only in production.
    pub fn from_connection(conn: Connection, label: &str) -> Result<Self, ImportError> {
        let has_sessions_table = table_exists(&conn, "sessions")?;
        let has_messages_table = table_exists(&conn, "messages")?;
        let has_message_epochs_table = table_exists(&conn, "message_epochs")?;
        let has_machines_table = table_exists(&conn, "machines")?;
        let has_tasks_table = table_exists(&conn, "session_tasks")?;
        let has_task_runs_table = table_exists(&conn, "session_task_runs")?;

        let session_columns = if has_sessions_table {
            table_columns(&conn, "sessions")?
        } else {
            HashSet::new()
        };
        let message_columns = if has_messages_table {
            table_columns(&conn, "messages")?
        } else {
            HashSet::new()
        };
        let machine_columns = if has_machines_table {
            table_columns(&conn, "machines")?
        } else {
            HashSet::new()
        };
        let (task_columns, task_run_columns) = if has_tasks_table {
            (
                table_columns(&conn, "session_tasks")?,
                if has_task_runs_table {
                    table_columns(&conn, "session_task_runs")?
                } else {
                    HashSet::new()
                },
            )
        } else {
            (HashSet::new(), HashSet::new())
        };

        let mut warnings = Vec::new();
        if !has_sessions_table {
            return Err(ImportError::InvalidSchema(format!(
                "{label}: missing required table `sessions`"
            )));
        }
        if !session_columns.contains("id") {
            return Err(ImportError::InvalidSchema(format!(
                "{label}: table `sessions` has no `id` column"
            )));
        }
        let missing_sessions: Vec<&str> = EXPECTED_SESSION_COLUMNS
            .iter()
            .copied()
            .filter(|c| !session_columns.contains(*c))
            .collect();
        if !missing_sessions.is_empty() {
            warnings.push(format!(
                "{label}: sessions table is missing column(s) {}; defaults used",
                missing_sessions.join(", ")
            ));
        }
        if !has_messages_table {
            warnings.push(format!(
                "{label}: messages table is missing; importing sessions only"
            ));
        } else {
            let missing_messages: Vec<&str> = EXPECTED_MESSAGE_COLUMNS
                .iter()
                .copied()
                .filter(|c| !message_columns.contains(*c))
                .collect();
            if !missing_messages.is_empty() {
                warnings.push(format!(
                    "{label}: messages table is missing column(s) {}; defaults used",
                    missing_messages.join(", ")
                ));
            }
        }
        if !has_machines_table {
            warnings.push(format!(
                "{label}: machines table is missing; sessions keep their machine ids but no machine rows are imported"
            ));
        }

        Ok(Self {
            conn,
            session_columns,
            message_columns,
            machine_columns,
            task_columns,
            task_run_columns,
            has_sessions_table,
            has_messages_table,
            has_message_epochs_table,
            has_machines_table,
            has_tasks_table,
            has_task_runs_table,
            warnings,
        })
    }

    /// Every task of the legacy `session_tasks` table, oldest first. Empty
    /// when the old database has no such table (an installation from before
    /// tasks existed).
    pub fn read_tasks(&self) -> Result<Vec<LegacyTask>, ImportError> {
        if !self.has_tasks_table || !self.task_columns.contains("id") {
            return Ok(Vec::new());
        }
        let mut stmt = self
            .conn
            .prepare("SELECT * FROM session_tasks ORDER BY created_at, id")?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let cols = &self.task_columns;
            let items = get_optional_text(row, cols, "items")
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
            out.push(LegacyTask {
                id: get_text(row, cols, "id").unwrap_or_default(),
                session_id: get_text(row, cols, "session_id").unwrap_or_default(),
                kind: get_optional_text(row, cols, "kind"),
                state: get_optional_text(row, cols, "state"),
                items,
                interval_ms: get_i64(row, cols, "interval_ms"),
                max_runs: get_i64(row, cols, "max_runs"),
                run_count: get_i64(row, cols, "run_count").unwrap_or(0),
                next_run_at: get_i64(row, cols, "next_run_at"),
                start_at: get_i64(row, cols, "start_at"),
                pending_local_id: get_optional_text(row, cols, "pending_local_id"),
                pending_since: get_i64(row, cols, "pending_since"),
                pending_session_id: get_optional_text(row, cols, "pending_session_id"),
                last_run_at: get_i64(row, cols, "last_run_at"),
                last_consumed_at: get_i64(row, cols, "last_consumed_at"),
                last_error: get_optional_text(row, cols, "last_error"),
                waiting_reason: get_optional_text(row, cols, "waiting_reason"),
                deadline_at: get_i64(row, cols, "deadline_at"),
                created_at: get_i64(row, cols, "created_at"),
                updated_at: get_i64(row, cols, "updated_at"),
            });
        }
        Ok(out)
    }

    /// Every run of the legacy `session_task_runs` table, oldest first.
    /// Empty when the old database has no such table.
    pub fn read_task_runs(&self) -> Result<Vec<LegacyTaskRun>, ImportError> {
        if !self.has_task_runs_table || !self.task_run_columns.contains("id") {
            return Ok(Vec::new());
        }
        let mut stmt = self
            .conn
            .prepare("SELECT * FROM session_task_runs ORDER BY recorded_at, id")?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let cols = &self.task_run_columns;
            out.push(LegacyTaskRun {
                id: get_text(row, cols, "id").unwrap_or_default(),
                session_id: get_text(row, cols, "session_id").unwrap_or_default(),
                task_id: get_text(row, cols, "task_id").unwrap_or_default(),
                task_kind: get_optional_text(row, cols, "task_kind"),
                run_number: get_i64(row, cols, "run_number").unwrap_or(0),
                local_id: get_optional_text(row, cols, "local_id"),
                outcome: get_optional_text(row, cols, "outcome"),
                scheduled_for: get_i64(row, cols, "scheduled_for"),
                recorded_at: get_i64(row, cols, "recorded_at").unwrap_or(0),
                taken_at: get_i64(row, cols, "taken_at"),
                detail: get_optional_text(row, cols, "detail"),
                preview: get_optional_text(row, cols, "preview"),
            });
        }
        Ok(out)
    }

    /// Warnings collected while opening the database (schema drift).
    pub fn warnings(&self) -> &[String] {
        &self.warnings
    }

    /// Read every machine ordered by id. Empty when the old database has no
    /// `machines` table.
    ///
    /// `name` is the `displayName` the person set, falling back to the `host`
    /// the old runner reported, the way the old hub labelled machines.
    pub fn read_machines(&self) -> Result<Vec<LegacyMachine>, ImportError> {
        if !self.has_machines_table || !self.machine_columns.contains("id") {
            return Ok(Vec::new());
        }
        let mut stmt = self.conn.prepare("SELECT * FROM machines ORDER BY id")?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(self.row_to_machine(row)?);
        }
        Ok(out)
    }

    fn row_to_machine(&self, row: &Row<'_>) -> Result<LegacyMachine, ImportError> {
        let cols = &self.machine_columns;
        let metadata = get_optional_text(row, cols, "metadata").and_then(|raw| {
            serde_json::from_str::<Value>(&raw)
                .ok()
                .filter(|v| v.is_object())
        });
        let field = |key: &str| {
            metadata
                .as_ref()
                .and_then(|m| m.get(key))
                .and_then(Value::as_str)
                .and_then(non_empty)
        };
        Ok(LegacyMachine {
            id: get_text(row, cols, "id").unwrap_or_default(),
            namespace: get_optional_text(row, cols, "namespace"),
            name: field("displayName").or_else(|| field("host")),
            runner_version: field("happyCliVersion"),
            created_at: get_i64(row, cols, "created_at").unwrap_or(0),
        })
    }

    /// Total number of rows in the legacy `messages` table (used for totals
    /// and orphan accounting).
    pub fn total_messages(&self) -> Result<u64, ImportError> {
        if !self.has_messages_table {
            return Ok(0);
        }
        let n: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM messages", [], |row| row.get(0))?;
        Ok(n.max(0) as u64)
    }

    /// Total number of rows in the legacy `sessions` table.
    pub fn total_sessions(&self) -> Result<u64, ImportError> {
        if !self.has_sessions_table {
            return Ok(0);
        }
        let n: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))?;
        Ok(n.max(0) as u64)
    }

    /// Read every session ordered by (created_at, id) so import order is
    /// deterministic.
    pub fn read_sessions(&self) -> Result<Vec<LegacySession>, ImportError> {
        if !self.has_sessions_table {
            return Err(ImportError::InvalidSchema(
                "missing required table `sessions`".to_string(),
            ));
        }
        let order = if self.session_columns.contains("created_at") {
            "created_at ASC, id ASC"
        } else {
            "id ASC"
        };
        let sql = format!("SELECT * FROM sessions ORDER BY {order}");
        let mut stmt = self.conn.prepare(&sql)?;
        let mut out = Vec::new();
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            out.push(self.row_to_session(row)?);
        }
        Ok(out)
    }

    fn row_to_session(&self, row: &Row<'_>) -> Result<LegacySession, ImportError> {
        let cols = &self.session_columns;
        let id = get_text(row, cols, "id").unwrap_or_default();
        let tag = get_optional_text(row, cols, "tag");
        let namespace = get_optional_text(row, cols, "namespace");
        let metadata_raw = get_optional_text(row, cols, "metadata");
        let metadata = metadata_raw.as_deref().and_then(|raw| {
            serde_json::from_str::<Value>(raw)
                .ok()
                .filter(|v| v.is_object())
        });
        let metadata_obj = metadata.as_ref().and_then(Value::as_object);

        let meta_machine = metadata_obj
            .and_then(|m| m.get("machineId"))
            .and_then(Value::as_str)
            .and_then(non_empty);
        let machine_id = get_optional_text(row, cols, "machine_id").or(meta_machine);
        let title = metadata_obj
            .and_then(|m| m.get("name"))
            .and_then(Value::as_str)
            .and_then(non_empty);
        let agent = metadata_obj
            .and_then(|m| m.get("flavor"))
            .and_then(Value::as_str)
            .and_then(non_empty);
        let cwd = metadata_obj
            .and_then(|m| m.get("path"))
            .and_then(Value::as_str)
            .and_then(non_empty);

        let created_at = get_i64(row, cols, "created_at").unwrap_or(0);
        let updated_at = get_i64(row, cols, "updated_at").unwrap_or(created_at);

        Ok(LegacySession {
            id,
            tag,
            namespace,
            machine_id,
            created_at,
            updated_at,
            metadata,
            metadata_raw,
            title,
            agent,
            cwd,
            model: get_optional_text(row, cols, "model"),
            last_user_message_at: get_i64(row, cols, "last_user_message_at"),
            seq: get_i64(row, cols, "seq").unwrap_or(0),
            pruned_before_seq: get_i64(row, cols, "pruned_before_seq"),
            pinned: get_i64(row, cols, "pinned").unwrap_or(0) != 0,
            global_pinned: get_i64(row, cols, "global_pinned").unwrap_or(0) != 0,
        })
    }

    /// Read messages belonging to one session ordered by `seq` (then
    /// `created_at`, `id`) so projection and event replay follow transcript
    /// order.
    pub fn messages_for_session(
        &self,
        session_id: &str,
    ) -> Result<Vec<LegacyMessage>, ImportError> {
        if !self.has_messages_table {
            return Ok(Vec::new());
        }
        let order = if self.message_columns.contains("seq") {
            if self.message_columns.contains("created_at") {
                "seq ASC, created_at ASC, id ASC"
            } else {
                "seq ASC, id ASC"
            }
        } else if self.message_columns.contains("created_at") {
            "created_at ASC, id ASC"
        } else {
            "id ASC"
        };
        let sql = format!("SELECT * FROM messages WHERE session_id = ?1 ORDER BY {order}");
        let mut stmt = self.conn.prepare(&sql)?;
        let mut rows = stmt.query([session_id])?;
        let mut out = Vec::new();
        let mut index: i64 = 0;
        while let Some(row) = rows.next()? {
            index += 1;
            out.push(self.row_to_message(row, index)?);
        }
        Ok(out)
    }

    fn row_to_message(
        &self,
        row: &Row<'_>,
        fallback_seq: i64,
    ) -> Result<LegacyMessage, ImportError> {
        let cols = &self.message_columns;
        let id = get_text(row, cols, "id").unwrap_or_default();
        let session_id = get_text(row, cols, "session_id").unwrap_or_default();
        let seq = get_i64(row, cols, "seq").unwrap_or(fallback_seq);
        let local_id = get_optional_text(row, cols, "local_id");
        let created_at = get_i64(row, cols, "created_at").unwrap_or(0);
        let invoked_at = get_i64(row, cols, "invoked_at");
        let delivery_state = get_optional_text(row, cols, "delivery_state");
        let scheduled_at = get_i64(row, cols, "scheduled_at");

        let (content, content_undecodable) = if cols.contains("content") {
            decode_content_value(row, "content")?
        } else {
            (Value::Null, true)
        };

        Ok(LegacyMessage {
            id,
            session_id,
            seq,
            local_id,
            content,
            content_undecodable,
            created_at,
            invoked_at,
            delivery_state,
            scheduled_at,
        })
    }

    /// Legacy per-session message epoch (`message_epochs` table, if present).
    /// The importer always lands history in epoch 0 but reports non-zero epochs
    /// as a warning.
    pub fn message_epochs(&self) -> Result<HashMap<String, i64>, ImportError> {
        let mut out = HashMap::new();
        if !self.has_message_epochs_table {
            return Ok(out);
        }
        let cols = table_columns(&self.conn, "message_epochs")?;
        if !cols.contains("session_id") || !cols.contains("epoch") {
            return Ok(out);
        }
        let mut stmt = self
            .conn
            .prepare("SELECT session_id, epoch FROM message_epochs")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let sid: Option<String> = row.get(0).ok();
            let epoch: Option<i64> = row.get(1).ok();
            if let (Some(sid), Some(epoch)) = (sid, epoch) {
                out.insert(sid, epoch);
            }
        }
        Ok(out)
    }
}

fn decode_content_value(row: &Row<'_>, column: &str) -> Result<(Value, bool), ImportError> {
    match row.get_ref(column)? {
        ValueRef::Null => Ok((Value::Null, false)),
        ValueRef::Integer(n) => Ok((Value::from(n), false)),
        ValueRef::Real(f) => Ok((
            serde_json::Number::from_f64(f)
                .map(Value::Number)
                .unwrap_or(Value::Null),
            false,
        )),
        ValueRef::Text(bytes) => {
            let raw = String::from_utf8_lossy(bytes).into_owned();
            match serde_json::from_str::<Value>(&raw) {
                Ok(value) => Ok((value, false)),
                // Text column that is not JSON: keep the raw text so the
                // decoder can fall back to it verbatim.
                Err(_) => Ok((Value::String(raw), false)),
            }
        }
        ValueRef::Blob(bytes) => decode_zstd_blob(bytes),
    }
}

/// Legacy `contentCodec.ts`: payloads ≥256 chars are zstd-compressed JSON.
fn decode_zstd_blob(bytes: &[u8]) -> Result<(Value, bool), ImportError> {
    match zstd::stream::decode_all(Cursor::new(bytes)) {
        Ok(decompressed) => match serde_json::from_slice::<Value>(&decompressed) {
            Ok(value) => Ok((value, false)),
            Err(_) => Ok((
                Value::String(String::from_utf8_lossy(&decompressed).into_owned()),
                false,
            )),
        },
        Err(_) => Ok((
            Value::String(format!(
                "<legacy compressed content could not be decoded: {} bytes>",
                bytes.len()
            )),
            true,
        )),
    }
}

impl LegacyReader {
    /// Every row of a table of the old database, oldest first, as its
    /// columns name to value — for a table that comes over as it was. Empty
    /// when the old database has no such table.
    pub fn read_table(
        &self,
        table: &str,
    ) -> Result<Vec<serde_json::Map<String, Value>>, ImportError> {
        if !table_exists(&self.conn, table)? {
            return Ok(Vec::new());
        }
        let mut stmt = self
            .conn
            .prepare(&format!("SELECT * FROM \"{table}\" ORDER BY rowid"))?;
        let names: Vec<String> = (0..stmt.column_count())
            .map(|index| stmt.column_name(index).map(str::to_string))
            .collect::<Result<_, _>>()?;
        let column_count = names.len();
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let mut record = serde_json::Map::with_capacity(column_count);
            for (index, name) in names.iter().enumerate() {
                let name = name.clone();
                let value = match row.get_ref(index)? {
                    ValueRef::Null => Value::Null,
                    ValueRef::Integer(n) => Value::from(n),
                    ValueRef::Real(n) => Value::from(n),
                    ValueRef::Text(text) => {
                        Value::String(String::from_utf8_lossy(text).into_owned())
                    }
                    ValueRef::Blob(bytes) => Value::String(format!("<{} bytes>", bytes.len())),
                };
                record.insert(name, value);
            }
            out.push(record);
        }
        Ok(out)
    }

    /// Grouped counts of the legacy states the migration reconciliation names:
    /// delivery states of the messages, which sessions the old hub archived
    /// (and under which reason), how many carry a read watermark or name a
    /// machine, and the pins. Read directly from the old database so a dry
    /// run's report can be checked against an independent SQL grouping of the
    /// same file (see `deploy/scripts/reconcile-legacy-import.ts`).
    pub fn state_counts(
        &self,
        sessions: &[LegacySession],
        machines_total: u64,
    ) -> Result<LegacyStateCounts, ImportError> {
        let mut states = LegacySessionStates {
            total: sessions.len() as u64,
            ..Default::default()
        };
        for session in sessions {
            let metadata = session.metadata.as_ref();
            let archived = metadata
                .and_then(|m| m.get("lifecycleState"))
                .and_then(Value::as_str)
                == Some("archived");
            if archived {
                states.archived += 1;
                let reason = metadata
                    .and_then(|m| m.get("archiveReason"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|reason| !reason.is_empty());
                let key = reason.unwrap_or("(none)");
                *states.archive_reason.entry(key.to_string()).or_default() += 1;
                if reason.is_some_and(|reason| HUB_OWN_ARCHIVE_REASONS.contains(&reason)) {
                    states.archived_by_hub += 1;
                } else {
                    states.archived_by_owner += 1;
                }
            }
            if session
                .machine_id
                .as_deref()
                .is_some_and(|id| !id.trim().is_empty())
            {
                states.with_machine += 1;
            }
        }
        if self.has_sessions_table {
            if self.session_columns.contains("read_revision") {
                states.with_read_watermark =
                    self.count_where("sessions", "COALESCE(read_revision, 0) > 0")?;
            }
            if self.session_columns.contains("pinned") {
                states.pinned = self.count_where("sessions", "pinned = 1")?;
            }
            if self.session_columns.contains("global_pinned") {
                states.global_pinned = self.count_where("sessions", "global_pinned = 1")?;
            }
        }

        let mut messages = LegacyMessageStates {
            total: self.total_messages()?,
            groups: Vec::new(),
        };
        if self.has_messages_table {
            let delivery = if self.message_columns.contains("delivery_state") {
                "delivery_state"
            } else {
                "NULL"
            };
            let invoked_null = if self.message_columns.contains("invoked_at") {
                "CASE WHEN invoked_at IS NULL THEN 1 ELSE 0 END"
            } else {
                "0"
            };
            let sql = format!(
                "SELECT {delivery}, {invoked_null}, COUNT(*) FROM messages \
                 GROUP BY 1, 2 ORDER BY 3 DESC, 1, 2"
            );
            let mut stmt = self.conn.prepare(&sql)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let delivery_state: Option<String> = row.get(0)?;
                let invoked_at_null: i64 = row.get(1)?;
                let count: i64 = row.get(2)?;
                messages.groups.push(LegacyMessageStateGroup {
                    delivery_state,
                    invoked_at_null: invoked_at_null != 0,
                    count: count.max(0) as u64,
                });
            }
        }

        Ok(LegacyStateCounts {
            sessions: states,
            messages,
            machines: machines_total,
        })
    }

    fn count_where(&self, table: &str, predicate: &str) -> Result<u64, ImportError> {
        let sql = format!("SELECT COUNT(*) FROM \"{table}\" WHERE {predicate}");
        let n: i64 = self.conn.query_row(&sql, [], |row| row.get(0))?;
        Ok(n.max(0) as u64)
    }
}

fn table_exists(conn: &Connection, table: &str) -> Result<bool, ImportError> {
    let found: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?1",
        [table],
        |row| row.get(0),
    )?;
    Ok(found > 0)
}

fn table_columns(conn: &Connection, table: &str) -> Result<HashSet<String>, ImportError> {
    let sql = format!("PRAGMA table_info(\"{table}\")");
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query([])?;
    let mut columns = HashSet::new();
    while let Some(row) = rows.next()? {
        // PRAGMA table_info columns: cid, name, type, notnull, dflt_value, pk
        let name: String = row.get(1)?;
        columns.insert(name);
    }
    Ok(columns)
}

fn non_empty(value: &str) -> Option<String> {
    if value.trim().is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

fn get_text(row: &Row<'_>, cols: &HashSet<String>, name: &str) -> Option<String> {
    if !cols.contains(name) {
        return None;
    }
    match row.get_ref(name).ok()? {
        ValueRef::Null => None,
        ValueRef::Integer(n) => Some(n.to_string()),
        ValueRef::Real(f) => Some(f.to_string()),
        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => {
            Some(String::from_utf8_lossy(bytes).into_owned())
        }
    }
}

fn get_optional_text(row: &Row<'_>, cols: &HashSet<String>, name: &str) -> Option<String> {
    get_text(row, cols, name).and_then(|s| non_empty(&s))
}

fn get_i64(row: &Row<'_>, cols: &HashSet<String>, name: &str) -> Option<i64> {
    if !cols.contains(name) {
        return None;
    }
    let value = row.get_ref(name).ok()?;
    match value {
        ValueRef::Null => None,
        ValueRef::Integer(n) => Some(n),
        ValueRef::Real(f) => Some(f as i64),
        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => {
            String::from_utf8_lossy(bytes).trim().parse::<i64>().ok()
        }
    }
}

/// A tiny helper to build a fresh temp file path for tests (avoids an extra
/// dev-dependency on `tempfile`).
#[doc(hidden)]
pub fn unique_temp_path(tag: &str) -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!(
        "berry-importer-{tag}-{}-{:x}-{:x}.sqlite",
        std::process::id(),
        nanos,
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create_full_schema(conn: &Connection) {
        conn.execute_batch(
            r#"
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                tag TEXT,
                namespace TEXT NOT NULL DEFAULT 'default',
                machine_id TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                metadata TEXT,
                model TEXT,
                seq INTEGER DEFAULT 0
            );
            CREATE TABLE messages (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                seq INTEGER NOT NULL,
                local_id TEXT,
                invoked_at INTEGER,
                scheduled_at INTEGER,
                delivery_state TEXT NOT NULL DEFAULT 'queued'
            );
            CREATE TABLE message_epochs (
                session_id TEXT PRIMARY KEY,
                epoch INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE machines (
                id TEXT PRIMARY KEY,
                namespace TEXT NOT NULL DEFAULT 'default',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                metadata TEXT,
                metadata_version INTEGER DEFAULT 1,
                runner_state TEXT,
                runner_state_version INTEGER DEFAULT 1,
                active INTEGER DEFAULT 0,
                active_at INTEGER,
                seq INTEGER DEFAULT 0
            );
            "#,
        )
        .unwrap();
    }

    fn insert_machine(
        conn: &Connection,
        id: &str,
        namespace: &str,
        metadata: Option<&str>,
        created_at: i64,
    ) {
        conn.execute(
            "INSERT INTO machines (id, namespace, created_at, updated_at, metadata) VALUES (?1, ?2, ?3, ?3, ?4)",
            rusqlite::params![id, namespace, created_at, metadata],
        )
        .unwrap();
    }

    fn insert_session(conn: &Connection, id: &str, tag: &str, metadata: &str, ts: i64) {
        conn.execute(
            "INSERT INTO sessions (id, tag, namespace, machine_id, created_at, updated_at, metadata, model, seq)
             VALUES (?1, ?2, 'default', 'machine-1', ?3, ?3, ?4, 'glm-5.4', 3)",
            rusqlite::params![id, tag, ts, metadata],
        )
        .unwrap();
    }

    #[test]
    fn reads_full_schema_sessions_and_messages() {
        let path = unique_temp_path("full");
        {
            let conn = Connection::open(&path).unwrap();
            create_full_schema(&conn);
            insert_session(
                &conn,
                "sess-a",
                "tag-a",
                r#"{"name":"My Session","flavor":"claude","path":"/work/a","machineId":"machine-meta"}"#,
                1_700_000_000_000,
            );
            conn.execute(
                "INSERT INTO sessions (id, tag, namespace, machine_id, created_at, updated_at, metadata, model, seq)
                 VALUES ('sess-b', NULL, 'team', NULL, 1700000000100, 1700000000101, NULL, NULL, 0)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO messages (id, session_id, content, created_at, seq, local_id, invoked_at, scheduled_at, delivery_state)
                 VALUES (?1, 'sess-a', ?2, 1700, 1, 'local-1', 1701, NULL, 'invoked')",
                rusqlite::params![
                    "m1",
                    r#"{"role":"user","content":{"type":"text","text":"hello"}}"#
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO messages (id, session_id, content, created_at, seq, local_id, invoked_at, delivery_state)
                 VALUES ('m2', 'sess-a', ?1, 1702, 2, NULL, NULL, 'queued')",
                rusqlite::params![r#"{"foo":1}"#],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO message_epochs (session_id, epoch) VALUES ('sess-a', 2), ('sess-b', 0)",
                [],
            )
            .unwrap();
            insert_machine(
                &conn,
                "machine-1",
                "default",
                Some(
                    r#"{"host":"MIUIMacBook-Pro","displayName":"家里","happyCliVersion":"0.2.87"}"#,
                ),
                1_600_000_000_000,
            );
            // Named by nobody: falls back to the host the old runner reported.
            insert_machine(
                &conn,
                "machine-2",
                "team",
                Some(r#"{"host":"office-laptop","happyCliVersion":"0.2.80"}"#),
                1_600_000_100_000,
            );
            // A row from before the CLI reported any metadata.
            insert_machine(&conn, "machine-3", "default", None, 0);
        }

        let reader = LegacyReader::open(&path).unwrap();
        assert!(reader.warnings().is_empty());
        assert_eq!(reader.total_sessions().unwrap(), 2);
        assert_eq!(reader.total_messages().unwrap(), 2);

        let sessions = reader.read_sessions().unwrap();
        assert_eq!(sessions.len(), 2);
        let a = &sessions[0];
        assert_eq!(a.id, "sess-a");
        assert_eq!(a.tag.as_deref(), Some("tag-a"));
        assert_eq!(a.namespace.as_deref(), Some("default"));
        assert_eq!(a.machine_id.as_deref(), Some("machine-1"));
        assert_eq!(a.created_at, 1_700_000_000_000);
        assert_eq!(a.updated_at, 1_700_000_000_000);
        assert_eq!(a.title.as_deref(), Some("My Session"));
        assert_eq!(a.agent.as_deref(), Some("claude"));
        assert_eq!(a.cwd.as_deref(), Some("/work/a"));
        assert_eq!(a.model.as_deref(), Some("glm-5.4"));
        assert_eq!(a.seq, 3);
        let b = &sessions[1];
        assert_eq!(b.id, "sess-b");
        assert_eq!(b.namespace.as_deref(), Some("team"));
        assert_eq!(b.created_at, 1_700_000_000_100);
        assert!(b.metadata.is_none());

        let msgs = reader.messages_for_session("sess-a").unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].id, "m1");
        assert_eq!(msgs[0].seq, 1);
        assert_eq!(msgs[0].local_id.as_deref(), Some("local-1"));
        assert_eq!(msgs[0].invoked_at, Some(1701));
        assert_eq!(msgs[0].delivery_state.as_deref(), Some("invoked"));
        assert_eq!(msgs[0].content["role"], "user");
        assert!(!msgs[0].content_undecodable);
        assert_eq!(msgs[1].id, "m2");
        assert_eq!(msgs[1].content["foo"], 1);
        assert!(msgs[1].local_id.is_none());

        let epochs = reader.message_epochs().unwrap();
        assert_eq!(epochs.get("sess-a"), Some(&2));
        assert_eq!(epochs.get("sess-b"), Some(&0));

        // Machines, ordered by id, with the name a person gave or the host.
        let machines = reader.read_machines().unwrap();
        assert_eq!(machines.len(), 3);
        assert_eq!(machines[0].id, "machine-1");
        assert_eq!(machines[0].namespace.as_deref(), Some("default"));
        assert_eq!(machines[0].name.as_deref(), Some("家里"));
        assert_eq!(machines[0].runner_version.as_deref(), Some("0.2.87"));
        assert_eq!(machines[0].created_at, 1_600_000_000_000);
        assert_eq!(machines[1].id, "machine-2");
        assert_eq!(machines[1].namespace.as_deref(), Some("team"));
        assert_eq!(machines[1].name.as_deref(), Some("office-laptop"));
        assert_eq!(machines[1].runner_version.as_deref(), Some("0.2.80"));
        assert_eq!(machines[2].id, "machine-3");
        assert!(machines[2].name.is_none());
        assert!(machines[2].runner_version.is_none());
        assert_eq!(machines[2].created_at, 0);

        drop(reader);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn reads_legacy_missing_columns_with_defaults() {
        let path = unique_temp_path("minimal");
        {
            let conn = Connection::open(&path).unwrap();
            // Pre-column-era schema: no namespace/machine_id/metadata/model;
            // messages lack local_id/invoked_at/delivery_state/scheduled_at.
            conn.execute_batch(
                r#"
                CREATE TABLE sessions (
                    id TEXT PRIMARY KEY,
                    tag TEXT,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE TABLE messages (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL,
                    content TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    seq INTEGER NOT NULL
                );
                "#,
            )
            .unwrap();
            conn.execute(
                "INSERT INTO sessions (id, tag, created_at, updated_at) VALUES ('old-1', 'legacy', 100, 200)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO messages (id, session_id, content, created_at, seq) VALUES ('om1', 'old-1', 'not json at all', 150, 1)",
                [],
            )
            .unwrap();
        }

        let reader = LegacyReader::open(&path).unwrap();
        assert_eq!(
            reader.warnings().len(),
            3,
            "warnings: {:?}",
            reader.warnings()
        );
        assert!(reader.warnings()[0].contains("sessions table is missing"));
        assert!(reader.warnings()[1].contains("messages table is missing"));
        assert!(reader.warnings()[2].contains("machines table is missing"));
        assert!(reader.read_machines().unwrap().is_empty());

        let sessions = reader.read_sessions().unwrap();
        assert_eq!(sessions.len(), 1);
        let s = &sessions[0];
        assert_eq!(s.id, "old-1");
        assert_eq!(s.tag.as_deref(), Some("legacy"));
        assert!(s.namespace.is_none());
        assert!(s.machine_id.is_none());
        assert!(s.metadata.is_none());
        assert!(s.title.is_none());
        assert_eq!(s.created_at, 100);
        assert_eq!(s.updated_at, 200);

        let msgs = reader.messages_for_session("old-1").unwrap();
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].seq, 1);
        assert_eq!(msgs[0].content, Value::String("not json at all".into()));
        assert!(msgs[0].local_id.is_none());
        assert!(msgs[0].invoked_at.is_none());
        assert_eq!(msgs[0].delivery_state, None);

        drop(reader);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn decodes_zstd_compressed_content_blob() {
        let path = unique_temp_path("zstd");
        let long_text = "line-".repeat(120); // > 256 chars so legacy would compress
        let payload = serde_json::json!({
            "role": "agent",
            "content": {
                "type": "codex",
                "data": { "type": "message", "message": long_text.clone() }
            }
        });
        let json = serde_json::to_vec(&payload).unwrap();
        let compressed = zstd::stream::encode_all(Cursor::new(&json), 3).unwrap();
        {
            let conn = Connection::open(&path).unwrap();
            create_full_schema(&conn);
            insert_session(&conn, "sess-z", "z", "{}", 10);
            conn.execute(
                "INSERT INTO messages (id, session_id, content, created_at, seq, local_id, invoked_at, delivery_state)
                 VALUES ('mz1', 'sess-z', ?1, 11, 1, NULL, NULL, 'queued')",
                rusqlite::params![compressed],
            )
            .unwrap();
        }

        let reader = LegacyReader::open(&path).unwrap();
        let msgs = reader.messages_for_session("sess-z").unwrap();
        assert_eq!(msgs.len(), 1);
        assert!(!msgs[0].content_undecodable);
        assert_eq!(
            msgs[0].content["content"]["data"]["message"],
            Value::String(long_text)
        );

        drop(reader);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn rejects_missing_file_and_missing_sessions_table() {
        let missing = unique_temp_path("missing");
        let err = LegacyReader::open(&missing).unwrap_err();
        assert!(matches!(err, ImportError::SqliteNotFound(_)));

        let path = unique_temp_path("notable");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE unrelated (x INTEGER)")
                .unwrap();
        }
        let err = LegacyReader::open(&path).unwrap_err();
        assert!(matches!(err, ImportError::InvalidSchema(_)));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn counts_legacy_states_the_way_the_reconciliation_groups_them() {
        let path = unique_temp_path("states");
        {
            let conn = Connection::open(&path).unwrap();
            create_full_schema(&conn);
            // Columns the state grouping names (later legacy schema revisions).
            conn.execute_batch(
                "ALTER TABLE sessions ADD COLUMN read_revision INTEGER;
                 ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE sessions ADD COLUMN global_pinned INTEGER NOT NULL DEFAULT 0;",
            )
            .unwrap();
            // Archived by the old hub itself: its bookkeeping, not carried here.
            conn.execute(
                "INSERT INTO sessions (id, tag, namespace, machine_id, created_at, updated_at, metadata)
                 VALUES ('s-hub', NULL, 'default', 'machine-1', 1, 1, ?1)",
                rusqlite::params![r#"{"lifecycleState":"archived","archiveReason":"Hub restart"}"#],
            )
            .unwrap();
            // Archived by a person: archived here too; read watermark and a global pin.
            conn.execute(
                "INSERT INTO sessions (id, tag, namespace, machine_id, created_at, updated_at, metadata, read_revision, pinned, global_pinned)
                 VALUES ('s-user', NULL, 'default', NULL, 1, 1, ?1, 5, 1, 1)",
                rusqlite::params![r#"{"lifecycleState":"archived","archiveReason":"User terminated","machineId":"machine-2"}"#],
            )
            .unwrap();
            // Archived without a reason: owner-archived under "(none)".
            conn.execute(
                "INSERT INTO sessions (id, tag, namespace, machine_id, created_at, updated_at, metadata)
                 VALUES ('s-none', NULL, 'default', NULL, 1, 1, ?1)",
                rusqlite::params![r#"{"lifecycleState":"archived"}"#],
            )
            .unwrap();
            conn.execute_batch(
                "INSERT INTO messages (id, session_id, content, created_at, seq, invoked_at, delivery_state) VALUES
                   ('m1', 's-hub', '{}', 1, 1, 10, 'invoked'),
                   ('m2', 's-hub', '{}', 1, 2, NULL, 'queued'),
                   ('m3', 's-hub', '{}', 1, 3, NULL, 'lost'),
                   ('m4', 's-user', '{}', 1, 1, NULL, 'queued');",
            )
            .unwrap();
        }

        let reader = LegacyReader::open(&path).unwrap();
        let sessions = reader.read_sessions().unwrap();
        let states = reader.state_counts(&sessions, 2).unwrap();
        assert_eq!(states.sessions.total, 3);
        assert_eq!(states.sessions.archived, 3);
        assert_eq!(states.sessions.archived_by_hub, 1);
        assert_eq!(states.sessions.archived_by_owner, 2);
        assert_eq!(states.sessions.archive_reason.get("Hub restart"), Some(&1));
        assert_eq!(
            states.sessions.archive_reason.get("User terminated"),
            Some(&1)
        );
        assert_eq!(states.sessions.archive_reason.get("(none)"), Some(&1));
        assert_eq!(states.sessions.with_read_watermark, 1);
        assert_eq!(states.sessions.with_machine, 2);
        assert_eq!(states.sessions.pinned, 1);
        assert_eq!(states.sessions.global_pinned, 1);
        assert_eq!(states.messages.total, 4);
        let groups: Vec<(Option<&str>, bool, u64)> = states
            .messages
            .groups
            .iter()
            .map(|group| {
                (
                    group.delivery_state.as_deref(),
                    group.invoked_at_null,
                    group.count,
                )
            })
            .collect();
        assert!(groups.contains(&(Some("invoked"), false, 1)));
        assert!(groups.contains(&(Some("queued"), true, 2)));
        assert!(groups.contains(&(Some("lost"), true, 1)));
        assert_eq!(groups.len(), 3);
        assert_eq!(states.machines, 2);

        drop(reader);
        let _ = std::fs::remove_file(&path);
    }
}
