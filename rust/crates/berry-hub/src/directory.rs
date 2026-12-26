//! G-11 agent directory: `GET /api/v1/agent/directory?path=&machineId=`.
//!
//! Lists a directory on the **hub host** strictly under the configured
//! `BERRY_DIRECTORY_ROOTS` (`:`-separated). Security model:
//! - Admin-only (403 `forbidden` for user tokens).
//! - Disabled unless at least one root is configured (403 `directory_disabled`).
//! - `machineId` (runner-side directory browsing) is not implemented yet →
//!   501 `machine_directory_unsupported`.
//! - The requested path is canonicalized (resolving `..` and symlinks) and
//!   must be equal to or inside a canonicalized root; otherwise 403
//!   `directory_forbidden` (does not leak existence).
//! - Entries are read with `symlink_metadata`; symlinks whose target
//!   canonicalizes outside every configured root are omitted from listings
//!   (so external symlinks are never exposed), and navigating to one is
//!   rejected by the canonical-path check.
//! - At most `BERRY_DIRECTORY_MAX_ENTRIES` (default 500) entries are returned
//!   (directories first, then name); `truncated` marks an oversize directory.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use axum::Json;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use berry_protocol::{AgentDirectoryResponse, DirectoryEntryDto};

use crate::auth::require_admin;
use crate::error::ApiError;
use crate::http::require_client;
use crate::state::AppState;

/// Canonicalize configured roots, ignoring roots that cannot be resolved.
async fn canonical_roots(state: &AppState) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for root in &state.config.directory_roots {
        if let Ok(canon) = tokio::fs::canonicalize(root).await {
            out.push(canon);
        }
    }
    out
}

fn within_any_root(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| path.starts_with(root))
}

fn validate_requested_path(raw: &str) -> Result<PathBuf, ApiError> {
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err(ApiError::bad_request(
            "invalid_path",
            "path must be an absolute path",
        ));
    }
    Ok(path)
}

/// `GET /api/v1/agent/directory?path=&machineId=&includeHidden=`.
///
/// `path` defaults to the first configured root. `includeHidden` defaults to
/// `true`; `false`/`0` omits entries whose name starts with `.`.
pub async fn agent_directory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<AgentDirectoryResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    require_admin(&caller)?;

    if let Some(machine_id) = query
        .get("machineId")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        return Err(ApiError::new(
            StatusCode::NOT_IMPLEMENTED,
            "machine_directory_unsupported",
            format!(
                "runner-side directory browsing for machine {machine_id} is not implemented; omit machineId to list hub-local directories"
            ),
        ));
    }
    if state.config.directory_roots.is_empty() {
        return Err(ApiError::forbidden(
            "directory_disabled",
            "BERRY_DIRECTORY_ROOTS is not configured",
        ));
    }
    let roots = canonical_roots(&state).await;
    if roots.is_empty() {
        return Err(ApiError::forbidden(
            "directory_forbidden",
            "no configured directory root exists",
        ));
    }

    let requested = match query
        .get("path")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        Some(raw) => validate_requested_path(raw)?,
        None => state.config.directory_roots[0].clone(),
    };
    let canonical = match tokio::fs::canonicalize(&requested).await {
        Ok(path) => path,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(ApiError::not_found(
                "directory_not_found",
                format!("directory {} not found", requested.display()),
            ));
        }
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
            return Err(ApiError::forbidden(
                "directory_forbidden",
                "directory is not readable",
            ));
        }
        Err(_) => {
            return Err(ApiError::bad_request(
                "invalid_path",
                "path could not be resolved",
            ));
        }
    };
    if !within_any_root(&canonical, &roots) {
        return Err(ApiError::forbidden(
            "directory_forbidden",
            "path is outside the configured directory roots",
        ));
    }
    let meta = tokio::fs::metadata(&canonical).await.map_err(|err| {
        if err.kind() == std::io::ErrorKind::PermissionDenied {
            ApiError::forbidden("directory_forbidden", "directory is not readable")
        } else {
            ApiError::bad_request("invalid_path", "path metadata unavailable")
        }
    })?;
    if !meta.is_dir() {
        return Err(ApiError::bad_request(
            "not_a_directory",
            "path is not a directory",
        ));
    }
    let include_hidden = !matches!(
        query
            .get("includeHidden")
            .map(|s| s.trim().to_ascii_lowercase())
            .as_deref(),
        Some("false") | Some("0")
    );
    let max_entries = state.config.directory_max_entries.max(1);

    let mut read_dir = tokio::fs::read_dir(&canonical).await.map_err(|err| {
        if err.kind() == std::io::ErrorKind::PermissionDenied {
            ApiError::forbidden("directory_forbidden", "directory is not readable")
        } else {
            ApiError::internal("failed to read directory")
        }
    })?;
    let mut all: Vec<DirectoryEntryDto> = Vec::new();
    while let Ok(Some(entry)) = read_dir.next_entry().await {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            // Skip non-UTF-8 names (cannot be represented faithfully in JSON).
            continue;
        };
        let hidden = name.starts_with('.');
        if hidden && !include_hidden {
            continue;
        }
        let full_path = canonical.join(&name);
        let Ok(link_meta) = tokio::fs::symlink_metadata(&full_path).await else {
            continue;
        };
        let is_symlink = link_meta.file_type().is_symlink();
        let (is_dir, size) = if is_symlink {
            // Only expose symlinks whose target stays inside the allowed
            // roots; external symlinks are omitted entirely.
            let Ok(target) = tokio::fs::canonicalize(&full_path).await else {
                continue;
            };
            if !within_any_root(&target, &roots) {
                continue;
            }
            let Ok(target_meta) = tokio::fs::metadata(&target).await else {
                continue;
            };
            (
                target_meta.is_dir(),
                if target_meta.is_dir() {
                    None
                } else {
                    Some(target_meta.len().min(i64::MAX as u64) as i64)
                },
            )
        } else {
            (
                link_meta.is_dir(),
                if link_meta.is_dir() {
                    None
                } else {
                    Some(link_meta.len().min(i64::MAX as u64) as i64)
                },
            )
        };
        all.push(DirectoryEntryDto {
            name,
            path: full_path.to_string_lossy().to_string(),
            is_dir,
            is_symlink,
            hidden,
            size,
        });
    }
    all.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
    let truncated = all.len() as u64 > max_entries;
    if truncated {
        all.truncate(max_entries as usize);
    }
    let parent = canonical.parent().and_then(|p| {
        let canon = p.to_path_buf();
        within_any_root(&canon, &roots).then(|| canon.to_string_lossy().to_string())
    });
    Ok(Json(AgentDirectoryResponse {
        path: canonical.to_string_lossy().to_string(),
        parent,
        entries: all,
        truncated,
        max_entries,
    }))
}
