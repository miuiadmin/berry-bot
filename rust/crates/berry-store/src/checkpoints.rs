//! Session Checkpoint persistence & O(delta) incremental rebuild (Berry 2.0 Wave 2 / G5).
//! Expanded in Berry 2.1 (`2.1-W1-02`) with versioned `projection_json`,
//! `session_epoch_cuts` inheritance pointers, and `session_state_blobs` vertical split.

use berry_domain::{SessionCheckpoint, TurnLifecycle};
use berry_protocol::BerryEvent;
use serde::{Deserialize, Serialize};
use sqlx::Row;
use std::collections::HashSet;

use crate::projection::SessionStateProjection;
use crate::{Result, Store};

pub const PROJECTION_CHECKPOINT_VERSION: i32 = 1;

/// Zero-copy epoch inheritance pointer recorded for `rewind` / `fork` / `delete`
/// operations (`session_epoch_cuts`, Berry 2.1 `2.1-W1-02`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpochCutRow {
    pub session_id: String,
    pub epoch: i64,
    pub parent_session_id: String,
    pub parent_epoch: i64,
    pub cutoff_seq: i64,
    pub operation: String,
    pub created_at: i64,
}

/// One vertically split heavy facet item in `session_state_blobs`
/// (`diffs`, `subagent_live_text`, `terminal_history`, `artifacts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStateBlobRow {
    pub session_id: String,
    pub facet: String,
    pub item_key: String,
    pub payload_json: String,
    pub updated_at: i64,
}

/// Persist (upsert) a session's [`SessionCheckpoint`] baseline AND optional
/// versioned [`SessionStateProjection`] inside an existing transaction with
/// the A-14 monotonic `(epoch, through_seq)` CAS guard.
pub(crate) async fn upsert_session_checkpoint_with_projection_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::MySql>,
    cp: &SessionCheckpoint,
    projection: Option<&SessionStateProjection>,
) -> Result<()> {
    let turn_json = serde_json::to_string(&cp.turn)?;
    let projection_json = match projection {
        Some(proj) => Some(serde_json::to_string(proj)?),
        None => None,
    };
    sqlx::query(
        "INSERT INTO session_checkpoints \
         (session_id, epoch, through_seq, content_revision, turn_json, projection_version, projection_json, updated_at) \
         VALUES (?, ?, ?, ?, CAST(? AS JSON), ?, ?, ?) \
         ON DUPLICATE KEY UPDATE \
           content_revision = IF(VALUES(epoch) > epoch OR (VALUES(epoch) = epoch AND VALUES(through_seq) >= through_seq), VALUES(content_revision), content_revision), \
           turn_json = IF(VALUES(epoch) > epoch OR (VALUES(epoch) = epoch AND VALUES(through_seq) >= through_seq), VALUES(turn_json), turn_json), \
           projection_version = IF(VALUES(epoch) > epoch OR (VALUES(epoch) = epoch AND VALUES(through_seq) >= through_seq), VALUES(projection_version), projection_version), \
           projection_json = IF(VALUES(epoch) > epoch OR (VALUES(epoch) = epoch AND VALUES(through_seq) >= through_seq), COALESCE(VALUES(projection_json), projection_json), projection_json), \
           updated_at = IF(VALUES(epoch) > epoch OR (VALUES(epoch) = epoch AND VALUES(through_seq) >= through_seq), VALUES(updated_at), updated_at), \
           through_seq = IF(VALUES(epoch) > epoch OR (VALUES(epoch) = epoch AND VALUES(through_seq) >= through_seq), VALUES(through_seq), through_seq), \
           epoch = IF(VALUES(epoch) > epoch, VALUES(epoch), epoch)",
    )
    .bind(&cp.session_id)
    .bind(cp.epoch)
    .bind(cp.through_seq)
    .bind(cp.content_revision)
    .bind(turn_json)
    .bind(PROJECTION_CHECKPOINT_VERSION)
    .bind(projection_json)
    .bind(cp.updated_at_ms)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Fetch a session's stored checkpoint + version-checked projection baseline
/// inside an active transaction for `O(Delta-seq)` incremental rebuild.
pub(crate) async fn get_checkpoint_projection_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::MySql>,
    session_id: &str,
    expected_epoch: i64,
) -> Result<Option<(SessionCheckpoint, SessionStateProjection)>> {
    let row = sqlx::query(
        "SELECT session_id, epoch, through_seq, content_revision, \
                CAST(turn_json AS CHAR) AS turn_json, projection_version, projection_json, updated_at \
         FROM session_checkpoints WHERE session_id = ?",
    )
    .bind(session_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let epoch: i64 = row.try_get("epoch")?;
    let version: i32 = row.try_get("projection_version")?;
    let proj_raw: Option<String> = row.try_get("projection_json")?;
    if epoch != expected_epoch || version != PROJECTION_CHECKPOINT_VERSION {
        return Ok(None);
    }
    let Some(proj_raw) = proj_raw else {
        return Ok(None);
    };
    let Ok(projection) = serde_json::from_str::<SessionStateProjection>(&proj_raw) else {
        return Ok(None);
    };
    let turn_raw: String = row.try_get("turn_json")?;
    let turn: TurnLifecycle = serde_json::from_str(&turn_raw).unwrap_or_default();
    let cp = SessionCheckpoint {
        session_id: row.try_get("session_id")?,
        epoch,
        through_seq: row.try_get("through_seq")?,
        content_revision: row.try_get("content_revision")?,
        turn,
        updated_at_ms: row.try_get("updated_at")?,
    };
    Ok(Some((cp, projection)))
}

/// Invalidate any persisted checkpoint for `session_id` inside an active
/// transaction (used by rewind/delete write barriers so stale baselines are
/// never reused).
pub(crate) async fn delete_session_checkpoint_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::MySql>,
    session_id: &str,
) -> Result<()> {
    sqlx::query("DELETE FROM session_checkpoints WHERE session_id = ?")
        .bind(session_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Record an epoch inheritance cut inside an active transaction.
pub(crate) async fn record_epoch_cut_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::MySql>,
    cut: &EpochCutRow,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO session_epoch_cuts \
         (session_id, epoch, parent_session_id, parent_epoch, cutoff_seq, operation, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?) \
         ON DUPLICATE KEY UPDATE \
           parent_session_id = VALUES(parent_session_id), \
           parent_epoch = VALUES(parent_epoch), \
           cutoff_seq = VALUES(cutoff_seq), \
           operation = VALUES(operation), \
           created_at = VALUES(created_at)",
    )
    .bind(&cut.session_id)
    .bind(cut.epoch)
    .bind(&cut.parent_session_id)
    .bind(cut.parent_epoch)
    .bind(cut.cutoff_seq)
    .bind(&cut.operation)
    .bind(cut.created_at)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Persist (upsert) a session's [`SessionCheckpoint`] baseline inside an
/// existing transaction with the A-14 monotonic `(epoch, through_seq)` CAS guard.
pub(crate) async fn upsert_session_checkpoint_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::MySql>,
    cp: &SessionCheckpoint,
) -> Result<()> {
    upsert_session_checkpoint_with_projection_in_tx(tx, cp, None).await
}

