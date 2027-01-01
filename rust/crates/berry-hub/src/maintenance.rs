//! G-13 maintenance: `POST /api/v1/maintenance/prune` and
//! `GET /api/v1/maintenance/status`.
//!
//! Both endpoints require the Admin token. Prune computes a cutoff
//! (`now - olderThanMs`, `now - days*86400000`, or the configured default:
//! `BERRY_RETENTION_DAYS` when > 0 else `BERRY_MAINTENANCE_DEFAULT_DAYS`) and
//! performs, in order:
//! 1. `Store::prune_old_data(cutoff)` — superseded-epoch events older than
//!    cutoff, old `commands`, expired `auth_tokens`, expired `bind_codes`,
//!    old `telemetry_events`.
//! 2. Expired chunked-upload state (`file_uploads` in `uploading`/`aborted`
//!    with `updated_at < cutoff`) + their staged chunk directories.
//! 3. Orphan blob files: `<root>/<2hex>/<sha>` not referenced by any `files`
//!    row and with mtime ≤ cutoff (dedupe-safe: any referenced sha is kept).
//! 4. Orphan upload staging directories under `<root>/uploads/` (not present
//!    in `file_uploads` and mtime ≤ cutoff).
//! 5. Stale temp files under `<root>/tmp/` with mtime ≤ cutoff.
//!
//! The run is recorded in `hub_audit` (`maintenance.prune`).

use std::collections::{HashMap, HashSet};
use std::time::UNIX_EPOCH;

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use berry_protocol::{
    MaintenancePruneRequest, MaintenancePruneResponse, MaintenanceStatusResponse,
};
use serde_json::json;

use crate::auth::require_admin;
use crate::blobs::is_valid_sha256;
use crate::bootstrap::actor_label;
use crate::error::ApiError;
use crate::http::{parse_json, require_client};
use crate::state::{AppState, now_ms};

fn file_mtime_ms(meta: &std::fs::Metadata) -> Option<i64> {
    meta.modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

fn dir_mtime_ms(path: &std::path::Path) -> Option<i64> {
    std::fs::metadata(path).ok().and_then(|m| file_mtime_ms(&m))
}

/// `POST /api/v1/maintenance/prune` — Admin only.
///
/// Body: `{olderThanMs?, days?}` (both optional; giving both → 400
/// `invalid_request`). `olderThanMs` is an age in milliseconds, `days` an age
/// in days. With neither, the configured default is used.
pub async fn prune(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<MaintenancePruneRequest>, JsonRejection>,
) -> Result<Json<MaintenancePruneResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    require_admin(&caller)?;
    let req = parse_json(body)?;
    if req.older_than_ms.is_some() && req.days.is_some() {
        return Err(ApiError::bad_request(
            "invalid_request",
            "provide at most one of olderThanMs or days",
        ));
    }
    let now = now_ms();
    let (age_ms, source) = if let Some(age) = req.older_than_ms {
        (age.min(i64::MAX as u64) as i64, "olderThanMs")
    } else if let Some(days) = req.days {
        (
            days.saturating_mul(86_400_000).min(i64::MAX as u64) as i64,
            "days",
        )
    } else if state.config.retention_days > 0 {
        (
            state
                .config
                .retention_days
                .saturating_mul(86_400_000)
                .min(i64::MAX as u64) as i64,
            "retentionDays",
        )
    } else {
        (
            state
                .config
                .maintenance_default_days
                .saturating_mul(86_400_000)
                .min(i64::MAX as u64) as i64,
            "defaultDays",
        )
    };
    let cutoff_ms = now.saturating_sub(age_ms);

    let report = state
        .store
        .prune_old_data(cutoff_ms)
        .await
        .map_err(ApiError::from_store)?;
    // B-08: purge archived sessions older than the cutoff (never sessions with
    // an active turn or durable queued prompts).
    let active_sessions: Vec<String> = {
        let guard = state.active_turns.read().await;
        guard.keys().cloned().collect()
    };
    let archived = state
        .store
        .purge_archived_sessions(cutoff_ms, &active_sessions)
        .await
        .map_err(ApiError::from_store)?;
    let uploads = state
        .store
        .prune_expired_uploads(cutoff_ms)
        .await
        .map_err(ApiError::from_store)?;
    let mut expired_upload_dirs: u64 = 0;
    for upload_id in &uploads.upload_ids {
        let dir = state.blobs.upload_dir(upload_id).ok();
        if let Some(dir) = dir
            && tokio::fs::try_exists(&dir).await.unwrap_or(false)
            && state.blobs.remove_upload(upload_id).await.is_ok()
        {
            expired_upload_dirs += 1;
        }
    }

    // P10 / 2.2-W2-07: remove unpinned files past their explicit `expires_at`
    // and reclaim their blobs when no remaining `files` row references them.
    let expired_files = state
        .store
        .prune_expired_files(now, 1000)
        .await
        .map_err(ApiError::from_store)?;
    for (_id, sha256) in &expired_files {
        if let Ok(0) = state.store.count_file_refs(sha256).await {
            let _ = state.blobs.remove(sha256).await;
        }
    }

    // Orphan blobs: content-addressed files not referenced by any `files` row
    // and older than the cutoff.
    let referenced: HashSet<String> = state
        .store
        .list_file_sha256()
        .await
        .map_err(ApiError::from_store)?
        .into_iter()
        .collect();
    let mut orphan_blobs: u64 = 0;
    let root = state.blobs.root().to_path_buf();
    if let Ok(mut prefix_dirs) = tokio::fs::read_dir(&root).await {
        while let Ok(Some(prefix)) = prefix_dirs.next_entry().await {
            let prefix_name = prefix.file_name().to_string_lossy().to_string();
            if prefix_name == "tmp" || prefix_name == "uploads" || !prefix.path().is_dir() {
                continue;
            }
            if prefix_name.len() != 2 || !prefix_name.bytes().all(|b| b.is_ascii_hexdigit()) {
                continue;
            }
            let mut removed_any = false;
            if let Ok(mut files) = tokio::fs::read_dir(prefix.path()).await {
                while let Ok(Some(entry)) = files.next_entry().await {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if !is_valid_sha256(&name) || !name.starts_with(&prefix_name) {
                        continue;
                    }
                    if referenced.contains(&name) {
                        continue;
                    }
                    let Ok(meta) = tokio::fs::metadata(entry.path()).await else {
                        continue;
                    };
                    if !meta.is_file() {
                        continue;
                    }
                    let Some(mtime) = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as i64)
                    else {
                        continue;
                    };
                    if mtime <= cutoff_ms && tokio::fs::remove_file(entry.path()).await.is_ok() {
                        orphan_blobs += 1;
                        removed_any = true;
                    }
                }
            }
            if removed_any {
                let _ = tokio::fs::remove_dir(prefix.path()).await;
            }
        }
    }

    // Orphan upload staging directories.
    let mut orphan_upload_dirs: u64 = 0;
    let known_uploads: HashSet<String> = state
        .store
        .list_all_upload_ids()
        .await
        .map_err(ApiError::from_store)?
        .into_iter()
        .collect();
    if let Ok(mut dirs) = tokio::fs::read_dir(state.blobs.uploads_dir()).await {
        while let Ok(Some(entry)) = dirs.next_entry().await {
            let name = entry.file_name().to_string_lossy().to_string();
            if known_uploads.contains(&name) {
                continue;
            }
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let Some(mtime) = dir_mtime_ms(&path) else {
                continue;
            };
            if mtime <= cutoff_ms && tokio::fs::remove_dir_all(&path).await.is_ok() {
                orphan_upload_dirs += 1;
            }
        }
    }

    // Stale temp files.
    let mut tmp_files: u64 = 0;
    if let Ok(mut files) = tokio::fs::read_dir(state.blobs.tmp_dir()).await {
        while let Ok(Some(entry)) = files.next_entry().await {
            let path = entry.path();
            let Ok(meta) = tokio::fs::symlink_metadata(&path).await else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let Some(mtime) = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
            else {
                continue;
            };
            if mtime <= cutoff_ms && tokio::fs::remove_file(&path).await.is_ok() {
                tmp_files += 1;
            }
        }
    }

    let response = MaintenancePruneResponse {
        cutoff_ms,
        events: report.events,
        commands: report.commands,
        auth_tokens: report.auth_tokens,
        bind_codes: report.bind_codes,
        telemetry_events: report.telemetry_events,
        archived_sessions: archived.sessions,
        archived_session_events: archived.events,
        archived_session_messages: archived.messages,
        expired_uploads: uploads.upload_ids.len() as u64,
        expired_upload_chunks: uploads.chunks,
        expired_upload_dirs,
        orphan_blobs,
        orphan_upload_dirs,
        tmp_files,
    };
    let detail = json!({
        "source": source,
        "ageMs": age_ms,
        "cutoffMs": cutoff_ms,
        "report": response,
    });
    state
        .store
        .append_hub_audit(
            actor_label(&caller),
            "maintenance.prune",
            "prune",
            Some(&detail),
        )
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(response))
}

