//! Files, chunked uploads and scratchlist repositories (F-01..F-05).
//!
//! Rows here are metadata only. File bytes live in the hub's content-addressed
//! blob store; `files.sha256` / `files.storage_key` hold the SHA-256 content
//! key and `files.name` holds the original filename (never used as a path).

use berry_protocol::AttachmentRef;
use serde_json::Value;
use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::models::{
    FileFilter, FileRow, FileUploadRow, NewFile, NewFileUpload, ScratchlistRow, UploadChunkRow,
    UploadProgress,
};
use crate::store::{gen_id, now_ms};
use crate::{Result, Store, StoreError};

const FILE_COLUMNS: &str = "id, namespace, user_id, session_id, name, mime, size, sha256, storage_key, status, purpose, source_machine_id, title, expires_at, pinned, metadata, created_at";

const UPLOAD_COLUMNS: &str = "id, namespace, user_id, session_id, filename, mime, size, sha256, chunk_size, total_chunks, received_chunks, received_bytes, status, purpose, source_machine_id, title, expires_at, created_at, updated_at";

const SCRATCHLIST_COLUMNS: &str = "id, session_id, namespace, content, attachments, updated_at";

fn row_to_file(row: &MySqlRow) -> Result<FileRow> {
    let metadata_raw: Option<String> = row.try_get("metadata")?;
    let metadata = match metadata_raw {
        Some(raw) if !raw.trim().is_empty() => Some(serde_json::from_str::<Value>(&raw)?),
        _ => None,
    };
    let pinned_raw: i8 = row.try_get("pinned").unwrap_or(0);
    Ok(FileRow {
        id: row.try_get("id")?,
        namespace: row.try_get("namespace")?,
        user_id: row.try_get("user_id")?,
        session_id: row.try_get("session_id")?,
        filename: row.try_get("name")?,
        mime: row.try_get("mime")?,
        size: row.try_get("size")?,
        sha256: row.try_get("sha256")?,
        storage_key: row.try_get("storage_key")?,
        status: row.try_get("status")?,
        purpose: row
            .try_get::<String, _>("purpose")
            .unwrap_or_else(|_| "user_upload".to_string()),
        source_machine_id: row.try_get("source_machine_id").unwrap_or(None),
        title: row.try_get("title").unwrap_or(None),
        expires_at: row.try_get("expires_at").unwrap_or(None),
        pinned: pinned_raw != 0,
        metadata,
        created_at: row.try_get("created_at")?,
    })
}

