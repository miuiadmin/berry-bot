//! REST for session tasks (C-06, H-14): the old web's five routes under
//! `/api/v1/sessions/{id}/tasks`, and the same by task id for the terminal
//! (`berry-runner task`).

use std::collections::HashMap;

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use berry_protocol::{CreateSessionTaskBody, SessionTaskDeleteResponse, UpdateSessionTaskBody};
use berry_store::{
    MAX_ACTIVE_PER_SESSION, NewSessionTask, STATE_ACTIVE, STATE_PAUSED, SessionTaskRow,
};
use serde_json::{Value, json};

use crate::auth::Caller;
use crate::error::ApiError;
use crate::http::{
    effective_namespace, fetch_session_for_caller, parse_json, require_bot_or_human,
};
use crate::session_tasks::{
    self as tasks, resume_run_at, run_dto, task_dto, validate_client_local_id, validate_task_input,
    waiting_under_client_id,
};
use crate::state::{AppState, now_ms};

fn task_not_found(task_id: &str) -> ApiError {
    ApiError::not_found("task_not_found", format!("task {task_id} not found"))
}

/// A session's task by id; a task of another session is reported like a
/// missing one.
async fn task_of(
    state: &AppState,
    session_id: &str,
    task_id: &str,
) -> Result<SessionTaskRow, ApiError> {
    let row = state
        .store
        .get_session_task(task_id)
        .await
        .map_err(ApiError::from_store)?;
    match row {
        Some(row) if row.session_id == session_id => Ok(row),
        _ => Err(task_not_found(task_id)),
    }
}

/// `GET /api/v1/sessions/{id}/tasks` → `{tasks}`.
pub async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let rows = state
        .store
        .list_session_tasks(&session.id)
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(json!({
        "tasks": rows
            .iter()
            .map(|row| task_dto(row, session.title.as_deref()))
            .collect::<Vec<_>>(),
    })))
}

/// `POST /api/v1/sessions/{id}/tasks` `{kind, text|items, intervalMs,
/// startAt?, maxRuns?, clientLocalId?}` → `{task}`. The first run is due at
/// `startAt` (now by default).
///
/// A create under a `clientLocalId` that a task of the session still holds,
/// waiting for its time, is that task: a page that lost the first answer
/// asks again and gets the same schedule, never a second one.
pub async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<CreateSessionTaskBody>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    if session.status == "archived" {
        return Err(ApiError::conflict(
            "session_archived",
            "an archived session takes no tasks",
        ));
    }
    let body = parse_json(body)?;
    let client_local_id = validate_client_local_id(body.client_local_id)?;
    if let Some(client_local_id) = client_local_id.as_deref() {
        let held = state
            .store
            .list_session_tasks(&session.id)
            .await
            .map_err(ApiError::from_store)?
            .into_iter()
            .find(|task| waiting_under_client_id(task, client_local_id));
        if let Some(task) = held {
            return Ok(Json(
                json!({ "task": task_dto(&task, session.title.as_deref()) }),
            ));
        }
    }
    let input = validate_task_input(
        Some(&body.kind),
        body.text.as_deref(),
        body.items.as_deref(),
        body.interval_ms,
        body.max_runs.map(Some),
        body.start_at,
    )?;
    let active = state
        .store
        .count_active_session_tasks(&session.id)
        .await
        .map_err(ApiError::from_store)?;
    if active >= MAX_ACTIVE_PER_SESSION {
        return Err(ApiError::bad_request(
            "too_many_tasks",
            format!("a session carries at most {MAX_ACTIVE_PER_SESSION} active tasks"),
        ));
    }
    let now = now_ms();
    let start_at = input.start_at.or(Some(now));
    let new = NewSessionTask {
        id: state.gen_id("task"),
        namespace: session.namespace.clone(),
        session_id: session.id.clone(),
        kind: input.kind,
        items: input.items,
        interval_ms: input.interval_ms,
        max_runs: input.max_runs.flatten(),
        start_at,
        next_run_at: Some(start_at.map(|at| at.max(now)).unwrap_or(now)),
        client_local_id,
        created_at: now,
    };
    state
        .store
        .insert_session_task(&new)
        .await
        .map_err(ApiError::from_store)?;
    let row = state
        .store
        .get_session_task(&new.id)
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| ApiError::internal("the task vanished as it was made"))?;
    tasks::changed(&state, &session.id, &row.id, "created").await;
    Ok(Json(
        json!({ "task": task_dto(&row, session.title.as_deref()) }),
    ))
}

/// `GET /api/v1/sessions/{id}/tasks/history?limit=` → `{runs}`, newest
/// first (50 by default, 200 at most).
pub async fn history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let limit = query
        .get("limit")
        .and_then(|raw| raw.trim().parse::<i64>().ok())
        .unwrap_or(50)
        .clamp(1, 200);
    let rows = state
        .store
        .list_session_task_runs(&session.id, limit)
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(
        json!({ "runs": rows.iter().map(run_dto).collect::<Vec<_>>() }),
    ))
}

