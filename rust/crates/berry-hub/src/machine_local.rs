//! What a client asks of a session's machine through the hub: the skills and
//! slash commands its working directory offers, the directory tree, its files
//! and their Git state — the web's composer pickers, file browser and
//! directory choosers — and the sessions the agents keep on it, to list them
//! and take one into a session of the hub's own. The hub decides who may ask
//! (the session, its namespace, its machine's runner); the machine does the
//! work (`hub.local`) and the hub answers with what it said.

use std::collections::HashMap;
use std::time::Duration;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use berry_protocol::{
    CursorChatStoreStatus, RpcError, WorktreeInfo, methods, native_session_metadata_key,
};
use berry_store::{NewMessage, NewSession, SessionRow};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::ApiError;
use crate::http::{fetch_session_for_caller, require_client, runner_for_session, session_cwd};
use crate::state::{AppState, runner_request};

/// How long the hub waits for a machine to answer: a walk of a large tree or
/// a slow `git status` is not cut short, a machine that went away is.
const LOCAL_TIMEOUT: Duration = Duration::from_secs(20);

/// How long the hub waits for a machine to read a whole session log: a long
/// one takes seconds to undo and read, not minutes.
const TRANSCRIPT_TIMEOUT: Duration = Duration::from_secs(30);
/// The agents whose sessions a machine's runner reads.
const SESSION_AGENTS: &[&str] = &["claude", "dsh", "codex", "pi", "opencode", "cursor"];
/// One import takes in at most this many sessions, gives a session at most
/// this many messages, and keeps this much of one message.
const IMPORT_MAX_SESSIONS: usize = 50;
const IMPORT_MAX_MESSAGES: usize = 2_000;
const IMPORT_MAX_TEXT_CHARS: usize = 64_000;
/// The most of a taken session's title that is kept.
const IMPORT_TITLE_CHARS: usize = 200;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/sessions/{id}/skills", get(skills))
        .route("/api/v1/sessions/{id}/slash-commands", get(slash_commands))
        .route(
            berry_tools::routes::SESSION_DIRECTORY,
            get(session_directory),
        )
        .route("/api/v1/sessions/{id}/files", get(session_files))
        .route("/api/v1/sessions/{id}/file", get(session_file))
        .route("/api/v1/sessions/{id}/git", get(session_git))
        .route(
            "/api/v1/sessions/{id}/git/numstat",
            get(session_git_numstat),
        )
        .route("/api/v1/sessions/{id}/git/diff", get(session_git_diff))
        .route(
            "/api/v1/sessions/{id}/cursor-chat-store",
            get(cursor_chat_store),
        )
        .route("/api/v1/machines/{id}/directory", get(machine_directory))
        .route(
            "/api/v1/machines/{id}/paths/exists",
            get(machine_path_exists),
        )
        .route(
            "/api/v1/machines/{id}/worktree",
            post(machine_create_worktree),
        )
        .route("/api/v1/machines/{id}/restart-runner", post(restart_runner))
        .route(
            "/api/v1/machines/{id}/restart-runtime",
            post(restart_runner),
        )
        .route(
            "/api/v1/machines/{id}/agent-sessions",
            get(machine_agent_sessions),
        )
        .route(
            "/api/v1/machines/{id}/agent-sessions/import",
            post(import_agent_sessions),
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
    let detail = if err.code == "permission_denied" {
        err.detail.clone()
    } else {
        None
    };
    let mapped = match err.code.as_str() {
        "local_not_found" | "local_not_a_file" => ApiError::not_found(err.code, err.message),
        "local_outside_root" | "permission_denied" => ApiError::forbidden(err.code, err.message),
        "invalid_params" | "symlink_loop" => ApiError::bad_request(err.code, err.message),
        "method_not_found" => ApiError::new(StatusCode::NOT_IMPLEMENTED, err.code, err.message),
        _ => ApiError::conflict(err.code, err.message),
    };
    match detail {
        Some(detail) => mapped.with_details(detail),
        None => mapped,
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
    query_field(query, name)
        .ok_or_else(|| ApiError::bad_request("invalid_request", format!("{name} is required")))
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
    Ok(Json(
        ask_session_runner(&state, &session, "skills", &[]).await?,
    ))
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
    let answer =
        ask_session_runner(&state, &session, "listDirectory", &[("path", json!(path))]).await?;
    let entries = answer.get("entries").cloned().unwrap_or(Value::Null);
    Ok(Json(json!({ "path": path, "entries": entries })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateWorktreeRequest {
    directory: String,
    #[serde(default)]
    name: Option<String>,
}

/// `POST /api/v1/machines/{id}/worktree` body `{directory, name?}` ->
/// `{worktreePath, branch, basePath}` (Berry 2.1 `RC-M7`): asks the machine's
/// runner (`hub.local` `gitWorktreeCreate`) to create an isolated sibling Git
/// worktree from `HEAD`.
async fn machine_create_worktree(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<CreateWorktreeRequest>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let Json(req) = body.map_err(|err| ApiError::bad_request("invalid_json", err.body_text()))?;
    let cwd = req.directory.trim();
    if cwd.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_request",
            "directory is required",
        ));
    }
    let handle = machine_runner(&state, &caller, &id).await?;
    let worktree = create_worktree_on_machine(
        &state,
        &handle,
        cwd,
        req.name.as_deref().map(str::trim).filter(|s| !s.is_empty()),
    )
    .await?;
    Ok(Json(serde_json::to_value(worktree).unwrap_or(Value::Null)))
}

/// Ask a machine's runner (`hub.local gitWorktreeCreate`) to create a sibling
/// Git worktree from `HEAD` in `directory`, naming it after `name_hint`.
/// Shared by `POST /api/v1/machines/{id}/worktree` and `POST
/// /api/v1/sessions` with `workspace: {type: "worktree"}`. Reads the typed
/// `worktree` answer; falls back to the pre-typed `{path, git}` answer of an
/// older runner.
pub(crate) async fn create_worktree_on_machine(
    state: &AppState,
    handle: &crate::state::RunnerHandle,
    directory: &str,
    name_hint: Option<&str>,
) -> Result<WorktreeInfo, ApiError> {
    let answer = runner_request(
        state,
        handle,
        methods::HUB_LOCAL,
        json!({
            "op": "gitWorktreeCreate",
            "cwd": directory,
            "query": name_hint,
        }),
        LOCAL_TIMEOUT,
    )
    .await
    .map_err(local_error)?;
    worktree_info_from_answer(&answer, directory, name_hint)
}

/// Best-effort removal of a deleted session's git worktree (`RC-M7`): asks
/// its machine's runner (`hub.local gitWorktreeRemove`) when the session
/// metadata names a worktree and the runner is online and local-capable.
/// Never fails the deletion.
pub(crate) async fn remove_session_worktree(state: &AppState, session: &SessionRow) {
    let Some(worktree) = session
        .metadata
        .as_ref()
        .and_then(|meta| meta.get("worktree"))
        .and_then(|value| serde_json::from_value::<WorktreeInfo>(value.clone()).ok())
    else {
        return;
    };
    let Some(machine_id) = session
        .machine_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    else {
        return;
    };
    let handle = state.runners.read().await.get(machine_id).cloned();
    let Some(handle) = handle.filter(|handle| handle.local) else {
        return;
    };
    if let Err(err) = runner_request(
        state,
        &handle,
        methods::HUB_LOCAL,
        json!({
            "op": "gitWorktreeRemove",
            "cwd": worktree.base_path,
            "path": worktree.worktree_path,
        }),
        LOCAL_TIMEOUT,
    )
    .await
    {
        tracing::warn!(
            session_id = %session.id,
            error = %err.code,
            "the session's git worktree could not be removed"
        );
    }
}

/// The worktree a runner's `gitWorktreeCreate` answer names.
fn worktree_info_from_answer(
    answer: &Value,
    directory: &str,
    name_hint: Option<&str>,
) -> Result<WorktreeInfo, ApiError> {
    if let Some(worktree) = answer.get("worktree") {
        return serde_json::from_value::<WorktreeInfo>(worktree.clone())
            .map_err(|_| ApiError::internal("runner returned a malformed worktree"));
    }
    let worktree_path = answer
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::internal("runner returned no worktree path"))?;
    let branch = answer
        .get("git")
        .and_then(|g| g.get("branch"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let base_path = answer
        .get("git")
        .and_then(|g| g.get("output"))
        .and_then(Value::as_str)
        .unwrap_or(directory)
        .to_string();
    let name = name_hint
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .or_else(|| {
            std::path::Path::new(worktree_path)
                .file_name()
                .and_then(|name| name.to_str())
                .map(str::to_string)
        })
        .unwrap_or_else(|| branch.clone());
    Ok(WorktreeInfo {
        worktree_path: worktree_path.to_string(),
        branch,
        base_path,
        name,
        created_at: Some(crate::state::now_ms()),
    })
}

/// `GET /api/v1/sessions/{id}/files?query=&limit=` -> `{paths}`: the files
/// under the working directory whose path holds `query`, closest matches
/// first; with no query, the first files of the tree.
/// `GET /api/v1/sessions/{id}/cursor-chat-store` → `CursorChatStoreStatus`
/// (`{onDisk, store}`), Berry 2.1 `2.1-W1-05` / `RC-M9`. Asks the session's
/// machine (`hub.local` `cursorChatStore`) to probe `~/.cursor` for the
/// session's Cursor store; a non-cursor session or one without Cursor resume
/// metadata answers 409 `resume_unavailable` (legacy contract), an offline
/// runner 409 `runner_unavailable`, and a runner that predates `hub.local`
/// 501 `method_not_found` — never a fabricated `{onDisk:false}`.
async fn cursor_chat_store(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<CursorChatStoreStatus>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let flavor =
        berry_protocol::session_agent_flavor(session.agent.as_deref(), session.metadata.as_ref());
    if flavor != "cursor" {
        return Err(ApiError::conflict(
            "resume_unavailable",
            "Cursor resume metadata is unavailable",
        ));
    }
    let metadata = session.metadata.as_ref();
    let cursor_session_id = non_blank(
        metadata
            .and_then(|meta| meta.get("cursorSessionId"))
            .and_then(Value::as_str),
    )
    .or_else(|| non_blank(session.native_session_id.as_deref()))
    .ok_or_else(|| {
        ApiError::conflict(
            "resume_unavailable",
            "Cursor resume metadata is unavailable",
        )
    })?;
    let workspace = non_blank(
        metadata
            .and_then(|meta| meta.get("path"))
            .and_then(Value::as_str),
    )
    .or_else(|| session_cwd(&session))
    .ok_or_else(|| {
        ApiError::conflict(
            "resume_unavailable",
            "Cursor resume metadata is unavailable",
        )
    })?;
    let (_, handle) = runner_for_session(&state, &session).await?;
    if !handle.local {
        return Err(runner_predates_local());
    }
    let params = json!({
        "op": "cursorChatStore",
        "sessionId": session.id,
        "cwd": workspace,
        "agent": "cursor",
        "nativeSessionId": cursor_session_id,
    });
    let answer = runner_request(&state, &handle, methods::HUB_LOCAL, params, LOCAL_TIMEOUT)
        .await
        .map_err(local_error)?;
    let probe_failed = || {
        ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "probe_failed",
            "the machine did not answer the Cursor store probe",
        )
    };
    let value = answer
        .get("cursorStore")
        .cloned()
        .ok_or_else(probe_failed)?;
    let status: CursorChatStoreStatus =
        serde_json::from_value(value).map_err(|_| probe_failed())?;
    Ok(Json(status))
}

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
            (
                "query",
                json!(query_field(&query, "query").unwrap_or_default()),
            ),
            (
                "limit",
                json!(query_field(&query, "limit").and_then(|limit| limit.parse::<u32>().ok())),
            ),
        ],
    )
    .await?;
    Ok(Json(
        json!({ "paths": answer.get("paths").cloned().unwrap_or(Value::Null) }),
    ))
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
    Ok(Json(
        json!({ "file": answer.get("file").cloned().unwrap_or(Value::Null) }),
    ))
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
    Ok(Json(
        json!({ "git": answer.get("git").cloned().unwrap_or(Value::Null) }),
    ))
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
    Ok(Json(
        json!({ "git": answer.get("git").cloned().unwrap_or(Value::Null) }),
    ))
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
        &[
            ("path", json!(path)),
            ("staged", json!(staged_flag(&query))),
        ],
    )
    .await?;
    Ok(Json(
        json!({ "git": answer.get("git").cloned().unwrap_or(Value::Null) }),
    ))
}

