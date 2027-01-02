//! Maintenance helpers for `POST /api/v1/maintenance/prune` and
//! `GET /api/v1/maintenance/status` (G-13).
//!
//! Row-level counts and cleanup of expired chunked-upload state live here;
//! filesystem side effects (orphan blobs / tmp files / upload dirs) are done
//! by the hub's `maintenance` module using the results of these queries.

use sqlx::mysql::MySql;
use sqlx::{Row, Transaction};

use crate::models::ArchivedSessionPurge;
use crate::{Result, Store};

/// Table row counts reported by `GET /api/v1/maintenance/status`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MaintenanceStatus {
    pub sessions: i64,
    pub events: i64,
    pub messages: i64,
    pub machines: i64,
    pub devices: i64,
    pub files: i64,
    pub file_uploads: i64,
    pub auth_tokens: i64,
    pub bind_codes: i64,
    pub observations: i64,
    pub telemetry_events: i64,
    pub hub_settings: i64,
}

async fn count_rows(pool: &sqlx::MySqlPool, table: &str) -> Result<i64> {
    // `table` is always one of the hard-coded names below.
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT CAST(COUNT(*) AS SIGNED) AS cnt FROM `{table}`"
    )))
    .fetch_one(pool)
    .await?;
    row.try_get("cnt").map_err(Into::into)
}

/// Outcome of [`Store::prune_expired_uploads`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExpiredUploadsPrune {
    /// Upload ids whose rows were deleted (callers remove staged directories).
    pub upload_ids: Vec<String>,
    /// `file_upload_chunks` rows deleted with them.
    pub chunks: u64,
}

impl Store {
    /// Count rows across the maintenance-relevant tables.
    pub async fn maintenance_status(&self) -> Result<MaintenanceStatus> {
        Ok(MaintenanceStatus {
            sessions: count_rows(&self.pool, "sessions").await?,
            events: count_rows(&self.pool, "session_events").await?,
            messages: count_rows(&self.pool, "messages").await?,
            machines: count_rows(&self.pool, "machines").await?,
            devices: count_rows(&self.pool, "devices").await?,
            files: count_rows(&self.pool, "files").await?,
            file_uploads: count_rows(&self.pool, "file_uploads").await?,
            auth_tokens: count_rows(&self.pool, "auth_tokens").await?,
            bind_codes: count_rows(&self.pool, "bind_codes").await?,
            observations: count_rows(&self.pool, "observations").await?,
            telemetry_events: count_rows(&self.pool, "telemetry_events").await?,
            hub_settings: count_rows(&self.pool, "hub_settings").await?,
        })
    }

    /// Delete unfinished upload state (`status IN ('uploading','aborted')`)
    /// with `updated_at < cutoff_ms`: removes their chunk rows and upload
    /// rows in one transaction and returns the deleted upload ids so the
    /// caller can remove staged directories. Completed uploads are untouched.
    pub async fn prune_expired_uploads(&self, cutoff_ms: i64) -> Result<ExpiredUploadsPrune> {
        let mut tx = self.pool.begin().await?;
        let rows = sqlx::query(
            "SELECT id FROM file_uploads \
             WHERE status IN ('uploading', 'aborted') AND updated_at < ?",
        )
        .bind(cutoff_ms)
        .fetch_all(&mut *tx)
        .await?;
        let mut upload_ids = Vec::with_capacity(rows.len());
        for row in rows {
            upload_ids.push(row.try_get::<String, _>("id")?);
        }
        let mut chunks: u64 = 0;
        for id in &upload_ids {
            let res = sqlx::query("DELETE FROM file_upload_chunks WHERE upload_id = ?")
                .bind(id)
                .execute(&mut *tx)
                .await?;
            chunks += res.rows_affected();
            sqlx::query("DELETE FROM file_uploads WHERE id = ?")
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(ExpiredUploadsPrune { upload_ids, chunks })
    }

    /// All distinct SHA-256 values referenced by `files` rows (for orphan blob
    /// scanning).
    pub async fn list_file_sha256(&self) -> Result<Vec<String>> {
        let rows = sqlx::query("SELECT DISTINCT sha256 FROM files")
            .fetch_all(&self.pool)
            .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(row.try_get::<String, _>("sha256")?);
        }
        Ok(out)
    }

