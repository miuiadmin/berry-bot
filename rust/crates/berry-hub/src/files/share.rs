//! Time-limited, revocable public share links for delivered files
//! (P11 Phase 3 / `2.2-W2-07`).
//!
//! * `POST   /api/v1/files/{id}/share` -> create a link (plaintext token shown once)
//! * `GET    /api/v1/files/{id}/shares` -> list link metadata (never the token)
//! * `DELETE /api/v1/files/{id}/share/{shareId}` -> revoke a link
//! * `GET    /api/v1/files/{id}/share-audit` -> audit trail (`hub_audit`)
//! * `GET    /s/{token}` -> public streaming download (Range 206 supported)
//!
//! Scope limits: the link is bound to one file + namespace, defaults to 24h,
//! is capped at 7 days (and never outlives the file's own `expires_at`), and
//! may set a `maxDownloads` cap. Only `sha256(token)` is stored.

use std::collections::HashMap;

use axum::Json;
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use berry_protocol::{
    CreateFileShareRequest, CreateFileShareResponse, FileShareAuditResponse, FileShareLinkDto,
    FileShareLinkResponse, FileShareListResponse, HubAuditDto,
};
use berry_store::{FileRow, FileShareLinkRow, NewFileShareLink};
use serde_json::json;

use crate::error::ApiError;
use crate::http::{parse_limit, require_client};
use crate::state::{AppState, now_ms};

use super::download::serve_file_content;
use super::validation::{fetch_file_for_caller, read_limited_body};

/// Default share link lifetime (24 hours).
const DEFAULT_SHARE_TTL_SECS: i64 = 24 * 60 * 60;
/// Maximum share link lifetime (7 days).
const MAX_SHARE_TTL_SECS: i64 = 7 * 24 * 60 * 60;
/// Maximum optional download cap (`maxDownloads`).
const MAX_SHARE_DOWNLOADS: i64 = 100_000;
/// Maximum JSON body accepted by `POST /api/v1/files/{id}/share`.
const MAX_SHARE_BODY_BYTES: u64 = 16 * 1024;
/// Token prefix so malformed tokens are rejected before touching the DB.
const SHARE_TOKEN_PREFIX: &str = "shr_";
const AUDIT_TARGET_PREFIX: &str = "file:";
const AUDIT_SHARE_ACTION_PREFIX: &str = "file.share.";

fn share_status(link: &FileShareLinkRow, now: i64) -> &'static str {
    if link.revoked_at.is_some() {
        "revoked"
    } else if link.expires_at <= now {
        "expired"
    } else if link
        .max_downloads
        .is_some_and(|max| link.download_count >= max)
    {
        "exhausted"
    } else {
        "active"
    }
}

fn share_dto(link: &FileShareLinkRow, now: i64) -> FileShareLinkDto {
    FileShareLinkDto {
        id: link.id.clone(),
        file_id: link.file_id.clone(),
        expires_at: link.expires_at,
        max_downloads: link.max_downloads,
        download_count: link.download_count,
        revoked_at: link.revoked_at,
        created_at: link.created_at,
        status: share_status(link, now).to_string(),
    }
}

fn gone(code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(StatusCode::GONE, code, message)
}

fn parse_create_request(raw: &[u8]) -> Result<CreateFileShareRequest, ApiError> {
    if raw.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(CreateFileShareRequest::default());
    }
    serde_json::from_slice(raw).map_err(|err| {
        ApiError::bad_request("invalid_request", format!("invalid JSON body: {err}"))
    })
}

fn validate_ttl_seconds(raw: Option<i64>) -> Result<i64, ApiError> {
    match raw {
        None => Ok(DEFAULT_SHARE_TTL_SECS),
        Some(secs) if secs > 0 && secs <= MAX_SHARE_TTL_SECS => Ok(secs),
        Some(secs) => Err(ApiError::bad_request(
            "invalid_share_ttl",
            format!("expiresInSeconds must be between 1 and {MAX_SHARE_TTL_SECS} (got {secs})"),
        )),
    }
}