/// Resolve the session a `machine_local_read` call inspects: the bound
/// session unless `sessionIdPrefix` names another session of the caller's
/// namespace (a full id first, else a unique non-archived prefix).
async fn local_read_session(
    state: &AppState,
    caller: &crate::auth::Caller,
    bound_session_id: Option<&str>,
    prefix: Option<&str>,
) -> Result<SessionRow, ApiError> {
    if let Some(prefix) = prefix.map(str::trim).filter(|prefix| !prefix.is_empty()) {
        if let Some(row) = state
            .store
            .get_session(prefix)
            .await
            .map_err(ApiError::from_store)?
        {
            if caller.can_access_session(&row) {
                return Ok(row);
            }
            return Err(ApiError::not_found(
                "session_not_found",
                format!("session {prefix} not found"),
            ));
        }
        let rows = state
            .store
            .list_sessions(caller.namespace(), 500)
            .await
            .map_err(ApiError::from_store)?;
        let mut matches = rows
            .into_iter()
            .filter(|row| row.id.starts_with(prefix) && row.status != "archived");
        return match (matches.next(), matches.next()) {
            (Some(row), None) => Ok(row),
            (Some(_), Some(_)) => Err(ApiError::bad_request(
                "ambiguous_prefix",
                format!("prefix {prefix} matches more than one session; use the full id"),
            )),
            _ => Err(ApiError::not_found(
                "session_not_found",
                format!("session {prefix} not found"),
            )),
        };
    }
    let Some(session_id) = bound_session_id
        .map(str::trim)
        .filter(|session_id| !session_id.is_empty())
    else {
        return Err(ApiError::bad_request(
            "missing_session",
            "bound session identity is required for machine_local_read",
        ));
    };
    fetch_session_for_caller(state, caller, session_id).await
}

