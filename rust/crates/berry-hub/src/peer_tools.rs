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
        .route(
            berry_tools::routes::PEER_SESSIONS,
            get(list_peers).post(spawn_peer),
        )
        .route(berry_tools::routes::PEER_SESSION, get(inspect_peer))
        .route(
            berry_tools::routes::PEER_SESSION_MESSAGE,
            post(message_peer),
        )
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
    #[serde(default)]
    attachments: Vec<berry_protocol::AttachmentRef>,
}

#[derive(Deserialize)]
struct SpawnBody {
    message: String,
    name: Option<String>,
    agent: Option<String>,
    model: Option<String>,
    cwd: Option<String>,
    machine: Option<String>,
    #[serde(default)]
    attachments: Vec<berry_protocol::AttachmentRef>,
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
                    block
                        .get("text")
                        .and_then(Value::as_str)
                        .map(str::to_string)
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

async fn require_peer_caller(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<crate::auth::Caller, ApiError> {
    let caller = resolve_caller(state, bearer_from_headers(headers).as_deref()).await?;
    if let Ok(Some(row)) = state.store.get_hub_setting("disablePeerTools").await
        && row.value.as_bool() == Some(true)
    {
        return Err(ApiError::new(
            axum::http::StatusCode::FORBIDDEN,
            "peer_tools_disabled",
            "peer session tools are disabled by hub settings",
        ));
    }
    if let Ok(Some(row)) = state.store.get_hub_setting("peerToolsBotsOnly").await
        && row.value.as_bool() == Some(true)
        && let Some(sid) = caller.session_id()
        && let Ok(Some(sess)) = state.store.get_session(sid).await
    {
        let is_bot = sess
            .metadata
            .as_ref()
            .and_then(|m| m.get("botId"))
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        if !is_bot {
            return Err(ApiError::new(
                axum::http::StatusCode::FORBIDDEN,
                "peer_tools_disabled",
                "peer session tools are restricted to bots by hub settings",
            ));
        }
    }
    Ok(caller)
}

/// `GET /api/v1/peer/sessions?limit=` -> `{sessions: [...]}` — the owner's
/// sessions, newest first, the calling session itself excluded.
async fn list_peers(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<ListParams>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_peer_caller(&state, &headers).await?;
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

/// Resolve a peer by full id or unique id prefix, within the caller's owner
/// namespace. A full id is tried first; else a unique non-archived prefix
/// match. Ambiguous or unknown is an error — never another owner's session.
/// This is the one resolution both the session and bot peer tools share, so
/// `sessionId` and `sessionIdPrefix` mean the same thing on the wire.
async fn resolve_peer(
    state: &AppState,
    caller: &crate::auth::Caller,
    id_or_prefix: &str,
) -> Result<berry_store::SessionRow, ApiError> {
    if let Some(row) = state
        .store
        .get_session(id_or_prefix)
        .await
        .map_err(ApiError::from_store)?
    {
        if caller.can_access_session(&row) {
            return Ok(row);
        }
        return Err(ApiError::not_found(
            "session_not_found",
            format!("session {id_or_prefix} not found"),
        ));
    }
    let rows = state
        .store
        .list_sessions(caller.namespace(), 500)
        .await
        .map_err(ApiError::from_store)?;
    let mut matches = rows
        .iter()
        .filter(|r| r.id.starts_with(id_or_prefix) && r.status != "archived");
    match (matches.next(), matches.next()) {
        (Some(row), None) => Ok(row.clone()),
        (Some(_), Some(_)) => Err(ApiError::bad_request(
            "ambiguous_prefix",
            format!("prefix {id_or_prefix} matches more than one session; use the full id"),
        )),
        _ => Err(ApiError::not_found(
            "session_not_found",
            format!("session {id_or_prefix} not found"),
        )),
    }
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
    let caller = require_peer_caller(&state, &headers).await?;
    let row = resolve_peer(&state, &caller, &id).await?;
    let limit = params.message_limit.unwrap_or(30).clamp(1, 100);
    let messages = state
        .store
        .list_messages(&row.id, limit, None)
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
    let caller = require_peer_caller(&state, &headers).await?;
    let target = resolve_peer(&state, &caller, &id).await?;
    if caller.session_id() == Some(target.id.as_str()) {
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
        &target.id,
        message,
        req.command_id.as_deref(),
        None,
        &req.attachments,
    )
    .await?;
    Ok(Json(json!({
        "ok": resp.error.is_none(),
        "session": target.id,
        "commandId": resp.command_id,
        "state": resp.state,
    })))
}

/// `POST /api/v1/peer/sessions` body `{message, name?, agent?, model?, cwd?,
/// machine?}` -> `{session, name, commandId, state}`. Creates a peer session
/// in the caller's owner namespace and delivers `message` as its first prompt
/// (the remit). Machine and cwd default to the calling session's. Creating a
/// session is gated: the agent obtains the user's approval through its own MCP
/// approval before calling this (the tool is not on the auto allow-list).
async fn spawn_peer(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<SpawnBody>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_peer_caller(&state, &headers).await?;
    let Some(own_id) = caller.session_id().map(str::to_string) else {
        return Err(ApiError::forbidden(
            "session_tools_only",
            "spawning a peer is a session's tool",
        ));
    };
    let req = crate::http::parse_json(body)?;
    let message = req.message.trim();
    if message.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_message",
            "a spawn needs a first message (the remit); an empty spawn is a failed spawn",
        ));
    }
    if !state.try_record_peer_spawn(&own_id) {
        return Err(ApiError::new(
            axum::http::StatusCode::TOO_MANY_REQUESTS,
            "spawn_quota_exceeded",
            format!(
                "session exceeded maximum of {} peer spawns per hour",
                AppState::MAX_PEER_SPAWNS_PER_HOUR
            ),
        ));
    }
    let own = crate::http::fetch_session_for_caller(&state, &caller, &own_id).await?;
    let namespace = own.namespace.clone();
    let machine_id = req.machine.or(own.machine_id);
    // A machine of another owner is refused, as the client create route does.
    if let Some(machine_id) = machine_id.as_deref()
        && let Some(machine) = state
            .store
            .get_machine(machine_id)
            .await
            .map_err(ApiError::from_store)?
        && machine.namespace != namespace
    {
        return Err(ApiError::forbidden(
            "machine_namespace_mismatch",
            format!("machine {machine_id} belongs to another namespace"),
        ));
    }
    let new = berry_store::NewSession {
        id: None,
        namespace: Some(namespace),
        machine_id,
        tag: None,
        agent: req.agent,
        model: req.model,
        cwd: req.cwd.or(own.cwd),
        metadata: req.name.map(|name| json!({ "name": name })),
    };
    let row = state
        .store
        .create_session(new)
        .await
        .map_err(ApiError::from_store)?;
    crate::list_changes::note(&state, &row.namespace, &row.id, "session").await;
    let resp = crate::http::dispatch_prompt(
        &state,
        &caller,
        &row.id,
        message,
        None,
        None,
        &req.attachments,
    )
    .await?;
    Ok(Json(json!({
        "session": row.id,
        "name": row.title,
        "commandId": resp.command_id,
        "state": resp.state,
    })))
}

