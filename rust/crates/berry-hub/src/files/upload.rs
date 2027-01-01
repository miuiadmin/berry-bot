//! Simple and chunked file upload endpoints (`POST /api/v1/files`,
//! `POST /api/v1/files/uploads`, `PUT .../chunks/{index}`, `POST .../complete`,
//! `DELETE ...`).

use std::collections::HashMap;

use axum::Json;
use axum::body::Body;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::header::{CONTENT_LENGTH, CONTENT_TYPE};
use axum::http::{HeaderMap, StatusCode};
use berry_protocol::{
    AbortFileUploadResponse, CompleteFileUploadRequest, FileDto, InitFileUploadRequest,
    InitFileUploadResponse, UploadChunkResponse,
};
use berry_store::{NewFile, NewFileUpload};

use crate::blobs::{self, BlobError, UploadChunkSpec};
use crate::error::ApiError;
use crate::http::parse_json;
use crate::state::AppState;

use super::validation::{
    MAX_COMPLETE_BODY_BYTES, MAX_UPLOAD_CHUNKS, check_mime_allowed, fetch_upload_for_caller,
    normalize_mime, normalize_purpose, percent_decode, read_limited_body, require_file_uploader,
    resolve_expires_at, resolve_upload_target, validate_filename,
};

/// `POST /api/v1/files` -> 201 `FileDto`.
///
/// Raw request body = file bytes; `Content-Type` = MIME; `?filename=` or
/// `X-Berry-Filename` names the file. Accepts human clients AND session-scoped
/// agent tokens (pinned to their own namespace/session).
pub async fn upload_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Body,
) -> Result<(StatusCode, Json<FileDto>), ApiError> {
    let caller = require_file_uploader(&state, &headers).await?;
    let purpose = normalize_purpose(query.get("purpose").map(String::as_str))?;
    let ttl_seconds = query
        .get("ttlSeconds")
        .and_then(|s| s.trim().parse::<i64>().ok());
    let expires_at = resolve_expires_at(&purpose, ttl_seconds)?;
    let title = query
        .get("title")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let (namespace, session_id) = resolve_upload_target(
        &state,
        &caller,
        query.get("namespace").map(String::as_str),
        query.get("sessionId").map(String::as_str),
        None,
        &purpose,
    )
    .await?;
    let raw_filename = query
        .get("filename")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            headers
                .get("x-berry-filename")
                .and_then(|v| v.to_str().ok())
                .map(|s| {
                    let trimmed = s.trim();
                    percent_decode(trimmed).unwrap_or_else(|| trimmed.to_string())
                })
        })
        .unwrap_or_default();
    let filename = validate_filename(&raw_filename)?;
    let raw_content_type = headers.get(CONTENT_TYPE).and_then(|v| v.to_str().ok());
    let mime = normalize_mime(raw_content_type)?;
    check_mime_allowed(&state.config.upload_mime_allowlist, &mime)?;

    let max_upload = state.config.max_upload_bytes;
    if let Some(len) = headers
        .get(CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        && len > max_upload
    {
        return Err(ApiError::payload_too_large(
            "file_too_large",
            format!("file must be at most {max_upload} bytes"),
        ));
    }
    let bytes = read_limited_body(body, max_upload, "file_too_large").await?;
    let sha256 = blobs::sha256_hex(bytes.as_ref());
    let quota_guard = state.blobs.lock_quota().await;
    super::ensure_blob_quota(&state, &sha256, bytes.len() as u64).await?;
    let put = state.blobs.put_bytes(bytes.as_ref()).await.map_err(|err| {
        tracing::error!(error = %err, "blob write failed");
        ApiError::internal("failed to store file content")
    })?;
    drop(quota_guard);
    let new = NewFile {
        id: state.gen_id("file"),
        namespace,
        user_id: caller.user_id().map(str::to_string),
        session_id,
        filename,
        mime,
        size: bytes.len() as i64,
        sha256: put.sha256,
        purpose,
        source_machine_id: None,
        title,
        expires_at,
        metadata: None,
    };
    let row = state
        .store
        .insert_file(new)
        .await
        .map_err(ApiError::from_store)?;
    crate::activity::record_observation(
        &state,
        &row.namespace,
        row.session_id.as_deref(),
        None,
        "file.uploaded",
        Some(&row.filename),
        Some(serde_json::json!({
            "fileId": row.id,
            "size": row.size,
            "mime": row.mime,
            "purpose": row.purpose,
        })),
    )
    .await;
    super::record_file_transfer("upload");
    Ok((StatusCode::CREATED, Json(row.to_dto())))
}

