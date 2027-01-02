//! Time-limited public share links for delivered files (`file_share_links`).
//!
//! Only the SHA-256 hash of a share token is stored; the plaintext token is
//! returned to the creator once (`POST /api/v1/files/{id}/share`) and every
//! download validates expiry, revocation and the optional download cap.

use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::store::now_ms;
use crate::{Result, Store};

const SHARE_COLUMNS: &str = "id, file_id, namespace, created_by_user_id, token_hash, expires_at, max_downloads, download_count, revoked_at, created_at";

/// One persisted `file_share_links` row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileShareLinkRow {
    pub id: String,
    pub file_id: String,
    pub namespace: String,
    pub created_by_user_id: Option<String>,
    pub token_hash: String,
    pub expires_at: i64,
    pub max_downloads: Option<i64>,
    pub download_count: i64,
    pub revoked_at: Option<i64>,
    pub created_at: i64,
}

/// Input for [`Store::insert_file_share_link`].
#[derive(Debug, Clone)]
pub struct NewFileShareLink {
    pub id: String,
    pub file_id: String,
    pub namespace: String,
    pub created_by_user_id: Option<String>,
    pub token_hash: String,
    pub expires_at: i64,
    pub max_downloads: Option<i64>,
}

fn row_to_share(row: &MySqlRow) -> Result<FileShareLinkRow> {
    Ok(FileShareLinkRow {
        id: row.try_get("id")?,
        file_id: row.try_get("file_id")?,
        namespace: row.try_get("namespace")?,
        created_by_user_id: row.try_get("created_by_user_id")?,
        token_hash: row.try_get("token_hash")?,
        expires_at: row.try_get("expires_at")?,
        max_downloads: row.try_get("max_downloads")?,
        download_count: row.try_get::<i32, _>("download_count")? as i64,
        revoked_at: row.try_get("revoked_at")?,
        created_at: row.try_get("created_at")?,
    })
}

impl Store {
    /// Insert one share link; returns the stored row.
    pub async fn insert_file_share_link(&self, new: NewFileShareLink) -> Result<FileShareLinkRow> {
        let now = now_ms();
        sqlx::query(
            "INSERT INTO file_share_links \
             (id, file_id, namespace, created_by_user_id, token_hash, expires_at, max_downloads, \
              download_count, revoked_at, created_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)",
        )
        .bind(&new.id)
        .bind(&new.file_id)
        .bind(&new.namespace)
        .bind(&new.created_by_user_id)
        .bind(&new.token_hash)
        .bind(new.expires_at)
        .bind(new.max_downloads)
        .bind(now)
        .execute(&self.pool)
        .await?;
        self.get_file_share_link(&new.id)
            .await?
            .ok_or_else(|| crate::StoreError::Conflict("share link vanished after insert".into()))
    }

    pub async fn get_file_share_link(&self, id: &str) -> Result<Option<FileShareLinkRow>> {
        let sql = format!("SELECT {SHARE_COLUMNS} FROM file_share_links WHERE id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_share).transpose()
    }

    pub async fn get_file_share_link_by_token_hash(
        &self,
        token_hash: &str,
    ) -> Result<Option<FileShareLinkRow>> {
        let sql = format!("SELECT {SHARE_COLUMNS} FROM file_share_links WHERE token_hash = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(token_hash)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_share).transpose()
    }

    /// Share links for one file, newest first (`limit` clamped to `1..=200`).
    pub async fn list_file_share_links(
        &self,
        file_id: &str,
        limit: i64,
    ) -> Result<Vec<FileShareLinkRow>> {
        let sql = format!(
            "SELECT {SHARE_COLUMNS} FROM file_share_links WHERE file_id = ? \
             ORDER BY created_at DESC, id DESC LIMIT ?"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(file_id)
            .bind(limit.clamp(1, 200))
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(row_to_share).collect()
    }

    /// Atomically consume one download for a live share link. Returns `true`
    /// when the row was still active (`revoked_at IS NULL`, not expired, under
    /// `max_downloads`) and `download_count` was incremented.
    pub async fn consume_file_share_download(&self, id: &str, now: i64) -> Result<bool> {
        let res = sqlx::query(
            "UPDATE file_share_links \
             SET download_count = download_count + 1 \
             WHERE id = ? AND revoked_at IS NULL AND expires_at > ? \
               AND (max_downloads IS NULL OR download_count < max_downloads)",
        )
        .bind(id)
        .bind(now)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// Mark a share link revoked. Returns the refreshed row, or `None` when
    /// the link does not exist. Already-revoked links keep their first
    /// `revoked_at` (idempotent revoke).
    pub async fn revoke_file_share_link(
        &self,
        id: &str,
        now: i64,
    ) -> Result<Option<FileShareLinkRow>> {
        sqlx::query(
            "UPDATE file_share_links SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        )
        .bind(now)
        .bind(id)
        .execute(&self.pool)
        .await?;
        self.get_file_share_link(id).await
    }
}
