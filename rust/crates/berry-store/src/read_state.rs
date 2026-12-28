//! Per-caller session read state (B-09).
//!
//! `session_read_state` stores the last event seq a caller has read for a
//! session. The caller key (`reader`) is `user:<userId>` for user tokens and
//! `admin` for the static admin token, so callers never see each other's
//! watermark. `manual_unread` keeps a row unread without new content; `version`
//! is monotonic per row and starts above the epoch-encoded value the old bridge
//! synthesized (`epoch * 1_000_000_000 + last_read_seq + 1`).

use std::collections::HashMap;

use sqlx::Row;

use crate::models::SessionReadStateRow;
use crate::store::now_ms;
use crate::{Result, Store};

impl Store {
    fn read_state_row(row: &sqlx::mysql::MySqlRow) -> Result<SessionReadStateRow> {
        Ok(SessionReadStateRow {
            session_id: row.try_get("session_id")?,
            namespace: row.try_get("namespace")?,
            reader: row.try_get("reader")?,
            user_id: row.try_get("user_id")?,
            last_read_seq: row.try_get("last_read_seq")?,
            last_read_at: row.try_get("last_read_at")?,
            manual_unread: row.try_get::<i8, _>("manual_unread").unwrap_or(0) != 0,
            version: row.try_get("version").unwrap_or(0),
        })
    }

    /// Fetch one caller's read state for a session (or `None` when the caller
    /// has never marked it read).
    pub async fn get_read_state(
        &self,
        session_id: &str,
        reader: &str,
    ) -> Result<Option<SessionReadStateRow>> {
        let row = sqlx::query(
            "SELECT session_id, namespace, reader, user_id, last_read_seq, last_read_at, \
             manual_unread, version FROM session_read_state WHERE session_id = ? AND reader = ?",
        )
        .bind(session_id)
        .bind(reader)
        .fetch_optional(&self.pool)
        .await?;
        row.as_ref().map(Self::read_state_row).transpose()
    }

    /// Upsert the caller's read watermark for a session. Callers validate
    /// `0 <= last_read_seq <= session.last_seq` before calling. Marking read
    /// clears `manual_unread`; `epoch` anchors the version above old client
    /// caches. `set_read_state` keeps the old signature for callers/tests that
    /// do not carry an epoch.
    pub async fn set_read_state(
        &self,
        session_id: &str,
        namespace: &str,
        reader: &str,
        user_id: Option<&str>,
        last_read_seq: i64,
    ) -> Result<SessionReadStateRow> {
        self.set_read_state_with_epoch(session_id, namespace, reader, user_id, last_read_seq, 0)
            .await
    }

    pub async fn set_read_state_with_epoch(
        &self,
        session_id: &str,
        namespace: &str,
        reader: &str,
        user_id: Option<&str>,
        last_read_seq: i64,
        epoch: i64,
    ) -> Result<SessionReadStateRow> {
        let now = now_ms();
        let base_version = epoch
            .saturating_mul(1_000_000_000)
            .saturating_add(last_read_seq)
            .saturating_add(1);
        sqlx::query(
            "INSERT INTO session_read_state \
             (session_id, namespace, reader, user_id, last_read_seq, last_read_at, manual_unread, version) \
             VALUES (?, ?, ?, ?, ?, ?, 0, ?) \
             ON DUPLICATE KEY UPDATE namespace = VALUES(namespace), \
               user_id = VALUES(user_id), \
               last_read_seq = GREATEST(last_read_seq, VALUES(last_read_seq)), \
               last_read_at = VALUES(last_read_at), \
               manual_unread = 0, \
               version = GREATEST(version + 1, VALUES(version))",
        )
        .bind(session_id)
        .bind(namespace)
        .bind(reader)
        .bind(user_id)
        .bind(last_read_seq)
        .bind(now)
        .bind(base_version)
        .execute(&self.pool)
        .await?;
        self.get_read_state(session_id, reader)
            .await?
            .ok_or_else(|| crate::StoreError::InvalidEvent("read state missing after write".into()))
    }

    /// Set or clear the caller's manual-unread choice without moving the read
    /// watermark; bumps the version monotonically for conflict detection.
    pub async fn set_manual_unread(
        &self,
        session_id: &str,
        namespace: &str,
        reader: &str,
        user_id: Option<&str>,
        manual_unread: bool,
        epoch: i64,
    ) -> Result<SessionReadStateRow> {
        let now = now_ms();
        let initial_version = epoch.saturating_mul(1_000_000_000).saturating_add(1);
        sqlx::query(
            "INSERT INTO session_read_state \
             (session_id, namespace, reader, user_id, last_read_seq, last_read_at, manual_unread, version) \
             VALUES (?, ?, ?, ?, 0, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE namespace = VALUES(namespace), \
               user_id = VALUES(user_id), \
               manual_unread = VALUES(manual_unread), \
               version = GREATEST(version + 1, ? * 1000000000 + last_read_seq + 1)",
        )
        .bind(session_id)
        .bind(namespace)
        .bind(reader)
        .bind(user_id)
        .bind(now)
        .bind(if manual_unread { 1_i8 } else { 0_i8 })
        .bind(initial_version)
        .bind(epoch)
        .execute(&self.pool)
        .await?;
        self.get_read_state(session_id, reader)
            .await?
            .ok_or_else(|| crate::StoreError::InvalidEvent("read state missing after write".into()))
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

    /// Full read-state rows for one caller, keyed by session id (list DTOs
    /// need manual unread and version too).
    pub async fn read_state_rows_for_reader(
        &self,
        reader: &str,
    ) -> Result<HashMap<String, SessionReadStateRow>> {
        let rows = sqlx::query(
            "SELECT session_id, namespace, reader, user_id, last_read_seq, last_read_at, \
             manual_unread, version FROM session_read_state WHERE reader = ?",
        )
        .bind(reader)
        .fetch_all(&self.pool)
        .await?;
        let mut out = HashMap::with_capacity(rows.len());
        for row in rows {
            let parsed = Self::read_state_row(&row)?;
            out.insert(parsed.session_id.clone(), parsed);
        }
        Ok(out)
    }
}
