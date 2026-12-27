//! File upload / download / attachment / scratchlist handlers (F-01..F-05).
//!
//! - `POST /api/v1/files` raw upload (`Content-Type` + `X-Berry-Filename`
//!   header or `?filename=`), stored content-addressed in `BlobStore` with
//!   metadata in the `files` table.
//! - Chunked upload: `POST /api/v1/files/uploads`, `PUT .../chunks/{index}`,
//!   `POST .../complete`, `DELETE ...` (abort).
//! - `GET /api/v1/files/{id}`, `GET .../content`, `GET /api/v1/files`,
//!   `DELETE /api/v1/files/{id}`.
//! - `GET|PUT /api/v1/sessions/{id}/scratchlist` (F-03 singleton draft).
//!
//! Auth + namespace rules mirror sessions: users are pinned to their own
//! namespace (cross-namespace files are reported as 404 `file_not_found` /
//! `upload_not_found`), Admin may act on any namespace. Filenames are metadata
//! only and never become filesystem paths; blob paths are derived solely from
//! validated SHA-256 digests / upload ids.

use std::collections::HashMap;

use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::header::{CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use berry_protocol::{
    AbortFileUploadResponse, AttachmentRef, CompleteFileUploadRequest, FileDto, FileListResponse,
    InitFileUploadRequest, InitFileUploadResponse, PutScratchlistRequest, ScratchlistResponse,
    UploadChunkResponse,
};
use berry_store::{FileFilter, FileRow, FileUploadRow, NewFile, NewFileUpload, SessionRow};
use serde_json::{Value, json};

use crate::auth::Caller;
use crate::blobs::{self, BlobError, UploadChunkSpec};
use crate::error::ApiError;
use crate::http::{
    fetch_session_for_caller, is_valid_namespace, parse_json, parse_limit, require_client,
};
use crate::state::{AppState, now_ms};

/// Maximum filename length in characters (matches `files.name VARCHAR(255)`).
const MAX_FILENAME_CHARS: usize = 255;
/// Maximum MIME string length (`files.mime VARCHAR(128)`).
const MAX_MIME_CHARS: usize = 128;
/// Maximum scratchlist content size in UTF-8 bytes (mirrors prompt 256 KiB).
const MAX_SCRATCHLIST_CONTENT_BYTES: usize = 256 * 1024;
/// Hard upper bound on chunk index / chunk count for unknown-size uploads.
const MAX_UPLOAD_CHUNKS: i64 = 10_000;
/// Maximum size of a complete-upload JSON body.
const MAX_COMPLETE_BODY_BYTES: u64 = 64 * 1024;

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

/// `true` when `id` looks like a hub-generated file id (`file_` + safe chars).
pub(crate) fn is_valid_file_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("file_") else {
        return false;
    };
    !rest.is_empty()
        && id.len() <= 64
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_valid_upload_id(id: &str) -> bool {
    id.starts_with("upl_") && blobs::is_valid_upload_id(id)
}

/// Validate a client filename: trimmed, 1..=255 chars, no control characters,
/// no `/` or `\`, not `.` / `..`. The filename is stored as metadata only.
pub(crate) fn validate_filename(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim();
    let chars = trimmed.chars().count();
    let invalid = chars == 0
        || chars > MAX_FILENAME_CHARS
        || trimmed == "."
        || trimmed == ".."
        || trimmed
            .chars()
            .any(|c| c.is_control() || c == '/' || c == '\\' || c == '\0');
    if invalid {
        return Err(ApiError::bad_request(
            "invalid_filename",
            format!(
                "filename must be 1-{MAX_FILENAME_CHARS} characters without control characters or path separators"
            ),
        ));
    }
    Ok(trimmed.to_string())
}

fn is_mime_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'!' | b'#'
                | b'$'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'-'
                | b'.'
                | b'^'
                | b'_'
                | b'`'
                | b'~'
        )
}

