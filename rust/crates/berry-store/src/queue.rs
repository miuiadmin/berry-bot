//! Durable per-session prompt queue (M3 B3b).
//!
//! FIFO order is the AUTO_INCREMENT `queue_id`. `(session_id,
//! client_message_id)` is unique: enqueueing the same client message id again
//! returns the already-queued row instead of inserting a duplicate.
//!
//! `pop_next_queued_prompt` removes the head under a `FOR UPDATE` lock inside a
//! transaction so concurrent callers never receive the same row twice.

use sqlx::Row;
use sqlx::mysql::MySqlRow;

use berry_protocol::AttachmentRef;

use crate::models::QueuedPromptRow;
use crate::{Result, Store};

const QUEUE_COLUMNS: &str =
    "queue_id, session_id, client_message_id, command_id, prompt, cwd, attachments, enqueued_at";

/// How many ids below a session's lowest are tried for a prompt put back at
/// the head of its queue before the prompt joins the tail.
const REQUEUE_HEAD_TRIES: u32 = 4;

fn row_to_queued_prompt(row: &MySqlRow) -> Result<QueuedPromptRow> {
    let raw: Option<String> = row.try_get("attachments")?;
    let attachments = raw
        .filter(|s| !s.trim().is_empty())
        .and_then(|s| serde_json::from_str::<Vec<AttachmentRef>>(&s).ok())
        .unwrap_or_default();
    Ok(QueuedPromptRow {
        queue_id: row.try_get("queue_id")?,
        session_id: row.try_get("session_id")?,
        client_message_id: row.try_get("client_message_id")?,
        command_id: row.try_get("command_id")?,
        prompt: row.try_get("prompt")?,
        cwd: row.try_get("cwd")?,
        attachments,
        enqueued_at: row.try_get("enqueued_at")?,
    })
}

fn attachments_json(attachments: &[AttachmentRef]) -> Option<String> {
    if attachments.is_empty() {
        None
    } else {
        serde_json::to_string(attachments).ok()
    }
}

impl Store {
    /// Enqueue a prompt idempotently on `(session_id, client_message_id)`.
    ///
    /// A new row gets the next AUTO_INCREMENT `queue_id` (FIFO tail). When a row
    /// for the same `(session_id, client_message_id)` already exists it is
    /// returned unchanged — the stored `command_id` / `prompt` / `queue_id`
    /// win.
    pub async fn enqueue_prompt(
        &self,
        session_id: &str,
        client_message_id: &str,
        command_id: &str,
        prompt: &str,
        cwd: Option<&str>,
        enqueued_at: i64,
    ) -> Result<QueuedPromptRow> {
        self.enqueue_prompt_with_attachments(
            session_id,
            client_message_id,
            command_id,
            prompt,
            cwd,
            &[],
            enqueued_at,
        )
        .await
    }

    /// Like [`Store::enqueue_prompt`], persisting validated attachment refs
    /// (F-05) alongside the queued prompt so a later dispatch can forward them.
    #[allow(clippy::too_many_arguments)]
    pub async fn enqueue_prompt_with_attachments(
        &self,
        session_id: &str,
        client_message_id: &str,
        command_id: &str,
        prompt: &str,
        cwd: Option<&str>,
        attachments: &[AttachmentRef],
        enqueued_at: i64,
    ) -> Result<QueuedPromptRow> {
        let attachments_json = attachments_json(attachments);
        sqlx::query(
            "INSERT INTO session_prompt_queue \
             (session_id, client_message_id, command_id, prompt, cwd, attachments, enqueued_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE queue_id = queue_id",
        )
        .bind(session_id)
        .bind(client_message_id)
        .bind(command_id)
        .bind(prompt)
        .bind(cwd)
        .bind(&attachments_json)
        .bind(enqueued_at)
        .execute(&self.pool)
        .await?;
        self.find_queued_prompt(session_id, client_message_id)
            .await?
            .ok_or_else(|| sqlx::Error::RowNotFound.into())
    }

