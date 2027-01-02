//! The tools of an ordinary session (B-07): what an agent that has no title
//! of its own — Claude — is given through the runner's MCP bridge
//! (`change_title`), the token they call the hub with, and the one route that
//! token opens.
//!
//! The token is the session's own (`auth_tokens` subject kind `session`,
//! scopes `session-tools`): with it a session may rename itself and nothing
//! else — every other way in refuses it as if no credential had come
//! (`auth::refuse_session_tools`). The rule of a rename is the hub's, as it
//! always was: the user's title wins. A title the user set is locked, and a
//! locked title is not written over — not by the agent, not by a rename that
//! was on its way when the lock was taken (`Store::append_agent_rename`).
//!
//! How often the agent renames is the hub's word too
//! (`BERRY_HUB_AUTO_TITLE_PER_TURN`), stated with every prompt: at the end of
//! every turn, or only when the goal changes substantially.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use berry_protocol::{BerryEventPayload, SessionTools};
use berry_store::{SessionRow, StoreError};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth::{self, bearer_from_headers, resolve_caller};
use crate::error::ApiError;
use crate::state::AppState;

/// What the agent is told when the title is the user's — the words the old
/// tool answered with.
pub const LOCKED_MESSAGE: &str =
    "Session title is locked by the user. Only the user can unlock it.";

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/sessions/{id}/title", put(set_title))
        // The session's own tools (P2): its background jobs, and a notification
        // to its owner. Self-only — the caller is the session its token names.
        .route("/api/v1/session-tools/jobs", get(list_jobs))
        .route("/api/v1/session-tools/notify", post(send_notify))
        // Session file delivery & relay tools (P10 / 2.2-W2-07).
        .route(
            "/api/v1/session-tools/files",
            get(crate::files::list_session_files),
        )
        .route(
            "/api/v1/session-tools/files/deliver",
            post(crate::files::deliver_file),
        )
        .route(
            "/api/v1/session-tools/files/{id}/grant",
            post(crate::files::grant_file),
        )
        // The session's peer tools (P2) ride the same router, so the hub's
        // main router needs no new line.
        .merge(crate::peer_tools::router())
}

/// The session a session-tools token names, or a refusal: these routes are
/// the session's own, so a caller that is not a session has no place here.
async fn session_caller(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(crate::auth::Caller, String), ApiError> {
    let caller = resolve_caller(state, bearer_from_headers(headers).as_deref()).await?;
    let Some(id) = caller.session_id().map(str::to_string) else {
        return Err(ApiError::forbidden(
            "session_tools_only",
            "this route is for a session's own token",
        ));
    };
    Ok((caller, id))
}

/// `GET /api/v1/session-tools/jobs` -> `{tasks: [...]}` — the session's own
/// background jobs (the same DTO the web's task list uses).
async fn list_jobs(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let (caller, id) = session_caller(&state, &headers).await?;
    let session = crate::http::fetch_session_for_caller(&state, &caller, &id).await?;
    let rows = state
        .store
        .list_session_tasks(&id)
        .await
        .map_err(ApiError::from_store)?;
    let tasks: Vec<Value> = rows
        .iter()
        .map(|row| {
            serde_json::to_value(crate::session_tasks::task_dto(
                row,
                session.title.as_deref(),
            ))
            .unwrap_or_else(|_| json!({}))
        })
        .collect();
    Ok(Json(json!({ "tasks": tasks })))
}

#[derive(Deserialize)]
struct NotifyRequest {
    message: String,
    title: Option<String>,
}

/// `POST /api/v1/session-tools/notify` body `{message, title?}` -> `{ok}`.
/// Sends the session's owner a notification through the hub's configured
/// channels (webhook / Telegram / ServerChan), queued like an event's.
async fn send_notify(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<NotifyRequest>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let (_caller, id) = session_caller(&state, &headers).await?;
    let req = crate::http::parse_json(body)?;
    let message = req.message.trim();
    if message.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_message",
            "message must not be empty",
        ));
    }
    let title = req
        .title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| "Berry agent".to_string());
    // W0-01: real entry goes to the durable outbox (redacts secrets, never
    // spends ServerChan's emergency quota); legacy notifier only when the
    // planner is explicitly disabled.
    if state.config.notice_planner {
        crate::notice_planner::enqueue_agent_notify(
            &state,
            Some(&id),
            &title,
            &format!("[{id}] {message}"),
        )
        .await?;
        return Ok(Json(json!({ "ok": true })));
    }
    let Some(notifier) = state.notifier.as_ref() else {
        return Ok(Json(json!({
            "ok": false,
            "reason": "no notification channel is configured on this hub",
        })));
    };
    notifier.notify_text_detached(
        crate::notify::Sinks::NoServerChan,
        "agent",
        &berry_protocol::bots::redact_secrets(&title),
        &berry_protocol::bots::redact_secrets(&format!("[{id}] {message}")),
    );
    Ok(Json(json!({ "ok": true })))
}