/// What a `PATCH` asks of a task's state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Wanted {
    Unchanged,
    Pause,
    Resume,
}

fn wanted_state(body: &UpdateSessionTaskBody) -> Result<Wanted, ApiError> {
    if let Some(state) = body.state.as_deref().map(str::trim) {
        return match state {
            STATE_PAUSED => Ok(Wanted::Pause),
            STATE_ACTIVE => Ok(Wanted::Resume),
            "" => Ok(Wanted::Unchanged),
            _ => Err(ApiError::bad_request(
                "invalid_request",
                "state must be one of active, paused",
            )),
        };
    }
    Ok(match body.paused {
        Some(true) => Wanted::Pause,
        Some(false) => Wanted::Resume,
        None => Wanted::Unchanged,
    })
}

/// Pause a task. A prompt of it still waiting in the queue comes back
/// uncounted; one the agent got to first stays counted.
pub(crate) async fn pause(
    state: &AppState,
    task: &SessionTaskRow,
    now: i64,
) -> Result<(), ApiError> {
    if let Some(local_id) = &task.pending_local_id {
        tasks::pull_back_prompt(state, task, local_id, now).await?;
    }
    state
        .store
        .set_session_task_state(&task.id, STATE_PAUSED, None, now)
        .await
        .map_err(ApiError::from_store)?;
    tasks::forget_task(state, &task.id);
    Ok(())
}

/// Resume a task with the schedule its history calls for.
pub(crate) async fn resume(
    state: &AppState,
    task: &SessionTaskRow,
    now: i64,
) -> Result<(), ApiError> {
    let next = resume_run_at(task, now);
    state
        .store
        .set_session_task_state(&task.id, STATE_ACTIVE, next, now)
        .await
        .map_err(ApiError::from_store)?;
    tasks::task_changed_by_hand(state, task);
    Ok(())
}

/// Apply a `PATCH` to a task: its prompts and schedule, then its state.
async fn apply_update(
    state: &AppState,
    task: &SessionTaskRow,
    body: &UpdateSessionTaskBody,
    now: i64,
) -> Result<(), ApiError> {
    let wanted = wanted_state(body)?;
    let edits = body.text.is_some()
        || body.items.is_some()
        || body.interval_ms.is_some()
        || body.max_runs.is_some();
    if edits {
        let merged_items = body
            .items
            .clone()
            .or_else(|| body.text.clone().map(|text| vec![text]))
            .unwrap_or_else(|| task.items.clone());
        let input = validate_task_input(
            Some(&task.kind),
            None,
            Some(&merged_items),
            body.interval_ms
                .unwrap_or(task.interval_ms.unwrap_or_default()),
            body.max_runs,
            task.start_at,
        )?;
        // An active task that has run, has nothing waiting and is not being
        // paused starts its interval anew from now.
        let reanchor = (body.interval_ms.is_some()
            && body.interval_ms != task.interval_ms
            && task.state == STATE_ACTIVE
            && task.pending_local_id.is_none()
            && task.run_count > 0
            && wanted != Wanted::Pause)
            .then(|| Some(now.saturating_add(input.interval_ms)));
        state
            .store
            .update_session_task(
                &task.id,
                Some(&input.items),
                Some(input.interval_ms),
                input.max_runs,
                reanchor,
                now,
            )
            .await
            .map_err(ApiError::from_store)?;
    }
    match wanted {
        Wanted::Unchanged => {}
        Wanted::Pause if task.state != STATE_PAUSED => pause(state, task, now).await?,
        // Resuming a task that is active but was left without a schedule
        // gives it one; a healthy active task is left as it is.
        Wanted::Resume
            if task.state != STATE_ACTIVE
                || (task.next_run_at.is_none() && task.pending_local_id.is_none()) =>
        {
            resume(state, task, now).await?
        }
        Wanted::Pause | Wanted::Resume => {}
    }
    Ok(())
}

/// `PATCH /api/v1/sessions/{id}/tasks/{taskId}` `{state?|paused?, text?,
/// items?, intervalMs?, maxRuns?}` → `{task}`.
pub async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, task_id)): Path<(String, String)>,
    body: Result<Json<UpdateSessionTaskBody>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let task = task_of(&state, &session.id, &task_id).await?;
    let body = parse_json(body)?;
    let now = now_ms();
    apply_update(&state, &task, &body, now).await?;
    finish_update(&state, &session.id, &task.id, session.title.as_deref()).await
}