    /// List a session's queued prompts in FIFO order (`queue_id` ascending).
    pub async fn list_queued_prompts(&self, session_id: &str) -> Result<Vec<QueuedPromptRow>> {
        let sql = format!(
            "SELECT {QUEUE_COLUMNS} FROM session_prompt_queue \
             WHERE session_id = ? ORDER BY queue_id ASC"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(row_to_queued_prompt).collect()
    }

    /// The head prompt of every session on `machine_id` whose durable queue
    /// is non-empty, oldest first. The hub's machine admission scheduler
    /// uses these to choose fairly across sessions when a runner advertises a
    /// turn capacity; a session's tail never overtakes its head.
    pub async fn queued_prompt_heads_for_machine(
        &self,
        machine_id: &str,
    ) -> Result<Vec<QueuedPromptRow>> {
        let sql = format!(
            "SELECT q.queue_id, q.session_id, q.client_message_id, q.command_id, \
                    q.prompt, q.cwd, q.attachments, q.enqueued_at \
             FROM session_prompt_queue q \
             JOIN sessions s ON s.id = q.session_id \
             WHERE s.machine_id = ? \
               AND q.queue_id = ( \
                   SELECT MIN(q2.queue_id) FROM session_prompt_queue q2 \
                   WHERE q2.session_id = q.session_id \
               ) \
             ORDER BY q.queue_id ASC"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(machine_id)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(row_to_queued_prompt).collect()
    }

    /// Every session that has at least one durable queued prompt — what the
    /// hub's queue reconciler walks so a prompt left behind by a dropped
    /// dispatch, a crash or an offline runner is handed out once one is
    /// there again.
    pub async fn sessions_with_queued_prompts(&self) -> Result<Vec<String>> {
        let rows = sqlx::query(
            "SELECT DISTINCT session_id FROM session_prompt_queue ORDER BY session_id ASC",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .iter()
            .filter_map(|row| row.try_get::<String, _>("session_id").ok())
            .collect())
    }

    /// Fetch one queued prompt by `(session_id, client_message_id)`.
    pub async fn find_queued_prompt(
        &self,
        session_id: &str,
        client_message_id: &str,
    ) -> Result<Option<QueuedPromptRow>> {
        let sql = format!(
            "SELECT {QUEUE_COLUMNS} FROM session_prompt_queue \
             WHERE session_id = ? AND client_message_id = ?"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .bind(client_message_id)
            .fetch_optional(&self.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row_to_queued_prompt(&row)?)),
            None => Ok(None),
        }
    }

    /// Delete one queued prompt. Returns `true` when a row was deleted.
    pub async fn delete_queued_prompt(
        &self,
        session_id: &str,
        client_message_id: &str,
    ) -> Result<bool> {
        let res = sqlx::query(
            "DELETE FROM session_prompt_queue WHERE session_id = ? AND client_message_id = ?",
        )
        .bind(session_id)
        .bind(client_message_id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// Peek at the queue head without removing it.
    pub async fn peek_next_queued_prompt(
        &self,
        session_id: &str,
    ) -> Result<Option<QueuedPromptRow>> {
        let sql = format!(
            "SELECT {QUEUE_COLUMNS} FROM session_prompt_queue \
             WHERE session_id = ? ORDER BY queue_id ASC LIMIT 1"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_optional(&self.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row_to_queued_prompt(&row)?)),
            None => Ok(None),
        }
    }

    /// Atomically pop the queue head (`SELECT ... FOR UPDATE` then `DELETE`
    /// inside one transaction). Concurrent callers are serialized by the row
    /// lock and never receive the same row twice.
    pub async fn pop_next_queued_prompt(
        &self,
        session_id: &str,
    ) -> Result<Option<QueuedPromptRow>> {
        let mut tx = self.pool.begin().await?;
        let sql = format!(
            "SELECT {QUEUE_COLUMNS} FROM session_prompt_queue \
             WHERE session_id = ? ORDER BY queue_id ASC LIMIT 1 FOR UPDATE"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(row) = row else {
            tx.commit().await?;
            return Ok(None);
        };
        let item = row_to_queued_prompt(&row)?;
        sqlx::query("DELETE FROM session_prompt_queue WHERE queue_id = ?")
            .bind(item.queue_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(Some(item))
    }

    /// Re-insert a previously popped row at its original position (explicit
    /// `queue_id`), used to restore the head when dispatch fails. Idempotent:
    /// an existing row with the same key is left untouched.
    pub async fn restore_queued_prompt(&self, item: &QueuedPromptRow) -> Result<()> {
        let attachments_json = attachments_json(&item.attachments);
        sqlx::query(
            "INSERT INTO session_prompt_queue \
             (queue_id, session_id, client_message_id, command_id, prompt, cwd, attachments, enqueued_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE queue_id = queue_id",
        )
        .bind(item.queue_id)
        .bind(&item.session_id)
        .bind(&item.client_message_id)
        .bind(&item.command_id)
        .bind(&item.prompt)
        .bind(&item.cwd)
        .bind(&attachments_json)
        .bind(item.enqueued_at)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Put a prompt back at the head of its session's queue, before whatever
    /// still waits there: one the hub handed out and no agent ever took, so by
    /// right the oldest of the session's prompts. Its id is below the
    /// session's lowest — negative once the positive ids are used up, which
    /// FIFO order takes no notice of and MySQL's auto-increment counter
    /// neither. An id another session's waiting row holds is stepped under;
    /// after [`REQUEUE_HEAD_TRIES`] of those the prompt joins the tail. A row
    /// already waiting for the same message is returned as it is.
    #[allow(clippy::too_many_arguments)]
    pub async fn requeue_prompt_first(
        &self,
        session_id: &str,
        client_message_id: &str,
        command_id: &str,
        prompt: &str,
        cwd: Option<&str>,
        attachments: &[AttachmentRef],
        enqueued_at: i64,
    ) -> Result<QueuedPromptRow> {
        if let Some(waiting) = self
            .find_queued_prompt(session_id, client_message_id)
            .await?
        {
            return Ok(waiting);
        }
        let lowest: Option<i64> = sqlx::query_scalar(
            "SELECT MIN(queue_id) FROM session_prompt_queue WHERE session_id = ?",
        )
        .bind(session_id)
        .fetch_one(&self.pool)
        .await?;
        let attachments_json = attachments_json(attachments);
        // Zero is not a position: MySQL reads it as "the next id". Below the
        // lowest is negative when the lowest is one, and so it is for a
        // session with nothing waiting.
        let mut queue_id = lowest.unwrap_or(1) - 1;
        if queue_id == 0 {
            queue_id = -1;
        }
        for _ in 0..REQUEUE_HEAD_TRIES {
            let res = sqlx::query(sqlx::AssertSqlSafe(
                "INSERT INTO session_prompt_queue \
                 (queue_id, session_id, client_message_id, command_id, prompt, cwd, attachments, enqueued_at) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            ))
            .bind(queue_id)
            .bind(session_id)
            .bind(client_message_id)
            .bind(command_id)
            .bind(prompt)
            .bind(cwd)
            .bind(&attachments_json)
            .bind(enqueued_at)
            .execute(&self.pool)
            .await;
            match res {
                Ok(_) => {
                    return self
                        .find_queued_prompt(session_id, client_message_id)
                        .await?
                        .ok_or_else(|| sqlx::Error::RowNotFound.into());
                }
                // The id is another session's waiting row's: the next one down.
                Err(sqlx::Error::Database(err)) if err.is_unique_violation() => queue_id -= 1,
                Err(err) => return Err(err.into()),
            }
        }
        self.enqueue_prompt_with_attachments(
            session_id,
            client_message_id,
            command_id,
            prompt,
            cwd,
            attachments,
            enqueued_at,
        )
        .await
    }

    /// Count a session's queued prompts.
    pub async fn count_queued_prompts(&self, session_id: &str) -> Result<i64> {
        let row = sqlx::query(
            "SELECT CAST(COUNT(*) AS SIGNED) AS n FROM session_prompt_queue WHERE session_id = ?",
        )
        .bind(session_id)
        .fetch_one(&self.pool)
        .await?;
        row.try_get("n").map_err(Into::into)
    }
}