/// Normalize a `Content-Type` / `mime` value: strip parameters, lowercase, and
/// validate `type/subtype` syntax (≤128 chars). Missing/blank defaults to
/// `application/octet-stream`. Malformed values -> 400 `invalid_mime`.
pub(crate) fn normalize_mime(raw: Option<&str>) -> Result<String, ApiError> {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok("application/octet-stream".to_string());
    };
    let base = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let valid = !base.is_empty()
        && base.len() <= MAX_MIME_CHARS
        && base
            .split_once('/')
            .map(|(ty, sub)| {
                !ty.is_empty()
                    && !sub.is_empty()
                    && ty.bytes().all(is_mime_token_char)
                    && sub.bytes().all(is_mime_token_char)
            })
            .unwrap_or(false);
    if !valid {
        return Err(ApiError::bad_request(
            "invalid_mime",
            format!("mime must be a valid type/subtype of at most {MAX_MIME_CHARS} characters"),
        ));
    }
    Ok(base)
}

fn mime_matches(entry: &str, mime: &str) -> bool {
    if entry == "*" {
        return true;
    }
    if let Some(prefix) = entry.strip_suffix("/*") {
        return mime
            .split_once('/')
            .map(|(ty, _)| ty == prefix)
            .unwrap_or(false);
    }
    entry == mime
}

/// Enforce the configured MIME allow-list: 415 `unsupported_media_type`.
pub(crate) fn check_mime_allowed(allowlist: &[String], mime: &str) -> Result<(), ApiError> {
    if allowlist.iter().any(|entry| mime_matches(entry, mime)) {
        Ok(())
    } else {
        Err(ApiError::unsupported_media_type(
            "unsupported_media_type",
            format!("mime `{mime}` is not allowed"),
        ))
    }
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Decode percent-encoded UTF-8 (`%XX`); returns `None` when malformed.
pub(crate) fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// RFC 5987 percent-encoding for `Content-Disposition: filename*`.
fn percent_encode_rfc5987(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push_str(&format!("{b:02X}"));
        }
    }
    out
}

/// Build a CRLF-safe `Content-Disposition` value: an ASCII fallback `filename`
/// plus an RFC 5987 `filename*=UTF-8''...` carrying the original name.
fn content_disposition(disposition: &str, filename: &str) -> String {
    let fallback: String = filename
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '_' | '-' | '(' | ')' | '+') {
                c
            } else {
                '_'
            }
        })
        .take(MAX_FILENAME_CHARS)
        .collect();
    let fallback = fallback.trim();
    let fallback = if fallback.is_empty() {
        "file"
    } else {
        fallback
    };
    format!(
        "{disposition}; filename=\"{fallback}\"; filename*=UTF-8''{}",
        percent_encode_rfc5987(filename)
    )
}

// ---------------------------------------------------------------------------
// Namespace / upload target resolution
// ---------------------------------------------------------------------------

/// Namespace for a write by `caller`: users are pinned to their own namespace
/// (a different explicit `namespace` -> 403 `namespace_forbidden`); Admin uses
/// the requested namespace (validated) or `"default"`.
fn resolve_write_namespace(caller: &Caller, requested: Option<&str>) -> Result<String, ApiError> {
    let requested = requested.map(str::trim).filter(|s| !s.is_empty());
    match caller {
        Caller::Admin => {
            let namespace = requested.unwrap_or("default").to_string();
            if !is_valid_namespace(&namespace) {
                return Err(ApiError::bad_request(
                    "invalid_namespace",
                    "namespace must match [A-Za-z0-9_.-]{1,64}",
                ));
            }
            Ok(namespace)
        }
        Caller::User { namespace, .. } => {
            if let Some(req) = requested
                && req != namespace
            {
                return Err(ApiError::forbidden(
                    "namespace_forbidden",
                    format!("cannot use namespace {req}"),
                ));
            }
            Ok(namespace.clone())
        }
    }
}

/// Namespace filter for list endpoints: users are pinned to their namespace
/// (any query value ignored, matching sessions/machines list semantics);
/// Admin may filter by a validated namespace or omit it (all namespaces).
fn list_namespace_filter(
    caller: &Caller,
    requested: Option<&str>,
) -> Result<Option<String>, ApiError> {
    match caller {
        Caller::Admin => match requested.map(str::trim).filter(|s| !s.is_empty()) {
            Some(ns) => {
                if !is_valid_namespace(ns) {
                    return Err(ApiError::bad_request(
                        "invalid_namespace",
                        "namespace must match [A-Za-z0-9_.-]{1,64}",
                    ));
                }
                Ok(Some(ns.to_string()))
            }
            None => Ok(None),
        },
        Caller::User { namespace, .. } => Ok(Some(namespace.clone())),
    }
}

