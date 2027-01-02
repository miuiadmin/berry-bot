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
    /// `model_call_audit` rows deleted (Wave 2 capacity governance).
    pub model_call_audit: u64,
    /// Terminal (`sent`/`dead`) `notice_outbox` rows deleted (W5-6 capacity governance).
    pub notice_outbox: u64,
    /// `notification_deliveries` rows deleted (W5-6 capacity governance).
    pub notification_deliveries: u64,
    /// `notice_acks` rows deleted (W5-6 capacity governance).
    pub notice_acks: u64,
    /// Expired `notification_state` cooldown rows deleted (W5-6 capacity governance).
    pub notification_state: u64,
}

const RETENTION_DELETE_BATCH: i64 = 5_000;
/// Hard TTL for orphaned/unsettled streaming deltas (crashed turns that never
/// emitted `*.settled`) so they never permanently starve `prune_settled_deltas`.
const UNSETTLED_DELTA_HARD_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;

async fn delete_batched_one_arg(
    pool: &sqlx::MySqlPool,
    sql_with_limit: &'static str,
    cutoff: i64,
) -> Result<u64> {
    let mut total = 0u64;
    loop {
        let n = sqlx::query(sql_with_limit)
            .bind(cutoff)
            .bind(RETENTION_DELETE_BATCH)
            .execute(pool)
            .await?
            .rows_affected();
        total = total.saturating_add(n);
        if (n as i64) < RETENTION_DELETE_BATCH {
            break;
        }
    }
    Ok(total)
}

impl Store {
    /// Delete stale rows older than `older_than_ms` (epoch milliseconds).
    ///
    /// See the module docs for the exact per-table rules. `older_than_ms` is a
    /// cutoff timestamp (`now - retention_days * 86_400_000`); expired tokens
    /// are judged against the store's current clock.
    pub async fn prune_old_data(&self, older_than_ms: i64) -> Result<PruneReport> {
        // 1. Superseded-epoch events older than the cutoff. The current epoch
        //    (`e.epoch = s.epoch`) and pinned sessions (`s.pinned = 1` or
        //    `s.global_pinned = 1`, Berry 2.1 `HB-P1`) are never deleted.
        // Keep any old-epoch prefix still referenced by a zero-copy lineage
        // cut (`session_epoch_cuts`, fork/rewind): only rows past the highest
        // referenced `cutoff_seq` are garbage.
        let events = sqlx::query(
            "DELETE e FROM session_events e \
             JOIN sessions s ON s.id = e.session_id \
             LEFT JOIN ( \
               SELECT parent_session_id, parent_epoch, MAX(cutoff_seq) AS max_cut \
               FROM session_epoch_cuts \
               GROUP BY parent_session_id, parent_epoch \
             ) c ON c.parent_session_id = e.session_id AND c.parent_epoch = e.epoch \
             WHERE e.epoch < s.epoch AND e.`timestamp` < ? \
               AND s.pinned = 0 AND s.global_pinned = 0 \
               AND e.seq > COALESCE(c.max_cut, 0)",
        )
        .bind(older_than_ms)
        .execute(&self.pool)
        .await?
        .rows_affected();

        // 2. Old command receipts / dispatches (batched by idx_commands_updated_at).
        let commands = delete_batched_one_arg(
            &self.pool,
            "DELETE FROM commands WHERE updated_at < ? LIMIT ?",
            older_than_ms,
        )
        .await?;

        // 3. Expired auth tokens (revoked or not).
        let auth_tokens = self.delete_expired_tokens(crate::store::now_ms()).await?;

        // 4. Expired one-time bind codes.
        let bind_codes = delete_batched_one_arg(
            &self.pool,
            "DELETE FROM bind_codes WHERE expires_at < ? LIMIT ?",
            older_than_ms,
        )
        .await?;

        // 5. Old telemetry events.
        let telemetry_events = delete_batched_one_arg(
            &self.pool,
            "DELETE FROM telemetry_events WHERE received_at < ? LIMIT ?",
            older_than_ms,
        )
        .await?;

        // 6. Old model relay call audit rows (Wave 2 capacity governance).
        let model_call_audit = delete_batched_one_arg(
            &self.pool,
            "DELETE FROM model_call_audit WHERE at_ms < ? LIMIT ?",
            older_than_ms,
        )
        .await?;

        // 7. Terminal W5-6 notice outbox / delivery / ack rows (pending & held stay intact).
        let notice_outbox = delete_batched_one_arg(
            &self.pool,
            "DELETE FROM notice_outbox WHERE state IN ('sent', 'dead') AND created_at < ? LIMIT ?",
            older_than_ms,
        )
        .await?;
        let notification_deliveries = delete_batched_one_arg(
            &self.pool,
            "DELETE FROM notification_deliveries WHERE first_try_at < ? LIMIT ?",
            older_than_ms,
        )
        .await?;
        let notice_acks = delete_batched_one_arg(
            &self.pool,
            "DELETE FROM notice_acks WHERE acked_at < ? LIMIT ?",
            older_than_ms,
        )
        .await?;
        let mut notification_state = 0u64;
        loop {
            let n = sqlx::query(
                "DELETE FROM notification_state \
                 WHERE last_sent_at < ? AND (cooldown_until IS NULL OR cooldown_until < ?) \
                 LIMIT ?",
            )
            .bind(older_than_ms)
            .bind(older_than_ms)
            .bind(RETENTION_DELETE_BATCH)
            .execute(&self.pool)
            .await?
            .rows_affected();
            notification_state = notification_state.saturating_add(n);
            if (n as i64) < RETENTION_DELETE_BATCH {
                break;
            }
        }

        Ok(PruneReport {
            events,
            commands,
            auth_tokens,
            bind_codes,
            telemetry_events,
            model_call_audit,
            notice_outbox,
            notification_deliveries,
            notice_acks,
            notification_state,
        })
    }