    /// All upload ids still present in `file_uploads` (any status), used to
    /// identify orphaned staging directories.
    pub async fn list_all_upload_ids(&self) -> Result<Vec<String>> {
        let rows = sqlx::query("SELECT id FROM file_uploads")
            .fetch_all(&self.pool)
            .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(row.try_get::<String, _>("id")?);
        }
        Ok(out)
    }

    /// Ids of the sessions deleted on this hub: an import of the old
    /// installation, which still has them, leaves every one of them alone.
    pub async fn list_deleted_session_ids(&self) -> Result<std::collections::HashSet<String>> {
        let rows = sqlx::query("SELECT session_id FROM deleted_sessions")
            .fetch_all(&self.pool)
            .await?;
        let mut out = std::collections::HashSet::with_capacity(rows.len());
        for row in rows {
            out.insert(row.try_get::<String, _>("session_id")?);
        }
        Ok(out)
    }

    /// A session brought back on purpose is no longer one that was deleted:
    /// the next import must go on updating it like any other.
    pub async fn forget_deleted_session(&self, session_id: &str) -> Result<u64> {
        let result = sqlx::query("DELETE FROM deleted_sessions WHERE session_id = ?")
            .bind(session_id)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected())
    }

    /// Delete archived sessions whose `updated_at < older_than_ms`, skipping
    /// any session that still has durable queued prompts (`session_prompt_queue`)
    /// (B-08). Cascades all session-owned rows in one transaction and returns
    /// per-table deletion counts.
    pub async fn delete_archived_sessions(
        &self,
        older_than_ms: i64,
    ) -> Result<ArchivedSessionPurge> {
        self.purge_archived_sessions(older_than_ms, &[]).await
    }

    /// Like [`Store::delete_archived_sessions`] but also skips session ids in
    /// `exclude` (e.g. sessions with an in-memory active turn). Archived
    /// sessions with queued prompts are always skipped.
    pub async fn purge_archived_sessions(
        &self,
        older_than_ms: i64,
        exclude: &[String],
    ) -> Result<ArchivedSessionPurge> {
        let mut tx = self.pool.begin().await?;
        let rows = sqlx::query(
            "SELECT s.id FROM sessions s \
             WHERE s.status = 'archived' AND s.updated_at < ? \
               AND NOT EXISTS (SELECT 1 FROM session_prompt_queue q WHERE q.session_id = s.id) \
             ORDER BY s.id ASC",
        )
        .bind(older_than_ms)
        .fetch_all(&mut *tx)
        .await?;
        let mut total = ArchivedSessionPurge::default();
        for row in &rows {
            let id: String = row.try_get("id")?;
            if exclude.iter().any(|skip| skip == &id) {
                continue;
            }
            let partial = delete_session_in_tx(&mut tx, &id).await?;
            total.add(&partial);
        }
        tx.commit().await?;
        Ok(total)
    }

    /// Unconditionally delete one session and every row owned by it in a
    /// single transaction (callers enforce guards such as archived-only).
    pub async fn delete_session_cascade(&self, session_id: &str) -> Result<ArchivedSessionPurge> {
        let mut tx = self.pool.begin().await?;
        let report = delete_session_in_tx(&mut tx, session_id).await?;
        tx.commit().await?;
        Ok(report)
    }
}

impl ArchivedSessionPurge {
    fn add(&mut self, other: &Self) {
        self.sessions += other.sessions;
        self.events += other.events;
        self.event_heads += other.event_heads;
        self.messages += other.messages;
        self.message_search += other.message_search;
        self.session_state += other.session_state;
        self.tool_records += other.tool_records;
        self.scratchlists += other.scratchlists;
        self.drafts += other.drafts;
        self.queue_items += other.queue_items;
        self.turn_jobs += other.turn_jobs;
        self.read_states += other.read_states;
        self.deleted_messages += other.deleted_messages;
        self.turns += other.turns;
        self.commands += other.commands;
        self.files += other.files;
        self.file_uploads += other.file_uploads;
        self.observations += other.observations;
    }
}

async fn delete_where_in_tx(
    tx: &mut Transaction<'_, MySql>,
    sql: &'static str,
    session_id: &str,
) -> Result<u64> {
    Ok(sqlx::query(sql)
        .bind(session_id)
        .execute(&mut **tx)
        .await?
        .rows_affected())
}