/// Resolve the upload target `(namespace, sessionId?)`. When a session is
/// given it must be accessible to the caller and its namespace wins (an
/// explicit conflicting `namespace` is rejected).
async fn resolve_upload_target(
    state: &AppState,
    caller: &Caller,
    query_namespace: Option<&str>,
    query_session: Option<&str>,
    body_session: Option<&str>,
) -> Result<(String, Option<String>), ApiError> {
    let qs = query_session.map(str::trim).filter(|s| !s.is_empty());
    let bs = body_session.map(str::trim).filter(|s| !s.is_empty());
    let session_id = match (qs, bs) {
        (Some(a), Some(b)) if a != b => {
            return Err(ApiError::bad_request(
                "invalid_request",
                "sessionId in query and body disagree",
            ));
        }
        (Some(a), _) => Some(a.to_string()),
        (None, Some(b)) => Some(b.to_string()),
        (None, None) => None,
    };
    let requested_ns = query_namespace.map(str::trim).filter(|s| !s.is_empty());
    if let Some(sid) = session_id {
        let session = fetch_session_for_caller(state, caller, &sid).await?;
        if let Some(req_ns) = requested_ns
            && req_ns != session.namespace
        {
            if caller.is_admin() {
                return Err(ApiError::bad_request(
                    "invalid_request",
                    format!("sessionId {sid} belongs to namespace {}", session.namespace),
                ));
            }
            return Err(ApiError::forbidden(
                "namespace_forbidden",
                format!("cannot use namespace {req_ns}"),
            ));
        }
        return Ok((session.namespace, Some(session.id)));
    }
    let namespace = resolve_write_namespace(caller, requested_ns)?;
    Ok((namespace, None))
}

// ---------------------------------------------------------------------------
// Attachment validation (prompt / scratchlist)
// ---------------------------------------------------------------------------

/// Build the projected user-message content JSON. Attachments add an optional
/// `attachments` array alongside `type`/`text` (existing shape unchanged when
/// there are none).
pub(crate) fn user_message_content(prompt: &str, attachments: &[AttachmentRef]) -> Value {
    if attachments.is_empty() {
        json!({"type": "text", "text": prompt})
    } else {
        json!({"type": "text", "text": prompt, "attachments": attachments})
    }
}