/// `machine_local_read` (`2.2-W2-01`): read-only inspection of a session's
/// directory listing (`directory`), a file or the workspace's file list
/// (`files`), or its Git state/diff (`git_diff`). The hub states who may ask
/// and names the session's machine; the machine does the read through the
/// same `hub.local` channel as the browser's file routes, so the runner's
/// credential blacklist (W0-09) decides what may be listed or read.
pub(crate) async fn machine_local_read(
    state: &AppState,
    caller: &crate::auth::Caller,
    bound_session_id: Option<&str>,
    args: &Value,
) -> Result<Value, ApiError> {
    let kind = args
        .get("kind")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if !matches!(kind, "directory" | "files" | "git_diff") {
        return Err(ApiError::bad_request(
            "invalid_kind",
            "kind must be one of directory, files, git_diff",
        ));
    }
    let session = local_read_session(
        state,
        caller,
        bound_session_id,
        args.get("sessionIdPrefix").and_then(Value::as_str),
    )
    .await?;
    let machine_id = session
        .machine_id
        .as_deref()
        .map(str::trim)
        .filter(|machine_id| !machine_id.is_empty())
        .ok_or_else(|| ApiError::not_found("machine_unbound", "session has no bound machine"))?;
    state
        .store
        .get_machine(machine_id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|machine| caller.can_access_machine(machine))
        .ok_or_else(|| {
            ApiError::not_found(
                "machine_not_found",
                format!("machine {machine_id} not found"),
            )
        })?;
    let path = non_blank(args.get("path").and_then(Value::as_str));
    let staged = match args.get("staged") {
        Some(Value::Bool(staged)) => Some(*staged),
        Some(Value::String(raw)) => match raw.trim() {
            "true" => Some(true),
            "false" => Some(false),
            _ => None,
        },
        _ => None,
    };
    let mut out = json!({
        "machineId": machine_id,
        "sessionId": session.id,
        "kind": kind,
    });
    match kind {
        "directory" => {
            let dir = match path {
                Some(path) => path,
                None => session_cwd(&session).ok_or_else(|| {
                    ApiError::bad_request(
                        "invalid_request",
                        "path is required for kind=directory when the session has no working directory",
                    )
                })?,
            };
            let answer =
                ask_session_runner(state, &session, "listDirectory", &[("path", json!(dir))])
                    .await?;
            out["path"] = json!(dir);
            out["entries"] = answer.get("entries").cloned().unwrap_or_else(|| json!([]));
        }
        "files" => {
            if let Some(path) = path {
                let answer =
                    ask_session_runner(state, &session, "readFile", &[("path", json!(path))])
                        .await?;
                out["path"] = json!(path);
                out["file"] = answer.get("file").cloned().unwrap_or(Value::Null);
            } else {
                let query = args
                    .get("query")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let limit = args
                    .get("limit")
                    .and_then(Value::as_u64)
                    .map(|limit| limit.clamp(1, 1_000) as u32);
                let answer = ask_session_runner(
                    state,
                    &session,
                    "searchFiles",
                    &[("query", json!(query)), ("limit", json!(limit))],
                )
                .await?;
                let paths = answer.get("paths").cloned().unwrap_or_else(|| json!([]));
                out["files"] = paths.clone();
                out["paths"] = paths;
            }
        }
        "git_diff" => {
            let answer = if let Some(path) = path {
                out["path"] = json!(path);
                ask_session_runner(
                    state,
                    &session,
                    "gitDiffFile",
                    &[("path", json!(path)), ("staged", json!(staged))],
                )
                .await?
            } else {
                ask_session_runner(
                    state,
                    &session,
                    "gitDiffNumstat",
                    &[("staged", json!(staged.unwrap_or(false)))],
                )
                .await?
            };
            let git = answer.get("git").cloned().unwrap_or(Value::Null);
            if let Some(diff) = git.get("diff") {
                out["diff"] = diff.clone();
            }
            if let Some(output) = git.get("output") {
                out["output"] = output.clone();
            }
            out["git"] = git;
        }
        _ => unreachable!("kind was validated above"),
    }
    Ok(out)
}

