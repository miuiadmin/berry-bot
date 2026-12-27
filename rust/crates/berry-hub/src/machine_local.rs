//! What a client asks of a session's machine through the hub: the skills and
//! slash commands its working directory offers, the directory tree, its files
//! and their Git state — the web's composer pickers, file browser and
//! directory choosers. The hub decides who may ask (the session, its
//! namespace, its machine's runner); the machine does the work (`hub.local`)
//! and the hub answers with what it said.

use std::collections::HashMap;
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use berry_protocol::{RpcError, methods};
use berry_store::SessionRow;
use serde_json::{Value, json};

use crate::error::ApiError;
use crate::http::{fetch_session_for_caller, require_client, runner_for_session};
use crate::state::{AppState, runner_request};

/// How long the hub waits for a machine to answer: a walk of a large tree or
/// a slow `git status` is not cut short, a machine that went away is.
const LOCAL_TIMEOUT: Duration = Duration::from_secs(20);

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/sessions/{id}/skills", get(skills))
        .route(
            "/api/v1/sessions/{id}/slash-commands",
            get(slash_commands),
        )
        .route("/api/v1/sessions/{id}/directory", get(session_directory))
        .route("/api/v1/sessions/{id}/files", get(session_files))
        .route("/api/v1/sessions/{id}/file", get(session_file))
        .route("/api/v1/sessions/{id}/git", get(session_git))
        .route("/api/v1/sessions/{id}/git/numstat", get(session_git_numstat))
        .route("/api/v1/sessions/{id}/git/diff", get(session_git_diff))
        .route("/api/v1/machines/{id}/directory", get(machine_directory))
        .route(
            "/api/v1/machines/{id}/paths/exists",
            get(machine_path_exists),
        )
        .route(
            "/api/v1/machines/{id}/restart-runner",
            post(restart_runner),
        )
}

/// A runner that does not answer `hub.local` (it predates it) is not asked:
/// the answer is the one it would give, at once, instead of a wait for it.
fn runner_predates_local() -> ApiError {
    ApiError::new(
        StatusCode::NOT_IMPLEMENTED,
        "method_not_found",
        "the machine's runner does not read files for the hub yet",
    )
}

/// A machine's refusal as the client's answer: what is not there is 404, what
/// the caller may not read is 403, a request the machine could not make sense
/// of is 400, and anything else it could not do is 409 with its own word for
/// it (`not_a_repository`, `local_unsupported`, `local_timeout`).
fn local_error(err: RpcError) -> ApiError {
    match err.code.as_str() {
        "local_not_found" | "local_not_a_file" => ApiError::not_found(err.code, err.message),
        "local_outside_root" => ApiError::forbidden(err.code, err.message),
        "invalid_params" => ApiError::bad_request(err.code, err.message),
        "method_not_found" => ApiError::new(StatusCode::NOT_IMPLEMENTED, err.code, err.message),
        _ => ApiError::conflict(err.code, err.message),
    }
}

/// Ask the session's runner to run `op` for the session: the hub states the
/// session, its working directory and its agent, `fields` the rest.
async fn ask_session_runner(
    state: &AppState,
    session: &SessionRow,
    op: &str,
    fields: &[(&str, Value)],
) -> Result<Value, ApiError> {
    let (_, handle) = runner_for_session(state, session).await?;
    if !handle.local {
        return Err(runner_predates_local());
    }
    let mut params = json!({
        "op": op,
        "sessionId": session.id,
        "cwd": session.cwd,
        "agent": session.agent,
    });
    for (key, value) in fields {
        params[*key] = value.clone();
    }
    runner_request(state, &handle, methods::HUB_LOCAL, params, LOCAL_TIMEOUT)
        .await
        .map_err(local_error)
}

fn query_field(query: &HashMap<String, String>, name: &str) -> Option<String> {
    query
        .get(name)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn required_query(query: &HashMap<String, String>, name: &str) -> Result<String, ApiError> {
    query_field(query, name).ok_or_else(|| {
        ApiError::bad_request("invalid_request", format!("{name} is required"))
    })
}

/// `GET /api/v1/sessions/{id}/skills` -> `{skills: [{name, description, path,
/// source, content}]}`: what the working directory offers the session's agent,
/// first one of a name wins, sorted by name.
async fn skills(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    Ok(Json(ask_session_runner(&state, &session, "skills", &[]).await?))
}

/// `GET /api/v1/sessions/{id}/slash-commands` -> `{commands: [{name,
/// description, path, source, pluginName, content}]}`: the commands defined
/// for the agent, not the ones it has built in.
async fn slash_commands(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    Ok(Json(
        ask_session_runner(&state, &session, "slashCommands", &[]).await?,
    ))
}

/// `GET /api/v1/sessions/{id}/directory[?path=]` -> `{path, entries}`: a
/// directory of the machine, the session's own when none is asked for.
async fn session_directory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let path = query_field(&query, "path").or_else(|| session.cwd.clone());
    let answer = ask_session_runner(
        &state,
        &session,
        "listDirectory",
        &[("path", json!(path))],
    )
    .await?;
    let entries = answer.get("entries").cloned().unwrap_or(Value::Null);
    Ok(Json(json!({ "path": path, "entries": entries })))
}

/// `GET /api/v1/sessions/{id}/files?query=&limit=` -> `{paths}`: the files
/// under the working directory whose path holds `query`, closest matches
/// first; with no query, the first files of the tree.
async fn session_files(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let answer = ask_session_runner(
        &state,
        &session,
        "searchFiles",
        &[
            ("query", json!(query_field(&query, "query").unwrap_or_default())),
            (
                "limit",
                json!(query_field(&query, "limit").and_then(|limit| limit.parse::<u32>().ok())),
            ),
        ],
    )
    .await?;
    Ok(Json(json!({ "paths": answer.get("paths").cloned().unwrap_or(Value::Null) })))
}