/// Validate attachment refs for `session`: each `fileId` must exist, live in
/// the session's namespace (otherwise 404 `file_not_found`), be complete,
/// and be either unbound (bound to this session here) or bound to this
/// session. Returns enriched refs carrying authoritative filename/mime/size.
/// Enforces `max_count` (0 = unlimited) and `max_attachment_bytes_per_prompt`
/// (0 = unlimited).
pub(crate) async fn resolve_attachments(
    state: &AppState,
    session: &SessionRow,
    raw: &[AttachmentRef],
    max_count: u64,
) -> Result<Vec<AttachmentRef>, ApiError> {
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    if max_count > 0 && raw.len() as u64 > max_count {
        return Err(ApiError::bad_request(
            "too_many_attachments",
            format!("at most {max_count} attachments are allowed"),
        ));
    }
    let max_bytes = state.config.max_attachment_bytes_per_prompt;
    // Pass 1: validate every ref and compute totals before any side effect
    // (so a rejected prompt never binds a file to the session).
    let mut files: Vec<FileRow> = Vec::with_capacity(raw.len());
    let mut total_bytes: u64 = 0;
    for item in raw {
        let file_id = item.file_id.trim();
        if file_id.is_empty() || !is_valid_file_id(file_id) {
            return Err(ApiError::not_found(
                "file_not_found",
                format!("file {file_id} not found"),
            ));
        }
        let Some(file) = state
            .store
            .get_file(file_id)
            .await
            .map_err(ApiError::from_store)?
        else {
            return Err(ApiError::not_found(
                "file_not_found",
                format!("file {file_id} not found"),
            ));
        };
        if file.namespace != session.namespace {
            return Err(ApiError::not_found(
                "file_not_found",
                format!("file {file_id} not found"),
            ));
        }
        if file.status != "complete" {
            return Err(ApiError::bad_request(
                "invalid_attachment",
                format!("file {file_id} is not complete"),
            ));
        }
        if let Some(bound) = file.session_id.as_deref()
            && bound != session.id
        {
            return Err(ApiError::bad_request(
                "invalid_attachment",
                format!("file {file_id} belongs to another session"),
            ));
        }
        total_bytes = total_bytes.saturating_add(file.size.max(0) as u64);
        if max_bytes > 0 && total_bytes > max_bytes {
            return Err(ApiError::bad_request(
                "attachments_too_large",
                format!("attachments must total at most {max_bytes} bytes"),
            ));
        }
        files.push(file);
    }
    // Pass 2: bind unbound files to this session and enrich the refs.
    let mut out = Vec::with_capacity(files.len());
    for file in files {
        if file.session_id.is_none() {
            state
                .store
                .bind_file_session(&file.id, &session.id)
                .await
                .map_err(ApiError::from_store)?;
        }
        out.push(AttachmentRef {
            file_id: file.id,
            filename: Some(file.filename),
            mime: Some(file.mime),
            size: Some(file.size),
            download_token: None,
        });
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Body helpers
// ---------------------------------------------------------------------------

fn is_length_limit(err: &str) -> bool {
    err.to_ascii_lowercase().contains("length limit")
}

/// Read a raw `Body` with an explicit byte limit. Over-limit -> 413 `code`.
pub(crate) async fn read_limited_body(
    body: Body,
    limit: u64,
    code: &str,
) -> Result<Bytes, ApiError> {
    let limit_usize = usize::try_from(limit).unwrap_or(usize::MAX);
    match axum::body::to_bytes(body, limit_usize).await {
        Ok(bytes) => Ok(bytes),
        Err(err) => {
            let msg = err.to_string();
            if is_length_limit(&msg) {
                Err(ApiError::payload_too_large(
                    code,
                    format!("request body exceeds {limit} bytes"),
                ))
            } else {
                Err(ApiError::bad_request(
                    "invalid_request",
                    format!("failed to read request body: {msg}"),
                ))
            }
        }
    }
}

// ---------------------------------------------------------------------------
// File records: get / list / delete / download
// ---------------------------------------------------------------------------

async fn fetch_file_for_caller(
    state: &AppState,
    caller: &Caller,
    id: &str,
) -> Result<FileRow, ApiError> {
    if !is_valid_file_id(id) {
        return Err(ApiError::not_found(
            "file_not_found",
            format!("file {id} not found"),
        ));
    }
    let Some(file) = state
        .store
        .get_file(id)
        .await
        .map_err(ApiError::from_store)?
    else {
        return Err(ApiError::not_found(
            "file_not_found",
            format!("file {id} not found"),
        ));
    };
    if !caller.can_access_namespace(&file.namespace) {
        return Err(ApiError::not_found(
            "file_not_found",
            format!("file {id} not found"),
        ));
    }
    Ok(file)
}

async fn fetch_upload_for_caller(
    state: &AppState,
    caller: &Caller,
    id: &str,
) -> Result<FileUploadRow, ApiError> {
    if !is_valid_upload_id(id) {
        return Err(ApiError::not_found(
            "upload_not_found",
            format!("upload {id} not found"),
        ));
    }
    let Some(upload) = state
        .store
        .get_file_upload(id)
        .await
        .map_err(ApiError::from_store)?
    else {
        return Err(ApiError::not_found(
            "upload_not_found",
            format!("upload {id} not found"),
        ));
    };
    if !caller.can_access_namespace(&upload.namespace) {
        return Err(ApiError::not_found(
            "upload_not_found",
            format!("upload {id} not found"),
        ));
    }
    Ok(upload)
}

/// `GET /api/v1/files/{id}` -> `{"file": FileDto}`.
pub async fn get_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let file = fetch_file_for_caller(&state, &caller, &id).await?;
    Ok(Json(json!({"file": file.to_dto()})))
}

/// `GET /api/v1/files?sessionId=&namespace=&limit=` -> `{files: [FileDto]}`.
pub async fn list_files(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<FileListResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let namespace = list_namespace_filter(&caller, query.get("namespace").map(String::as_str))?;
    let session_filter = query
        .get("sessionId")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut filtered_namespace = namespace;
    if let Some(sid) = &session_filter {
        let session = fetch_session_for_caller(&state, &caller, sid).await?;
        if caller.is_admin() {
            if let Some(ns) = &filtered_namespace
                && ns != &session.namespace
            {
                return Err(ApiError::bad_request(
                    "invalid_request",
                    format!("sessionId {sid} belongs to namespace {}", session.namespace),
                ));
            }
        } else {
            filtered_namespace = Some(session.namespace.clone());
        }
    }
    let limit = parse_limit(&query, 50);
    let rows = state
        .store
        .list_files(&FileFilter {
            namespace: filtered_namespace,
            session_id: session_filter,
            limit,
        })
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(FileListResponse {
        files: rows.iter().map(FileRow::to_dto).collect(),
    }))
}

