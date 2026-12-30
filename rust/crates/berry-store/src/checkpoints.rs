//! Session Checkpoint persistence & O(delta) incremental rebuild (Berry 2.0 Wave 2 / G5).

use berry_domain::{SessionCheckpoint, TurnLifecycle};
use berry_protocol::EventCursor;
use sqlx::Row;

use crate::{Result, Store};

const REBUILD_BATCH_LIMIT: i64 = 500;

/// Persist (upsert) a session's [`SessionCheckpoint`] baseline inside an
/// existing transaction with the A-14 monotonic `(epoch, through_seq)` CAS guard.
pub(crate) async fn upsert_session_checkpoint_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::MySql>,
    cp: &SessionCheckpoint,
) -> Result<()> {
    let turn_json = serde_json::to_string(&cp.turn)?;
    sqlx::query(
        "INSERT INTO session_checkpoints \
         (session_id, epoch, through_seq, content_revision, turn_json, updated_at) \
         VALUES (?, ?, ?, ?, CAST(? AS JSON), ?) \
         ON DUPLICATE KEY UPDATE \
           content_revision = IF(VALUES(epoch) > epoch OR (VALUES(epoch) = epoch AND VALUES(through_seq) >= through_seq), VALUES(content_revision), content_revision), \
           turn_json = IF(VALUES(epoch) > epoch OR (VALUES(epoch) = epoch AND VALUES(through_seq) >= through_seq), VALUES(turn_json), turn_json), \
           updated_at = IF(VALUES(epoch) > epoch OR (VALUES(epoch) = epoch AND VALUES(through_seq) >= through_seq), VALUES(updated_at), updated_at), \
           through_seq = IF(VALUES(epoch) > epoch OR (VALUES(epoch) = epoch AND VALUES(through_seq) >= through_seq), VALUES(through_seq), through_seq), \
           epoch = IF(VALUES(epoch) > epoch, VALUES(epoch), epoch)",
    )
    .bind(&cp.session_id)
    .bind(cp.epoch)
    .bind(cp.through_seq)
    .bind(cp.content_revision)
    .bind(turn_json)
    .bind(cp.updated_at_ms)
    .execute(&mut **tx)
    .await?;
    Ok(())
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
    /// in the session's current epoch), persist the advanced checkpoint, and
    /// return it.
    pub async fn rebuild_session_checkpoint(&self, session_id: &str) -> Result<SessionCheckpoint> {
        let session = self
            .get_session(session_id)
            .await?
            .ok_or_else(|| crate::StoreError::SessionNotFound(session_id.to_string()))?;
        let mut cp = match self.get_session_checkpoint(session_id).await? {
            Some(existing) if existing.epoch == session.epoch => existing,
            _ => SessionCheckpoint {
                session_id: session_id.to_string(),
                epoch: session.epoch,
                ..Default::default()
            },
        };
        let mut cursor = EventCursor::new(session.epoch, cp.through_seq);
        loop {
            let page = self
                .list_events(session_id, Some(cursor), REBUILD_BATCH_LIMIT)
                .await?;
            if page.events.is_empty() {
                break;
            }
            for event in &page.events {
                cp.apply(event);
            }
            cursor = EventCursor::new(session.epoch, cp.through_seq);
            if !page.has_more {
                break;
            }
        }
        self.upsert_session_checkpoint(&cp).await?;
        Ok(cp)
    }
}
