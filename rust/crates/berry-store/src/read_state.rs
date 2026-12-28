//! Per-caller session read state (B-09).
//!
//! `session_read_state` stores the last event seq a caller has read for a
//! session. The caller key (`reader`) is `user:<userId>` for user tokens and
//! `admin` for the static admin token, so callers never see each other's
//! watermark. Unread count is derived: `max(0, sessions.last_seq - last_read_seq)`.

use std::collections::HashMap;

use sqlx::Row;

use crate::models::SessionReadStateRow;
use crate::store::now_ms;
use crate::{Result, Store};

impl Store {
    /// Fetch one caller's read state for a session (or `None` when the caller
    /// has never marked it read).
    pub async fn get_read_state(
        &self,
        session_id: &str,
        reader: &str,
    ) -> Result<Option<SessionReadStateRow>> {
        let row = sqlx::query(
            "SELECT session_id, namespace, reader, user_id, last_read_seq, last_read_at \
             FROM session_read_state WHERE session_id = ? AND reader = ?",
        )
        .bind(session_id)
        .bind(reader)
        .fetch_optional(&self.pool)
        .await?;
        match row {
            Some(row) => Ok(Some(SessionReadStateRow {
                session_id: row.try_get("session_id")?,
                namespace: row.try_get("namespace")?,
                reader: row.try_get("reader")?,
                user_id: row.try_get("user_id")?,
                last_read_seq: row.try_get("last_read_seq")?,
                last_read_at: row.try_get("last_read_at")?,
            })),
            None => Ok(None),
        }
    }

    /// Upsert the caller's read watermark for a session. Callers validate
    /// `0 <= last_read_seq <= session.last_seq` before calling.
    pub async fn set_read_state(
        &self,
        session_id: &str,
        namespace: &str,
        reader: &str,
        user_id: Option<&str>,
        last_read_seq: i64,
    ) -> Result<SessionReadStateRow> {
        let now = now_ms();
        sqlx::query(
            "INSERT INTO session_read_state \
             (session_id, namespace, reader, user_id, last_read_seq, last_read_at) \
             VALUES (?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE namespace = VALUES(namespace), \
               user_id = VALUES(user_id), \
               last_read_seq = GREATEST(last_read_seq, VALUES(last_read_seq)), \
               last_read_at = VALUES(last_read_at)",
        )
        .bind(session_id)
        .bind(namespace)
        .bind(reader)
        .bind(user_id)
        .bind(last_read_seq)
        .bind(now)
        .execute(&self.pool)
        .await?;
        // Re-read so a stale lower revision reports the watermark that was
        // actually kept (writes are monotonic; only rewind/clear move it down).
        let row = sqlx::query(
            "SELECT last_read_seq, last_read_at FROM session_read_state \
             WHERE session_id = ? AND reader = ?",
        )
        .bind(session_id)
        .bind(reader)
        .fetch_one(&self.pool)
        .await?;
        Ok(SessionReadStateRow {
            session_id: session_id.to_string(),
            namespace: namespace.to_string(),
            reader: reader.to_string(),
            user_id: user_id.map(str::to_string),
            last_read_seq: row.try_get("last_read_seq")?,
            last_read_at: row.try_get("last_read_at")?,
        })
    }

    /// All read watermarks for one caller, keyed by session id.
    pub async fn read_state_seqs_for_reader(&self, reader: &str) -> Result<HashMap<String, i64>> {
        let rows = sqlx::query(
            "SELECT session_id, last_read_seq FROM session_read_state WHERE reader = ?",
        )
        .bind(reader)
        .fetch_all(&self.pool)
        .await?;
        let mut out = HashMap::with_capacity(rows.len());
        for row in rows {
            out.insert(row.try_get("session_id")?, row.try_get("last_read_seq")?);
        }
        Ok(out)
    }
}