/// `DELETE /api/v1/files/{id}` -> 204. Removes the metadata row; the blob is
/// removed when no other `files` row still references the same sha256
/// (dedupe reference count via `count_file_refs`).
pub async fn delete_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let file = fetch_file_for_caller(&state, &caller, &id).await?;
    let deleted = state
        .store
        .delete_file(&file.id)
        .await
        .map_err(ApiError::from_store)?;
    if !deleted {
        return Err(ApiError::not_found(
            "file_not_found",
            format!("file {id} not found"),
        ));
    }
    match state.store.count_file_refs(&file.sha256).await {
        Ok(0) => {
            if let Err(err) = state.blobs.remove(&file.sha256).await {
                tracing::warn!(error = %err, sha256 = %file.sha256, "failed to remove unreferenced blob");
            }
        }
        Ok(_) => {}
        Err(err) => {
            tracing::warn!(error = %err, sha256 = %file.sha256, "failed to count blob references");
        }
    }
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Download grants: how a runner fetches the attachments of a prompt
// ---------------------------------------------------------------------------

/// How long a grant is good after the hub sent the prompt its attachment
/// rides on, and how many are kept at most.
const DOWNLOAD_GRANT_MS: i64 = 15 * 60 * 1000;
const DOWNLOAD_GRANTS_KEPT: usize = 20_000;

/// One grant: the file it opens and when it stops doing so.
pub struct FileGrant {
    pub file_id: String,
    pub expires_at: i64,
}

/// A prompt's attachments as the runner they are sent to fetches them: each
/// with a grant of its own — a random bearer token, good for that file for a
/// quarter of an hour, kept in memory under its hash. `None` when the prompt
/// carries nothing.
pub(crate) fn with_download_grants(
    state: &AppState,
    attachments: &[AttachmentRef],
) -> Option<Vec<AttachmentRef>> {
    if attachments.is_empty() {
        return None;
    }
    let now = now_ms();
    let mut grants = state
        .file_grants
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if grants.len() >= DOWNLOAD_GRANTS_KEPT {
        grants.retain(|_, grant| grant.expires_at > now);
    }
    let granted = attachments
        .iter()
        .map(|attachment| {
            let token = crate::auth::generate_token();
            grants.insert(
                crate::auth::sha256_hex(&token),
                FileGrant {
                    file_id: attachment.file_id.clone(),
                    expires_at: now + DOWNLOAD_GRANT_MS,
                },
            );
            AttachmentRef {
                download_token: Some(token),
                ..attachment.clone()
            }
        })
        .collect();
    Some(granted)
}

/// Whether the request's bearer token is a live grant for the file `id`.
fn file_by_grant(state: &AppState, headers: &HeaderMap, id: &str) -> Option<()> {
    let token = crate::auth::bearer_from_headers(headers)?;
    let grants = state
        .file_grants
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let grant = grants.get(&crate::auth::sha256_hex(&token))?;
    (grant.file_id == id && grant.expires_at > now_ms()).then_some(())
}