impl Store {
    /// Persist (upsert) a session's [`SessionCheckpoint`] baseline with a
    /// monotonic CAS guard (A-14): an older `(epoch, through_seq)` write from
    /// a racing background task can never regress a newer checkpoint.
    ///
    /// Note: MySQL evaluates `ON DUPLICATE KEY UPDATE` assignments left-to-right,
    /// so `content_revision`, `turn_json`, and `updated_at` check the existing
    /// `(epoch, through_seq)` BEFORE `through_seq` and `epoch` are updated.
    pub async fn upsert_session_checkpoint(&self, cp: &SessionCheckpoint) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        upsert_session_checkpoint_in_tx(&mut tx, cp).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Fetch the stored [`SessionCheckpoint`] for `session_id`, if any.
    pub async fn get_session_checkpoint(
        &self,
        session_id: &str,
    ) -> Result<Option<SessionCheckpoint>> {
        let row = sqlx::query(
            "SELECT session_id, epoch, through_seq, content_revision, \
                    CAST(turn_json AS CHAR) AS turn_json, updated_at \
             FROM session_checkpoints WHERE session_id = ?",
        )
        .bind(session_id)
        .fetch_optional(&self.pool)
        .await?;
        let Some(row) = row else {
            return Ok(None);
        };
        let turn_raw: String = row.try_get("turn_json")?;
        let turn: TurnLifecycle = serde_json::from_str(&turn_raw).unwrap_or_default();
        Ok(Some(SessionCheckpoint {
            session_id: row.try_get("session_id")?,
            epoch: row.try_get("epoch")?,
            through_seq: row.try_get("through_seq")?,
            content_revision: row.try_get("content_revision")?,
            turn,
            updated_at_ms: row.try_get("updated_at")?,
        }))
    }

