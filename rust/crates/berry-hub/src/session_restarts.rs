//! Restarting many sessions at once — the maintenance page's "restart all".
//!
//! On this hub a session has no agent process between its turns, so to
//! restart one is to end a turn that runs and to have the machine's runner
//! drop what it cached for the session, so the next prompt starts the agent
//! afresh ([`crate::session_ops::restart_session`], one session at a time).
//! A session whose machine has no runner is left alone and said so. The run
//! goes on behind its answer; what it came to is read back while the hub
//! lives (a hub started again forgets every run).

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::get;
use axum::{Json, Router};
use berry_store::{SessionListFilter, SessionRow};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::auth::Caller;
use crate::error::ApiError;
use crate::http::{dispatch_cancel, effective_namespace, parse_json, require_client};
use crate::state::AppState;

/// How long a run that ended can still be read, and how many are kept.
const RUN_KEPT_FOR_MS: i64 = 60 * 60 * 1000;
const RUNS_KEPT: usize = 20;
/// How long a machine's runner has to say it drops a session.
const DROP_TIMEOUT: Duration = Duration::from_secs(5);

/// What a restart came to for one session.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestartResult {
    pub session_id: String,
    pub machine_id: Option<String>,
    /// The session's agent, as the page calls it.
    pub flavor: Option<String>,
    /// `restarted`, `skipped` or `failed`.
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub ms: i64,
}

/// One run, as the page reads it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestartRun {
    pub run_id: String,
    /// `running`, `done` or `cancelled`.
    pub state: String,
    pub total: usize,
    pub done: usize,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub results: Vec<RestartResult>,
    #[serde(skip)]
    namespace: Option<String>,
}

struct KeptRun {
    run: RestartRun,
    cancel: Arc<AtomicBool>,
}

/// The runs this hub started, newest last.
#[derive(Default)]
pub struct RestartRuns {
    runs: tokio::sync::Mutex<Vec<KeptRun>>,
}

impl RestartRuns {
    /// The newest run of a namespace, when it is not too old to be read.
    async fn latest(&self, namespace: Option<&str>) -> Option<RestartRun> {
        let runs = self.runs.lock().await;
        runs.iter()
            .rev()
            .find(|kept| kept.run.namespace.as_deref() == namespace)
            .map(|kept| kept.run.clone())
    }

    async fn get(
        &self,
        namespace: Option<&str>,
        run_id: &str,
    ) -> Option<(RestartRun, Arc<AtomicBool>)> {
        let runs = self.runs.lock().await;
        runs.iter()
            .find(|kept| kept.run.run_id == run_id && kept.run.namespace.as_deref() == namespace)
            .map(|kept| (kept.run.clone(), kept.cancel.clone()))
    }

    /// Put a run among the kept ones; drop what is too old past `RUNS_KEPT`.
    async fn push(&self, run: RestartRun) -> Arc<AtomicBool> {
        let cancel = Arc::new(AtomicBool::new(false));
        let mut runs = self.runs.lock().await;
        runs.push(KeptRun {
            run,
            cancel: cancel.clone(),
        });
        let now = crate::state::now_ms();
        let mut kept: Vec<KeptRun> = Vec::with_capacity(RUNS_KEPT);
        for entry in runs.drain(..).rev() {
            let ended_long_ago = entry
                .run
                .finished_at
                .is_some_and(|at| now - at > RUN_KEPT_FOR_MS);
            if kept.len() < RUNS_KEPT && !ended_long_ago {
                kept.push(entry);
            }
        }
        kept.reverse();
        *runs = kept;
        cancel
    }

    async fn is_running(&self) -> bool {
        self.runs
            .lock()
            .await
            .iter()
            .any(|kept| kept.run.state == "running")
    }
}

/// Read strictly: the body is camelCase like the rest of the protocol, and a
/// field this hub does not know is refused (400) rather than dropped — a
/// request that asks for a plan must never come to a run.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RestartSessionsBody {
    /// Only sessions on these machines.
    #[serde(default)]
    machine_ids: Option<Vec<String>>,
    /// Only these sessions.
    #[serde(default)]
    session_ids: Option<Vec<String>>,
    /// Restart a session whose turn runs too (the turn is cancelled). Default.
    #[serde(default = "yes")]
    include_busy: bool,
    /// Answer what a run would do and start nothing.
    #[serde(default)]
    dry_run: bool,
}

