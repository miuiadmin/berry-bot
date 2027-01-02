//! File metadata CRUD, agent file delivery (`artifact.file`), runner file grant
//! and session-scoped file listing (P10 / 2.2-W2-07).

use std::collections::HashMap;

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use berry_protocol::{
    BerryEventPayload, DeliverFileRequest, FileGrantResponse, FileListResponse, PatchFileRequest,
};
use berry_store::{FileFilter, FileRow};
use serde_json::{Value, json};

use crate::error::ApiError;
use crate::http::{fetch_session_for_caller, parse_json, parse_limit, require_client};
use crate::state::AppState;

use super::attachments::mint_file_grant;
use super::validation::{
    fetch_file_for_caller, list_namespace_filter, normalize_purpose, require_session_tools_caller,
    resolve_expires_at,
};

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

/// `GET /api/v1/files?sessionId=&namespace=&purpose=&limit=` -> `FileListResponse`.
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
    let purpose_filter = match query
        .get("purpose")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        Some(p) => Some(normalize_purpose(Some(p))?),
        None => None,
    };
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
            purpose: purpose_filter,
            limit,
        })
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(FileListResponse {
        files: rows.iter().map(FileRow::to_dto).collect(),
    }))
}

/// `PATCH /api/v1/files/{id}` body `{pinned?, title?, expiresAt?}` -> `{"file": FileDto}`.
pub async fn patch_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<PatchFileRequest>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let file = fetch_file_for_caller(&state, &caller, &id).await?;
    let req = parse_json(body)?;
    let title_update = req.title.as_deref().map(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    });
    let expires_update = if req.pinned == Some(true) {
        Some(None)
    } else {
        req.expires_at.map(Some)
    };
    let updated = state
        .store
        .update_file_meta(
            &file.id,
            req.pinned,
            title_update,
            expires_update,
            None,
            None,
        )
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| ApiError::not_found("file_not_found", format!("file {id} not found")))?;
    Ok(Json(json!({"file": updated.to_dto()})))
}

/// `DELETE /api/v1/files/{id}` -> 204. Removes the metadata row; the blob is
/// removed when no other `files` row still references the same sha256.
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

fn resolve_display_mode(requested: Option<&str>, mime: &str) -> Result<String, ApiError> {
    match requested.map(str::trim).filter(|s| !s.is_empty()) {
        None | Some("auto") => {
            let lower = mime.to_ascii_lowercase();
            if lower.starts_with("image/")
                || lower.starts_with("video/")
                || lower.starts_with("audio/")
            {
                Ok("inline".to_string())
            } else {
                Ok("card".to_string())
            }
        }
        Some("inline") => Ok("inline".to_string()),
        Some("card") => Ok("card".to_string()),
        Some(other) => Err(ApiError::bad_request(
            "invalid_display_mode",
            format!("displayMode must be auto, inline, or card (got {other})"),
        )),
    }
}