fn validate_max_downloads(raw: Option<i64>) -> Result<Option<i64>, ApiError> {
    match raw {
        None => Ok(None),
        Some(n) if (1..=MAX_SHARE_DOWNLOADS).contains(&n) => Ok(Some(n)),
        Some(n) => Err(ApiError::bad_request(
            "invalid_max_downloads",
            format!("maxDownloads must be between 1 and {MAX_SHARE_DOWNLOADS} (got {n})"),
        )),
    }
}

/// `POST /api/v1/files/{id}/share` -> 200 `CreateFileShareResponse`.
pub async fn create_share(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Body,
) -> Result<Json<CreateFileShareResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let file = fetch_file_for_caller(&state, &caller, &id).await?;
    let raw = read_limited_body(body, MAX_SHARE_BODY_BYTES, "request_too_large").await?;
    let req = parse_create_request(&raw)?;
    let ttl_secs = validate_ttl_seconds(req.expires_in_seconds)?;
    let max_downloads = validate_max_downloads(req.max_downloads)?;
    let now = now_ms();
    let mut expires_at = now.saturating_add(ttl_secs.saturating_mul(1000));
    if let Some(file_expires_at) = file.expires_at {
        if file_expires_at <= now {
            return Err(ApiError::not_found(
                "file_not_found",
                format!("file {} not found", file.id),
            ));
        }
        expires_at = expires_at.min(file_expires_at);
    }

    let token = format!("{SHARE_TOKEN_PREFIX}{}", crate::auth::generate_token());
    let token_hash = crate::auth::sha256_hex(&token);
    let link = state
        .store
        .insert_file_share_link(NewFileShareLink {
            id: state.gen_id("fshr"),
            file_id: file.id.clone(),
            namespace: file.namespace.clone(),
            created_by_user_id: caller.user_id().map(str::to_string),
            token_hash,
            expires_at,
            max_downloads,
        })
        .await
        .map_err(ApiError::from_store)?;

    let detail = json!({
        "shareId": link.id,
        "namespace": file.namespace,
        "expiresAt": link.expires_at,
        "maxDownloads": link.max_downloads,
    });
    state
        .store
        .append_hub_audit(
            crate::bootstrap::actor_label(&caller),
            "file.share.create",
            &format!("{AUDIT_TARGET_PREFIX}{}", file.id),
            Some(&detail),
        )
        .await
        .map_err(ApiError::from_store)?;

    Ok(Json(CreateFileShareResponse {
        share: share_dto(&link, now),
        url: format!("/s/{token}"),
        token,
    }))
}

/// `GET /api/v1/files/{id}/shares?limit=` -> 200 `FileShareListResponse`.
pub async fn list_shares(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<FileShareListResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let file = fetch_file_for_caller(&state, &caller, &id).await?;
    let limit = parse_limit(&query, 50);
    let rows = state
        .store
        .list_file_share_links(&file.id, limit)
        .await
        .map_err(ApiError::from_store)?;
    let now = now_ms();
    Ok(Json(FileShareListResponse {
        shares: rows.iter().map(|row| share_dto(row, now)).collect(),
    }))
}

/// `DELETE /api/v1/files/{id}/share/{shareId}` -> 200 `FileShareLinkResponse`.
pub async fn revoke_share(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, share_id)): Path<(String, String)>,
) -> Result<Json<FileShareLinkResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let file = fetch_file_for_caller(&state, &caller, &id).await?;
    let Some(link) = state
        .store
        .get_file_share_link(&share_id)
        .await
        .map_err(ApiError::from_store)?
    else {
        return Err(ApiError::not_found(
            "share_not_found",
            format!("share {share_id} not found"),
        ));
    };
    if link.file_id != file.id || link.namespace != file.namespace {
        return Err(ApiError::not_found(
            "share_not_found",
            format!("share {share_id} not found"),
        ));
    }
    let now = now_ms();
    let updated = if link.revoked_at.is_some() {
        link
    } else {
        let detail = json!({
            "shareId": link.id,
            "namespace": link.namespace,
        });
        state
            .store
            .append_hub_audit(
                crate::bootstrap::actor_label(&caller),
                "file.share.revoke",
                &format!("{AUDIT_TARGET_PREFIX}{}", file.id),
                Some(&detail),
            )
            .await
            .map_err(ApiError::from_store)?;
        state
            .store
            .revoke_file_share_link(&link.id, now)
            .await
            .map_err(ApiError::from_store)?
            .ok_or_else(|| {
                ApiError::not_found("share_not_found", format!("share {share_id} not found"))
            })?
    };
    Ok(Json(FileShareLinkResponse {
        share: share_dto(&updated, now),
    }))
}

