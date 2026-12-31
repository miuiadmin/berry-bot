//! Session operations the shell had and the hub lacked: what became of a
//! command the hub sent, a machine's name, a session restarted, and a
//! conversation cleared.

use std::collections::HashMap;
use std::time::Duration;

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use berry_protocol::methods;
use berry_store::SessionRow;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;

use crate::error::ApiError;
use crate::http::{
    MachineResponse, decorate_session_dto_for_caller, dispatch_cancel, fetch_session_for_caller,
    require_client, runner_for_session,
};
use crate::state::{AppState, broadcast_snapshot_required, runner_request};

/// How long the hub waits for a runner to say it dropped what it cached for a
/// session. One that does not answer is no error: nothing a runner keeps
/// outlives it.
const DROP_SESSION_TIMEOUT: Duration = Duration::from_secs(5);
/// `machines.name` is `VARCHAR(191)`.
const MAX_MACHINE_NAME_CHARS: usize = 191;

/// `GET /api/v1/commands/{command_id}` -> 200 `{command}`.
///
/// What became of a command the hub sent a runner (a prompt, a cancel, a mode
/// or goal change): `state` is `dispatched` until the runner answers with a
/// receipt, then `accepted`, `applied`, `rejected` or `failed`, with the
/// runner's reason under `error`. A command nobody sent, or one of a session
/// the caller may not see, is 404 `command_not_found`.
pub(crate) async fn get_command(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(command_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let row = sqlx::query(
        "SELECT session_id, kind, state, error, created_at, updated_at FROM commands WHERE command_id = ?",
    )
    .bind(&command_id)
    .fetch_optional(state.store.pool())
    .await
    .map_err(ApiError::from_db)?
    .ok_or_else(|| {
        ApiError::not_found(
            "command_not_found",
            format!("command {command_id} not found"),
        )
    })?;
    let session_id: Option<String> = row.try_get("session_id").map_err(ApiError::from_db)?;
    if let Some(session_id) = &session_id {
        fetch_session_for_caller(&state, &caller, session_id).await?;
    }
    let kind: String = row.try_get("kind").map_err(ApiError::from_db)?;
    let command_state: String = row.try_get("state").map_err(ApiError::from_db)?;
    let error: Option<String> = row.try_get("error").map_err(ApiError::from_db)?;
    let created_at: i64 = row.try_get("created_at").map_err(ApiError::from_db)?;
    let updated_at: i64 = row.try_get("updated_at").map_err(ApiError::from_db)?;
    Ok(Json(json!({
        "command": {
            "commandId": command_id,
            "sessionId": session_id,
            "kind": kind,
            "state": command_state,
            "error": error.as_deref().and_then(|raw| serde_json::from_str::<Value>(raw).ok()),
            "createdAt": created_at,
            "updatedAt": updated_at,
        }
    })))
}

#[derive(Debug, Deserialize)]
pub struct PatchMachineBody {
    /// The name to show for the machine. Absent leaves it as it is; blank
    /// clears it.
    #[serde(default)]
    name: Option<String>,
}

/// `PATCH /api/v1/machines/{id}` body `{name}` -> 200 `{machine}`.
///
/// Admin only. The name is the owner's word for the machine and it stays: a
/// runner that connects again does not put its hostname in its place (the
/// store keeps it under `metadata.nameLocked`). Absent, the name is left as
/// it is; blank clears the name, and the lock with it. A machine in another namespace is 404
/// `machine_not_found`.
pub(crate) async fn patch_machine(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<PatchMachineBody>, JsonRejection>,
) -> Result<Json<MachineResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    crate::auth::require_admin(&caller)?;
    let body = match body {
        Ok(Json(body)) => body,
        Err(rejection) => {
            return Err(ApiError::bad_request("invalid_json", rejection.body_text()));
        }
    };
    state
        .store
        .get_machine(&id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|machine| caller.can_access_machine(machine))
        .ok_or_else(|| {
            ApiError::not_found("machine_not_found", format!("machine {id} not found"))
        })?;
    let Some(raw) = body.name else {
        // Nothing to change: the machine as it is.
        return Ok(Json(MachineResponse {
            machine: state
                .store
                .get_machine(&id)
                .await
                .map_err(ApiError::from_store)?
                .ok_or_else(|| {
                    ApiError::not_found("machine_not_found", format!("machine {id} not found"))
                })?
                .into(),
        }));
    };
    let name = match raw.trim() {
        name if !name.is_empty() => {
            if name.chars().count() > MAX_MACHINE_NAME_CHARS {
                return Err(ApiError::bad_request(
                    "invalid_name",
                    format!("name must be at most {MAX_MACHINE_NAME_CHARS} characters"),
                ));
            }
            Some(name.to_string())
        }
        _ => None,
    };
    let row = state
        .store
        .set_machine_name(&id, name.as_deref())
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| {
            ApiError::not_found("machine_not_found", format!("machine {id} not found"))
        })?;
    Ok(Json(MachineResponse {
        machine: row.into(),
    }))
}