fn row_to_upload(row: &MySqlRow) -> Result<FileUploadRow> {
    Ok(FileUploadRow {
        id: row.try_get("id")?,
        namespace: row.try_get("namespace")?,
        user_id: row.try_get("user_id")?,
        session_id: row.try_get("session_id")?,
        filename: row.try_get("filename")?,
        mime: row.try_get("mime")?,
        size: row.try_get("size")?,
        sha256: row.try_get("sha256")?,
        chunk_size: row.try_get("chunk_size")?,
        total_chunks: row.try_get("total_chunks")?,
        received_chunks: row.try_get("received_chunks")?,
        received_bytes: row.try_get("received_bytes")?,
        status: row.try_get("status")?,
        purpose: row
            .try_get::<String, _>("purpose")
            .unwrap_or_else(|_| "user_upload".to_string()),
        source_machine_id: row.try_get("source_machine_id").unwrap_or(None),
        title: row.try_get("title").unwrap_or(None),
        expires_at: row.try_get("expires_at").unwrap_or(None),
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn row_to_scratchlist(row: &MySqlRow) -> Result<ScratchlistRow> {
    let raw: String = row.try_get("attachments")?;
    let attachments = if raw.trim().is_empty() {
        Vec::new()
    } else {
        serde_json::from_str::<Vec<AttachmentRef>>(&raw).unwrap_or_default()
    };
    Ok(ScratchlistRow {
        id: row.try_get("id")?,
        session_id: row.try_get("session_id")?,
        namespace: row.try_get("namespace")?,
        content: row.try_get("content")?,
        attachments,
        updated_at: row.try_get("updated_at")?,
    })
}

impl Store {
    // ---- files -----------------------------------------------------------

    /// Insert a completed file record. Returns the stored row.
    pub async fn insert_file(&self, new: NewFile) -> Result<FileRow> {
        let now = now_ms();
        let metadata_json = match &new.metadata {
            Some(v) => Some(serde_json::to_string(v)?),
            None => None,
        };
        let purpose = if new.purpose.trim().is_empty() {
            "user_upload"
        } else {
            new.purpose.as_str()
        };
        sqlx::query(
            "INSERT INTO files \
             (id, namespace, user_id, session_id, name, mime, size, sha256, storage_key, status, \
              purpose, source_machine_id, title, expires_at, pinned, metadata, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'complete', ?, ?, ?, ?, 0, ?, ?, ?)",
        )
        .bind(&new.id)
        .bind(&new.namespace)
        .bind(&new.user_id)
        .bind(&new.session_id)
        .bind(&new.filename)
        .bind(&new.mime)
        .bind(new.size)
        .bind(&new.sha256)
        .bind(&new.sha256)
        .bind(purpose)
        .bind(&new.source_machine_id)
        .bind(&new.title)
        .bind(new.expires_at)
        .bind(&metadata_json)
        .bind(now)
        .bind(now)
        .execute(&self.pool)
        .await?;
        self.get_file(&new.id)
            .await?
            .ok_or_else(|| StoreError::Conflict("file vanished after insert".into()))
    }

    pub async fn get_file(&self, id: &str) -> Result<Option<FileRow>> {
        let sql = format!("SELECT {FILE_COLUMNS} FROM files WHERE id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row_to_file(&row)?)),
            None => Ok(None),
        }
    }

    /// List files newest first (`created_at DESC, id DESC`), optionally scoped
    /// to a namespace, session and/or purpose.
    pub async fn list_files(&self, filter: &FileFilter) -> Result<Vec<FileRow>> {
        let limit = filter.limit.clamp(1, 500);
        let mut conds: Vec<&str> = Vec::new();
        if filter.namespace.is_some() {
            conds.push("namespace = ?");
        }
        if filter.session_id.is_some() {
            conds.push("session_id = ?");
        }
        if filter.purpose.is_some() {
            conds.push("purpose = ?");
        }
        let where_clause = if conds.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", conds.join(" AND "))
        };
        let sql = format!(
            "SELECT {FILE_COLUMNS} FROM files{where_clause} ORDER BY created_at DESC, id DESC LIMIT ?"
        );
        let mut q = sqlx::query(sqlx::AssertSqlSafe(sql));
        if let Some(ns) = filter.namespace.as_deref() {
            q = q.bind(ns);
        }
        if let Some(sid) = filter.session_id.as_deref() {
            q = q.bind(sid);
        }
        if let Some(purpose) = filter.purpose.as_deref() {
            q = q.bind(purpose);
        }
        let rows = q.bind(limit).fetch_all(&self.pool).await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(row_to_file(&row)?);
        }
        Ok(out)
    }

    /// Update mutable file metadata (`pinned`, `title`, `expires_at`, `purpose`,
    /// `session_id`). Returns the refreshed row or `None` if not found.
    pub async fn update_file_meta(
        &self,
        id: &str,
        pinned: Option<bool>,
        title: Option<Option<&str>>,
        expires_at: Option<Option<i64>>,
        purpose: Option<&str>,
        session_id: Option<&str>,
    ) -> Result<Option<FileRow>> {
        let Some(existing) = self.get_file(id).await? else {
            return Ok(None);
        };
        let new_pinned: i8 = if pinned.unwrap_or(existing.pinned) {
            1
        } else {
            0
        };
        let new_title: Option<String> = match title {
            Some(v) => v.map(str::to_string),
            None => existing.title,
        };
        let new_expires: Option<i64> = match expires_at {
            Some(v) => v,
            None => existing.expires_at,
        };
        let new_purpose = purpose.unwrap_or(&existing.purpose);
        let new_session = session_id.map(str::to_string).or(existing.session_id);
        sqlx::query(
            "UPDATE files SET pinned = ?, title = ?, expires_at = ?, purpose = ?, session_id = ?, updated_at = ? WHERE id = ?",
        )
        .bind(new_pinned)
        .bind(&new_title)
        .bind(new_expires)
        .bind(new_purpose)
        .bind(&new_session)
        .bind(now_ms())
        .bind(id)
        .execute(&self.pool)
        .await?;
        self.get_file(id).await
    }

    /// Delete up to `limit` unpinned files whose `expires_at <= now_ms`.
    /// Returns the removed `(file_id, sha256)` pairs so the caller can reclaim
    /// unreferenced blobs.
    pub async fn prune_expired_files(
        &self,
        now_ms_val: i64,
        limit: i64,
    ) -> Result<Vec<(String, String)>> {
        let rows = sqlx::query(
            "SELECT id, sha256 FROM files \
             WHERE pinned = 0 AND expires_at IS NOT NULL AND expires_at <= ? \
             ORDER BY expires_at ASC LIMIT ?",
        )
        .bind(now_ms_val)
        .bind(limit.clamp(1, 5000))
        .fetch_all(&self.pool)
        .await?;
        let mut deleted = Vec::with_capacity(rows.len());
        for row in rows {
            let id: String = row.try_get("id")?;
            let sha256: String = row.try_get("sha256")?;
            if self.delete_file(&id).await? {
                deleted.push((id, sha256));
            }
        }
        Ok(deleted)
    }

    /// Delete a file record. Returns `true` when a row was removed.
    pub async fn delete_file(&self, id: &str) -> Result<bool> {
        let res = sqlx::query("DELETE FROM files WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }

    /// Count how many `files` rows still point at the same SHA-256 blob
    /// (dedupe reference count; `0` means the blob can be removed).
    pub async fn count_file_refs(&self, sha256: &str) -> Result<i64> {
        let row = sqlx::query("SELECT CAST(COUNT(*) AS SIGNED) AS cnt FROM files WHERE sha256 = ?")
            .bind(sha256)
            .fetch_one(&self.pool)
            .await?;
        row.try_get("cnt").map_err(Into::into)
    }

    /// Bind a session-unbound file to `session_id` (`session_id IS NULL`
    /// only). Returns `true` when the row was updated.
    pub async fn bind_file_session(&self, id: &str, session_id: &str) -> Result<bool> {
        let res = sqlx::query(
            "UPDATE files SET session_id = ?, updated_at = ? WHERE id = ? AND session_id IS NULL",
        )
        .bind(session_id)
        .bind(now_ms())
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    // ---- chunked uploads -------------------------------------------------

    pub async fn insert_file_upload(&self, new: NewFileUpload) -> Result<FileUploadRow> {
        let now = now_ms();
        let purpose = if new.purpose.trim().is_empty() {
            "user_upload"
        } else {
            new.purpose.as_str()
        };
        sqlx::query(
            "INSERT INTO file_uploads \
             (id, namespace, user_id, session_id, filename, mime, size, sha256, chunk_size, total_chunks, \
              received_chunks, received_bytes, status, purpose, source_machine_id, title, expires_at, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'uploading', ?, ?, ?, ?, ?, ?)",
        )
        .bind(&new.id)
        .bind(&new.namespace)
        .bind(&new.user_id)
        .bind(&new.session_id)
        .bind(&new.filename)
        .bind(&new.mime)
        .bind(new.size)
        .bind(&new.sha256)
        .bind(new.chunk_size)
        .bind(new.total_chunks)
        .bind(purpose)
        .bind(&new.source_machine_id)
        .bind(&new.title)
        .bind(new.expires_at)
        .bind(now)
        .bind(now)
        .execute(&self.pool)
        .await?;
        self.get_file_upload(&new.id)
            .await?
            .ok_or_else(|| StoreError::Conflict("upload vanished after insert".into()))
    }

    pub async fn get_file_upload(&self, id: &str) -> Result<Option<FileUploadRow>> {
        let sql = format!("SELECT {UPLOAD_COLUMNS} FROM file_uploads WHERE id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row_to_upload(&row)?)),
            None => Ok(None),
        }
    }

    /// Upsert one chunk row and refresh the upload's cumulative counters in a
    /// single transaction (the upload row is locked `FOR UPDATE`). Returns the
    /// updated progress. A missing upload is [`StoreError::UploadNotFound`];
    /// a non-`uploading` upload is [`StoreError::UploadConflict`].
    pub async fn record_upload_chunk(
        &self,
        upload_id: &str,
        chunk_index: i64,
        size: i64,
        sha256: &str,
    ) -> Result<UploadProgress> {
        let now = now_ms();
        let mut tx = self.pool.begin().await?;
        let status: Option<String> =
            sqlx::query_scalar("SELECT status FROM file_uploads WHERE id = ? FOR UPDATE")
                .bind(upload_id)
                .fetch_optional(&mut *tx)
                .await?;
        match status {
            None => return Err(StoreError::UploadNotFound(upload_id.to_string())),
            Some(s) if s != "uploading" => {
                return Err(StoreError::UploadConflict(format!(
                    "upload {upload_id} is {s}"
                )));
            }
            Some(_) => {}
        }
        sqlx::query(
            "INSERT INTO file_upload_chunks (upload_id, chunk_index, size, sha256, created_at) \
             VALUES (?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE size = VALUES(size), sha256 = VALUES(sha256), created_at = VALUES(created_at)",
        )
        .bind(upload_id)
        .bind(chunk_index)
        .bind(size)
        .bind(sha256)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        let row = sqlx::query(
            "SELECT CAST(COUNT(*) AS SIGNED) AS cnt, CAST(COALESCE(SUM(size), 0) AS SIGNED) AS total \
             FROM file_upload_chunks WHERE upload_id = ?",
        )
        .bind(upload_id)
        .fetch_one(&mut *tx)
        .await?;
        let received_chunks: i64 = row.try_get("cnt")?;
        let received_bytes: i64 = row.try_get("total")?;
        sqlx::query(
            "UPDATE file_uploads SET received_chunks = ?, received_bytes = ?, updated_at = ? WHERE id = ?",
        )
        .bind(received_chunks)
        .bind(received_bytes)
        .bind(now)
        .bind(upload_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(UploadProgress {
            received_chunks,
            received_bytes,
        })
    }

    /// List a upload's recorded chunks ordered by index ascending.
    pub async fn list_upload_chunks(&self, upload_id: &str) -> Result<Vec<UploadChunkRow>> {
        let rows = sqlx::query(
            "SELECT chunk_index, size, sha256 FROM file_upload_chunks \
             WHERE upload_id = ? ORDER BY chunk_index ASC",
        )
        .bind(upload_id)
        .fetch_all(&self.pool)
        .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(UploadChunkRow {
                chunk_index: row.try_get("chunk_index")?,
                size: row.try_get("size")?,
                sha256: row.try_get("sha256")?,
            });
        }
        Ok(out)
    }

    /// Finalize a chunked upload: insert the completed `files` row, clear the
    /// chunk rows and mark the upload `completed` in one transaction.
    pub async fn complete_file_upload(&self, upload_id: &str, new: NewFile) -> Result<FileRow> {
        let now = now_ms();
        let mut tx = self.pool.begin().await?;
        let status: Option<String> =
            sqlx::query_scalar("SELECT status FROM file_uploads WHERE id = ? FOR UPDATE")
                .bind(upload_id)
                .fetch_optional(&mut *tx)
                .await?;
        match status {
            None => return Err(StoreError::UploadNotFound(upload_id.to_string())),
            Some(s) if s != "uploading" => {
                return Err(StoreError::UploadConflict(format!(
                    "upload {upload_id} is {s}"
                )));
            }
            Some(_) => {}
        }
        let metadata_json = match &new.metadata {
            Some(v) => Some(serde_json::to_string(v)?),
            None => None,
        };
        let purpose = if new.purpose.trim().is_empty() {
            "user_upload"
        } else {
            new.purpose.as_str()
        };
        sqlx::query(
            "INSERT INTO files \
             (id, namespace, user_id, session_id, name, mime, size, sha256, storage_key, status, \
              purpose, source_machine_id, title, expires_at, pinned, metadata, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'complete', ?, ?, ?, ?, 0, ?, ?, ?)",
        )
        .bind(&new.id)
        .bind(&new.namespace)
        .bind(&new.user_id)
        .bind(&new.session_id)
        .bind(&new.filename)
        .bind(&new.mime)
        .bind(new.size)
        .bind(&new.sha256)
        .bind(&new.sha256)
        .bind(purpose)
        .bind(&new.source_machine_id)
        .bind(&new.title)
        .bind(new.expires_at)
        .bind(&metadata_json)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM file_upload_chunks WHERE upload_id = ?")
            .bind(upload_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE file_uploads SET status = 'completed', updated_at = ? WHERE id = ?")
            .bind(now)
            .bind(upload_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        self.get_file(&new.id)
            .await?
            .ok_or_else(|| StoreError::Conflict("file vanished after upload complete".into()))
    }

    /// Abort a chunked upload (idempotent on an already aborted upload).
    /// A missing upload is [`StoreError::UploadNotFound`]; a completed upload
    /// is [`StoreError::UploadConflict`].
    pub async fn abort_file_upload(&self, upload_id: &str) -> Result<()> {
        let now = now_ms();
        let mut tx = self.pool.begin().await?;
        let status: Option<String> =
            sqlx::query_scalar("SELECT status FROM file_uploads WHERE id = ? FOR UPDATE")
                .bind(upload_id)
                .fetch_optional(&mut *tx)
                .await?;
        match status {
            None => return Err(StoreError::UploadNotFound(upload_id.to_string())),
            Some(s) if s == "completed" => {
                return Err(StoreError::UploadConflict(format!(
                    "upload {upload_id} already completed"
                )));
            }
            Some(_) => {}
        }
        sqlx::query("DELETE FROM file_upload_chunks WHERE upload_id = ?")
            .bind(upload_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "UPDATE file_uploads SET status = 'aborted', received_chunks = 0, received_bytes = 0, \
             updated_at = ? WHERE id = ?",
        )
        .bind(now)
        .bind(upload_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    // ---- scratchlist -----------------------------------------------------

    pub async fn get_scratchlist(&self, session_id: &str) -> Result<Option<ScratchlistRow>> {
        let sql =
            format!("SELECT {SCRATCHLIST_COLUMNS} FROM session_scratchlist WHERE session_id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_optional(&self.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row_to_scratchlist(&row)?)),
            None => Ok(None),
        }
    }

    /// Upsert the singleton scratchlist row for `session_id`.
    pub async fn put_scratchlist(
        &self,
        session_id: &str,
        namespace: &str,
        content: &str,
        attachments: &[AttachmentRef],
        updated_at: i64,
    ) -> Result<ScratchlistRow> {
        let id = gen_id("scr");
        let attachments_json = serde_json::to_string(attachments)?;
        sqlx::query(
            "INSERT INTO session_scratchlist (id, session_id, namespace, content, attachments, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE namespace = VALUES(namespace), content = VALUES(content), \
             attachments = VALUES(attachments), updated_at = VALUES(updated_at)",
        )
        .bind(&id)
        .bind(session_id)
        .bind(namespace)
        .bind(content)
        .bind(&attachments_json)
        .bind(updated_at)
        .execute(&self.pool)
        .await?;
        self.get_scratchlist(session_id)
            .await?
            .ok_or_else(|| StoreError::Conflict("scratchlist vanished after upsert".into()))
    }
}