fn parse_chunk_index(raw: &str) -> Result<i64, ApiError> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ApiError::bad_request(
            "upload_invalid_chunk",
            "chunk index must be a non-negative integer",
        ));
    }
    let index = raw.parse::<i64>().map_err(|_| {
        ApiError::bad_request("upload_invalid_chunk", "chunk index is out of range")
    })?;
    if index >= MAX_UPLOAD_CHUNKS {
        return Err(ApiError::bad_request(
            "upload_invalid_chunk",
            format!("chunk index must be below {MAX_UPLOAD_CHUNKS}"),
        ));
    }
    Ok(index)
}

fn parse_expected_sha(raw: Option<&str>) -> Result<Option<String>, ApiError> {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let normalized = raw.to_ascii_lowercase();
    if !blobs::is_valid_sha256(&normalized) {
        return Err(ApiError::bad_request(
            "invalid_request",
            "sha256 must be 64 lowercase hex characters",
        ));
    }
    Ok(Some(normalized))
}

/// `POST /api/v1/files/uploads` -> 201 `InitFileUploadResponse`.
pub async fn init_upload(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Result<Json<InitFileUploadRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<InitFileUploadResponse>), ApiError> {
    let caller = require_file_uploader(&state, &headers).await?;
    let req = parse_json(body)?;
    let filename = validate_filename(&req.filename)?;
    let mime = normalize_mime(req.mime.as_deref())?;
    check_mime_allowed(&state.config.upload_mime_allowlist, &mime)?;
    let purpose = normalize_purpose(req.purpose.as_deref())?;
    let expires_at = resolve_expires_at(&purpose, req.ttl_seconds)?;
    let title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let max_upload = state.config.max_upload_bytes;
    let chunk_size = state.config.upload_chunk_bytes.min(max_upload).max(1) as i64;
    let total_chunks = match req.size {
        Some(size) => {
            if size < 0 {
                return Err(ApiError::bad_request(
                    "invalid_request",
                    "size must not be negative",
                ));
            }
            if size as u64 > max_upload {
                return Err(ApiError::payload_too_large(
                    "file_too_large",
                    format!("file must be at most {max_upload} bytes"),
                ));
            }
            if size == 0 {
                Some(0)
            } else {
                let chunks = (size - 1) / chunk_size + 1;
                if chunks > MAX_UPLOAD_CHUNKS {
                    return Err(ApiError::bad_request(
                        "invalid_request",
                        format!("upload would require more than {MAX_UPLOAD_CHUNKS} chunks"),
                    ));
                }
                Some(chunks)
            }
        }
        None => None,
    };
    let expected_sha = parse_expected_sha(req.sha256.as_deref())?;
    let (namespace, session_id) = resolve_upload_target(
        &state,
        &caller,
        query.get("namespace").map(String::as_str),
        query.get("sessionId").map(String::as_str),
        req.session_id.as_deref(),
        &purpose,
    )
    .await?;
    let upload_id = state.gen_id("upl");
    let new = NewFileUpload {
        id: upload_id,
        namespace,
        user_id: caller.user_id().map(str::to_string),
        session_id,
        filename,
        mime,
        size: req.size,
        sha256: expected_sha,
        chunk_size,
        total_chunks,
        purpose,
        source_machine_id: None,
        title,
        expires_at,
    };
    let row = state
        .store
        .insert_file_upload(new)
        .await
        .map_err(ApiError::from_store)?;
    Ok((
        StatusCode::CREATED,
        Json(InitFileUploadResponse {
            upload_id: row.id,
            chunk_size: row.chunk_size,
            total_chunks: row.total_chunks,
            max_upload_bytes: max_upload as i64,
            status: row.status,
        }),
    ))
}