fn yes() -> bool {
    true
}

/// The sessions a run would act on, with whether a turn runs in each.
async fn scope(
    state: &AppState,
    caller: &Caller,
    body: &RestartSessionsBody,
) -> Result<Vec<(SessionRow, bool)>, ApiError> {
    let rows = state
        .store
        .list_sessions_filtered(
            effective_namespace(caller, None).as_deref(),
            500,
            SessionListFilter {
                archived: berry_store::SessionArchiveFilter::ExcludeArchived,
                pinned: None,
            },
        )
        .await
        .map_err(ApiError::from_store)?;
    let mut out = Vec::new();
    for row in rows {
        if let Some(machines) = body.machine_ids.as_deref()
            && row
                .machine_id
                .as_deref()
                .is_none_or(|machine| !machines.iter().any(|id| id == machine))
        {
            continue;
        }
        if let Some(ids) = body.session_ids.as_deref()
            && !ids.iter().any(|id| *id == row.id)
        {
            continue;
        }
        let busy = crate::queue::active_turn(state, &row.id).await.is_some();
        out.push((row, busy));
    }
    Ok(out)
}

/// Whether the session's machine has a runner that drops sessions.
async fn can_restart(state: &AppState, session: &SessionRow) -> bool {
    crate::http::runner_for_session(state, session)
        .await
        .map(|(_, handle)| handle.local)
        .unwrap_or(false)
}

/// `POST /api/v1/maintenance/session-restarts` (admin) — `{dryRun: true}`
/// answers `{plan, counts}`; otherwise a run starts and the answer is 202
/// `{runId, status}`. One run at a time: 409 `restart_run_active`.
async fn start(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<RestartSessionsBody>, JsonRejection>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let caller = require_client(&state, &headers).await?;
    crate::auth::require_admin(&caller)?;
    let body = parse_json(body)?;
    let sessions = scope(&state, &caller, &body).await?;
    let mut plan = Vec::with_capacity(sessions.len());
    let mut queued = 0usize;
    let mut by_reason: std::collections::BTreeMap<String, usize> =
        std::collections::BTreeMap::new();
    for (row, busy) in &sessions {
        let able = can_restart(&state, row).await;
        if able {
            queued += 1;
        } else {
            *by_reason.entry("machine_offline".to_string()).or_default() += 1;
        }
        plan.push(json!({
            "sessionId": row.id,
            "machineId": row.machine_id,
            "flavor": row.agent,
            "busy": busy,
            "wouldRestart": able,
        }));
    }
    let counts = json!({
        "total": sessions.len(),
        "queued": queued,
        "skipped": sessions.len() - queued,
        "byReason": by_reason,
    });
    if body.dry_run {
        return Ok((
            StatusCode::OK,
            Json(json!({ "plan": { "sessions": plan }, "counts": counts })),
        ));
    }
    if state.session_restarts.is_running().await {
        return Err(ApiError::conflict(
            "restart_run_active",
            "a restart of sessions is already running",
        ));
    }
    let run_id = state.gen_id("rrun");
    let run = RestartRun {
        run_id: run_id.clone(),
        state: "running".to_string(),
        total: sessions.len(),
        done: 0,
        started_at: crate::state::now_ms(),
        finished_at: None,
        results: Vec::new(),
        namespace: effective_namespace(&caller, None),
    };
    let cancel = state.session_restarts.push(run).await;
    tokio::spawn(run_restart_all(
        state.clone(),
        caller,
        sessions,
        body.include_busy,
        run_id.clone(),
        cancel,
    ));
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({ "runId": run_id, "status": "running" })),
    ))
}

async fn record(state: &AppState, run_id: &str, update: impl FnOnce(&mut RestartRun)) {
    let mut runs = state.session_restarts.runs.lock().await;
    if let Some(kept) = runs.iter_mut().find(|kept| kept.run.run_id == run_id) {
        update(&mut kept.run);
    }
}