    /// Delete browser diagnostics (`telemetry_events.event_type = 'web'`) older
    /// than `older_than_ms`. They are the highest-volume client telemetry and
    /// are swept on their own schedule so they stay bounded even when the
    /// general retention window is off.
    pub async fn prune_web_telemetry(&self, older_than_ms: i64) -> Result<u64> {
        delete_batched_one_arg(
            &self.pool,
            "DELETE FROM telemetry_events WHERE event_type = 'web' AND received_at < ? LIMIT ?",
            older_than_ms,
        )
        .await
    }

    /// Delete streaming delta rows (`message.delta`, `thinking.delta`) of
    /// streams that have since settled, whose event timestamp is older than
    /// `older_than_ms`. The live stream is all a delta is for: a settled
    /// stream's text lives in its `*.settled` event, and a snapshot taken
    /// mid-stream carries its own whole-text baseline. Without this the
    /// current epoch grows forever (a long thinking turn is tens of
    /// thousands of rows). Returns the number of rows deleted.
    ///
    /// The sweep is driven by the **old delta rows themselves**, never by all
    /// settled streams in the database: `idx_session_events_type_ts`
    /// (`event_type`, `timestamp`, `session_id`) gives the old deltas in two
    /// tight ranges, one settled-seq lookup is made per touched session/epoch
    /// (bounded by the earliest old delta) and deletion goes by primary key in
    /// chunks. The previous form listed every settled stream (~16k on
    /// production) and, for each, scanned `(session_id, epoch, seq)` from 0 to
    /// its settled seq with a JSON predicate: on every hub start that was
    /// thousands of multi-second DELETEs that deleted nothing — the hub went
    /// silent long enough for runners and pages to drop.
    pub async fn prune_settled_deltas(&self, older_than_ms: i64) -> Result<u64> {
        const OLD_DELTA_BATCH: i64 = 100_000;
        const DELETE_CHUNK: usize = 500;
        let hard_orphan_cutoff = older_than_ms.saturating_sub(UNSETTLED_DELTA_HARD_TTL_MS);
        let rows = sqlx::query(
            "SELECT session_id, epoch, CAST(seq AS SIGNED) AS seq, \
                    `timestamp`, \
                    JSON_UNQUOTE(JSON_EXTRACT(payload, '$.stream.streamId')) AS stream_id \
             FROM session_events \
             WHERE event_type IN ('message.delta', 'thinking.delta') AND `timestamp` < ? \
             LIMIT ?",
        )
        .bind(older_than_ms)
        .bind(OLD_DELTA_BATCH)
        .fetch_all(&self.pool)
        .await?;

        struct Group {
            min_seq: i64,
            streams: std::collections::HashMap<String, Vec<(i64, i64)>>,
        }
        // (session, epoch) → old delta rows still keyed by stream id.
        let mut groups: std::collections::BTreeMap<(String, i64), Group> =
            std::collections::BTreeMap::new();
        for row in &rows {
            let session_id: String = row.try_get("session_id")?;
            let epoch: i64 = row.try_get("epoch")?;
            let seq: i64 = row.try_get("seq")?;
            let ts: i64 = row.try_get("timestamp")?;
            let stream_id: Option<String> = row.try_get("stream_id")?;
            let Some(stream_id) = stream_id.filter(|id| !id.is_empty()) else {
                continue;
            };
            let group = groups.entry((session_id, epoch)).or_insert_with(|| Group {
                min_seq: seq,
                streams: std::collections::HashMap::new(),
            });
            group.min_seq = group.min_seq.min(seq);
            group.streams.entry(stream_id).or_default().push((seq, ts));
        }
        if groups.is_empty() {
            return Ok(0);
        }

        let mut deleted = 0u64;
        for ((session_id, epoch), group) in groups {
            // A stream's settled event always follows its deltas, so starting
            // the scan at the earliest old delta cannot miss the settlement
            // that makes them deletable.
            let settled = sqlx::query(
                "SELECT JSON_UNQUOTE(JSON_EXTRACT(payload, '$.stream.streamId')) AS stream_id, \
                        CAST(MAX(seq) AS SIGNED) AS settled_seq \
                 FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND seq > ? \
                   AND event_type IN ('message.settled', 'thinking.settled') \
                 GROUP BY stream_id",
            )
            .bind(&session_id)
            .bind(epoch)
            .bind(group.min_seq)
            .fetch_all(&self.pool)
            .await?;
            let mut settled_seq: std::collections::HashMap<String, i64> =
                std::collections::HashMap::new();
            for row in settled {
                let stream_id: Option<String> = row.try_get("stream_id")?;
                let seq: i64 = row.try_get("settled_seq")?;
                if let Some(stream_id) = stream_id.filter(|id| !id.is_empty()) {
                    settled_seq.insert(stream_id, seq);
                }
            }
            let mut doomed: Vec<i64> = Vec::new();
            for (stream_id, seqs) in &group.streams {
                if let Some(&settled) = settled_seq.get(stream_id) {
                    for &(seq, _) in seqs {
                        if seq < settled {
                            doomed.push(seq);
                        }
                    }
                } else {
                    // Orphaned deltas from crashed turns past the 7-day hard TTL
                    // are reclaimed so they cannot permanently starve newer sweeps.
                    for &(seq, ts) in seqs {
                        if ts < hard_orphan_cutoff {
                            doomed.push(seq);
                        }
                    }
                }
            }
            if doomed.is_empty() {
                continue;
            }
            // Berry 2.1 (`HS-04` / `W3-1`): protect any ancestor event seq still
            // referenced by a forked/rewound child session's `session_epoch_cuts`.
            let protected_seq: i64 = sqlx::query_scalar(
                "SELECT COALESCE(MAX(cutoff_seq), 0) FROM session_epoch_cuts \
                 WHERE parent_session_id = ? AND parent_epoch = ?",
            )
            .bind(&session_id)
            .bind(epoch)
            .fetch_one(&self.pool)
            .await?;
            if protected_seq > 0 {
                doomed.retain(|&seq| seq > protected_seq);
                if doomed.is_empty() {
                    continue;
                }
            }
            doomed.sort_unstable();
            doomed.dedup();
            for chunk in doomed.chunks(DELETE_CHUNK) {
                let placeholders = vec!["?"; chunk.len()].join(",");
                let sql = format!(
                    "DELETE FROM session_events WHERE session_id = ? AND epoch = ? AND seq IN ({placeholders})"
                );
                let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(&session_id)
                    .bind(epoch);
                for seq in chunk {
                    query = query.bind(*seq);
                }
                deleted += query.execute(&self.pool).await?.rows_affected();
            }
        }
        Ok(deleted)
    }
}