async fn deliver_file_for_session(
    state: &AppState,
    caller: &crate::auth::Caller,
    session_id: &str,
    req: DeliverFileRequest,
) -> Result<Json<Value>, ApiError> {
    let session = fetch_session_for_caller(state, caller, session_id).await?;
    let file = fetch_file_for_caller(state, caller, req.file_id.trim()).await?;
    if file.namespace != session.namespace {
        return Err(ApiError::not_found(
            "file_not_found",
            format!("file {} not found", req.file_id),
        ));
    }
    let poster_file_id = match req
        .poster_file_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(pid) => {
            let poster = fetch_file_for_caller(state, caller, pid).await?;
            if poster.namespace != session.namespace {
                return Err(ApiError::not_found(
                    "file_not_found",
                    format!("poster file {pid} not found"),
                ));
            }
            Some(poster.id)
        }
        None => None,
    };
    let display_mode = resolve_display_mode(req.display_mode.as_deref(), &file.mime)?;
    let title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| file.title.clone());
    let caption = req
        .caption
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let expires_at = match req.ttl_seconds {
        Some(secs) => resolve_expires_at("agent_deliver", Some(secs))?,
        None => file
            .expires_at
            .or(resolve_expires_at("agent_deliver", None)?),
    };
    let updated = state
        .store
        .update_file_meta(
            &file.id,
            None,
            title.as_deref().map(Some),
            Some(expires_at),
            Some("agent_deliver"),
            Some(&session.id),
        )
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| {
            ApiError::not_found("file_not_found", format!("file {} not found", file.id))
        })?;

    let event = crate::queue::build_hub_event(
        &session.id,
        "artifact.file",
        &state.gen_id("fileev"),
        BerryEventPayload::ArtifactFile {
            file_id: updated.id.clone(),
            filename: updated.filename.clone(),
            mime_type: updated.mime.clone(),
            size: updated.size,
            sha256: Some(updated.sha256.clone()),
            title: updated.title.clone(),
            caption,
            expires_at: updated.expires_at,
            call_id: req.call_id,
            display_mode: Some(display_mode.clone()),
            width: req.width,
            height: req.height,
            duration_ms: req.duration_ms,
            poster_file_id,
        },
    );
    crate::mode_goal_http::append_and_broadcast_event(state, &session.id, event).await?;
    crate::list_changes::note(state, &session.namespace, &session.id, "session").await;
    super::record_file_transfer("deliver");

    Ok(Json(json!({
        "file": updated.to_dto(),
        "displayMode": display_mode,
    })))
}

/// `POST /api/v1/session-tools/files/deliver` -> 200 `{"file": FileDto}`.
///
/// Called by the runner after uploading a local file for `send_file`: binds the
/// file as `agent_deliver` on the calling session and appends/broadcasts an
/// `artifact.file` event so Web / iOS / Android render a native FileCard.
pub async fn deliver_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<DeliverFileRequest>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let (caller, session_id) = require_session_tools_caller(&state, &headers).await?;
    let req = parse_json(body)?;
    deliver_file_for_session(&state, &caller, &session_id, req).await
}

/// `POST /api/v1/sessions/{id}/files/deliver` -> 200 `{"file": FileDto, "displayMode": "..."}`.
///
/// Called by standalone `berry send --session <id>` or authenticated clients
/// outside a runner turn to deliver an uploaded file directly into a session's
/// timeline as an `artifact.file` event.
pub async fn deliver_session_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<DeliverFileRequest>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    deliver_file_for_session(&state, &caller, &id, req).await
}

/// `POST /api/v1/session-tools/files/{id}/grant` -> 200 `FileGrantResponse`.
///
/// Used by a runner executing `file_get` to obtain a short-lived download grant
/// for any file in the calling session's namespace.
pub async fn grant_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<FileGrantResponse>, ApiError> {
    let (caller, _session_id) = require_session_tools_caller(&state, &headers).await?;
    let file = fetch_file_for_caller(&state, &caller, &id).await?;
    let (token, expires_at) = mint_file_grant(&state, &file.id);
    Ok(Json(FileGrantResponse {
        download_url: format!("/api/v1/files/{}/content", file.id),
        file_id: file.id,
        filename: file.filename,
        mime: file.mime,
        size: file.size,
        sha256: file.sha256,
        download_token: token,
        expires_at,
    }))
}

/// `GET /api/v1/session-tools/files?sessionId=&purpose=&limit=` -> `FileListResponse`.
///
/// Used by `file_ls` for a session's agent to inspect available relay/delivered
/// files in its own namespace.
pub async fn list_session_files(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<FileListResponse>, ApiError> {
    let (caller, own_session_id) = require_session_tools_caller(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &own_session_id).await?;
    let session_filter = query
        .get("sessionId")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let purpose_filter = match query
        .get("purpose")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        Some(p) => Some(normalize_purpose(Some(p))?),
        None => None,
    };
    let limit = parse_limit(&query, 50);
    let rows = state
        .store
        .list_files(&FileFilter {
            namespace: Some(session.namespace),
            session_id: session_filter,
            purpose: purpose_filter,
            limit,
        })
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(FileListResponse {
        files: rows.iter().map(FileRow::to_dto).collect(),
    }))
}