/// Restart the sessions one after another, noting what each came to.
async fn run_restart_all(
    state: AppState,
    caller: Caller,
    sessions: Vec<(SessionRow, bool)>,
    include_busy: bool,
    run_id: String,
    cancel: Arc<AtomicBool>,
) {
    for (row, busy) in sessions {
        if cancel.load(Ordering::SeqCst) {
            record(&state, &run_id, |run| {
                run.state = "cancelled".to_string();
                run.finished_at = Some(crate::state::now_ms());
            })
            .await;
            return;
        }
        let started = crate::state::now_ms();
        let mut result = RestartResult {
            session_id: row.id.clone(),
            machine_id: row.machine_id.clone(),
            flavor: row.agent.clone(),
            status: "restarted".to_string(),
            reason: None,
            code: None,
            ms: 0,
        };
        if !can_restart(&state, &row).await {
            result.status = "skipped".to_string();
            result.code = Some("machine_offline".to_string());
            result.reason = Some("the machine's runner is not connected".to_string());
        } else if busy {
            if include_busy {
                if let Err(err) = dispatch_cancel(
                    &state,
                    &caller,
                    &row.id,
                    None,
                    Some("session restarted by maintenance"),
                )
                .await
                {
                    result.status = "failed".to_string();
                    result.code = Some(err.code);
                    result.reason = Some(err.message);
                }
            } else {
                result.status = "skipped".to_string();
                result.code = Some("turn_active".to_string());
                result.reason = Some("a turn is running in the session".to_string());
            }
        }
        if result.status == "restarted"
            && let Ok((_, handle)) = crate::http::runner_for_session(&state, &row).await
        {
            // Best effort, as for one session: a turn cancelled is already
            // the most of it.
            let _ = crate::state::runner_request(
                &state,
                &handle,
                berry_protocol::methods::HUB_LOCAL,
                json!({ "op": "session.drop", "sessionId": row.id }),
                DROP_TIMEOUT,
            )
            .await;
        }
        result.ms = crate::state::now_ms() - started;
        record(&state, &run_id, |run| {
            run.results.push(result);
            run.done += 1;
        })
        .await;
    }
    record(&state, &run_id, |run| {
        if run.state == "running" {
            run.state = if cancel.load(Ordering::SeqCst) {
                "cancelled"
            } else {
                "done"
            }
            .to_string();
        }
        run.finished_at = Some(crate::state::now_ms());
    })
    .await;
}

/// `GET /api/v1/maintenance/session-restarts` (admin) -> `{current}`: the
/// newest run of the caller's namespace, or null.
async fn current(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    crate::auth::require_admin(&caller)?;
    let run = state
        .session_restarts
        .latest(effective_namespace(&caller, None).as_deref())
        .await;
    Ok(Json(json!({ "current": run })))
}

/// `GET /api/v1/maintenance/session-restarts/{runId}` (admin) -> `{run}`;
/// 404 `run_not_found`.
async fn get_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    crate::auth::require_admin(&caller)?;
    let (run, _) = state
        .session_restarts
        .get(effective_namespace(&caller, None).as_deref(), &run_id)
        .await
        .ok_or_else(|| ApiError::not_found("run_not_found", format!("run {run_id} not found")))?;
    Ok(Json(json!({ "run": run })))
}

/// `POST /api/v1/maintenance/session-restarts/{runId}/cancel` (admin) ->
/// `{cancelling: true}`: what is in flight finishes, nothing further starts.
async fn cancel_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    crate::auth::require_admin(&caller)?;
    let (_, cancel) = state
        .session_restarts
        .get(effective_namespace(&caller, None).as_deref(), &run_id)
        .await
        .ok_or_else(|| ApiError::not_found("run_not_found", format!("run {run_id} not found")))?;
    cancel.store(true, Ordering::SeqCst);
    Ok(Json(json!({ "cancelling": true })))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/maintenance/session-restarts",
            get(current).post(start),
        )
        .route(
            "/api/v1/maintenance/session-restarts/{run_id}",
            get(get_run),
        )
        .route(
            "/api/v1/maintenance/session-restarts/{run_id}/cancel",
            axum::routing::post(cancel_run),
        )
}