/// Ask the session's runner — when one is online, and it serves the session's
/// agent — to forget what it cached for the session (`hub.local`
/// `session.drop`), so the next prompt builds the session afresh. Best
/// effort: the hub's own state is what matters, and a runner keeps nothing
/// once it is gone.
pub(crate) async fn drop_runner_session(state: &AppState, session: &SessionRow) {
    let Ok((_, handle)) = runner_for_session(state, session).await else {
        return;
    };
    if !handle.local {
        return;
    }
    let params = json!({ "op": "session.drop", "sessionId": session.id });
    if let Err(err) = runner_request(
        state,
        &handle,
        methods::HUB_LOCAL,
        params,
        DROP_SESSION_TIMEOUT,
    )
    .await
    {
        tracing::debug!(
            session_id = %session.id,
            code = %err.code,
            "runner did not confirm dropping the session"
        );
    }
}

/// `POST /api/v1/sessions/{id}/restart` -> 200 `{session}`.
///
/// Ends what the session is doing — a turn that runs is cancelled — and asks
/// the machine's runner to drop what it cached for the session, so the next
/// prompt starts the agent afresh. Kept: the conversation, and the agent's
/// own session id the hub keeps (H-08), which the agent resumes on. A session
/// whose machine has no runner is restarted as far as the hub is concerned.
pub(crate) async fn restart_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    if crate::queue::active_turn(&state, &id).await.is_some() {
        dispatch_cancel(&state, &caller, &id, None, Some("session restarted")).await?;
    }
    drop_runner_session(&state, &session).await;
    let row = fetch_session_for_caller(&state, &caller, &id).await?;
    let dto = decorate_session_dto_for_caller(&state, &caller, &row).await?;
    Ok(Json(json!({ "session": dto })))
}

/// `POST /api/v1/sessions/{id}/force-stop` -> 200 `{ok, outcome, pausedTasks}`
/// (Berry 2.1 `2.1-W1-05` / `WB-M1`): force-stops a single session by
/// cancelling any active turn (negative-PGID kill on the runner), immediately
/// abandoning hub-tracked active turn state, dropping/killing any warm process
/// holding the session (`hub.local` `session.drop`), and draining queued prompts.
pub(crate) async fn force_stop_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let was_active = crate::queue::active_turn(&state, &id).await.is_some();
    if was_active {
        let _ = dispatch_cancel(&state, &caller, &id, None, Some("force_stopped")).await;
        crate::queue::abandon_active_turn(&state, &id, "force_stopped").await;
    }
    drop_runner_session(&state, &session).await;
    let _ = crate::queue::cancel_all_queued_prompts(&state, &session).await;
    Ok(Json(json!({
        "ok": true,
        "outcome": if was_active { "aborted" } else { "already-idle" },
        "pausedTasks": 0,
    })))
}

/// `POST /api/v1/sessions/{id}/clear` -> 200 `{session, deletedMessageIds,
/// deletedCount, expandedReason}`.
///
/// The conversation starts over: every projected message goes (the event log
/// keeps its old epochs for audit), the session moves to a new, empty epoch,
/// and the agent's own session id is forgotten, so the next prompt begins a
/// new native session; the runner drops what it cached. Refused with 409
/// `turn_active` or `session_busy` while a turn runs or prompts are queued —
/// a conversation in use has nothing to be cleared to.
pub(crate) async fn clear_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    fetch_session_for_caller(&state, &caller, &id).await?;
    let expected = crate::session_fence::FenceExpectation::from_query(&query)?;
    // Unified write fence (`2.1-W2-03` / `RC-M2`): gate + optimistic check,
    // idle check, epoch advance, side-state settlement and seed removal all
    // happen before a prompt can dispatch again.
    let (fence, session) = crate::session_fence::SessionFence::enter(&state, &id, expected).await?;
    if crate::queue::active_turn(&state, &id).await.is_some() {
        return Err(ApiError::conflict(
            "turn_active",
            format!("session {id} has an active turn; cancel it before clearing"),
        ));
    }
    if state
        .store
        .count_queued_prompts(&id)
        .await
        .map_err(ApiError::from_store)?
        > 0
    {
        return Err(ApiError::conflict(
            "session_busy",
            "session has queued prompts; cancel them before clearing",
        ));
    }
    let outcome = state
        .store
        .truncate_messages(&id, 0)
        .await
        .map_err(ApiError::from_store)?;
    // Back to event 0: the new epoch holds nothing of the conversation.
    state
        .store
        .rewind_session(&id, 0)
        .await
        .map_err(ApiError::from_store)?;
    crate::session_fence::settle_history(&state, &id).await?;
    // The conversation starts over: a seed left from a fork/rewind would
    // re-introduce the messages just erased on the next prompt.
    forget_seed(&state, &id).await;
    drop(fence);
    drop_runner_session(&state, &session).await;
    broadcast_snapshot_required(&state, &id, "epoch_changed").await;
    let row = fetch_session_for_caller(&state, &caller, &id).await?;
    let dto = decorate_session_dto_for_caller(&state, &caller, &row).await?;
    Ok(Json(json!({
        "session": dto,
        "deletedMessageIds": outcome.deleted_message_ids,
        "deletedCount": outcome.deleted_count,
        "expandedReason": outcome.expanded_reason,
    })))
}