/// `GET /api/v1/files/{id}/content`: raw bytes with `Content-Type` (stored
/// MIME), `Content-Length`, `Content-Disposition` (safe fallback + RFC 5987
/// filename*; `?inline=1` switches to `inline`), `X-Content-Type-Options:
/// nosniff` and `ETag: "<sha256>"`. A runner sent this file as a prompt's
/// attachment fetches it with the grant the hub gave it (as the bearer
/// token), for the grant's quarter of an hour; anyone else has to be a
/// client who may see the file.
pub async fn download_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Response, ApiError> {
    let file = match file_by_grant(&state, &headers, &id) {
        Some(()) => {
            let Some(file) = state
                .store
                .get_file(&id)
                .await
                .map_err(ApiError::from_store)?
            else {
                return Err(ApiError::not_found(
                    "file_not_found",
                    format!("file {id} not found"),
                ));
            };
            file
        }
        None => {
            let caller = require_client(&state, &headers).await?;
            fetch_file_for_caller(&state, &caller, &id).await?
        }
    };
    let bytes = match state.blobs.read_bytes(&file.sha256).await {
        Ok(Some(bytes)) => bytes,
        Ok(None) => {
            return Err(ApiError::not_found(
                "file_not_found",
                format!("content for file {id} is not available"),
            ));
        }
        Err(err) => {
            tracing::error!(error = %err, file_id = %file.id, "failed to read blob");
            return Err(ApiError::internal("failed to read file content"));
        }
    };
    let inline = query
        .get("inline")
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);
    let disposition =
        content_disposition(if inline { "inline" } else { "attachment" }, &file.filename);
    let content_type = HeaderValue::from_str(&file.mime)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));
    let disposition_value = HeaderValue::from_str(&disposition)
        .unwrap_or_else(|_| HeaderValue::from_static("attachment"));
    let etag = HeaderValue::from_str(&format!("\"{}\"", file.sha256))
        .unwrap_or_else(|_| HeaderValue::from_static("\"0\""));
    let length = HeaderValue::from_str(&bytes.len().to_string())
        .unwrap_or_else(|_| HeaderValue::from_static("0"));
    let mut resp = Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, content_type)
        .header(CONTENT_DISPOSITION, disposition_value)
        .header(CONTENT_LENGTH, length)
        .header("x-content-type-options", "nosniff")
        .header("etag", etag)
        .body(Body::from(bytes))
        .map_err(|_| ApiError::internal("failed to build download response"))?;
    resp.headers_mut().insert(
        "cache-control",
        HeaderValue::from_static("private, max-age=0"),
    );
    Ok(resp.into_response())
}

// ---------------------------------------------------------------------------
// Simple upload
// ---------------------------------------------------------------------------

/// `POST /api/v1/files` -> 201 `FileDto`.
///
/// Raw request body = file bytes; `Content-Type` = MIME (validated against
/// `upload_mime_allowlist`, 415 on reject); `?filename=` or
/// `X-Berry-Filename` header (percent-encoded UTF-8 accepted) names the file.
/// Optional `?sessionId=` binds the file to an accessible session (which also
/// determines its namespace). Body limit = `BERRY_MAX_UPLOAD_BYTES`
/// (413 `file_too_large`). Identical SHA-256 content reuses one blob.
pub async fn upload_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Body,
) -> Result<(StatusCode, Json<FileDto>), ApiError> {
    let caller = require_client(&state, &headers).await?;
    let (namespace, session_id) = resolve_upload_target(
        &state,
        &caller,
        query.get("namespace").map(String::as_str),
        query.get("sessionId").map(String::as_str),
        None,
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
    let put = state.blobs.put_bytes(bytes.as_ref()).await.map_err(|err| {
        tracing::error!(error = %err, "blob write failed");
        ApiError::internal("failed to store file content")
    })?;
    let new = NewFile {
        id: state.gen_id("file"),
        namespace,
        user_id: caller.user_id().map(str::to_string),
        session_id,
        filename,
        mime,
        size: bytes.len() as i64,
        sha256: put.sha256,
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
        })),
    )
    .await;
    Ok((StatusCode::CREATED, Json(row.to_dto())))
}

