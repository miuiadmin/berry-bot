//! Per-caller session read state (B-09).
//!
//! `session_read_state` stores the last event seq a caller has read for a
//! session. The caller key (`reader`) is `user:<userId>` for user tokens and
//! `admin` for the static admin token, so callers never see each other's
//! watermark. `manual_unread` keeps a row unread without new content; `version`
//! is an opaque counter: one step per state change, anchored above the
//! epoch-encoded value the old bridge synthesized (`epoch * 1_000_000_000 + 1`
//! before a row exists). It never incorporates the watermark itself — a read
//! of a far revision must not make the version jump (a client's compare-and-set
//! cannot assume the next write is `+1` unless it is one).

use std::collections::HashMap;

use sqlx::Row;

use crate::models::SessionReadStateRow;
use crate::store::now_ms;
use crate::{Result, Store};

/// The version a caller's read state has before any row exists: above the
/// value the old shell synthesized (`epoch * 1e9 + readSeq`).
fn initial_read_version(epoch: i64) -> i64 {
    epoch.saturating_mul(1_000_000_000).saturating_add(1)
}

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
        let base_version = initial_read_version(epoch).saturating_add(1);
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

    /// Acknowledge a read as `PUT /sessions/{id}/read-state {type:"read"}`
    /// means it: never a conflict. The watermark advances to the maximum, and a
    /// manual-unread flag is cleared only when `expected_version` is the
    /// version the caller observed — a read that never saw a newer manual
    /// choice cannot erase it. `version` is an opaque counter, one step per
    /// change, so a hub answer always tells the client the exact next version.
    #[allow(clippy::too_many_arguments)]
    pub async fn ack_read_state(
        &self,
        session_id: &str,
        namespace: &str,
        reader: &str,
        user_id: Option<&str>,
        last_read_seq: i64,
        expected_version: Option<i64>,
        epoch: i64,
    ) -> Result<SessionReadStateRow> {
        let now = now_ms();
        let initial_version = initial_read_version(epoch);
        let mut tx = self.pool.begin().await?;
        let current = sqlx::query(
            "SELECT session_id, namespace, reader, user_id, last_read_seq, last_read_at, \
             manual_unread, version FROM session_read_state \
             WHERE session_id = ? AND reader = ? FOR UPDATE",
        )
        .bind(session_id)
        .bind(reader)
        .fetch_optional(&mut *tx)
        .await?;
        let row = match current.as_ref() {
            Some(raw) => Self::read_state_row(raw)?,
            None => SessionReadStateRow {
                session_id: session_id.to_string(),
                namespace: namespace.to_string(),
                reader: reader.to_string(),
                user_id: user_id.map(str::to_string),
                last_read_seq: 0,
                last_read_at: 0,
                manual_unread: false,
                version: initial_version,
            },
        };
        let exists = current.is_some();
        let (next, state_changed) = berry_protocol::read_state::ack_read_state(
            berry_protocol::ReadState {
                read_revision: row.last_read_seq,
                manual_unread: row.manual_unread,
                version: row.version,
            },
            last_read_seq,
            expected_version,
        );
        // A first row is written at the epoch anchor + 1 even when the pure
        // transition found nothing to change (nothing existed to change).
        let changed = !exists || state_changed;
        let next_version = if exists {
            next.version
        } else {
            row.version.saturating_add(1)
        };
        let row = SessionReadStateRow {
            namespace: namespace.to_string(),
            user_id: user_id.map(str::to_string),
            last_read_seq: next.read_revision,
            last_read_at: if changed { now } else { row.last_read_at },
            manual_unread: next.manual_unread,
            version: next_version,
            ..row
        };
        if current.is_none() {
            sqlx::query(
                "INSERT INTO session_read_state \
                 (session_id, namespace, reader, user_id, last_read_seq, last_read_at, manual_unread, version) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(session_id)
            .bind(&row.namespace)
            .bind(reader)
            .bind(row.user_id.as_deref())
            .bind(row.last_read_seq)
            .bind(row.last_read_at)
            .bind(if row.manual_unread { 1_i8 } else { 0_i8 })
            .bind(row.version)
            .execute(&mut *tx)
            .await?;
        } else if changed {
            sqlx::query(
                "UPDATE session_read_state SET namespace = ?, user_id = ?, last_read_seq = ?, \
                 last_read_at = ?, manual_unread = ?, version = ? \
                 WHERE session_id = ? AND reader = ?",
            )
            .bind(&row.namespace)
            .bind(row.user_id.as_deref())
            .bind(row.last_read_seq)
            .bind(row.last_read_at)
            .bind(if row.manual_unread { 1_i8 } else { 0_i8 })
            .bind(row.version)
            .bind(session_id)
            .bind(reader)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(row)
    }

    /// Set or clear the caller's manual-unread choice without moving the read
    /// watermark; bumps the opaque version by one when the flag actually
    /// changes (and anchors it above the epoch floor otherwise).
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
        let base_version = initial_read_version(epoch).saturating_add(1);
        sqlx::query(
            "INSERT INTO session_read_state \
             (session_id, namespace, reader, user_id, last_read_seq, last_read_at, manual_unread, version) \
             VALUES (?, ?, ?, ?, 0, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE namespace = VALUES(namespace), \
               user_id = VALUES(user_id), \
               version = GREATEST(IF(manual_unread = VALUES(manual_unread), version, version + 1), VALUES(version)), \
               manual_unread = VALUES(manual_unread)",
        )
        .bind(session_id)
        .bind(namespace)
        .bind(reader)
        .bind(user_id)
        .bind(now)
        .bind(if manual_unread { 1_i8 } else { 0_i8 })
        .bind(base_version)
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
        .fetch_all(&self.read_pool)
        .await?;
        let mut out = HashMap::with_capacity(rows.len());
        for row in rows {
            let parsed = Self::read_state_row(&row)?;
            out.insert(parsed.session_id.clone(), parsed);
        }
        Ok(out)
    }

    /// Batched unread content counts for `GET /api/v1/sessions` on `read_pool`,
    /// eliminating the `O(N)` per-session unread query loop that previously
    /// hammered the write pool. Each input tuple is `(session_id, epoch, after_seq)`.
    pub async fn count_content_events_after_batch(
        &self,
        queries: &[(String, i64, i64)],
    ) -> Result<HashMap<String, i64>> {
        let mut out = HashMap::with_capacity(queries.len());
        if queries.is_empty() {
            return Ok(out);
        }
        let _sql_timer = crate::sql_metrics::QueryTimer::start("events.unread_batch");
        for chunk in queries.chunks(64) {
            let predicates =
                vec!["(session_id = ? AND epoch = ? AND seq > ?)"; chunk.len()].join(" OR ");
            let sql = format!(
                "SELECT session_id, CAST(COUNT(*) AS SIGNED) AS cnt FROM session_events \
                 WHERE event_type IN ({}) AND ({predicates}) \
                 GROUP BY session_id",
                crate::events::content_event_types_sql()
            );
            let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
            for (sid, epoch, after_seq) in chunk {
                query = query.bind(sid).bind(*epoch).bind(*after_seq);
            }
            for row in query.fetch_all(&self.read_pool).await? {
                let sid: String = row.try_get("session_id")?;
                let cnt: i64 = row.try_get("cnt")?;
                out.insert(sid, cnt);
            }
        }
        Ok(out)
    }
}