// ---------------------------------------------------------------------------
// What the agent is told of a conversation it is to continue
// ---------------------------------------------------------------------------

/// The key under a session's metadata that keeps the conversation its agent
/// is to be told of before the next prompt.
pub(crate) const SEED_HISTORY_KEY: &str = "seedHistory";
/// The conversation kept for an agent: at most this many of the session's
/// last messages, this much of one, and this much altogether — the oldest
/// leave first.
const SEED_MAX_MESSAGES: usize = 40;
const SEED_MAX_TEXT_CHARS: usize = 3_000;
const SEED_MAX_TOTAL_CHARS: usize = 60_000;
/// How many of a session's last rows are read to find them.
const SEED_READ_MESSAGES: i64 = 400;

/// What a message row says, for the agent: the text of a user's prompt, or
/// of an assistant's answer, wherever its content keeps it — as the hub
/// writes it now (`text`, or an agent payload's text), or as a row brought
/// over from the old hub keeps it (under `raw`).
fn said(content: &Value) -> Option<String> {
    let text = |value: Option<&Value>| -> Option<String> {
        value
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
    };
    let blocks = |list: Option<&Value>| -> Option<String> {
        match list? {
            Value::String(whole) => (!whole.trim().is_empty()).then(|| whole.trim().to_string()),
            Value::Array(_) => {
                let parts: Vec<&str> = list?
                    .as_array()?
                    .iter()
                    .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
                    .filter_map(|block| block.get("text").and_then(Value::as_str))
                    .filter(|part| !part.trim().is_empty())
                    .collect();
                (!parts.is_empty()).then(|| parts.join("\n\n"))
            }
            _ => None,
        }
    };
    if let Some(text) = text(content.get("text")) {
        return Some(text);
    }
    if let Some(raw) = content.get("raw") {
        // An agent's own log line, as the old hub kept it: what was said is
        // its message's content.
        let spoken = [
            "/content/data/message/content",
            "/content/message/content",
            "/message/content",
        ]
        .iter()
        .find_map(|pointer| blocks(raw.pointer(pointer)));
        return spoken.or_else(|| {
            let found = berry_store::extract_searchable_text(raw.get("content").unwrap_or(raw));
            (!found.is_empty()).then_some(found)
        });
    }
    let data = content.get("data")?;
    if let Some(text) = text(data.get("text")).or_else(|| text(data.get("message"))) {
        return Some(text);
    }
    blocks(data.get("content")).or_else(|| blocks(content.get("content")))
}

/// The conversation within the bounds: `(role, what was said)`, oldest
/// first, cut to what a prompt may carry — the oldest leave first.
fn bounded(pairs: Vec<(String, String)>) -> Vec<berry_protocol::PromptHistory> {
    let mut kept: Vec<berry_protocol::PromptHistory> = pairs
        .into_iter()
        .map(|(role, text)| berry_protocol::PromptHistory {
            role,
            text: text.chars().take(SEED_MAX_TEXT_CHARS).collect(),
        })
        .collect();
    if kept.len() > SEED_MAX_MESSAGES {
        kept.drain(..kept.len() - SEED_MAX_MESSAGES);
    }
    let mut total: usize = kept
        .iter()
        .map(|message| message.text.chars().count())
        .sum();
    while total > SEED_MAX_TOTAL_CHARS && kept.len() > 2 {
        total -= kept.remove(0).text.chars().count();
    }
    kept
}

/// What a session's messages say, oldest first.
fn said_of(rows: &[berry_store::MessageRow]) -> Vec<(String, String)> {
    rows.iter()
        .filter_map(|row| {
            let role = row.role.as_deref()?;
            // A prompt the agent never took is not part of what it heard.
            if role == "user" && row.invoked_at.is_none() {
                return None;
            }
            Some((role.to_string(), said(&row.content)?))
        })
        .collect()
}