/// The runner of a machine the caller may see, when it is connected.
pub(crate) async fn machine_runner(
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
    Ok(Json(
        json!({ "exists": answer.get("exists").cloned().unwrap_or(Value::Null) }),
    ))
}

// ---------------------------------------------------------------------------
// The sessions an agent keeps on a machine
// ---------------------------------------------------------------------------

/// The machine the caller may see, when it is there.
async fn visible_machine(
    state: &AppState,
    caller: &crate::auth::Caller,
    id: &str,
) -> Result<berry_store::MachineRow, ApiError> {
    state
        .store
        .get_machine(id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|machine| caller.can_access_machine(machine))
        .ok_or_else(|| ApiError::not_found("machine_not_found", format!("machine {id} not found")))
}

/// An agent name a client may ask about: one the page lists sessions for.
fn session_agent(raw: &str) -> Result<String, ApiError> {
    let agent = raw.trim();
    if SESSION_AGENTS.contains(&agent) {
        Ok(agent.to_string())
    } else {
        Err(ApiError::bad_request(
            "invalid_request",
            format!("agent must be one of {}", SESSION_AGENTS.join(", ")),
        ))
    }
}

/// The sessions of a machine that are not archived, each by the agent's own
/// session id it runs on: the agent's id -> the session's.
async fn taken_sessions(
    state: &AppState,
    machine_id: &str,
    agent: &str,
) -> Result<HashMap<String, String>, ApiError> {
    let rows = state
        .store
        .sessions_by_native_id(machine_id, agent)
        .await
        .map_err(ApiError::from_store)?;
    // The store hands up (session id, agent's id) pairs; the agent's id is the one to look a listed session up by.
    Ok(rows
        .into_iter()
        .map(|(session_id, native)| (native, session_id))
        .collect())
}

