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
