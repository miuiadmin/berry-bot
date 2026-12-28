//! A session's drafts: what the page's composer keeps for it before it is
//! sent. The hub owns them (several per session, each with the files it
//! carries), so a draft written on one page is found on another.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::get;
use axum::{Json, Router};
use berry_protocol::{
    CreateDraftRequest, DraftDto, DraftResponse, DraftsResponse, PatchDraftRequest,
};
use berry_store::{DraftRow, NewDraft};
use serde_json::Value;

use crate::error::ApiError;
use crate::http::{fetch_session_for_caller, require_client, validate_client_session_id};
use crate::state::AppState;

/// A draft's text, at most — the page's own limit.
const MAX_DRAFT_CHARS: usize = 10_000;
/// Drafts one session keeps, at most — the page's own limit.
const MAX_DRAFTS_PER_SESSION: i64 = 200;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/drafts/sessions", get(draft_sessions))
        .route(
            "/api/v1/sessions/{id}/drafts",
            get(list_drafts).post(create_draft),
        )
        .route(
            "/api/v1/sessions/{id}/drafts/{draft_id}",
            axum::routing::patch(update_draft).delete(delete_draft),
        )
}

fn to_dto(row: DraftRow) -> DraftDto {
    let attachments = row
        .attachments
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|value| serde_json::from_value(value).ok())
        .collect();
    DraftDto {
        id: row.id,
        session_id: row.session_id,
        text: row.content,
        attachments,
        created_at: row.created_at,
        updated_at: row.updated_at,
    }
}

fn validate_text(text: &str) -> Result<(), ApiError> {
    if text.chars().count() > MAX_DRAFT_CHARS {
        return Err(ApiError::bad_request(
            "invalid_request",
            format!("text must be at most {MAX_DRAFT_CHARS} characters"),
        ));
    }
    Ok(())
}

/// The draft `draft_id` of a session the caller may see; 404 `draft_not_found`
/// when the session has no such draft.
async fn draft_of_session(
    state: &AppState,
    caller: &crate::auth::Caller,
    session_id: &str,
    draft_id: &str,
) -> Result<DraftRow, ApiError> {
    fetch_session_for_caller(state, caller, session_id).await?;
    state
        .store
        .get_draft(draft_id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|draft| draft.session_id == session_id)
        .ok_or_else(|| {
            ApiError::not_found(
                "draft_not_found",
                format!("draft {draft_id} not found in session {session_id}"),
            )
        })
}

/// `GET /api/v1/drafts/sessions` -> `{sessionIds}`: the sessions that keep
/// a draft, for the caller's namespace (every one for an admin).
async fn draft_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let namespace = crate::http::effective_namespace(&caller, None);
    let session_ids = state
        .store
        .draft_session_ids(namespace.as_deref())
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(serde_json::json!({ "sessionIds": session_ids })))
}

/// `GET /api/v1/sessions/{id}/drafts` -> `{drafts}`, newest first.
async fn list_drafts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<DraftsResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    fetch_session_for_caller(&state, &caller, &id).await?;
    let drafts = state
        .store
        .list_drafts(&id)
        .await
        .map_err(ApiError::from_store)?
        .into_iter()
        .map(to_dto)
        .collect();
    Ok(Json(DraftsResponse { drafts }))
}

/// `POST /api/v1/sessions/{id}/drafts` -> 201 `{draft}`. A draft of this
/// session that already has the id asked for is the answer (200), so a page
/// that repeats a write changes nothing twice. Refused with 409
/// `draft_limit_reached` when the session keeps `MAX_DRAFTS_PER_SESSION`
/// already, and 409 `conflict` when a draft of another session has the id.
async fn create_draft(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<CreateDraftRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<DraftResponse>), ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = crate::http::parse_json(body)?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    validate_text(&req.text)?;
    if let Some(draft_id) = req.id.as_deref() {
        validate_client_session_id("id", draft_id)?;
        if let Some(existing) = state
            .store
            .get_draft(draft_id)
            .await
            .map_err(ApiError::from_store)?
        {
            if existing.session_id == id {
                return Ok((
                    StatusCode::OK,
                    Json(DraftResponse {
                        draft: to_dto(existing),
                    }),
                ));
            }
            return Err(ApiError::conflict(
                "conflict",
                format!("another session has a draft {draft_id}"),
            ));
        }
    }
    if state
        .store
        .count_drafts(&id)
        .await
        .map_err(ApiError::from_store)?
        >= MAX_DRAFTS_PER_SESSION
    {
        return Err(ApiError::conflict(
            "draft_limit_reached",
            format!("a session keeps at most {MAX_DRAFTS_PER_SESSION} drafts"),
        ));
    }
    let attachments = crate::files::resolve_attachments(
        &state,
        &session,
        &req.attachments,
        state.config.max_scratchlist_attachments,
    )
    .await?;
    let row = state
        .store
        .insert_draft(NewDraft {
            id: req.id,
            session_id: id,
            content: req.text,
            attachments: Value::Array(
                attachments
                    .iter()
                    .map(|attachment| serde_json::to_value(attachment).unwrap_or(Value::Null))
                    .filter(|value| !value.is_null())
                    .collect(),
            ),
            created_at: req.created_at,
        })
        .await
        .map_err(ApiError::from_store)?;
    Ok((
        StatusCode::CREATED,
        Json(DraftResponse { draft: to_dto(row) }),
    ))
}

/// `PATCH /api/v1/sessions/{id}/drafts/{draftId}` `{text?, attachments?}` ->
/// `{draft}`; a field left out stays as it was.
async fn update_draft(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, draft_id)): Path<(String, String)>,
    body: Result<Json<PatchDraftRequest>, JsonRejection>,
) -> Result<Json<DraftResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = crate::http::parse_json(body)?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    draft_of_session(&state, &caller, &id, &draft_id).await?;
    if let Some(text) = req.text.as_deref() {
        validate_text(text)?;
    }
    let attachments = match req.attachments.as_deref() {
        Some(attachments) => Some(
            crate::files::resolve_attachments(
                &state,
                &session,
                attachments,
                state.config.max_scratchlist_attachments,
            )
            .await?,
        ),
        None => None,
    };
    let attachments_value = attachments.map(|attachments| {
        Value::Array(
            attachments
                .iter()
                .map(|attachment| serde_json::to_value(attachment).unwrap_or(Value::Null))
                .filter(|value| !value.is_null())
                .collect(),
        )
    });
    let row = state
        .store
        .update_draft(&draft_id, req.text.as_deref(), attachments_value.as_ref())
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| {
            ApiError::not_found(
                "draft_not_found",
                format!("draft {draft_id} not found in session {id}"),
            )
        })?;
    Ok(Json(DraftResponse { draft: to_dto(row) }))
}

/// `DELETE /api/v1/sessions/{id}/drafts/{draftId}` -> 204.
async fn delete_draft(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, draft_id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    let caller = require_client(&state, &headers).await?;
    draft_of_session(&state, &caller, &id, &draft_id).await?;
    state
        .store
        .delete_draft(&draft_id)
        .await
        .map_err(ApiError::from_store)?;
    Ok(StatusCode::NO_CONTENT)
}
