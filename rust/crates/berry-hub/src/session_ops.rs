//! Session operations the shell had and the hub lacked: what became of a
//! command the hub sent, a machine's name, a session restarted, and a
//! conversation cleared.

use std::time::Duration;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::Json;
use berry_protocol::{methods, native_session_metadata_key};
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
            return Err(ApiError::bad_request(
                "invalid_json",
                rejection.body_text(),
            ));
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
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let outcome = {
        let _gate = state.queue_gate.lock().await;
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
        outcome
    };
    if let Some(agent) = session.agent.as_deref() {
        state
            .store
            .set_session_metadata_key(&id, &native_session_metadata_key(agent), None)
            .await
            .map_err(ApiError::from_store)?;
    }
    drop_runner_session(&state, &session).await;
    // The old epoch's bookkeeping is nobody's now.
    state.stale_turns.write().await.remove(&id);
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