/// Keep a session's messages as what its agent is told of before the next
/// prompt. After a fork, or a rewind back to a message, the agent begins a
/// native session of its own and would otherwise know nothing of the turns
/// the session kept; the first prompt carries them. A session with nothing
/// to tell keeps nothing.
pub(crate) async fn seed_history(state: &AppState, session_id: &str) -> Result<(), ApiError> {
    let rows = state
        .store
        .list_messages(session_id, SEED_READ_MESSAGES, None)
        .await
        .map_err(ApiError::from_store)?;
    let history = bounded(said_of(&rows));
    let kept = (!history.is_empty()).then(|| json!(history));
    state
        .store
        .set_session_metadata_value(session_id, SEED_HISTORY_KEY, kept)
        .await
        .map_err(ApiError::from_store)?;
    Ok(())
}

/// The conversation kept for a session, as a prompt states it; `None` when
/// none is kept.
pub(crate) fn kept_history(metadata: Option<&Value>) -> Option<Vec<berry_protocol::PromptHistory>> {
    let pairs = metadata?
        .get(SEED_HISTORY_KEY)?
        .as_array()?
        .iter()
        .filter_map(|message| {
            let role = message.get("role")?.as_str()?.to_string();
            let text = message.get("text")?.as_str()?.to_string();
            Some((role, text))
        })
        .collect();
    let history = bounded(pairs);
    (!history.is_empty()).then_some(history)
}

/// The prompt was taken: the agent has been told, and the seed is nobody's.
pub(crate) async fn forget_seed(state: &AppState, session_id: &str) {
    let _ = state
        .store
        .set_session_metadata_key(session_id, SEED_HISTORY_KEY, None)
        .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_a_row_says_is_found_wherever_its_content_keeps_it() {
        // As the hub writes a row now.
        assert_eq!(
            said(&json!({ "type": "text", "text": " fix the login " })).as_deref(),
            Some("fix the login")
        );
        assert_eq!(
            said(&json!({ "type": "agent", "data": { "text": "done" } })).as_deref(),
            Some("done")
        );
        assert_eq!(
            said(&json!({ "type": "agent", "data": { "content": [{ "type": "thinking", "text": "…" }, { "type": "text", "text": "done" }] } })).as_deref(),
            Some("done")
        );
        // As a row brought over from the old hub keeps an agent's own log line.
        let line = |content: Value| json!({ "type": "legacy", "raw": { "meta": {}, "role": "user", "content": { "type": "output", "data": { "message": { "role": "user", "content": content } } } } });
        assert_eq!(
            said(&line(json!("fix the login"))).as_deref(),
            Some("fix the login")
        );
        assert_eq!(
            said(&line(
                json!([{ "type": "thinking", "thinking": "…" }, { "type": "text", "text": "done" }])
            ))
            .as_deref(),
            Some("done")
        );
        assert!(said(&json!({ "type": "tool", "tool": "read" })).is_none());
        assert!(said(&json!({ "type": "text", "text": "   " })).is_none());
    }

    #[test]
    fn the_conversation_drops_its_oldest_when_it_is_too_long() {
        let pairs: Vec<(String, String)> = (0..60)
            .map(|n| ("user".to_string(), format!("turn {n}")))
            .collect();
        let kept = bounded(pairs);
        assert_eq!(kept.len(), SEED_MAX_MESSAGES);
        assert_eq!(kept[0].text, "turn 20");
        assert_eq!(kept.last().unwrap().text, "turn 59");
        let long: Vec<(String, String)> = (0..10)
            .map(|_| {
                (
                    "assistant".to_string(),
                    "x".repeat(SEED_MAX_TEXT_CHARS + 500),
                )
            })
            .chain(std::iter::once((
                "user".to_string(),
                "the last".to_string(),
            )))
            .collect();
        let kept = bounded(long);
        assert!(
            kept.iter()
                .map(|message| message.text.chars().count())
                .sum::<usize>()
                <= SEED_MAX_TOTAL_CHARS
        );
        assert_eq!(kept.last().unwrap().text, "the last");
        assert!(
            kept.iter()
                .all(|message| message.text.chars().count() <= SEED_MAX_TEXT_CHARS)
        );
    }

    #[test]
    fn a_prompt_the_agent_never_took_is_not_part_of_what_it_heard() {
        let row = |role: &str, invoked: Option<i64>, text: &str| berry_store::MessageRow {
            id: String::new(),
            session_id: String::new(),
            seq: 0,
            local_id: None,
            role: Some(role.to_string()),
            content: json!({ "type": "text", "text": text }),
            created_at: 0,
            invoked_at: invoked,
            delivery_state: String::new(),
            event_seq: None,
        };
        let rows = vec![
            row("user", Some(1), "taken"),
            row("assistant", None, "answered"),
            row("user", None, "never taken"),
        ];
        let said = said_of(&rows);
        assert_eq!(
            said,
            vec![
                ("user".to_string(), "taken".to_string()),
                ("assistant".to_string(), "answered".to_string())
            ]
        );
    }
}