/// Count blob files and bytes under the blob root (`<2hex>/<sha>` layout).
pub(crate) async fn blob_stats(root: &std::path::Path) -> (u64, u64) {
    let mut files: u64 = 0;
    let mut bytes: u64 = 0;
    let Ok(mut prefix_dirs) = tokio::fs::read_dir(root).await else {
        return (0, 0);
    };
    while let Ok(Some(prefix)) = prefix_dirs.next_entry().await {
        let prefix_name = prefix.file_name().to_string_lossy().to_string();
        if prefix_name.len() != 2 || !prefix_name.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        if !prefix.path().is_dir() {
            continue;
        }
        let Ok(mut entries) = tokio::fs::read_dir(prefix.path()).await else {
            continue;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name().to_string_lossy().to_string();
            if !is_valid_sha256(&name) || !name.starts_with(&prefix_name) {
                continue;
            }
            if let Ok(meta) = tokio::fs::metadata(entry.path()).await
                && meta.is_file()
            {
                files += 1;
                bytes = bytes.saturating_add(meta.len());
            }
        }
    }
    (files, bytes)
}

/// `GET /api/v1/maintenance/status` — Admin only.
pub async fn status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(_query): Query<HashMap<String, String>>,
) -> Result<Json<MaintenanceStatusResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    require_admin(&caller)?;
    let counts = state
        .store
        .maintenance_status()
        .await
        .map_err(ApiError::from_store)?;
    let (blob_files, blob_bytes) = blob_stats(state.blobs.root()).await;
    Ok(Json(MaintenanceStatusResponse {
        sessions: counts.sessions,
        events: counts.events,
        messages: counts.messages,
        machines: counts.machines,
        devices: counts.devices,
        files: counts.files,
        file_uploads: counts.file_uploads,
        auth_tokens: counts.auth_tokens,
        bind_codes: counts.bind_codes,
        observations: counts.observations,
        telemetry_events: counts.telemetry_events,
        hub_settings: counts.hub_settings,
        blob_files,
        blob_bytes,
    }))
}