/// `GET /api/v1/files/{id}/share-audit?limit=` -> 200 `FileShareAuditResponse`.
pub async fn share_audit(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<FileShareAuditResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let file = fetch_file_for_caller(&state, &caller, &id).await?;
    let limit = parse_limit(&query, 50);
    let rows = state
        .store
        .list_hub_audit_for_target(
            &format!("{AUDIT_TARGET_PREFIX}{}", file.id),
            AUDIT_SHARE_ACTION_PREFIX,
            limit,
        )
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(FileShareAuditResponse {
        entries: rows
            .into_iter()
            .map(|row| HubAuditDto {
                id: row.id,
                actor: row.actor,
                action: row.action,
                target: row.target,
                detail: row.detail,
                created_at: row.created_at,
            })
            .collect(),
    }))
}

async fn resolve_share_link(state: &AppState, token: &str) -> Result<FileShareLinkRow, ApiError> {
    let trimmed = token.trim();
    if !trimmed.starts_with(SHARE_TOKEN_PREFIX) || trimmed.len() > 128 {
        return Err(ApiError::not_found(
            "share_not_found",
            "share link not found",
        ));
    }
    let token_hash = crate::auth::sha256_hex(trimmed);
    state
        .store
        .get_file_share_link_by_token_hash(&token_hash)
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| ApiError::not_found("share_not_found", "share link not found"))
}

fn check_link_live(link: &FileShareLinkRow, now: i64) -> Result<(), ApiError> {
    if link.revoked_at.is_some() {
        return Err(gone("share_revoked", "share link was revoked"));
    }
    if link.expires_at <= now {
        return Err(gone("share_expired", "share link has expired"));
    }
    if link
        .max_downloads
        .is_some_and(|max| link.download_count >= max)
    {
        return Err(gone("share_exhausted", "share link download limit reached"));
    }
    Ok(())
}

/// `GET /s/{token}` -> public streaming download of the shared file.
///
/// Auth is the possession of the unguessable token; the link must be live,
/// under its `maxDownloads` cap, and the underlying file must still exist and
/// not be expired. Each successful request atomically consumes one download
/// and appends a `file.share.download` audit row.
pub async fn download_share(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(token): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<axum::response::Response, ApiError> {
    let link = resolve_share_link(&state, &token).await?;
    let now = now_ms();
    check_link_live(&link, now)?;
    let file: FileRow = state
        .store
        .get_file(&link.file_id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|file| {
            file.namespace == link.namespace
                && file.expires_at.is_none_or(|expires_at| expires_at > now)
        })
        .ok_or_else(|| {
            ApiError::not_found("file_not_found", format!("file {} not found", link.file_id))
        })?;

    if !state
        .store
        .consume_file_share_download(&link.id, now)
        .await
        .map_err(ApiError::from_store)?
    {
        let refreshed = state
            .store
            .get_file_share_link(&link.id)
            .await
            .map_err(ApiError::from_store)?
            .unwrap_or(link);
        check_link_live(&refreshed, now_ms())?;
        return Err(gone("share_exhausted", "share link download limit reached"));
    }

    let detail = json!({
        "shareId": link.id,
        "namespace": link.namespace,
        "downloadCount": link.download_count + 1,
    });
    if let Err(err) = state
        .store
        .append_hub_audit(
            "public",
            "file.share.download",
            &format!("{AUDIT_TARGET_PREFIX}{}", file.id),
            Some(&detail),
        )
        .await
    {
        tracing::warn!(error = %err, share_id = %link.id, "failed to audit share download");
    }

    serve_file_content(&state, &file, &headers, &query).await
}
