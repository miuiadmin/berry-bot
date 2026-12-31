//! Turns cut by a `resume` runner upgrade, kept until the machine's runner
//! comes back on the build that was asked for.
//!
//! A row is written when the upgrade cancels a running turn and is deleted
//! when its prompt is sent again (or when it is older than the resume window,
//! or when the turn no longer applies). Durable so a hub restart between the
//! cut and the new runner's `runner.hello` does not lose the prompts.

use berry_protocol::AttachmentRef;
use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::{Result, Store};

#[derive(Debug, Clone)]
pub struct RunnerResumeRow {
    pub resume_id: i64,
    pub machine_id: String,
    pub session_id: String,
    pub message_id: Option<String>,
    pub prompt: String,
    pub attachments: Vec<AttachmentRef>,
    pub target_sha256: String,
    pub created_at: i64,
}

const RUNNER_RESUME_COLUMNS: &str = "resume_id, machine_id, session_id, message_id, prompt, \
                                      attachments, target_sha256, created_at";

fn row_to_runner_resume(row: &MySqlRow) -> Result<RunnerResumeRow> {
    let raw: Option<String> = row.try_get("attachments")?;
    let attachments = raw
        .filter(|s| !s.trim().is_empty())
        .and_then(|s| serde_json::from_str::<Vec<AttachmentRef>>(&s).ok())
        .unwrap_or_default();
    Ok(RunnerResumeRow {
        resume_id: row.try_get("resume_id")?,
        machine_id: row.try_get("machine_id")?,
        session_id: row.try_get("session_id")?,
        message_id: row.try_get("message_id")?,
        prompt: row.try_get("prompt")?,
        attachments,
        target_sha256: row.try_get("target_sha256")?,
        created_at: row.try_get("created_at")?,
    })
}

impl Store {
    /// Remember a turn a `resume` upgrade cut: `(machine_id, session_id,
    /// message_id, prompt, attachments, target_sha256)`. One row per cut
    /// turn; the session's older cut rows (a previous upgrade that never
    /// completed) are dropped so one session holds one pending resume.
    #[allow(clippy::too_many_arguments)]
    pub async fn insert_runner_resume(
        &self,
        machine_id: &str,
        session_id: &str,
        message_id: Option<&str>,
        prompt: &str,
        attachments: &[AttachmentRef],
        target_sha256: &str,
        created_at: i64,
    ) -> Result<i64> {
        let attachments = if attachments.is_empty() {
            None
        } else {
            serde_json::to_string(attachments).ok()
        };
        let mut tx = self.pool.begin().await?;
        sqlx::query("DELETE FROM runner_resume_prompts WHERE session_id = ?")
            .bind(session_id)
            .execute(&mut *tx)
            .await?;
        let result = sqlx::query(
            "INSERT INTO runner_resume_prompts \
               (machine_id, session_id, message_id, prompt, attachments, target_sha256, created_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(machine_id)
        .bind(session_id)
        .bind(message_id)
        .bind(prompt)
        .bind(attachments)
        .bind(target_sha256)
        .bind(created_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(result.last_insert_id() as i64)
    }

    /// The cut turns waiting for a runner on `target_sha256`, oldest first.
    pub async fn list_runner_resumes(
        &self,
        machine_id: &str,
        target_sha256: &str,
    ) -> Result<Vec<RunnerResumeRow>> {
        let sql = format!(
            "SELECT {RUNNER_RESUME_COLUMNS} FROM runner_resume_prompts \
             WHERE machine_id = ? AND target_sha256 = ? ORDER BY resume_id ASC"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(machine_id)
            .bind(target_sha256)
            .fetch_all(&self.pool)
            .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(row_to_runner_resume(row)?);
        }
        Ok(out)
    }

    /// Drop the given resume rows (consumed or no longer applicable).
    pub async fn delete_runner_resumes(&self, ids: &[i64]) -> Result<u64> {
        if ids.is_empty() {
            return Ok(0);
        }
        let placeholders = vec!["?"; ids.len()].join(", ");
        let sql = format!("DELETE FROM runner_resume_prompts WHERE resume_id IN ({placeholders})");
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
        for id in ids {
            query = query.bind(id);
        }
        let result = query.execute(&self.pool).await?;
        Ok(result.rows_affected())
    }

    /// Drop every pending resume for a session (unified write fence: a
    /// history mutation makes a cut turn no longer applicable).
    pub async fn clear_runner_resumes_for_session(&self, session_id: &str) -> Result<u64> {
        let result = sqlx::query("DELETE FROM runner_resume_prompts WHERE session_id = ?")
            .bind(session_id)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected())
    }

    /// Forget cut turns older than `before` (the resume window passed).
    pub async fn prune_runner_resumes(&self, before: i64) -> Result<u64> {
        let result = sqlx::query("DELETE FROM runner_resume_prompts WHERE created_at < ?")
            .bind(before)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected())
    }

    /// Recent runner recovery/resume ledger entries for one machine (`HB-M1`),
    /// newest first.
    pub async fn list_machine_resumes(
        &self,
        machine_id: &str,
        limit: i64,
    ) -> Result<Vec<RunnerResumeRow>> {
        let cap = limit.clamp(1, 200);
        let sql = format!(
            "SELECT {RUNNER_RESUME_COLUMNS} FROM runner_resume_prompts \
             WHERE machine_id = ? ORDER BY created_at DESC LIMIT ?"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(machine_id)
            .bind(cap)
            .fetch_all(&self.read_pool)
            .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(row_to_runner_resume(row)?);
        }
        Ok(out)
    }
}