/// `spawn_peer` on the Hub MCP gateway / CLI-First `/api/v1/tools/call`
/// surface (`2.2-W2-01`): opens a peer session in the caller's namespace and
/// delivers the required first message (the remit) to its machine.
pub(crate) async fn spawn_peer_tool(
    state: &AppState,
    caller: &crate::auth::Caller,
    own_id: &str,
    args: &Value,
) -> Result<Value, ApiError> {
    let message = args
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if message.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_message",
            "message must not be empty",
        ));
    }
    if !state.try_record_peer_spawn(own_id) {
        return Err(ApiError::new(
            axum::http::StatusCode::TOO_MANY_REQUESTS,
            "spawn_quota_exceeded",
            "session exceeded maximum peer spawns per hour",
        ));
    }
    let own = crate::http::fetch_session_for_caller(state, caller, own_id).await?;
    let machine = args
        .get("machine")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|machine| !machine.is_empty())
        .map(str::to_string)
        .or_else(|| own.machine_id.clone());
    if let Some(machine_id) = machine.as_deref()
        && let Some(row) = state
            .store
            .get_machine(machine_id)
            .await
            .map_err(ApiError::from_store)?
        && row.namespace != own.namespace
    {
        return Err(ApiError::forbidden(
            "machine_namespace_mismatch",
            format!("machine {machine_id} belongs to another namespace"),
        ));
    }
    let mut created = state
        .store
        .create_session(berry_store::NewSession {
            id: None,
            namespace: Some(own.namespace),
            machine_id: machine,
            tag: None,
            agent: args
                .get("agent")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or(own.agent),
            model: args
                .get("model")
                .and_then(Value::as_str)
                .map(str::to_string),
            cwd: args
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or(own.cwd),
            metadata: None,
        })
        .await
        .map_err(ApiError::from_store)?;
    crate::list_changes::note(state, &created.namespace, &created.id, "session").await;
    if let Some(name) = args
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && state
            .store
            .set_session_title(&created.id, name)
            .await
            .is_ok()
    {
        let _ = crate::session_events::emit_title_changed(
            state,
            &created.id,
            name,
            created.title.as_deref(),
            "agent",
        )
        .await;
        created.title = Some(name.to_string());
    }
    let attachments: Vec<berry_protocol::AttachmentRef> = args
        .get("attachments")
        .cloned()
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or_default();
    let dispatched = crate::http::dispatch_prompt_in(
        state,
        caller,
        &created.id,
        message,
        None,
        None,
        &attachments,
        false,
    )
    .await?;
    Ok(json!({
        "sessionId": created.id,
        "name": created.title,
        "commandId": dispatched.command_id,
        "state": dispatched.state,
    }))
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