// ---------------------------------------------------------------------------
// Chunked upload
// ---------------------------------------------------------------------------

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
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    let filename = validate_filename(&req.filename)?;
    let mime = normalize_mime(req.mime.as_deref())?;
    check_mime_allowed(&state.config.upload_mime_allowlist, &mime)?;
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
    )
    .await?;
    let upload_id = state.gen_id("upl");
    let new = NewFileUpload {
        id: upload_id.clone(),
        namespace,
        user_id: caller.user_id().map(str::to_string),
        session_id,
        filename,
        mime,
        size: req.size,
        sha256: expected_sha,
        chunk_size,
        total_chunks,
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

/// `PUT /api/v1/files/uploads/{id}/chunks/{index}` -> 200
/// `UploadChunkResponse`. Raw chunk bytes; chunk size/position validated against
/// the upload's declared `size` / `chunkSize` (or for unknown-size uploads
/// against `chunkSize` with contiguous indexes enforced at complete).
pub async fn upload_chunk(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((upload_id, index_raw)): Path<(String, String)>,
    body: Body,
) -> Result<Json<UploadChunkResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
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
    // Unknown-size uploads: cap the prospective total (accounting for an
    // overwrite of a previously uploaded index) so staged chunks can never
    // exceed `BERRY_MAX_UPLOAD_BYTES` on disk.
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
///
/// Optional JSON body `{sha256?}`. Verifies every expected chunk is present
/// and contiguous, assembles them in order while verifying each chunk's
/// size/sha256, verifies the expected whole-file sha256 when given
/// (`upload_checksum_mismatch`), commits the blob content-addressed, inserts
/// the `files` row + marks the upload `completed` in one transaction, and
/// removes the staged chunks.
pub async fn complete_upload(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(upload_id): Path<String>,
    body: Body,
) -> Result<(StatusCode, Json<FileDto>), ApiError> {
    let caller = require_client(&state, &headers).await?;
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
    state
        .blobs
        .commit_temp(&assembled.temp_path, &assembled.sha256)
        .await
        .map_err(|err| {
            let _ = std::fs::remove_file(&assembled.temp_path);
            tracing::error!(error = %err, upload_id = %upload.id, "failed to commit assembled blob");
            ApiError::internal("failed to store file content")
        })?;
    let new = NewFile {
        id: state.gen_id("file"),
        namespace: upload.namespace.clone(),
        user_id: upload.user_id.clone(),
        session_id: upload.session_id.clone(),
        filename: upload.filename.clone(),
        mime: upload.mime.clone(),
        size: assembled.size,
        sha256: assembled.sha256.clone(),
        metadata: None,
    };
    let row = state
        .store
        .complete_file_upload(&upload.id, new)
        .await
        .map_err(ApiError::from_store)?;
    let _ = state.blobs.remove_upload(&upload.id).await;
    Ok((StatusCode::CREATED, Json(row.to_dto())))
}

/// `DELETE /api/v1/files/uploads/{id}` -> 200 `AbortFileUploadResponse`.
/// Idempotent on an already aborted upload; a completed upload -> 409
/// `upload_conflict`.
pub async fn abort_upload(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(upload_id): Path<String>,
) -> Result<Json<AbortFileUploadResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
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

// ---------------------------------------------------------------------------
// Scratchlist (F-03)
// ---------------------------------------------------------------------------

/// `GET /api/v1/sessions/{id}/scratchlist` -> `{scratchlist: ScratchlistDto |
/// null}`. Session must be accessible (cross-namespace -> 404
/// `session_not_found`).
pub async fn get_scratchlist(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
) -> Result<Json<ScratchlistResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let _session = fetch_session_for_caller(&state, &caller, &session_id).await?;
    let row = state
        .store
        .get_scratchlist(&session_id)
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(ScratchlistResponse {
        scratchlist: row.map(|r| r.to_dto()),
    }))
}

/// `PUT /api/v1/sessions/{id}/scratchlist` body `{content, attachments?}` ->
/// 200 `{scratchlist: ScratchlistDto}`. Content ≤ 256 KiB UTF-8 bytes;
/// attachments validated like prompt attachments (`max_scratchlist_attachments`,
/// total bytes cap, file existence/namespace/session binding).
pub async fn put_scratchlist(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    body: Result<Json<PutScratchlistRequest>, JsonRejection>,
) -> Result<Json<ScratchlistResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    let session = fetch_session_for_caller(&state, &caller, &session_id).await?;
    if req.content.len() > MAX_SCRATCHLIST_CONTENT_BYTES {
        return Err(ApiError::bad_request(
            "invalid_request",
            format!("content must be at most {MAX_SCRATCHLIST_CONTENT_BYTES} bytes"),
        ));
    }
    let attachments = resolve_attachments(
        &state,
        &session,
        &req.attachments,
        state.config.max_scratchlist_attachments,
    )
    .await?;
    let now = now_ms();
    let row = state
        .store
        .put_scratchlist(
            &session.id,
            &session.namespace,
            &req.content,
            &attachments,
            now,
        )
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(ScratchlistResponse {
        scratchlist: Some(row.to_dto()),
    }))
}
