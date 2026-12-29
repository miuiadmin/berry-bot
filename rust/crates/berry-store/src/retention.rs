//! Retention pruning (M-10) for bounded storage growth.
//!
//! [`Store::prune_old_data`] deletes:
//! - **superseded-epoch** `session_events` rows (`epoch < sessions.epoch`)
//!   whose event `timestamp` is strictly older than the cutoff (the current
//!   epoch and recent old-epoch rows stay for audit);
//! - `commands` rows whose `updated_at` is older than the cutoff;
//! - expired `auth_tokens` rows (`expires_at IS NOT NULL AND expires_at < now`);
//! - expired `bind_codes` rows (`expires_at < cutoff`);
//! - `telemetry_events` rows whose `received_at < cutoff`.
//!
//! Unfinished queue rows, sessions, messages and current-epoch events are
//! never touched. The returned [`PruneReport`] reports how many rows each
//! statement removed.

use crate::{Result, Store};
use sqlx::Row;

/// Counts removed by one [`Store::prune_old_data`] run.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PruneReport {
    /// Superseded-epoch `session_events` rows deleted.
    pub events: u64,
    /// `commands` rows deleted.
    pub commands: u64,
    /// Expired `auth_tokens` rows deleted.
    pub auth_tokens: u64,
    /// Expired `bind_codes` rows deleted (G-12).
    pub bind_codes: u64,
    /// `telemetry_events` rows deleted (G-14).
    pub telemetry_events: u64,
}

impl Store {
    /// Delete stale rows older than `older_than_ms` (epoch milliseconds).
    ///
    /// See the module docs for the exact per-table rules. `older_than_ms` is a
    /// cutoff timestamp (`now - retention_days * 86_400_000`); expired tokens
    /// are judged against the store's current clock.
    pub async fn prune_old_data(&self, older_than_ms: i64) -> Result<PruneReport> {
        // 1. Superseded-epoch events older than the cutoff. The current epoch
        //    (`e.epoch = s.epoch`) is never deleted.
        let events = sqlx::query(
            "DELETE e FROM session_events e JOIN sessions s ON s.id = e.session_id \
             WHERE e.epoch < s.epoch AND e.`timestamp` < ?",
        )
        .bind(older_than_ms)
        .execute(&self.pool)
        .await?
        .rows_affected();

        // 2. Old command receipts / dispatches.
        let commands = sqlx::query("DELETE FROM commands WHERE updated_at < ?")
            .bind(older_than_ms)
            .execute(&self.pool)
            .await?
            .rows_affected();

        // 3. Expired auth tokens (revoked or not).
        let auth_tokens = self.delete_expired_tokens(crate::store::now_ms()).await?;

        // 4. Expired one-time bind codes.
        let bind_codes = sqlx::query("DELETE FROM bind_codes WHERE expires_at < ?")
            .bind(older_than_ms)
            .execute(&self.pool)
            .await?
            .rows_affected();

        // 5. Old telemetry events.
        let telemetry_events = sqlx::query("DELETE FROM telemetry_events WHERE received_at < ?")
            .bind(older_than_ms)
            .execute(&self.pool)
            .await?
            .rows_affected();

        Ok(PruneReport {
            events,
            commands,
            auth_tokens,
            bind_codes,
            telemetry_events,
        })
    }

    /// Delete browser diagnostics (`telemetry_events.event_type = 'web'`) older
    /// than `older_than_ms`. They are the highest-volume client telemetry and
    /// are swept on their own schedule so they stay bounded even when the
    /// general retention window is off.
    pub async fn prune_web_telemetry(&self, older_than_ms: i64) -> Result<u64> {
        let deleted = sqlx::query(
            "DELETE FROM telemetry_events WHERE event_type = 'web' AND received_at < ?",
        )
        .bind(older_than_ms)
        .execute(&self.pool)
        .await?
        .rows_affected();
        Ok(deleted)
    }

    /// Delete streaming delta rows (`message.delta`, `thinking.delta`) of
    /// streams that have since settled, whose event timestamp is older than
    /// `older_than_ms`. The live stream is all a delta is for: a settled
    /// stream's text lives in its `*.settled` event, and a snapshot taken
    /// mid-stream carries its own whole-text baseline. Without this the
    /// current epoch grows forever (a long thinking turn is tens of
    /// thousands of rows). Returns the number of rows deleted.
    pub async fn prune_settled_deltas(&self, older_than_ms: i64) -> Result<u64> {
        let settled = sqlx::query(
            "SELECT session_id, epoch, \
                    JSON_UNQUOTE(JSON_EXTRACT(payload, '$.stream.streamId')) AS stream_id, \
                    CAST(MAX(seq) AS SIGNED) AS settled_seq \
             FROM session_events \
             WHERE event_type IN ('message.settled', 'thinking.settled') \
             GROUP BY session_id, epoch, stream_id",
        )
        .fetch_all(&self.pool)
        .await?;
        let mut deleted = 0u64;
        for row in &settled {
            let session_id: String = row.try_get("session_id")?;
            let epoch: i64 = row.try_get("epoch")?;
            let stream_id: Option<String> = row.try_get("stream_id")?;
            let settled_seq: i64 = row.try_get("settled_seq")?;
            let Some(stream_id) = stream_id.filter(|s| !s.is_empty()) else {
                continue;
            };
            let result = sqlx::query(
                "DELETE FROM session_events \
                 WHERE session_id = ? AND epoch = ? \
                   AND event_type IN ('message.delta', 'thinking.delta') \
                   AND seq < ? AND `timestamp` < ? \
                   AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.stream.streamId')) = ?",
            )
            .bind(&session_id)
            .bind(epoch)
            .bind(settled_seq)
            .bind(older_than_ms)
            .bind(&stream_id)
            .execute(&self.pool)
            .await?;
            deleted += result.rows_affected();
        }
        Ok(deleted)
    }
}