    /// Rebuild a session's [`SessionCheckpoint`] incrementally from the latest
    /// persisted checkpoint baseline (replaying only events with `seq > through_seq`
    /// in the session's current epoch), persist the advanced checkpoint with its
    /// blob-aware projection baseline (`projection_json`), and return it.
    ///
    /// Production's turn-end call used to write only the turn baseline, leaving
    /// `projection_json` NULL so the next rebuild fell back to a full replay.
    /// It now goes through the shared atomic rebuild, which starts from the
    /// version-checked projection baseline once one exists.
    pub async fn rebuild_session_checkpoint(&self, session_id: &str) -> Result<SessionCheckpoint> {
        self.rebuild_session_state(session_id).await?;
        self.get_session_checkpoint(session_id)
            .await?
            .ok_or_else(|| crate::StoreError::SessionNotFound(session_id.to_string()))
    }

    /// Record an epoch cut pointer (`session_epoch_cuts`).
    pub async fn record_epoch_cut(&self, cut: &EpochCutRow) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        record_epoch_cut_in_tx(&mut tx, cut).await?;
        tx.commit().await?;
        Ok(())
    }

    /// List all epoch cut pointers recorded for `session_id` (ascending epoch).
    pub async fn list_epoch_cuts(&self, session_id: &str) -> Result<Vec<EpochCutRow>> {
        let rows = sqlx::query(
            "SELECT session_id, epoch, parent_session_id, parent_epoch, cutoff_seq, operation, created_at \
             FROM session_epoch_cuts WHERE session_id = ? ORDER BY epoch ASC",
        )
        .bind(session_id)
        .fetch_all(&self.pool)
        .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(EpochCutRow {
                session_id: row.try_get("session_id")?,
                epoch: row.try_get("epoch")?,
                parent_session_id: row.try_get("parent_session_id")?,
                parent_epoch: row.try_get("parent_epoch")?,
                cutoff_seq: row.try_get("cutoff_seq")?,
                operation: row.try_get("operation")?,
                created_at: row.try_get("created_at")?,
            });
        }
        Ok(out)
    }

    /// Zero-copy lineage event read (`HS-04` / `2.1-W1-03`): walks
    /// `session_epoch_cuts` up to 32 ancestor hops (cycle-protected) and
    /// stitches ancestor prefix events `(parent_session_id, parent_epoch,
    /// seq <= cutoff_seq)` ahead of `session_id`'s current-epoch events in
    /// chronological order without duplicating rows on fork/rewind.
    pub async fn list_events_with_lineage(
        &self,
        session_id: &str,
        max_events: i64,
    ) -> Result<Vec<BerryEvent>> {
        let cap = max_events.clamp(1, 50_000) as usize;
        // Untimed epoch-only lookup: the enclosing `events.list` timer covers
        // this read, and nesting `sessions.get`/`events.lineage` timers here
        // double-counted the same SQL work in Prometheus.
        let session_epoch: Option<i64> =
            sqlx::query_scalar("SELECT epoch FROM sessions WHERE id = ?")
                .bind(session_id)
                .fetch_optional(&self.read_pool)
                .await?;
        let Some(session_epoch) = session_epoch else {
            return Ok(Vec::new());
        };
        let mut chain: Vec<(String, i64, Option<i64>)> =
            vec![(session_id.to_string(), session_epoch, None)];
        let mut visited: HashSet<(String, i64)> = HashSet::new();
        visited.insert((session_id.to_string(), session_epoch));
        let mut cur_sid = session_id.to_string();
        let mut cur_epoch = session_epoch;
        for _ in 0..32 {
            let cut_row = sqlx::query(
                "SELECT parent_session_id, parent_epoch, cutoff_seq \
                 FROM session_epoch_cuts \
                 WHERE session_id = ? AND epoch = ? \
                 LIMIT 1",
            )
            .bind(&cur_sid)
            .bind(cur_epoch)
            .fetch_optional(&self.read_pool)
            .await?;
            let Some(row) = cut_row else {
                break;
            };
            let parent_sid: String = row.try_get("parent_session_id")?;
            let parent_epoch: i64 = row.try_get("parent_epoch")?;
            let cutoff_seq: i64 = row.try_get("cutoff_seq")?;
            // If `(cur_sid, cur_epoch)` already holds physically copied rows at
            // `seq <= cutoff_seq` (hybrid transition), stop walking to avoid
            // emitting duplicate events; pure zero-copy cuts start after
            // `cutoff_seq` and seamlessly stitch ancestor slices.
            let copied_prefix: i64 = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND seq <= ? LIMIT 1)",
            )
            .bind(&cur_sid)
            .bind(cur_epoch)
            .bind(cutoff_seq)
            .fetch_one(&self.read_pool)
            .await?;
            if copied_prefix != 0 {
                break;
            }
            if !visited.insert((parent_sid.clone(), parent_epoch)) {
                break;
            }
            chain.push((parent_sid.clone(), parent_epoch, Some(cutoff_seq)));
            cur_sid = parent_sid;
            cur_epoch = parent_epoch;
        }
        chain.reverse();

        let mut out = Vec::new();
        for (sid, epoch, max_seq) in chain {
            if out.len() >= cap {
                break;
            }
            let remaining = (cap - out.len()) as i64;
            let rows = if let Some(cutoff) = max_seq {
                sqlx::query(
                    "SELECT event_id, schema_version, session_id, turn_id, epoch, seq, `timestamp`, \
                            source_seq, ingested_at, source_json, channel, origin, parent_event_id, \
                            correlation_id, payload \
                     FROM session_events \
                     WHERE session_id = ? AND epoch = ? AND seq <= ? \
                     ORDER BY seq ASC LIMIT ?",
                )
                .bind(&sid)
                .bind(epoch)
                .bind(cutoff)
                .bind(remaining)
                .fetch_all(&self.read_pool)
                .await?
            } else {
                sqlx::query(
                    "SELECT event_id, schema_version, session_id, turn_id, epoch, seq, `timestamp`, \
                            source_seq, ingested_at, source_json, channel, origin, parent_event_id, \
                            correlation_id, payload \
                     FROM session_events \
                     WHERE session_id = ? AND epoch = ? \
                     ORDER BY seq ASC LIMIT ?",
                )
                .bind(&sid)
                .bind(epoch)
                .bind(remaining)
                .fetch_all(&self.read_pool)
                .await?
            };
            for row in &rows {
                out.push(crate::events::row_to_event(row)?);
            }
        }
        Ok(out)
    }

    /// Clear the side state a history mutation (delete / rewind / fork) must
    /// not leave behind: the session checkpoint projection cache and any
    /// pending runner upgrade resume prompts. Idempotent; the caller already
    /// holds the hub write fence.
    pub async fn clear_history_side_state(&self, session_id: &str) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        delete_session_checkpoint_in_tx(&mut tx, session_id).await?;
        sqlx::query("DELETE FROM runner_resume_prompts WHERE session_id = ?")
            .bind(session_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Upsert one vertically split heavy state facet item (`session_state_blobs`).
    pub async fn upsert_state_blob(
        &self,
        session_id: &str,
        facet: &str,
        item_key: &str,
        payload_json: &str,
        updated_at: i64,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO session_state_blobs (session_id, facet, item_key, payload_json, updated_at) \
             VALUES (?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE payload_json = VALUES(payload_json), updated_at = VALUES(updated_at)",
        )
        .bind(session_id)
        .bind(facet)
        .bind(item_key)
        .bind(payload_json)
        .bind(updated_at)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// List vertically split state blobs for `(session_id, facet)`.
    pub async fn list_state_blobs(
        &self,
        session_id: &str,
        facet: &str,
    ) -> Result<Vec<SessionStateBlobRow>> {
        let rows = sqlx::query(
            "SELECT session_id, facet, item_key, payload_json, updated_at \
             FROM session_state_blobs WHERE session_id = ? AND facet = ? ORDER BY updated_at ASC",
        )
        .bind(session_id)
        .bind(facet)
        .fetch_all(&self.pool)
        .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(SessionStateBlobRow {
                session_id: row.try_get("session_id")?,
                facet: row.try_get("facet")?,
                item_key: row.try_get("item_key")?,
                payload_json: row.try_get("payload_json")?,
                updated_at: row.try_get("updated_at")?,
            });
        }
        Ok(out)
    }

    /// Clear any persisted checkpoint for `session_id` (for rewind/delete barriers).
    pub async fn delete_session_checkpoint(&self, session_id: &str) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        delete_session_checkpoint_in_tx(&mut tx, session_id).await?;
        tx.commit().await?;
        Ok(())
    }
}