/// `PATCH /api/v1/session-tasks/{taskId}`: the same, named by task id (the
/// terminal's way).
pub async fn update_any(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
    body: Result<Json<UpdateSessionTaskBody>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
    let task = task_for_caller(&state, &caller, &task_id).await?;
    let session = fetch_session_for_caller(&state, &caller, &task.session_id).await?;
    let body = parse_json(body)?;
    let now = now_ms();
    apply_update(&state, &task, &body, now).await?;
    finish_update(&state, &session.id, &task.id, session.title.as_deref()).await
}

async fn finish_update(
    state: &AppState,
    session_id: &str,
    task_id: &str,
    title: Option<&str>,
) -> Result<Json<Value>, ApiError> {
    let row = state
        .store
        .get_session_task(task_id)
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| task_not_found(task_id))?;
    tasks::changed(state, session_id, task_id, "updated").await;
    Ok(Json(json!({ "task": task_dto(&row, title) })))
}

/// `POST /api/v1/sessions/{id}/tasks/{taskId}/run`: make the task due now.
/// 409 `prompt_pending` while one of its prompts is still out.
pub async fn run_now(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, task_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let task = task_of(&state, &session.id, &task_id).await?;
    if task.pending_local_id.is_some() {
        return Err(ApiError::conflict(
            "prompt_pending",
            "the task's last prompt has not settled yet",
        ));
    }
    if session.status == "archived" {
        return Err(ApiError::conflict(
            "session_archived",
            "an archived session takes no prompts",
        ));
    }
    let now = now_ms();
    state
        .store
        .set_session_task_next_run(&task.id, now, now)
        .await
        .map_err(ApiError::from_store)?;
    tasks::task_changed_by_hand(&state, &task);
    let row = state
        .store
        .get_session_task(&task.id)
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| task_not_found(&task_id))?;
    tasks::changed(&state, &session.id, &task.id, "run_now").await;
    Ok(Json(
        json!({ "task": task_dto(&row, session.title.as_deref()) }),
    ))
}

pub(crate) async fn delete_task(
    state: &AppState,
    task: &SessionTaskRow,
) -> Result<&'static str, ApiError> {
    let now = now_ms();
    let prompt = match &task.pending_local_id {
        Some(local_id) => tasks::pull_back_prompt(state, task, local_id, now).await?,
        None => "none",
    };
    state
        .store
        .delete_session_task(&task.id)
        .await
        .map_err(ApiError::from_store)?;
    tasks::forget_task(state, &task.id);
    tasks::changed(state, &task.session_id, &task.id, "deleted").await;
    Ok(prompt)
}

/// `DELETE /api/v1/sessions/{id}/tasks/{taskId}` → `{ok, prompt}`. The
/// task's runs stay.
pub async fn delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, task_id)): Path<(String, String)>,
) -> Result<Json<SessionTaskDeleteResponse>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let task = task_of(&state, &session.id, &task_id).await?;
    let prompt = delete_task(&state, &task).await?;
    Ok(Json(SessionTaskDeleteResponse {
        ok: true,
        prompt: prompt.to_string(),
    }))
}

/// `DELETE /api/v1/session-tasks/{taskId}`: the same, by task id.
pub async fn delete_any(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
) -> Result<Json<SessionTaskDeleteResponse>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
    let task = task_for_caller(&state, &caller, &task_id).await?;
    let prompt = delete_task(&state, &task).await?;
    Ok(Json(SessionTaskDeleteResponse {
        ok: true,
        prompt: prompt.to_string(),
    }))
}

/// A task by id, in a namespace the caller may see.
async fn task_for_caller(
    state: &AppState,
    caller: &Caller,
    task_id: &str,
) -> Result<SessionTaskRow, ApiError> {
    let row = state
        .store
        .get_session_task(task_id)
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| task_not_found(task_id))?;
    match caller {
        Caller::Admin => Ok(row),
        Caller::User { namespace, .. } if *namespace == row.namespace => Ok(row),
        Caller::User { .. } => Err(task_not_found(task_id)),
    }
}

/// `GET /api/v1/session-tasks?namespace=&session=&state=` → `{tasks}` of a
/// namespace, each with its session's title (the terminal's `task list`).
pub async fn list_all(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
    let namespace = effective_namespace(&caller, query.get("namespace").map(|s| s.trim()));
    let session_filter = query.get("session").map(|s| s.trim());
    let state_filter = query.get("state").map(|s| s.trim());
    let rows = state
        .store
        .list_namespace_session_tasks(namespace.as_deref())
        .await
        .map_err(ApiError::from_store)?;
    let mut tasks = Vec::new();
    for row in &rows {
        if session_filter.is_some_and(|id| *id != row.session_id)
            || state_filter.is_some_and(|wanted| *wanted != *row.state.trim())
        {
            continue;
        }
        let title = match state.store.get_session(&row.session_id).await {
            Ok(session) => session.and_then(|session| session.title),
            Err(_) => None,
        };
        tasks.push(task_dto(row, title.as_deref()));
    }
    Ok(Json(json!({ "tasks": tasks })))
}
