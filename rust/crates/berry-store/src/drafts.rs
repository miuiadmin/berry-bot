//! Session drafts: what the page's composer keeps for a session before it is
//! sent — several per session, each with the files it carries.

use serde_json::Value;
use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::store::{gen_id, now_ms};
use crate::{Result, Store, StoreError};

const DRAFT_COLUMNS: &str = "id, session_id, content, attachments, created_at, updated_at";

/// One draft of a session.
#[derive(Debug, Clone)]
pub struct DraftRow {
    pub id: String,
    pub session_id: String,
    pub content: String,
    /// A JSON array of `AttachmentRef` (`fileId`, `filename`, `mime`, `size`).
    pub attachments: Value,
    pub created_at: i64,
    pub updated_at: i64,
}

/// A draft as its caller states it.
#[derive(Debug, Clone)]
pub struct NewDraft {
    /// The caller's own id for the draft; one is generated when `None`.
    pub id: Option<String>,
    pub session_id: String,
    pub content: String,
    pub attachments: Value,
    /// When the caller wrote it; now when `None`.
    pub created_at: Option<i64>,
}

fn row_to_draft(row: &MySqlRow) -> Result<DraftRow> {
    let raw: Option<String> = row.try_get("attachments")?;
    let attachments = match raw {
        Some(raw) if !raw.trim().is_empty() => serde_json::from_str(&raw)?,
        _ => Value::Array(Vec::new()),
    };
    Ok(DraftRow {
        id: row.try_get("id")?,
        session_id: row.try_get("session_id")?,
        content: row.try_get("content")?,
        attachments,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

impl Store {
    /// A session's drafts, newest first — the order the page lists them in.
    pub async fn list_drafts(&self, session_id: &str) -> Result<Vec<DraftRow>> {
        let sql = format!(
            "SELECT {DRAFT_COLUMNS} FROM session_drafts WHERE session_id = ? ORDER BY created_at DESC, id DESC"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(row_to_draft).collect()
    }

    pub async fn get_draft(&self, id: &str) -> Result<Option<DraftRow>> {
        let sql = format!("SELECT {DRAFT_COLUMNS} FROM session_drafts WHERE id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_draft).transpose()
    }

    /// The sessions that keep a draft, in a namespace when one is named.
    pub async fn draft_session_ids(&self, namespace: Option<&str>) -> Result<Vec<String>> {
        let mut query = sqlx::query(
            "SELECT DISTINCT d.session_id FROM session_drafts d \
             JOIN sessions s ON s.id = d.session_id \
             WHERE (? IS NULL OR s.namespace = ?) ORDER BY d.session_id ASC",
        );
        query = query.bind(namespace).bind(namespace);
        let rows = query.fetch_all(&self.pool).await?;
        rows.iter()
            .map(|row| row.try_get("session_id").map_err(Into::into))
            .collect()
    }

    pub async fn count_drafts(&self, session_id: &str) -> Result<i64> {
        sqlx::query_scalar("SELECT COUNT(*) FROM session_drafts WHERE session_id = ?")
            .bind(session_id)
            .fetch_one(&self.pool)
            .await
            .map_err(Into::into)
    }

    /// Insert a draft. An id another draft already has is
    /// [`StoreError::Conflict`].
    pub async fn insert_draft(&self, new: NewDraft) -> Result<DraftRow> {
        let id = new
            .id
            .filter(|id| !id.trim().is_empty())
            .unwrap_or_else(|| gen_id("draft"));
        let attachments = serde_json::to_string(&new.attachments)?;
        let now = now_ms();
        let created_at = new.created_at.unwrap_or(now).clamp(0, now);
        let inserted = sqlx::query(
            "INSERT INTO session_drafts (id, session_id, content, attachments, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&new.session_id)
        .bind(&new.content)
        .bind(&attachments)
        .bind(created_at)
        .bind(now)
        .execute(&self.pool)
        .await;
        match inserted {
            Ok(_) => {}
            Err(sqlx::Error::Database(db)) if db.is_unique_violation() => {
                return Err(StoreError::Conflict(format!(
                    "draft {id} already exists"
                )));
            }
            Err(err) => return Err(err.into()),
        }
        self.get_draft(&id)
            .await?
            .ok_or_else(|| StoreError::Conflict("draft vanished after insert".into()))
    }

    /// Change what a draft says and what it carries; `None` leaves a field as
    /// it was. `Ok(None)` when there is no such draft.
    pub async fn update_draft(
        &self,
        id: &str,
        content: Option<&str>,
        attachments: Option<&Value>,
    ) -> Result<Option<DraftRow>> {
        let mut sets: Vec<&str> = Vec::new();
        if content.is_some() {
            sets.push("content = ?");
        }
        if attachments.is_some() {
            sets.push("attachments = ?");
        }
        if sets.is_empty() {
            return self.get_draft(id).await;
        }
        sets.push("updated_at = ?");
        let sql = format!("UPDATE session_drafts SET {} WHERE id = ?", sets.join(", "));
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
        if let Some(content) = content {
            query = query.bind(content);
        }
        if let Some(attachments) = attachments {
            query = query.bind(serde_json::to_string(attachments)?);
        }
        query = query.bind(now_ms()).bind(id);
        let done = query.execute(&self.pool).await?.rows_affected();
        if done == 0 {
            return Ok(None);
        }
        self.get_draft(id).await
    }

    /// Delete a draft; whether there was one.
    pub async fn delete_draft(&self, id: &str) -> Result<bool> {
        let done = sqlx::query("DELETE FROM session_drafts WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?
            .rows_affected();
        Ok(done > 0)
    }
}