async fn delete_session_in_tx(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
) -> Result<ArchivedSessionPurge> {
    // Reference-counted lineage GC: if a live descendant's `epoch_cuts` points
    // into this session's epochs, keep the referenced prefix and its own cut
    // row so the child's history remains readable; everything unreferenced is
    // deleted as before.
    let references = sqlx::query(
        "SELECT parent_epoch, CAST(MAX(cutoff_seq) AS SIGNED) AS max_cut \
         FROM session_epoch_cuts WHERE parent_session_id = ? GROUP BY parent_epoch",
    )
    .bind(session_id)
    .fetch_all(&mut **tx)
    .await?;
    let mut referenced: std::collections::HashMap<i64, i64> =
        std::collections::HashMap::with_capacity(references.len());
    for row in &references {
        referenced.insert(row.try_get("parent_epoch")?, row.try_get("max_cut")?);
    }
    let mut events: u64 = 0;
    let epoch_rows = sqlx::query(
        "SELECT DISTINCT epoch FROM session_events WHERE session_id = ? \
         UNION SELECT DISTINCT epoch FROM session_epoch_cuts WHERE session_id = ?",
    )
    .bind(session_id)
    .bind(session_id)
    .fetch_all(&mut **tx)
    .await?;
    for row in &epoch_rows {
        let epoch: i64 = row.try_get("epoch")?;
        let keep = referenced.get(&epoch).copied().unwrap_or(0);
        if keep > 0 {
            let res = sqlx::query(
                "DELETE FROM session_events WHERE session_id = ? AND epoch = ? AND seq > ?",
            )
            .bind(session_id)
            .bind(epoch)
            .bind(keep)
            .execute(&mut **tx)
            .await?;
            events += res.rows_affected();
        } else {
            let res = sqlx::query("DELETE FROM session_events WHERE session_id = ? AND epoch = ?")
                .bind(session_id)
                .bind(epoch)
                .execute(&mut **tx)
                .await?;
            events += res.rows_affected();
            sqlx::query("DELETE FROM session_epoch_cuts WHERE session_id = ? AND epoch = ?")
                .bind(session_id)
                .bind(epoch)
                .execute(&mut **tx)
                .await?;
        }
    }
    // Own cut rows whose epoch had no rows still go unless a descendant
    // references that epoch.
    let cut_rows = sqlx::query("SELECT epoch FROM session_epoch_cuts WHERE session_id = ?")
        .bind(session_id)
        .fetch_all(&mut **tx)
        .await?;
    for row in &cut_rows {
        let epoch: i64 = row.try_get("epoch")?;
        if referenced.get(&epoch).copied().unwrap_or(0) <= 0 {
            sqlx::query("DELETE FROM session_epoch_cuts WHERE session_id = ? AND epoch = ?")
                .bind(session_id)
                .bind(epoch)
                .execute(&mut **tx)
                .await?;
        }
    }
    let event_heads = delete_where_in_tx(
        tx,
        "DELETE FROM session_event_heads WHERE session_id = ?",
        session_id,
    )
    .await?;
    let messages =
        delete_where_in_tx(tx, "DELETE FROM messages WHERE session_id = ?", session_id).await?;
    let message_search = delete_where_in_tx(
        tx,
        "DELETE FROM message_search WHERE session_id = ?",
        session_id,
    )
    .await?;
    let session_state = delete_where_in_tx(
        tx,
        "DELETE FROM session_state WHERE session_id = ?",
        session_id,
    )
    .await?;
    let tool_records = crate::session_state::delete_tool_records_in_tx(tx, session_id).await?;
    let scratchlists = delete_where_in_tx(
        tx,
        "DELETE FROM session_scratchlist WHERE session_id = ?",
        session_id,
    )
    .await?;
    let drafts = delete_where_in_tx(
        tx,
        "DELETE FROM session_drafts WHERE session_id = ?",
        session_id,
    )
    .await?;
    let queue_items = delete_where_in_tx(
        tx,
        "DELETE FROM session_prompt_queue WHERE session_id = ?",
        session_id,
    )
    .await?;
    let turn_jobs =
        delete_where_in_tx(tx, "DELETE FROM turn_jobs WHERE session_id = ?", session_id).await?;
    let read_states = delete_where_in_tx(
        tx,
        "DELETE FROM session_read_state WHERE session_id = ?",
        session_id,
    )
    .await?;
    let deleted_messages = delete_where_in_tx(
        tx,
        "DELETE FROM deleted_messages WHERE session_id = ?",
        session_id,
    )
    .await?;
    let turns =
        delete_where_in_tx(tx, "DELETE FROM turns WHERE session_id = ?", session_id).await?;
    let commands =
        delete_where_in_tx(tx, "DELETE FROM commands WHERE session_id = ?", session_id).await?;
    let observations = delete_where_in_tx(
        tx,
        "DELETE FROM observations WHERE session_id = ?",
        session_id,
    )
    .await?;
    let files =
        delete_where_in_tx(tx, "DELETE FROM files WHERE session_id = ?", session_id).await?;
    let _ = sqlx::query(
        "DELETE c FROM file_upload_chunks c JOIN file_uploads u ON u.id = c.upload_id \
         WHERE u.session_id = ?",
    )
    .bind(session_id)
    .execute(&mut **tx)
    .await?;
    let file_uploads = delete_where_in_tx(
        tx,
        "DELETE FROM file_uploads WHERE session_id = ?",
        session_id,
    )
    .await?;
    // What waited on this session, and what it waited on, can no longer be
    // settled: the rows go with it.
    let _ = sqlx::query(
        "DELETE FROM session_receipts WHERE child_session_id = ? OR parent_session_id = ?",
    )
    .bind(session_id)
    .bind(session_id)
    .execute(&mut **tx)
    .await?;
    // Berry 2.1 `2.1-W0-02`: cascade-delete the 7 auxiliary session tables so
    // deleted sessions never leave orphan rows behind.
    for sql in [
        "DELETE FROM session_checkpoints WHERE session_id = ?",
        "DELETE FROM session_state_blobs WHERE session_id = ?",
        "DELETE FROM session_turn_counters WHERE session_id = ?",
        "DELETE FROM session_task_runs WHERE session_id = ?",
        "DELETE FROM session_tasks WHERE session_id = ?",
        "DELETE FROM runner_resume_prompts WHERE session_id = ?",
        "DELETE FROM notice_outbox WHERE session_id = ?",
        "DELETE FROM relay_tokens WHERE session_id = ?",
    ] {
        let _ = delete_where_in_tx(tx, sql, session_id).await?;
    }
    let sessions = delete_where_in_tx(tx, "DELETE FROM sessions WHERE id = ?", session_id).await?;
    if sessions > 0 {
        // It stays deleted: an import of the old installation, which still
        // has it, reads this and leaves it alone (migration 0014).
        sqlx::query(
            "INSERT INTO deleted_sessions (session_id, deleted_at) VALUES (?, ?) \
             ON DUPLICATE KEY UPDATE deleted_at = VALUES(deleted_at)",
        )
        .bind(session_id)
        .bind(crate::store::now_ms())
        .execute(&mut **tx)
        .await?;
    }
    events += garbage_collect_orphaned_lineage_in_tx(tx).await?;
    Ok(ArchivedSessionPurge {
        sessions,
        events,
        event_heads,
        messages,
        message_search,
        session_state,
        tool_records,
        scratchlists,
        drafts,
        queue_items,
        turn_jobs,
        read_states,
        deleted_messages,
        turns,
        commands,
        files,
        file_uploads,
        observations,
    })
}