/// `GET /api/v1/machines/{id}/agent-sessions?agent=&cwd=` ->
/// `{agent, machineId, sessions}`: the sessions the agent keeps on the
/// machine, the newest first, each `{nativeSessionId, title, lastUserMessage?,
/// cwd?, file, modifiedAt, messageCount?}` — and `berrySessionId` for one a
/// session of the hub's already runs on, so the page will not offer it twice.
/// With `cwd`, only the ones that worked in that directory. An agent whose
/// store the machine does not read: 409 `local_unsupported`.
async fn machine_agent_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let handle = machine_runner(&state, &caller, &id).await?;
    let agent = session_agent(&required_query(&query, "agent")?)?;
    let mut params = json!({ "op": "agentSessions", "agent": agent });
    if let Some(cwd) = query_field(&query, "cwd") {
        params["cwd"] = json!(cwd);
    }
    let answer = runner_request(&state, &handle, methods::HUB_LOCAL, params, LOCAL_TIMEOUT)
        .await
        .map_err(local_error)?;
    let taken = taken_sessions(&state, &id, &agent).await?;
    let sessions = answer
        .get("agentSessions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let sessions: Vec<Value> = sessions
        .into_iter()
        .map(|mut session| {
            if let Some(berry) = session
                .get("nativeSessionId")
                .and_then(Value::as_str)
                .and_then(|native| taken.get(native))
            {
                session["berrySessionId"] = json!(berry);
            }
            session
        })
        .collect();
    Ok(Json(json!({
        "agent": agent,
        "machineId": id,
        "sessions": sessions,
    })))
}