/// `GET /api/v1/sessions/{id}/file?path=` -> `{file: {path, size, truncated,
/// encoding, content}}`. A file outside the session's directory is 403
/// `local_outside_root`, with the user's skills' `SKILL.md` as the one
/// exception — the composer reads those.
async fn session_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let path = required_query(&query, "path")?;
    let answer = ask_session_runner(&state, &session, "readFile", &[("path", json!(path))]).await?;
    Ok(Json(json!({ "file": answer.get("file").cloned().unwrap_or(Value::Null) })))
}

/// `GET /api/v1/sessions/{id}/git` -> `{git: {branch, files}}`: the working
/// tree's branch and its changed files, each with lines added and removed
/// where Git can say. Not a repository -> 409 `local_not_a_repository`.
async fn session_git(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let answer = ask_session_runner(&state, &session, "gitStatus", &[]).await?;
    Ok(Json(json!({ "git": answer.get("git").cloned().unwrap_or(Value::Null) })))
}

/// `staged=true|false` of a query, absent when it says neither.
fn staged_flag(query: &HashMap<String, String>) -> Option<bool> {
    match query_field(query, "staged").as_deref() {
        Some("true") => Some(true),
        Some("false") => Some(false),
        _ => None,
    }
}

/// `GET /api/v1/sessions/{id}/git/numstat?staged=` -> `{git: {output}}`:
/// `git diff --numstat` — of what is staged when `staged=true`, else of the
/// working tree alone — as Git printed it.
async fn session_git_numstat(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let answer = ask_session_runner(
        &state,
        &session,
        "gitDiffNumstat",
        &[("staged", json!(staged_flag(&query).unwrap_or(false)))],
    )
    .await?;
    Ok(Json(json!({ "git": answer.get("git").cloned().unwrap_or(Value::Null) })))
}

/// `GET /api/v1/sessions/{id}/git/diff?path=[&staged=]` -> `{git: {diff}}`:
/// the unified diff of one changed file — against the last commit, or of the
/// side `staged` names.
async fn session_git_diff(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let path = required_query(&query, "path")?;
    let answer = ask_session_runner(
        &state,
        &session,
        "gitDiffFile",
        &[("path", json!(path)), ("staged", json!(staged_flag(&query)))],
    )
    .await?;
    Ok(Json(json!({ "git": answer.get("git").cloned().unwrap_or(Value::Null) })))
}

/// The runner of a machine the caller may see, when it is connected.
async fn machine_runner(
    state: &AppState,
    caller: &crate::auth::Caller,
    id: &str,
) -> Result<crate::state::RunnerHandle, ApiError> {
    let machine = state
        .store
        .get_machine(id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|machine| caller.can_access_machine(machine))
        .ok_or_else(|| {
            ApiError::not_found("machine_not_found", format!("machine {id} not found"))
        })?;
    let handle = state
        .runners
        .read()
        .await
        .get(&machine.id)
        .cloned()
        .ok_or_else(|| {
            ApiError::conflict(
                "runner_unavailable",
                "the machine's runner is not connected".to_string(),
            )
        })?;
    if !handle.local {
        return Err(runner_predates_local());
    }
    Ok(handle)
}

/// `GET /api/v1/machines/{id}/directory[?path=]` -> `{path, entries}`: a
/// directory of the machine — for choosing where a new session works; the
/// runner's home when none is asked for.
async fn machine_directory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let handle = machine_runner(&state, &caller, &id).await?;
    let path = query_field(&query, "path").unwrap_or_else(|| "~".to_string());
    let answer = runner_request(
        &state,
        &handle,
        methods::HUB_LOCAL,
        json!({ "op": "listDirectory", "path": path }),
        LOCAL_TIMEOUT,
    )
    .await
    .map_err(local_error)?;
    let entries = answer.get("entries").cloned().unwrap_or(Value::Null);
    Ok(Json(json!({ "path": path, "entries": entries })))
}

/// How long the hub waits for a runner to say it is restarting.
const RUNNER_RESTART_TIMEOUT: Duration = Duration::from_secs(5);

/// `POST /api/v1/machines/{id}/restart-runner` (admin) -> `{ok, message}`:
/// the machine's runner is asked to start again (`hub.local`
/// `runner.restart`); it answers and then ends its process, and whatever
/// runs it — launchd does — starts it. Turns it was running end with it.
/// A runner that predates `hub.local` cannot: 501 `method_not_found`.
async fn restart_runner(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    crate::auth::require_admin(&caller)?;
    let handle = machine_runner(&state, &caller, &id).await?;
    runner_request(
        &state,
        &handle,
        methods::HUB_LOCAL,
        json!({ "op": "runner.restart" }),
        RUNNER_RESTART_TIMEOUT,
    )
    .await
    .map_err(local_error)?;
    Ok(Json(json!({
        "ok": true,
        "message": "the machine's runner is restarting",
    })))
}

/// `GET /api/v1/machines/{id}/paths/exists?path=` -> `{exists}`.
async fn machine_path_exists(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let handle = machine_runner(&state, &caller, &id).await?;
    let path = required_query(&query, "path")?;
    let answer = runner_request(
        &state,
        &handle,
        methods::HUB_LOCAL,
        json!({ "op": "pathExists", "path": path }),
        LOCAL_TIMEOUT,
    )
    .await
    .map_err(local_error)?;
    Ok(Json(json!({ "exists": answer.get("exists").cloned().unwrap_or(Value::Null) })))
}