/// The agents that rename through a tool. Codex, Pi and the ACP agents hand
/// their own title up as `session.title.changed`; Claude has none, so its
/// title is what it calls `change_title` with.
fn renames_by_tool(agent: &str) -> bool {
    agent == "claude"
}

/// What a prompt states of a session's tools: every ordinary session gets a
/// token for its peer / self tools (P2); `title_tool` says whether this agent
/// also renames through `change_title` (Claude) or hands its own title up (the
/// others). A bot's home chat is given its token as a bot instead
/// (`bots::bot_launch`), so this is not called for one.
pub(crate) async fn session_tools(
    state: &AppState,
    session: &SessionRow,
) -> Result<Option<SessionTools>, ApiError> {
    let tool_token = crate::bots::tool_token(state, session, auth::SESSION_TOOLS_SCOPES).await?;
    Ok(Some(SessionTools {
        tool_token,
        title_per_turn: state.config.auto_title_per_turn,
        title_tool: renames_by_tool(session.agent.as_deref().unwrap_or_default()),
    }))
}

#[derive(Deserialize)]
struct SetTitleRequest {
    title: String,
}

/// `PUT /api/v1/sessions/{id}/title` body `{title}` -> 200
/// `{title, locked, changed}`.
///
/// Who may call: the owner (any of their sessions), or a session with its own
/// token — for itself only (403 `not_your_session` for another). A blank or
/// too long title is 400 `invalid_title`; a title the user set is 409
/// `title_locked`, with the row as it was. A rename is not a lock: the next
/// rename, or the user's, applies. The title asked for and already on record
/// is `changed: false` and writes nothing. What changed is appended as
/// `session.title.changed` and told to the session's subscribers, as an
/// agent's own title is.
async fn set_title(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<SetTitleRequest>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = resolve_caller(&state, bearer_from_headers(&headers).as_deref()).await?;
    if let Some(own) = caller.session_id()
        && own != id
    {
        return Err(ApiError::forbidden(
            "not_your_session",
            "a session renames only itself",
        ));
    }
    let req = crate::http::parse_json(body)?;
    let session = crate::http::fetch_session_for_caller(&state, &caller, &id).await?;
    let title = req.title.trim();
    if title.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_title",
            "title must not be empty",
        ));
    }
    if title.chars().count() > crate::http::MAX_SESSION_TITLE_CHARS {
        return Err(ApiError::bad_request(
            "invalid_title",
            format!(
                "title must be at most {} characters",
                crate::http::MAX_SESSION_TITLE_CHARS
            ),
        ));
    }
    if session.title_locked {
        return Err(ApiError::conflict("title_locked", LOCKED_MESSAGE));
    }
    let kept = json!({"title": title, "locked": false, "changed": false});
    if session.title.as_deref().map(str::trim) == Some(title) {
        return Ok(Json(kept));
    }
    let event = crate::queue::build_hub_event(
        &id,
        "session.title.changed",
        &state.gen_id("title"),
        BerryEventPayload::SessionTitleChanged {
            title: title.to_string(),
            previous_title: session.title.clone(),
            actor: Some("agent".into()),
            reason: Some("agent_tool".into()),
            cleared: Some(title.is_empty()),
            applied: Some(true),
            locked: Some(false),
            rename_id: Some(state.gen_id("rename")),
        },
    );
    let outcome = state
        .store
        .append_agent_rename(&id, event)
        .await
        .map_err(|err| match err {
            StoreError::TitleLocked => ApiError::conflict("title_locked", LOCKED_MESSAGE),
            other => ApiError::from_store(other),
        })?;
    if !outcome.deduplicated {
        crate::state::broadcast_event(&state, &id, &outcome.event).await;
    }
    crate::list_changes::note(&state, &session.namespace, &id, "session").await;
    Ok(Json(
        json!({"title": title, "locked": false, "changed": true}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_claude_renames_by_tool() {
        assert!(renames_by_tool("claude"));
        for agent in ["codex", "pi", "dsh", "zcode", ""] {
            assert!(!renames_by_tool(agent), "{agent}");
        }
    }
}