/// Garbage-collect events/cuts of deleted sessions that no live lineage cut
/// references any more (reference-counted `session_epoch_cuts` GC). Returns
/// the number of event rows removed.
async fn garbage_collect_orphaned_lineage_in_tx(tx: &mut Transaction<'_, MySql>) -> Result<u64> {
    let mut deleted_events = 0u64;
    for _ in 0..32 {
        let rows = sqlx::query(
            "SELECT DISTINCT t.session_id, t.epoch FROM ( \
               SELECT e.session_id, e.epoch FROM session_events e \
                 WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = e.session_id) \
               UNION \
               SELECT c.session_id, c.epoch FROM session_epoch_cuts c \
                 WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = c.session_id) \
             ) t",
        )
        .fetch_all(&mut **tx)
        .await?;
        let mut progress = false;
        for row in &rows {
            let sid: String = row.try_get("session_id")?;
            let epoch: i64 = row.try_get("epoch")?;
            let max_cut: Option<i64> = sqlx::query_scalar(
                "SELECT MAX(cutoff_seq) FROM session_epoch_cuts \
                 WHERE parent_session_id = ? AND parent_epoch = ?",
            )
            .bind(&sid)
            .bind(epoch)
            .fetch_one(&mut **tx)
            .await?;
            let keep = match max_cut {
                Some(cut) if cut > 0 => cut,
                _ => 0,
            };
            if keep > 0 {
                let res = sqlx::query(
                    "DELETE FROM session_events WHERE session_id = ? AND epoch = ? AND seq > ?",
                )
                .bind(&sid)
                .bind(epoch)
                .bind(keep)
                .execute(&mut **tx)
                .await?;
                if res.rows_affected() > 0 {
                    deleted_events += res.rows_affected();
                    progress = true;
                }
                sqlx::query("DELETE FROM session_event_heads WHERE session_id = ? AND epoch = ?")
                    .bind(&sid)
                    .bind(epoch)
                    .execute(&mut **tx)
                    .await?;
                continue;
            }
            let res = sqlx::query("DELETE FROM session_events WHERE session_id = ? AND epoch = ?")
                .bind(&sid)
                .bind(epoch)
                .execute(&mut **tx)
                .await?;
            if res.rows_affected() > 0 {
                deleted_events += res.rows_affected();
                progress = true;
            }
            let cut_del =
                sqlx::query("DELETE FROM session_epoch_cuts WHERE session_id = ? AND epoch = ?")
                    .bind(&sid)
                    .bind(epoch)
                    .execute(&mut **tx)
                    .await?;
            if cut_del.rows_affected() > 0 {
                progress = true;
            }
            sqlx::query("DELETE FROM session_event_heads WHERE session_id = ? AND epoch = ?")
                .bind(&sid)
                .bind(epoch)
                .execute(&mut **tx)
                .await?;
        }
        if !progress {
            break;
        }
    }
    Ok(deleted_events)
}
