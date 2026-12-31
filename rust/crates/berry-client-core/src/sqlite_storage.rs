//! SQLite-backed [`ClientStorage`] (native targets only).
//!
//! Uses bundled SQLite via `rusqlite` so Android/iOS builds need no system
//! SQLite. Schema (all tables created lazily on [`SqliteStorage::open`]):
//!
//! ```sql
//! CREATE TABLE IF NOT EXISTS kv_state (
//!     id INTEGER PRIMARY KEY CHECK (id = 1),
//!     state_json TEXT NOT NULL,
//!     updated_at INTEGER NOT NULL
//! );
//! CREATE TABLE IF NOT EXISTS sessions (
//!     session_id TEXT PRIMARY KEY,
//!     state_json TEXT NOT NULL,
//!     updated_at INTEGER NOT NULL
//! );
//! CREATE TABLE IF NOT EXISTS meta (
//!     key TEXT PRIMARY KEY,
//!     value TEXT NOT NULL
//! );
//! CREATE TABLE IF NOT EXISTS outbox (
//!     client_message_id TEXT PRIMARY KEY,
//!     session_id TEXT NOT NULL,
//!     text TEXT NOT NULL,
//!     created_at INTEGER NOT NULL,
//!     attempts INTEGER NOT NULL DEFAULT 0,
//!     last_error TEXT,
//!     command_id TEXT
//! );
//! ```
//!
//! `kv_state` holds the whole `ClientState` snapshot (`id = 1`), `sessions`
//! holds one row per `SessionState` (so a single session update rewrites only
//! that row), `meta` is a generic key/value table for binding-level
//! bookkeeping (schema version, outbox cursors, ...), and `outbox` persists
//! failed prompts awaiting retry (one row per `OutboxEntry`, ordered by
//! `created_at`). `meta` is exposed through [`SqliteStorage::meta_get`] /
//! [`SqliteStorage::meta_set`] / [`SqliteStorage::meta_delete`].
//!
//! The `outbox` table carries the four core columns (`client_message_id`,
//! `session_id`, `text`, `created_at`) plus nullable/default bookkeeping
//! columns (`attempts`, `last_error`, `command_id`) so a full
//! [`crate::OutboxEntry`] survives a restart. Saves replace the whole table
//! inside one transaction (`save_outbox` is a best-effort snapshot write;
//! errors are logged, never propagated).

#![cfg(not(target_arch = "wasm32"))]

use std::path::Path;
use std::sync::Mutex;

use rusqlite::{Connection, OptionalExtension, params};

use crate::client::OutboxEntry;
use crate::error::ClientError;
use crate::state::{ClientState, SessionState, now_ms};
use crate::storage::ClientStorage;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS kv_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    state_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    state_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
    client_message_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    command_id TEXT,
    attachments_json TEXT
);
"#;

/// SQLite implementation of [`ClientStorage`].
pub struct SqliteStorage {
    conn: Mutex<Connection>,
}

