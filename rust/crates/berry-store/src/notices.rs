//! Durable notification outbox / delivery ledger (W5-6 E3).
//!
//! All writes are additive and independent of event append transactions for
//! now: callers enqueue derived `NoticeRecord`s after the event is committed,
//! and the hub worker claims due rows, sends them and records the outcome.

use sqlx::mysql::MySql;
use sqlx::{Row, Transaction};

use crate::{Result, Store};

#[derive(Debug, Clone, Default)]
pub struct OutboxRow {
    pub id: i64,
    pub notice_id: String,
    pub dedupe_key: String,
    pub session_id: Option<String>,
    pub code: String,
    pub channel: String,
    pub target: String,
    pub payload_json: Option<String>,
    pub attempts: i32,
    pub created_at: i64,
    pub acked_at: Option<i64>,
}

impl Store {
    /// Insert/refresh one outbox intent inside an existing transaction.
    ///
    /// Same SQL as [`Store::upsert_notice_outbox`]; used by the event append
    /// transaction (W0-01) so a committed P0 notice event and its outbound
    /// intents commit or roll back together.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn upsert_notice_outbox_in_tx(
        tx: &mut Transaction<'_, MySql>,
        notice_id: &str,
        dedupe_key: &str,
        session_id: Option<&str>,
        code: &str,
        channel: &str,
        target: &str,
        payload_json: Option<&str>,
        now: i64,
    ) -> Result<bool> {
        let result = sqlx::query(
            "INSERT INTO notice_outbox \
             (notice_id, dedupe_key, session_id, code, channel, target, payload_json, state, attempts, created_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?) \
             ON DUPLICATE KEY UPDATE \
               payload_json = IF(state = 'pending' AND NOT (payload_json <=> VALUES(payload_json)), \
                                 VALUES(payload_json), payload_json)",
        )
        .bind(notice_id)
        .bind(dedupe_key)
        .bind(session_id)
        .bind(code)
        .bind(channel)
        .bind(target)
        .bind(payload_json)
        .bind(now)
        .execute(&mut **tx)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    /// Insert one outbox intent; returns `false` when the same
    /// `(noticeId, channel, target)` was already queued.
    #[allow(clippy::too_many_arguments)]
    pub async fn enqueue_notice_outbox(
        &self,
        notice_id: &str,
        dedupe_key: &str,
        session_id: Option<&str>,
        code: &str,
        channel: &str,
        target: &str,
        payload_json: Option<&str>,
        now: i64,
    ) -> Result<bool> {
        let result = sqlx::query(
            "INSERT IGNORE INTO notice_outbox \
             (notice_id, dedupe_key, session_id, code, channel, target, payload_json, state, attempts, created_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)",
        )
        .bind(notice_id)
        .bind(dedupe_key)
        .bind(session_id)
        .bind(code)
        .bind(channel)
        .bind(target)
        .bind(payload_json)
        .bind(now)
        .execute(self.pool())
        .await?;
        Ok(result.rows_affected() > 0)
    }

    /// Insert an outbox intent, or refresh the payload of an existing still
    /// pending row when a higher-rank lifecycle/merged notice arrives for the
    /// same `(noticeId, channel, target)`.
    #[allow(clippy::too_many_arguments)]
    pub async fn upsert_notice_outbox(
        &self,
        notice_id: &str,
        dedupe_key: &str,
        session_id: Option<&str>,
        code: &str,
        channel: &str,
        target: &str,
        payload_json: Option<&str>,
        now: i64,
    ) -> Result<bool> {
        let mut tx = self.pool.begin().await?;
        let inserted = Self::upsert_notice_outbox_in_tx(
            &mut tx,
            notice_id,
            dedupe_key,
            session_id,
            code,
            channel,
            target,
            payload_json,
            now,
        )
        .await?;
        tx.commit().await?;
        Ok(inserted)
    }

    /// Claim due outbox rows (state pending + next_attempt_at due). Due rows
    /// are locked and marked `held` before commit, so overlapping hub workers
    /// can never claim or send the same notice twice.
    ///
    /// Candidates are listed in a consistent read, then each row is locked by
    /// primary key with `FOR UPDATE SKIP LOCKED`. A single `ORDER BY id ...
    /// LIMIT FOR UPDATE` locking read locks every row examined before the
    /// filesort/limit (a second concurrent claim then saw zero rows instead
    /// of the remaining ones); point locks keep skip-locked concurrency exact.
    pub async fn claim_due_notice_outbox(&self, now: i64, limit: i64) -> Result<Vec<OutboxRow>> {
        let limit = limit.clamp(1, 100) as usize;
        let mut tx = self.pool().begin().await?;
        let mut claimed: Vec<OutboxRow> = Vec::with_capacity(limit);
        let mut cursor: i64 = 0;
        while claimed.len() < limit {
            let need = limit - claimed.len();
            let batch = (need * 4).clamp(20, 200) as i64;
            let candidates: Vec<i64> = sqlx::query_scalar(
                "SELECT id FROM notice_outbox \
                 WHERE id > ? AND state = 'pending' \
                   AND (next_attempt_at IS NULL OR next_attempt_at <= ?) \
                 ORDER BY id ASC LIMIT ?",
            )
            .bind(cursor)
            .bind(now)
            .bind(batch)
            .fetch_all(&mut *tx)
            .await?;
            let fetched = candidates.len() as i64;
            if let Some(last) = candidates.last() {
                cursor = *last;
            }
            for id in candidates {
                let row = sqlx::query(
                    "SELECT id, notice_id, dedupe_key, session_id, code, channel, target, payload_json, attempts, created_at, acked_at \
                     FROM notice_outbox \
                     WHERE id = ? AND state = 'pending' \
                       AND (next_attempt_at IS NULL OR next_attempt_at <= ?) \
                     FOR UPDATE SKIP LOCKED",
                )
                .bind(id)
                .bind(now)
                .fetch_optional(&mut *tx)
                .await?;
                let Some(row) = row else {
                    continue;
                };
                sqlx::query(
                    "UPDATE notice_outbox SET state = 'held', next_attempt_at = ? \
                     WHERE id = ? AND state = 'pending'",
                )
                .bind(now)
                .bind(id)
                .execute(&mut *tx)
                .await?;
                claimed.push(OutboxRow {
                    id: row.try_get("id")?,
                    notice_id: row.try_get("notice_id")?,
                    dedupe_key: row.try_get("dedupe_key")?,
                    session_id: row.try_get("session_id")?,
                    code: row.try_get("code")?,
                    channel: row.try_get("channel")?,
                    target: row.try_get("target")?,
                    payload_json: row.try_get("payload_json")?,
                    attempts: row.try_get("attempts")?,
                    created_at: row.try_get("created_at")?,
                    acked_at: row.try_get("acked_at")?,
                });
                if claimed.len() >= limit {
                    break;
                }
            }
            if fetched < batch {
                break;
            }
        }
        tx.commit().await?;
        Ok(claimed)
    }

    /// Reclaim `state = 'held'` outbox rows whose delivery lease expired
    /// (e.g. a hub process restarted or crashed mid-send), moving them back to
    /// `state = 'pending'` so the worker retries them instead of leaking them.
    pub async fn reclaim_stale_held_notice_outbox(&self, stale_before_ms: i64) -> Result<u64> {
        let result = sqlx::query(
            "UPDATE notice_outbox SET state = 'pending' \
             WHERE state = 'held' AND COALESCE(next_attempt_at, created_at) <= ?",
        )
        .bind(stale_before_ms)
        .execute(self.pool())
        .await?;
        Ok(result.rows_affected())
    }

    /// Reclaim every `held` row at hub startup. `hub-swap.sh` stops the old
    /// process before starting the new one, so no other worker can still own
    /// these claims; waiting out the 5-minute lease would leave P0 notices
    /// undelivered after a crash/restart.
    pub async fn reclaim_all_held_notice_outbox(&self) -> Result<u64> {
        let result = sqlx::query("UPDATE notice_outbox SET state = 'pending' WHERE state = 'held'")
            .execute(self.pool())
            .await?;
        Ok(result.rows_affected())
    }

    pub async fn mark_notice_outbox_sent(&self, id: i64, now: i64) -> Result<()> {
        sqlx::query(
            "UPDATE notice_outbox SET state = 'sent', sent_at = ?, last_error = NULL WHERE id = ?",
        )
        .bind(now)
        .bind(id)
        .execute(self.pool())
        .await?;
        Ok(())
    }

    pub async fn retry_notice_outbox(
        &self,
        id: i64,
        attempts: i32,
        next_attempt_at: i64,
        error: Option<&str>,
    ) -> Result<()> {
        sqlx::query(
            "UPDATE notice_outbox SET state = 'pending', attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?",
        )
        .bind(attempts)
        .bind(next_attempt_at)
        .bind(error)
        .bind(id)
        .execute(self.pool())
        .await?;
        Ok(())
    }

    pub async fn mark_notice_outbox_dead(
        &self,
        id: i64,
        attempts: i32,
        error: Option<&str>,
    ) -> Result<()> {
        sqlx::query(
            "UPDATE notice_outbox SET state = 'dead', attempts = ?, last_error = ? WHERE id = ?",
        )
        .bind(attempts)
        .bind(error)
        .bind(id)
        .execute(self.pool())
        .await?;
        Ok(())
    }

    /// Insert/update a delivery ledger row (idempotent by notice/sink/target).
    #[allow(clippy::too_many_arguments)]
    pub async fn record_notification_delivery(
        &self,
        notice_id: &str,
        sink: &str,
        target: &str,
        status: &str,
        attempts: i32,
        http_status: Option<i32>,
        last_error: Option<&str>,
        now: i64,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO notification_deliveries \
             (notice_id, sink, target, status, attempts, http_status, last_error, first_try_at, sent_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE status = VALUES(status), attempts = VALUES(attempts), \
               http_status = VALUES(http_status), last_error = VALUES(last_error), \
               sent_at = CASE WHEN VALUES(status) = 'sent' THEN VALUES(sent_at) ELSE sent_at END",
        )
        .bind(notice_id)
        .bind(sink)
        .bind(target)
        .bind(status)
        .bind(attempts)
        .bind(http_status)
        .bind(last_error)
        .bind(now)
        .bind(if status == "sent" { Some(now) } else { None })
        .execute(self.pool())
        .await?;
        Ok(())
    }

    /// Whether a delivery for `notice_id` on `sink` has been recorded as
    /// `sent` (used to let a delivered native push suppress the Web Push
    /// fallback for the same notice).
    pub async fn notice_sink_delivered(&self, notice_id: &str, sink: &str) -> Result<bool> {
        let count: i64 = sqlx::query_scalar(
            "SELECT CAST(COUNT(*) AS SIGNED) FROM notification_deliveries \
             WHERE notice_id = ? AND sink = ? AND status = 'sent'",
        )
        .bind(notice_id)
        .bind(sink)
        .fetch_one(self.pool())
        .await?;
        Ok(count > 0)
    }

    /// Record one user's acknowledgement of a notice. Per-caller only: never
    /// touches the shared outbox rows, so one user cannot silence another
    /// user's or namespace's notifications.
    pub async fn ack_notice(&self, user_id: &str, notice_id: &str, now: i64) -> Result<()> {
        sqlx::query(
            "INSERT INTO notice_acks (user_id, notice_id, acked_at) VALUES (?, ?, ?) \
             ON DUPLICATE KEY UPDATE acked_at = VALUES(acked_at)",
        )
        .bind(user_id)
        .bind(notice_id)
        .bind(now)
        .execute(self.pool())
        .await?;
        Ok(())
    }

    /// Mark every pending outbox row for `notice_id` acknowledged. Intended
    /// only for an administrator (or a caller who already passed the session
    /// ownership check in the hub).
    pub async fn ack_notice_outbox(&self, notice_id: &str, now: i64) -> Result<u64> {
        let result = sqlx::query("UPDATE notice_outbox SET acked_at = ? WHERE notice_id = ?")
            .bind(now)
            .bind(notice_id)
            .execute(self.pool())
            .await?;
        Ok(result.rows_affected())
    }

    /// Claim a dedupe window for `dedupe_key` (registry `DedupeSpec`): returns
    /// `true` when this occurrence is allowed, `false` when the window already
    /// reached `max_occurrences`. Atomic via the unique key upsert.
    pub async fn notification_state_claim(
        &self,
        dedupe_key: &str,
        window_ms: i64,
        max_occurrences: u32,
        now: i64,
    ) -> Result<bool> {
        if window_ms <= 0 {
            return Ok(true);
        }
        let threshold = now.saturating_sub(window_ms);
        let max = max_occurrences.max(1) as i32;
        let row =
            sqlx::query("SELECT last_sent_at, count FROM notification_state WHERE dedupe_key = ?")
                .bind(dedupe_key)
                .fetch_optional(self.pool())
                .await?;
        match row {
            None => {
                let inserted = sqlx::query(
                    "INSERT IGNORE INTO notification_state \
                     (dedupe_key, last_sent_at, count, cooldown_until) VALUES (?, ?, 1, ?)",
                )
                .bind(dedupe_key)
                .bind(now)
                .bind(now + window_ms)
                .execute(self.pool())
                .await?;
                Ok(inserted.rows_affected() > 0)
            }
            Some(row) => {
                let last_sent_at: i64 = row.try_get("last_sent_at")?;
                let count: i32 = row.try_get("count")?;
                if last_sent_at > threshold {
                    if count >= max {
                        return Ok(false);
                    }
                    sqlx::query(
                        "UPDATE notification_state SET count = count + 1 WHERE dedupe_key = ?",
                    )
                    .bind(dedupe_key)
                    .execute(self.pool())
                    .await?;
                    Ok(true)
                } else {
                    sqlx::query(
                        "UPDATE notification_state SET last_sent_at = ?, count = 1, \
                         cooldown_until = ? WHERE dedupe_key = ?",
                    )
                    .bind(now)
                    .bind(now + window_ms)
                    .bind(dedupe_key)
                    .execute(self.pool())
                    .await?;
                    Ok(true)
                }
            }
        }
    }

    /// Look up the session/code an outbox notice belongs to, if the notice
    /// exists in `notice_outbox`. `None` when no row exists for the id.
    pub async fn notice_outbox_summary(
        &self,
        notice_id: &str,
    ) -> Result<Option<(String, Option<String>)>> {
        let row =
            sqlx::query("SELECT code, session_id FROM notice_outbox WHERE notice_id = ? LIMIT 1")
                .bind(notice_id)
                .fetch_optional(self.pool())
                .await?;
        match row {
            Some(row) => {
                let code: String = row.try_get("code")?;
                let session_id: Option<String> = row.try_get("session_id")?;
                Ok(Some((code, session_id)))
            }
            None => Ok(None),
        }
    }

    /// Durable notification cooldown gate backed by `notification_state`
    /// (W5-6 §4.6). Returns `true` and advances `(last_sent_at, count,
    /// cooldown_until)` when delivery is allowed; returns `false` when an
    /// existing row's `cooldown_until > now`.
    pub async fn check_and_record_notice_cooldown(
        &self,
        dedupe_key: &str,
        now: i64,
        window_ms: i64,
    ) -> Result<bool> {
        if window_ms <= 0 {
            return Ok(true);
        }
        let mut tx = self.pool().begin().await?;
        let existing: Option<Option<i64>> = sqlx::query_scalar(
            "SELECT cooldown_until FROM notification_state WHERE dedupe_key = ? FOR UPDATE",
        )
        .bind(dedupe_key)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(Some(until)) = existing
            && until > now
        {
            tx.commit().await?;
            return Ok(false);
        }
        let next_until = now.saturating_add(window_ms);
        sqlx::query(
            "INSERT INTO notification_state (dedupe_key, last_sent_at, count, cooldown_until) \
             VALUES (?, ?, 1, ?) \
             ON DUPLICATE KEY UPDATE \
               last_sent_at = VALUES(last_sent_at), \
               count = count + 1, \
               cooldown_until = VALUES(cooldown_until)",
        )
        .bind(dedupe_key)
        .bind(now)
        .bind(next_until)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(true)
    }

    /// Read-only cooldown check for `dedupe_key` at `now`: never consumes or
    /// advances the window. The planner checks this before delivery and only
    /// calls [`Store::record_notice_cooldown`] after a delivery succeeds, so a
    /// failed attempt cannot suppress its own retry.
    pub async fn notice_cooldown_active(&self, dedupe_key: &str, now: i64) -> Result<bool> {
        let row: Option<Option<i64>> = sqlx::query_scalar(
            "SELECT cooldown_until FROM notification_state WHERE dedupe_key = ?",
        )
        .bind(dedupe_key)
        .fetch_optional(self.pool())
        .await?;
        Ok(matches!(row, Some(Some(until)) if until > now))
    }

    /// Advance the cooldown window for `dedupe_key` after a notification was
    /// actually delivered. No-op for a non-positive window.
    pub async fn record_notice_cooldown(
        &self,
        dedupe_key: &str,
        now: i64,
        window_ms: i64,
    ) -> Result<()> {
        if window_ms <= 0 {
            return Ok(());
        }
        let next_until = now.saturating_add(window_ms);
        sqlx::query(
            "INSERT INTO notification_state (dedupe_key, last_sent_at, count, cooldown_until) \
             VALUES (?, ?, 1, ?) \
             ON DUPLICATE KEY UPDATE \
               last_sent_at = VALUES(last_sent_at), \
               count = count + 1, \
               cooldown_until = VALUES(cooldown_until)",
        )
        .bind(dedupe_key)
        .bind(now)
        .bind(next_until)
        .execute(self.pool())
        .await?;
        Ok(())
    }
}