/// `POST /api/v1/machines/{id}/agent-sessions/import` body
/// `{agent, sessionIds, model?, reasoningEffort?, permissionMode?}`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImportAgentSessionsBody {
    pub agent: String,
    #[serde(default)]
    pub session_ids: Vec<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
}

/// One session's import result.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportedAgentSession {
    native_session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    berry_session_id: Option<String>,
    /// `created`; the field is absent when it could not be.
    #[serde(skip_serializing_if = "Option::is_none")]
    action: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    appended: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<Value>,
}

impl ImportedAgentSession {
    fn failed(native: String, code: &str, message: impl Into<String>) -> Self {
        Self {
            native_session_id: native,
            berry_session_id: None,
            action: None,
            appended: None,
            error: Some(json!({ "code": code, "message": message.into() })),
        }
    }
}

/// A blank is no value.
fn non_blank(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// `POST /api/v1/machines/{id}/agent-sessions/import` -> 200 `{agent,
/// machineId, results}`: for each of the agent's sessions asked for, the
/// machine reads it and the hub makes it a session of its own — on that
/// machine, in the directory it worked in, under its own title, running on
/// the agent's session (the next prompt resumes it) — with what was said in
/// it as its messages. One a session already runs on is `unchanged`; one the
/// machine could not read carries its error, and the others are still taken.
async fn import_agent_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<ImportAgentSessionsBody>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let body = crate::http::parse_json(body)?;
    let machine = visible_machine(&state, &caller, &id).await?;
    let agent = session_agent(&body.agent)?;
    let handle = machine_runner(&state, &caller, &id).await?;
    let mut wanted: Vec<String> = Vec::new();
    for native in &body.session_ids {
        let native = native.trim();
        if !native.is_empty() && !wanted.iter().any(|kept| kept == native) {
            wanted.push(native.to_string());
        }
    }
    if wanted.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_request",
            "sessionIds must name at least one of the agent's sessions",
        ));
    }
    if wanted.len() > IMPORT_MAX_SESSIONS {
        return Err(ApiError::bad_request(
            "too_many_sessions",
            format!("at most {IMPORT_MAX_SESSIONS} sessions are taken in at once"),
        ));
    }
    let permission_mode = non_blank(body.permission_mode.as_deref());
    if let Some(mode) = permission_mode.as_deref()
        && !crate::modes::is_known_permission_mode(mode)
    {
        return Err(ApiError::bad_request(
            "invalid_permission_mode",
            format!("unknown permissionMode `{mode}`"),
        ));
    }
    // "auto" is the page's word for the hub's own choice, which is no model.
    let model = non_blank(body.model.as_deref()).filter(|model| model != "auto");
    let reasoning_effort = non_blank(body.reasoning_effort.as_deref());
    let native_key = native_session_metadata_key(&agent);
    let mut taken = taken_sessions(&state, &id, &agent).await?;
    let mut results = Vec::with_capacity(wanted.len());
    for native in wanted {
        if let Some(berry) = taken.get(&native) {
            results.push(ImportedAgentSession {
                native_session_id: native,
                berry_session_id: Some(berry.clone()),
                action: Some("unchanged"),
                appended: None,
                error: None,
            });
            continue;
        }
        let answer = match runner_request(
            &state,
            &handle,
            methods::HUB_LOCAL,
            json!({
                "op": "agentSessionTranscript",
                "agent": agent,
                "nativeSessionId": native,
            }),
            TRANSCRIPT_TIMEOUT,
        )
        .await
        {
            Ok(answer) => answer,
            Err(err) => {
                results.push(ImportedAgentSession::failed(native, &err.code, err.message));
                continue;
            }
        };
        let Some(described) = answer
            .get("agentSessions")
            .and_then(Value::as_array)
            .and_then(|one| one.first())
        else {
            results.push(ImportedAgentSession::failed(
                native,
                "local_not_found",
                "the machine no longer has that session",
            ));
            continue;
        };
        let title: String = described
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("(untitled)")
            .chars()
            .take(IMPORT_TITLE_CHARS)
            .collect();
        let cwd = described
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|cwd| !cwd.is_empty())
            .map(str::to_string);
        let mut metadata = json!({
            "flavor": agent,
            "machineId": id,
            &native_key: native,
            "importedFrom": described.get("file").cloned().unwrap_or(Value::Null),
            "importedAt": crate::state::now_ms(),
        });
        if let Some(effort) = &reasoning_effort {
            metadata["modelReasoningEffort"] = json!(effort);
        }
        let row = match state
            .store
            .create_session(NewSession {
                id: None,
                namespace: Some(machine.namespace.clone()),
                machine_id: Some(id.clone()),
                tag: None,
                agent: Some(agent.clone()),
                model: model.clone(),
                cwd,
                metadata: Some(metadata),
            })
            .await
        {
            Ok(row) => row,
            Err(err) => {
                results.push(ImportedAgentSession::failed(
                    native,
                    "store_error",
                    err.to_string(),
                ));
                continue;
            }
        };
        // The session's own title, kept: the hub does not name it again.
        let _ = state.store.set_session_title_manual(&row.id, &title).await;
        if let Some(mode) = permission_mode.as_deref() {
            let _ = state
                .store
                .set_session_modes(&row.id, Some(mode), None)
                .await;
        }
        let messages: Vec<NewMessage> = answer
            .get("agentMessages")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|message| {
                matches!(
                    message.get("role").and_then(Value::as_str),
                    Some("user") | Some("assistant")
                )
            })
            .take(IMPORT_MAX_MESSAGES)
            .enumerate()
            .map(|(index, message)| NewMessage {
                id: state.gen_id("msg"),
                session_id: row.id.clone(),
                seq: 0,
                local_id: Some(format!("import:{agent}:{native}:{index}")),
                role: message
                    .get("role")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                content: json!({
                    "type": "text",
                    "text": message
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .chars()
                        .take(IMPORT_MAX_TEXT_CHARS)
                        .collect::<String>(),
                }),
                created_at: message
                    .get("at")
                    .and_then(Value::as_i64)
                    .filter(|at| *at > 0)
                    .unwrap_or(row.created_at),
            })
            .collect();
        let appended = state
            .store
            .insert_messages_in_order(&row.id, messages)
            .await
            .unwrap_or(0);
        crate::activity::record_observation(
            &state,
            &row.namespace,
            Some(&row.id),
            row.machine_id.as_deref(),
            "session.imported",
            Some(title.as_str()),
            Some(json!({ "machineId": row.machine_id, "agent": row.agent, "from": native })),
        )
        .await;
        results.push(ImportedAgentSession {
            native_session_id: native.clone(),
            berry_session_id: Some(row.id.clone()),
            action: Some("created"),
            appended: Some(appended),
            error: None,
        });
        taken.insert(native, row.id);
    }
    Ok(Json(json!({
        "agent": agent,
        "machineId": id,
        "results": results,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_denied_details_reach_the_rest_error_body() {
        let err = RpcError {
            code: "permission_denied".into(),
            message: "/srv/a cannot be listed: Access is denied.".into(),
            detail: Some(json!({
                "path": "/srv/a",
                "osCode": "ERROR_ACCESS_DENIED",
                "guidance": "windows_uac",
                "requiresElevation": true,
            })),
            retryable: None,
        };
        let mapped = local_error(err);
        assert_eq!(mapped.status, StatusCode::FORBIDDEN);
        assert_eq!(mapped.code, "permission_denied");
        let details = mapped.details.expect("details");
        assert_eq!(details["path"], json!("/srv/a"));
        assert_eq!(details["osCode"], json!("ERROR_ACCESS_DENIED"));
        assert_eq!(details["guidance"], json!("windows_uac"));
        assert_eq!(details["requiresElevation"], json!(true));

        let other = local_error(RpcError {
            code: "local_failed".into(),
            message: "boom".into(),
            detail: Some(json!({"path": "/x"})),
            retryable: None,
        });
        assert!(other.details.is_none());
    }
}
