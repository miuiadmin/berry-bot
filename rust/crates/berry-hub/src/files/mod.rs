//! File upload / download / attachment / scratchlist / relay handlers (F-01..F-05, P10).
//!
//! Split into focused submodules to stay well below the A3 1,500 LOC limit:
//! - [`validation`]: filename / MIME / purpose / namespace / range / body helpers
//! - [`upload`]: `POST /api/v1/files`, chunked upload lifecycle (`init`/`chunk`/`complete`/`abort`)
//! - [`download`]: streaming `GET /api/v1/files/{id}/content` (HTTP 206 Range + `?ticket=`) and
//!   `POST /api/v1/files/{id}/download-ticket`
//! - [`attachments`]: prompt/draft/scratchlist attachment resolution & runner `FileGrant`s
//! - [`relay`]: file records CRUD, `PATCH /api/v1/files/{id}`, `POST /api/v1/session-tools/files/deliver`
//!   (`artifact.file`), `grant` and session file listing
//! - [`share`]: Phase 3 time-limited, revocable public share links
//!   (`/api/v1/files/{id}/share`, `GET /s/{token}`) with audit trail

mod attachments;
mod download;
mod relay;
mod share;
mod upload;
mod validation;

use std::sync::atomic::{AtomicU64, Ordering};

use axum::Router;
use axum::routing::{delete, get, post, put};
use serde_json::json;

use crate::error::ApiError;
use crate::state::AppState;

static FILE_TRANSFERS: [AtomicU64; 5] = [
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
];

/// Count one successful file transfer under a bounded static label
/// (`upload`, `chunk`, `complete`, `download`, `deliver`).
pub(crate) fn record_file_transfer(kind: &'static str) {
    let index = match kind {
        "upload" => 0,
        "chunk" => 1,
        "complete" => 2,
        "download" => 3,
        "deliver" => 4,
        _ => return,
    };
    FILE_TRANSFERS[index].fetch_add(1, Ordering::Relaxed);
}

/// Bounded file transfer counters exposed by `/metrics`
/// (`berry_hub_file_transfers_total{kind=...}`).
pub fn file_transfer_totals() -> Vec<(&'static str, u64)> {
    [
        ("upload", FILE_TRANSFERS[0].load(Ordering::Relaxed)),
        ("chunk", FILE_TRANSFERS[1].load(Ordering::Relaxed)),
        ("complete", FILE_TRANSFERS[2].load(Ordering::Relaxed)),
        ("download", FILE_TRANSFERS[3].load(Ordering::Relaxed)),
        ("deliver", FILE_TRANSFERS[4].load(Ordering::Relaxed)),
    ]
    .into_iter()
    .collect()
}

/// Enforce `BERRY_BLOB_MAX_TOTAL_BYTES` before writing a new blob. Call while
/// holding [`crate::blobs::BlobStore::lock_quota`] so concurrent uploads can
/// never overshoot the cap. Existing content-addressed blobs are free
/// (dedupe). When full, first reclaim expired unpinned files
/// (`pinned=0 AND expires_at <= now`), then answer 507 `blob_quota_exceeded`.
pub(crate) async fn ensure_blob_quota(
    state: &AppState,
    sha256: &str,
    incoming_bytes: u64,
) -> Result<(), ApiError> {
    let limit = state.blobs.max_total_bytes();
    if limit == 0 || state.blobs.has_blob(sha256).await {
        return Ok(());
    }
    let (_, used) = crate::maintenance::blob_stats(state.blobs.root()).await;
    if used.saturating_add(incoming_bytes) <= limit {
        return Ok(());
    }
    let expired = state
        .store
        .prune_expired_files(crate::state::now_ms(), 1000)
        .await
        .map_err(ApiError::from_store)?;
    for (_id, expired_sha) in &expired {
        if let Ok(0) = state.store.count_file_refs(expired_sha).await {
            let _ = state.blobs.remove(expired_sha).await;
        }
    }
    let (_, used_after) = crate::maintenance::blob_stats(state.blobs.root()).await;
    if used_after.saturating_add(incoming_bytes) <= limit {
        return Ok(());
    }
    Err(ApiError::insufficient_storage(
        "blob_quota_exceeded",
        format!(
            "blob store quota {limit} bytes exceeded (used {used_after}, need {incoming_bytes})"
        ),
    )
    .with_details(json!({
        "limitBytes": limit,
        "usedBytes": used_after,
        "neededBytes": incoming_bytes
    })))
}

pub use attachments::{
    FileGrant, get_scratchlist, put_scratchlist, resolve_attachments, user_message_content,
    with_download_grants,
};
pub use download::{DownloadTicket, create_download_ticket, download_file};
pub use relay::{
    delete_file, deliver_file, deliver_session_file, get_file, grant_file, list_files,
    list_session_files, patch_file,
};
pub use share::{create_share, download_share, list_shares, revoke_share, share_audit};
pub use upload::{abort_upload, complete_upload, init_upload, upload_chunk, upload_file};
pub use validation::{
    check_mime_allowed, is_valid_file_id, normalize_mime, percent_decode, read_limited_body,
    validate_filename,
};

/// File / attachment / scratchlist / share / delivery routes (F-01..F-05, P11).
/// Registered without an axum `DefaultBodyLimit` because upload/chunk handlers
/// read the raw `Body` themselves with the configured `BERRY_MAX_UPLOAD_BYTES` /
/// `BERRY_UPLOAD_CHUNK_BYTES` limits (mapping overflow to 413).
pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            berry_tools::routes::FILES,
            post(upload_file).get(list_files),
        )
        .route(
            "/api/v1/files/{id}",
            get(get_file).patch(patch_file).delete(delete_file),
        )
        .route("/api/v1/files/{id}/content", get(download_file))
        .route(
            "/api/v1/files/{id}/download-ticket",
            post(create_download_ticket),
        )
        .route("/api/v1/files/{id}/share", post(create_share))
        .route("/api/v1/files/{id}/shares", get(list_shares))
        .route("/api/v1/files/{id}/share/{share_id}", delete(revoke_share))
        .route("/api/v1/files/{id}/share-audit", get(share_audit))
        .route("/s/{token}", get(download_share))
        .route(berry_tools::routes::FILES_UPLOADS, post(init_upload))
        .route(berry_tools::routes::FILES_UPLOAD_CHUNK, put(upload_chunk))
        .route(
            berry_tools::routes::FILES_UPLOAD_COMPLETE,
            post(complete_upload),
        )
        .route(
            berry_tools::routes::FILES_UPLOAD_ABORT,
            delete(abort_upload),
        )
        .route(
            "/api/v1/sessions/{id}/scratchlist",
            get(get_scratchlist).put(put_scratchlist),
        )
        .route(
            "/api/v1/sessions/{id}/files/deliver",
            post(deliver_session_file),
        )
}