/// `PUT /api/v1/files/uploads/{id}/chunks/{index}` -> 200 `UploadChunkResponse`.
pub async fn upload_chunk(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((upload_id, index_raw)): Path<(String, String)>,
    body: Body,
) -> Result<Json<UploadChunkResponse>, ApiError> {
    let caller = require_file_uploader(&state, &headers).await?;
    let upload = fetch_upload_for_caller(&state, &caller, &upload_id).await?;
    match upload.status.as_str() {
        "uploading" => {}
        "aborted" => {
            return Err(ApiError::conflict(
                "upload_aborted",
                format!("upload {} was aborted", upload.id),
            ));
        }
        other => {
            return Err(ApiError::conflict(
                "upload_conflict",
                format!("upload {} is {other}", upload.id),
            ));
        }
    }
    let index = parse_chunk_index(&index_raw)?;
    let chunk_size = upload.chunk_size;
    let expected: Option<i64> = match upload.size {
        Some(total) => {
            let total_chunks = upload.total_chunks.unwrap_or(0);
            if index >= total_chunks {
                return Err(ApiError::bad_request(
                    "upload_invalid_chunk",
                    format!(
                        "chunk index {index} is out of range (upload has {total_chunks} chunks)"
                    ),
                ));
            }
            Some((total - index * chunk_size).min(chunk_size))
        }
        None => None,
    };
    if let Some(len) = headers
        .get(CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        && len > chunk_size as u64
    {
        return Err(ApiError::payload_too_large(
            "upload_chunk_too_large",
            format!("chunk must be at most {chunk_size} bytes"),
        ));
    }
    let bytes = read_limited_body(body, chunk_size as u64, "upload_chunk_too_large").await?;
    let len = bytes.len() as i64;
    match expected {
        Some(expected) => {
            if len > expected {
                return Err(ApiError::payload_too_large(
                    "upload_chunk_too_large",
                    format!("chunk {index} must be {expected} bytes"),
                ));
            }
            if len != expected {
                return Err(ApiError::bad_request(
                    "upload_invalid_chunk",
                    format!("chunk {index} must be {expected} bytes (got {len})"),
                ));
            }
        }
        None => {
            if len == 0 {
                return Err(ApiError::bad_request(
                    "upload_invalid_chunk",
                    format!("chunk {index} must not be empty"),
                ));
            }
        }
    }
    if upload.size.is_none() {
        let existing: i64 = state
            .store
            .list_upload_chunks(&upload.id)
            .await
            .map_err(ApiError::from_store)?
            .into_iter()
            .find(|chunk| chunk.chunk_index == index)
            .map(|chunk| chunk.size)
            .unwrap_or(0);
        let prospective = upload
            .received_bytes
            .saturating_sub(existing)
            .saturating_add(len);
        if prospective > state.config.max_upload_bytes as i64 {
            return Err(ApiError::payload_too_large(
                "file_too_large",
                format!(
                    "upload would exceed {} bytes",
                    state.config.max_upload_bytes
                ),
            ));
        }
    }
    let sha = blobs::sha256_hex(bytes.as_ref());
    state
        .blobs
        .put_chunk(&upload.id, index, bytes.as_ref())
        .await
        .map_err(|err| {
            tracing::error!(error = %err, upload_id = %upload.id, "failed to stage chunk");
            ApiError::internal("failed to store chunk")
        })?;
    let progress = state
        .store
        .record_upload_chunk(&upload.id, index, len, &sha)
        .await
        .map_err(ApiError::from_store)?;
    super::record_file_transfer("chunk");
    Ok(Json(UploadChunkResponse {
        upload_id: upload.id,
        chunk_index: index,
        size: len,
        received_chunks: progress.received_chunks,
        received_bytes: progress.received_bytes,
        total_chunks: upload.total_chunks,
    }))
}

/// `POST /api/v1/files/uploads/{id}/complete` -> 201 `FileDto`.
pub async fn complete_upload(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(upload_id): Path<String>,
    body: Body,
) -> Result<(StatusCode, Json<FileDto>), ApiError> {
    let caller = require_file_uploader(&state, &headers).await?;
    let upload = fetch_upload_for_caller(&state, &caller, &upload_id).await?;
    let raw_body = read_limited_body(body, MAX_COMPLETE_BODY_BYTES, "invalid_request").await?;
    let req: CompleteFileUploadRequest = if raw_body.is_empty() {
        CompleteFileUploadRequest::default()
    } else {
        serde_json::from_slice(&raw_body).map_err(|err| {
            ApiError::bad_request("invalid_request", format!("invalid JSON body: {err}"))
        })?
    };
    match upload.status.as_str() {
        "uploading" => {}
        "aborted" => {
            return Err(ApiError::conflict(
                "upload_aborted",
                format!("upload {} was aborted", upload.id),
            ));
        }
        other => {
            return Err(ApiError::conflict(
                "upload_conflict",
                format!("upload {} is {other}", upload.id),
            ));
        }
    }
    let body_sha = parse_expected_sha(req.sha256.as_deref())?;
    let expected_sha = match (upload.sha256.as_deref(), body_sha) {
        (Some(init), Some(body)) if init != body => {
            return Err(ApiError::bad_request(
                "invalid_request",
                "sha256 does not match the upload init value",
            ));
        }
        (Some(init), _) => Some(init.to_string()),
        (None, body) => body,
    };

    let chunks = state
        .store
        .list_upload_chunks(&upload.id)
        .await
        .map_err(ApiError::from_store)?;
    if let Some(total) = upload.size {
        let total_chunks = upload.total_chunks.unwrap_or(0);
        if chunks.len() as i64 != total_chunks {
            return Err(ApiError::conflict(
                "upload_incomplete",
                format!(
                    "upload {} has {} of {total_chunks} chunks",
                    upload.id,
                    chunks.len()
                ),
            ));
        }
        for (pos, chunk) in chunks.iter().enumerate() {
            if chunk.chunk_index != pos as i64 {
                return Err(ApiError::conflict(
                    "upload_incomplete",
                    format!("upload {} is missing chunk {pos}", upload.id),
                ));
            }
            let expected = (total - chunk.chunk_index * upload.chunk_size).min(upload.chunk_size);
            if chunk.size != expected {
                return Err(ApiError::conflict(
                    "upload_size_mismatch",
                    format!(
                        "chunk {} has size {} (expected {expected})",
                        chunk.chunk_index, chunk.size
                    ),
                ));
            }
        }
    } else {
        if chunks.is_empty() {
            return Err(ApiError::conflict(
                "upload_incomplete",
                format!("upload {} has no chunks", upload.id),
            ));
        }
        for (pos, chunk) in chunks.iter().enumerate() {
            if chunk.chunk_index != pos as i64 {
                return Err(ApiError::conflict(
                    "upload_incomplete",
                    format!("upload {} is missing chunk {pos}", upload.id),
                ));
            }
            if chunk.size <= 0 || chunk.size > upload.chunk_size {
                return Err(ApiError::bad_request(
                    "upload_invalid_chunk",
                    format!(
                        "chunk {} has size {} (must be 1..={})",
                        chunk.chunk_index, chunk.size, upload.chunk_size
                    ),
                ));
            }
            if pos + 1 < chunks.len() && chunk.size != upload.chunk_size {
                return Err(ApiError::bad_request(
                    "upload_invalid_chunk",
                    format!(
                        "non-final chunk {} must be {} bytes",
                        chunk.chunk_index, upload.chunk_size
                    ),
                ));
            }
        }
    }
    let total_size: i64 = chunks.iter().map(|c| c.size).sum();
    if let Some(total) = upload.size
        && total_size != total
    {
        return Err(ApiError::conflict(
            "upload_size_mismatch",
            format!(
                "upload {} content is {total_size} bytes (expected {total})",
                upload.id
            ),
        ));
    }
    if total_size as u64 > state.config.max_upload_bytes {
        return Err(ApiError::payload_too_large(
            "file_too_large",
            format!(
                "file must be at most {} bytes",
                state.config.max_upload_bytes
            ),
        ));
    }
    let assembled = {
        let specs: Vec<UploadChunkSpec<'_>> = chunks
            .iter()
            .map(|c| UploadChunkSpec {
                chunk_index: c.chunk_index,
                size: c.size,
                sha256: &c.sha256,
            })
            .collect();
        state
            .blobs
            .assemble_upload(&upload.id, &specs)
            .await
            .map_err(|err| match err {
                BlobError::ChunkMismatch(msg) => {
                    ApiError::conflict("upload_checksum_mismatch", msg)
                }
                other => {
                    tracing::error!(error = %other, upload_id = %upload.id, "chunk assembly failed");
                    ApiError::internal("failed to assemble uploaded chunks")
                }
            })?
    };
    if assembled.size != total_size {
        let _ = tokio::fs::remove_file(&assembled.temp_path).await;
        return Err(ApiError::conflict(
            "upload_size_mismatch",
            format!(
                "assembled size {} does not match recorded size {total_size}",
                assembled.size
            ),
        ));
    }
    if let Some(expected) = expected_sha.as_deref()
        && assembled.sha256 != expected
    {
        let _ = tokio::fs::remove_file(&assembled.temp_path).await;
        return Err(ApiError::conflict(
            "upload_checksum_mismatch",
            format!(
                "uploaded content sha256 {} does not match expected {expected}",
                assembled.sha256
            ),
        ));
    }
    let quota_guard = state.blobs.lock_quota().await;
    if let Err(err) =
        super::ensure_blob_quota(&state, &assembled.sha256, assembled.size as u64).await
    {
        let _ = tokio::fs::remove_file(&assembled.temp_path).await;
        return Err(err);
    }
    state
        .blobs
        .commit_temp(&assembled.temp_path, &assembled.sha256)
        .await
        .map_err(|err| {
            let _ = std::fs::remove_file(&assembled.temp_path);
            tracing::error!(error = %err, upload_id = %upload.id, "failed to commit assembled blob");
            ApiError::internal("failed to store file content")
        })?;
    drop(quota_guard);
    let new = NewFile {
        id: state.gen_id("file"),
        namespace: upload.namespace.clone(),
        user_id: upload.user_id.clone(),
        session_id: upload.session_id.clone(),
        filename: upload.filename.clone(),
        mime: upload.mime.clone(),
        size: assembled.size,
        sha256: assembled.sha256.clone(),
        purpose: upload.purpose.clone(),
        source_machine_id: upload.source_machine_id.clone(),
        title: upload.title.clone(),
        expires_at: upload.expires_at,
        metadata: None,
    };
    let row = state
        .store
        .complete_file_upload(&upload.id, new)
        .await
        .map_err(ApiError::from_store)?;
    let _ = state.blobs.remove_upload(&upload.id).await;
    super::record_file_transfer("complete");
    Ok((StatusCode::CREATED, Json(row.to_dto())))
}

/// `DELETE /api/v1/files/uploads/{id}` -> 200 `AbortFileUploadResponse`.
pub async fn abort_upload(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(upload_id): Path<String>,
) -> Result<Json<AbortFileUploadResponse>, ApiError> {
    let caller = require_file_uploader(&state, &headers).await?;
    let upload = fetch_upload_for_caller(&state, &caller, &upload_id).await?;
    if upload.status == "completed" {
        return Err(ApiError::conflict(
            "upload_conflict",
            format!("upload {} already completed", upload.id),
        ));
    }
    if upload.status == "uploading" {
        state
            .store
            .abort_file_upload(&upload.id)
            .await
            .map_err(ApiError::from_store)?;
    }
    if let Err(err) = state.blobs.remove_upload(&upload.id).await {
        tracing::warn!(error = %err, upload_id = %upload.id, "failed to remove staged chunks");
    }
    Ok(Json(AbortFileUploadResponse {
        upload_id: upload.id,
        state: "aborted".to_string(),
    }))
}