impl SqliteStorage {
    /// Open (creating if needed) the SQLite database at `path` and ensure the
    /// schema exists. Use `":memory:"` for an ephemeral database.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, ClientError> {
        let conn = Connection::open(path).map_err(storage_err)?;
        Self::from_connection(conn)
    }

    /// Open an in-memory SQLite database (useful for tests).
    pub fn open_in_memory() -> Result<Self, ClientError> {
        let conn = Connection::open_in_memory().map_err(storage_err)?;
        Self::from_connection(conn)
    }

    fn from_connection(conn: Connection) -> Result<Self, ClientError> {
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(storage_err)?;
        let _ = conn.pragma_update(None, "journal_mode", "WAL");
        let _ = conn.pragma_update(None, "synchronous", "NORMAL");
        conn.execute_batch(SCHEMA).map_err(storage_err)?;
        migrate_outbox_attachments(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    /// Read a `meta` key.
    pub fn meta_get(&self, key: &str) -> Result<Option<String>, ClientError> {
        let conn = self.lock();
        conn.query_row(
            "SELECT value FROM meta WHERE key = ?1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(storage_err)
    }

    /// Write a `meta` key.
    pub fn meta_set(&self, key: &str, value: &str) -> Result<(), ClientError> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    /// Delete a `meta` key.
    pub fn meta_delete(&self, key: &str) -> Result<(), ClientError> {
        let conn = self.lock();
        conn.execute("DELETE FROM meta WHERE key = ?1", params![key])
            .map_err(storage_err)?;
        Ok(())
    }
}

impl ClientStorage for SqliteStorage {
    fn load_state(&self) -> Result<Option<ClientState>, ClientError> {
        let conn = self.lock();
        let raw: Option<String> = conn
            .query_row("SELECT state_json FROM kv_state WHERE id = 1", [], |row| {
                row.get(0)
            })
            .optional()
            .map_err(storage_err)?;
        match raw {
            Some(json) => {
                let state = serde_json::from_str::<ClientState>(&json).map_err(storage_err)?;
                Ok(Some(state))
            }
            None => Ok(None),
        }
    }

    fn save_state(&self, state: &ClientState) -> Result<(), ClientError> {
        let json = serde_json::to_string(state).map_err(storage_err)?;
        let conn = self.lock();
        conn.execute(
            "INSERT INTO kv_state (id, state_json, updated_at) VALUES (1, ?1, ?2) \
             ON CONFLICT(id) DO UPDATE SET \
               state_json = excluded.state_json, updated_at = excluded.updated_at",
            params![json, now_ms()],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    fn load_session(&self, session_id: &str) -> Result<Option<SessionState>, ClientError> {
        let conn = self.lock();
        let raw: Option<String> = conn
            .query_row(
                "SELECT state_json FROM sessions WHERE session_id = ?1",
                params![session_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(storage_err)?;
        match raw {
            Some(json) => {
                let session = serde_json::from_str::<SessionState>(&json).map_err(storage_err)?;
                Ok(Some(session))
            }
            None => Ok(None),
        }
    }

    fn save_session(&self, session: &SessionState) -> Result<(), ClientError> {
        let json = serde_json::to_string(session).map_err(storage_err)?;
        let conn = self.lock();
        conn.execute(
            "INSERT INTO sessions (session_id, state_json, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(session_id) DO UPDATE SET \
               state_json = excluded.state_json, updated_at = excluded.updated_at",
            params![session.session_id, json, now_ms()],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    fn delete_session(&self, session_id: &str) -> Result<(), ClientError> {
        let conn = self.lock();
        conn.execute(
            "DELETE FROM sessions WHERE session_id = ?1",
            params![session_id],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    fn load_outbox(&self) -> Vec<OutboxEntry> {
        let result = (|| -> Result<Vec<OutboxEntry>, ClientError> {
            let conn = self.lock();
            let mut stmt = conn
                .prepare(
                    "SELECT client_message_id, session_id, text, created_at, \
                     attempts, last_error, command_id, attachments_json \
                     FROM outbox ORDER BY created_at ASC, client_message_id ASC",
                )
                .map_err(storage_err)?;
            let rows = stmt
                .query_map([], |row| {
                    let attachments_json: Option<String> = row.get(7)?;
                    let attachments = attachments_json
                        .as_deref()
                        .map(|raw| serde_json::from_str(raw).unwrap_or_default())
                        .unwrap_or_default();
                    Ok(OutboxEntry {
                        client_message_id: row.get(0)?,
                        session_id: row.get(1)?,
                        prompt: row.get(2)?,
                        created_at: row.get(3)?,
                        attempts: row.get(4)?,
                        last_error: row.get(5)?,
                        command_id: row.get(6)?,
                        attachments,
                    })
                })
                .map_err(storage_err)?;
            let mut entries = Vec::new();
            for row in rows {
                entries.push(row.map_err(storage_err)?);
            }
            Ok(entries)
        })();
        match result {
            Ok(entries) => entries,
            Err(err) => {
                tracing::warn!(error = %err, "failed to load outbox from sqlite");
                Vec::new()
            }
        }
    }

    fn save_outbox(&self, entries: &[OutboxEntry]) {
        let result = (|| -> Result<(), ClientError> {
            let mut conn = self.lock();
            let tx = conn.transaction().map_err(storage_err)?;
            tx.execute("DELETE FROM outbox", []).map_err(storage_err)?;
            {
                let mut stmt = tx
                    .prepare(
                        "INSERT OR REPLACE INTO outbox \
                         (client_message_id, session_id, text, created_at, \
                          attempts, last_error, command_id, attachments_json) \
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    )
                    .map_err(storage_err)?;
                for entry in entries {
                    let attachments_json = if entry.attachments.is_empty() {
                        None
                    } else {
                        Some(serde_json::to_string(&entry.attachments).map_err(storage_err)?)
                    };
                    stmt.execute(params![
                        entry.client_message_id,
                        entry.session_id,
                        entry.prompt,
                        entry.created_at,
                        entry.attempts,
                        entry.last_error,
                        entry.command_id,
                        attachments_json,
                    ])
                    .map_err(storage_err)?;
                }
            }
            tx.commit().map_err(storage_err)?;
            Ok(())
        })();
        if let Err(err) = result {
            tracing::warn!(error = %err, "failed to persist outbox to sqlite");
        }
    }

    fn clear(&self) -> Result<(), ClientError> {
        let conn = self.lock();
        conn.execute_batch(
            "DELETE FROM kv_state; DELETE FROM sessions; DELETE FROM meta; DELETE FROM outbox;",
        )
        .map_err(storage_err)?;
        Ok(())
    }
}

/// Existing databases created before `attachments_json` existed get the
/// column added in place (SQLite has no `ADD COLUMN IF NOT EXISTS`).
fn migrate_outbox_attachments(conn: &Connection) -> Result<(), ClientError> {
    let mut stmt = conn
        .prepare("PRAGMA table_info(outbox)")
        .map_err(storage_err)?;
    let columns: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(storage_err)?
        .filter_map(Result::ok)
        .collect();
    if !columns.iter().any(|name| name == "attachments_json") {
        conn.execute("ALTER TABLE outbox ADD COLUMN attachments_json TEXT", [])
            .map_err(storage_err)?;
    }
    Ok(())
}

fn storage_err(err: impl std::fmt::Display) -> ClientError {
    ClientError::Storage(err.to_string())
}
