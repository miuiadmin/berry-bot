//! Peer-session tools (P2): what an agent may do with the *other* sessions of
//! its own owner, so agents can collaborate. The session's tool token
//! (`session-tools`, the one `session_tools` mints) opens these routes; the
//! caller is pinned to its owner's namespace, so a session sees only its
//! owner's sessions and never another owner's. `list_peers` / `inspect_peer`
//! read; `ping_peer` delivers a message (the same prompt dispatch a client
//! uses, so it queues / dispatches / broadcasts correctly). Spawning comes
//! with its own confirmation gate.
//!
//! Merged by `session_tools::router()` so the hub's main router needs no new
//! line — the session's tools grow together.

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth::{bearer_from_headers, resolve_caller};
use crate::error::ApiError;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/peer/sessions", get(list_peers))
        .route("/api/v1/peer/sessions/{id}", get(inspect_peer))
        .route("/api/v1/peer/sessions/{id}/message", post(message_peer))
}

#[derive(Deserialize)]
struct ListParams {
    limit: Option<i64>,
}

#[derive(Deserialize)]
struct InspectParams {
    #[serde(rename = "messageLimit")]
    message_limit: Option<i64>,
}

#[derive(Deserialize)]
struct MessageBody {
    message: String,
    #[serde(rename = "commandId")]
    command_id: Option<String>,
}

/// A slim peer row: enough to choose a session to talk to, not its transcript.
fn peer_row(row: &berry_store::SessionRow) -> Value {
    json!({
        "id": row.id,
        "name": row.title,
        "agent": row.agent,
        "status": row.status,
        "updatedAt": row.updated_at,
    })
}

/// The text of a message's content blocks, for a snippet (no images / tool
/// payloads — a peer reads what was said, not the raw blocks).
fn message_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| {
                if block.get("type").and_then(Value::as_str) == Some("text") {
                    block.get("text").and_then(Value::as_str).map(str::to_string)
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn snippet(text: String, max: usize) -> String {
    if text.chars().count() <= max {
        return text;
    }
    let cut: String = text.chars().take(max).collect();
    format!("{cut}…")
}

/// `GET /api/v1/peer/sessions?limit=` -> `{sessions: [...]}` — the owner's
/// sessions, newest first, the calling session itself excluded.
async fn list_peers(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<ListParams>,
) -> Result<Json<Value>, ApiError> {
    let caller = resolve_caller(&state, bearer_from_headers(&headers).as_deref()).await?;
    let limit = params.limit.unwrap_or(30).clamp(1, 100);
    let rows = state
        .store
        .list_sessions(caller.namespace(), limit + 1)
        .await
        .map_err(ApiError::from_store)?;
    let own = caller.session_id();
    let sessions: Vec<Value> = rows
        .iter()
        .filter(|row| row.status != "archived" && Some(row.id.as_str()) != own)
        .take(limit as usize)
        .map(peer_row)
        .collect();
    Ok(Json(json!({ "sessions": sessions })))
}

/// `GET /api/v1/peer/sessions/{id}?messageLimit=` -> `{session, messages}` —
/// one peer's summary and its recent message snippets. A session of another
/// owner is `404` (as if it did not exist), never a leak.
async fn inspect_peer(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(params): Query<InspectParams>,
) -> Result<Json<Value>, ApiError> {
    let caller = resolve_caller(&state, bearer_from_headers(&headers).as_deref()).await?;
    let row = crate::http::fetch_session_for_caller(&state, &caller, &id).await?;
    let limit = params.message_limit.unwrap_or(30).clamp(1, 100);
    let messages = state
        .store
        .list_messages(&id, limit, None)
        .await
        .map_err(ApiError::from_store)?;
    let snippets: Vec<Value> = messages
        .iter()
        .map(|m| {
            json!({
                "role": m.role,
                "text": snippet(message_text(&m.content), 500),
                "seq": m.seq,
                "createdAt": m.created_at,
            })
        })
        .collect();
    Ok(Json(json!({
        "session": peer_row(&row),
        "cwd": row.cwd,
        "messages": snippets,
    })))
}

/// `POST /api/v1/peer/sessions/{id}/message` body `{message, commandId?}` ->
/// `{ok, session, commandId, state}`. Delivers a message to a peer session
/// through the very prompt dispatch a client uses (queue when the peer is
/// mid-turn, dispatch otherwise, broadcast either way). A session messages a
/// peer, never itself; a session of another owner is `404`.
async fn message_peer(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<MessageBody>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = resolve_caller(&state, bearer_from_headers(&headers).as_deref()).await?;
    if caller.session_id() == Some(id.as_str()) {
        return Err(ApiError::bad_request(
            "cannot_message_self",
            "a session messages a peer, not itself",
        ));
    }
    let req = crate::http::parse_json(body)?;
    let message = req.message.trim();
    if message.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_message",
            "message must not be empty",
        ));
    }
    let resp = crate::http::dispatch_prompt(
        &state,
        &caller,
        &id,
        message,
        req.command_id.as_deref(),
        None,
        &[],
    )
    .await?;
    Ok(Json(json!({
        "ok": resp.error.is_none(),
        "session": id,
        "commandId": resp.command_id,
        "state": resp.state,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_text_reads_text_blocks_only() {
        assert_eq!(message_text(&json!("plain")), "plain");
        assert_eq!(
            message_text(&json!([
                {"type": "text", "text": "hello"},
                {"type": "image", "data": "xxx"},
                {"type": "text", "text": "world"}
            ])),
            "hello\nworld"
        );
        assert_eq!(message_text(&json!({"type": "text"})), "");
    }

    #[test]
    fn snippets_cut_on_char_boundaries() {
        assert_eq!(snippet("short".to_string(), 10), "short");
        assert_eq!(snippet("abcdef".to_string(), 3), "abc…");
        // Multi-byte chars are counted as chars, not bytes.
        assert_eq!(snippet("会话标题很长".to_string(), 4), "会话标题…");
    }
}
