//! Prompt/draft/scratchlist attachment validation and runner `FileGrant` minting.

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use berry_protocol::{AttachmentRef, PutScratchlistRequest, ScratchlistResponse};
use berry_store::{FileRow, SessionRow};
use serde_json::{Value, json};

use crate::error::ApiError;
use crate::http::{fetch_session_for_caller, parse_json, require_client};
use crate::state::{AppState, now_ms};

use super::validation::{MAX_SCRATCHLIST_CONTENT_BYTES, is_valid_file_id};

/// How long a runner grant is good after issuance (15 minutes).
pub(crate) const DOWNLOAD_GRANT_MS: i64 = 15 * 60 * 1000;
const DOWNLOAD_GRANTS_KEPT: usize = 20_000;

/// One grant: the file it opens and when it stops doing so.
pub struct FileGrant {
    pub file_id: String,
    pub expires_at: i64,
}

/// Build the projected user-message content JSON. Attachments add an optional
/// `attachments` array alongside `type`/`text` (existing shape unchanged when
/// there are none).
pub fn user_message_content(prompt: &str, attachments: &[AttachmentRef]) -> Value {
    if attachments.is_empty() {
        json!({"type": "text", "text": prompt})
    } else {
        json!({"type": "text", "text": prompt, "attachments": attachments})
    }
}

/// Validate attachment refs for `session`: each `fileId` must exist, live in
/// the session's namespace (otherwise 404 `file_not_found`), be complete,
/// and be either unbound (bound to this session here) or bound to this
/// session (or a namespace-scoped `peer_relay` file). Returns enriched refs
/// carrying authoritative filename/mime/size.
pub async fn resolve_attachments(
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
        if file.purpose != "peer_relay"
            && let Some(bound) = file.session_id.as_deref()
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
    let mut out = Vec::with_capacity(files.len());
    for file in files {
        if file.session_id.is_none() && file.purpose != "peer_relay" {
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

/// Mint one short-lived runner grant for `file_id`, returning `(token, expires_at)`.
pub(crate) fn mint_file_grant(state: &AppState, file_id: &str) -> (String, i64) {
    let now = now_ms();
    let expires_at = now + DOWNLOAD_GRANT_MS;
    let token = crate::auth::generate_token();
    let mut grants = state
        .file_grants
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if grants.len() >= DOWNLOAD_GRANTS_KEPT {
        grants.retain(|_, grant| grant.expires_at > now);
    }
    grants.insert(
        crate::auth::sha256_hex(&token),
        FileGrant {
            file_id: file_id.to_string(),
            expires_at,
        },
    );
    (token, expires_at)
}

/// A prompt's attachments as the runner they are sent to fetches them: each
/// with a grant of its own — a random bearer token, good for that file for a
/// quarter of an hour, kept in memory under its hash.
pub fn with_download_grants(
    state: &AppState,
    attachments: &[AttachmentRef],
) -> Option<Vec<AttachmentRef>> {
    if attachments.is_empty() {
        return None;
    }
    let granted = attachments
        .iter()
        .map(|attachment| {
            let (token, _) = mint_file_grant(state, &attachment.file_id);
            AttachmentRef {
                download_token: Some(token),
                ..attachment.clone()
            }
        })
        .collect();
    Some(granted)
}

/// Whether the request's bearer token is a live grant for the file `id`.
pub(crate) fn file_by_grant(state: &AppState, headers: &HeaderMap, id: &str) -> Option<()> {
    let token = crate::auth::bearer_from_headers(headers)?;
    let grants = state
        .file_grants
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let grant = grants.get(&crate::auth::sha256_hex(&token))?;
    (grant.file_id == id && grant.expires_at > now_ms()).then_some(())
}

/// `GET /api/v1/sessions/{id}/scratchlist` -> `{scratchlist: ScratchlistDto | null}`.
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

/// `PUT /api/v1/sessions/{id}/scratchlist` body `{content, attachments?}` -> 200.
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
