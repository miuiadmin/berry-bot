//! Session mode, goal command, and plan-approval HTTP endpoints
//! (`POST /api/v1/sessions/{id}/mode`, `/goal`, `/plan/approve`)
//! extracted from `http.rs` under Berry 2.0 monolith decomposition.

use crate::auth::Caller;
use crate::error::ApiError;
use crate::http::{
    fetch_session_for_caller, parse_json, record_command, require_client, runner_for_session,
    send_command_frame,
};
use crate::state::{AppState, now_ms};
use crate::ws_util::notification;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::{Json, Router};
use berry_protocol::{
    BERRY_EVENT_SCHEMA_VERSION, BerryEvent, BerryEventPayload, Channel, EventIdInput, EventSource,
    GoalCommandParams, GoalCommandRequest, GoalCommandResponse, GoalRecord, GoalStatus, Origin,
    PlanResponseCommandParams, PlanResponseRequest, PlanResponseResponse,
    SessionConfigCommandParams, SessionModeDto, SetSessionModeRequest, SetSessionModeResponse,
    SourceKind, derive_event_id, methods,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/sessions/{id}/mode",
            axum::routing::post(set_session_mode),
        )
        .route(
            berry_tools::routes::SESSION_GOAL,
            axum::routing::post(goal_command),
        )
        .route(
            "/api/v1/sessions/{id}/plan/approve",
            axum::routing::post(respond_plan),
        )
}

// ---------------------------------------------------------------------------
// Session modes (D-03), goal commands (D-05), plan response (D-06)
// ---------------------------------------------------------------------------

/// `commands.command_id` / event marker length limit.
const MAX_COMMAND_ID_CHARS: usize = 128;
/// Legacy `MAX_CODEX_GOAL_OBJECTIVE_CHARS`.
const MAX_GOAL_OBJECTIVE_CHARS: usize = 4000;
/// Maximum plan-approval feedback length (characters).
const MAX_PLAN_FEEDBACK_CHARS: usize = 4000;

fn resolve_command_id(state: &AppState, raw: Option<&str>) -> Result<String, ApiError> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => {
            if id.chars().count() > MAX_COMMAND_ID_CHARS {
                Err(ApiError::bad_request(
                    "invalid_request",
                    format!("commandId must be at most {MAX_COMMAND_ID_CHARS} characters"),
                ))
            } else {
                Ok(id.to_string())
            }
        }
        None => Ok(state.gen_id("cmd")),
    }
}

/// Build a hub-originated `BerryEvent` (deterministic id from the native item
/// id + event type so retries with the same commandId dedupe).
pub(crate) fn hub_event(
    session_id: &str,
    native_item_id: &str,
    payload: BerryEventPayload,
    channel: Channel,
) -> BerryEvent {
    let event_id = derive_event_id(&EventIdInput {
        session_id,
        agent: None,
        native_session_id: None,
        native_turn_id: None,
        native_item_id: Some(native_item_id),
        event_type: payload.type_name(),
        revision: None,
    });
    BerryEvent {
        schema_version: BERRY_EVENT_SCHEMA_VERSION,
        event_id,
        session_id: session_id.to_string(),
        turn_id: None,
        epoch: None,
        seq: None,
        timestamp: now_ms(),
        source_seq: None,
        ingested_at: None,
        source: EventSource {
            kind: SourceKind::Hub,
            ..Default::default()
        },
        parent_event_id: None,
        correlation_id: None,
        channel,
        origin: Some(Origin::Live),
        payload,
    }
}

/// Append a hub event (which also folds it into the `session_state`
/// projection inside the append transaction) and broadcast it when newly
/// accepted.
pub(crate) async fn append_and_broadcast_event(
    state: &AppState,
    session_id: &str,
    event: BerryEvent,
) -> Result<BerryEvent, ApiError> {
    let outcome = state
        .store
        .append_event(session_id, event)
        .await
        .map_err(ApiError::from_store)?;
    if !outcome.deduplicated {
        crate::state::broadcast_event(state, session_id, &outcome.event).await;
        crate::notice_planner::enqueue_for_event(state, &outcome.event).await;
    }
    Ok(outcome.event)
}

/// `POST /api/v1/sessions/{id}/mode` body `{permissionMode?, interactionMode?,
/// commandId?}` (D-03) -> 200 `SetSessionModeResponse`.
///
/// Validation order: body shape (at least one field) -> vocabulary ->
/// authorization (404 cross-namespace) -> flavor allowlist (400
/// `invalid_permission_mode`) -> machine capability allowlist (409
/// `machine_capability_mismatch`). On success the session columns are updated,
/// a `session.mode.changed` event is appended+broadcast (source `hub`), and an
/// online runner receives `hub.command.session_config` (best effort: offline
/// runners leave `dispatched: false` and apply the persisted mode on resume).
async fn set_session_mode(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<SetSessionModeRequest>, JsonRejection>,
) -> Result<Json<SetSessionModeResponse>, ApiError> {
    let caller = crate::http::require_bot_or_human(&state, &headers).await?;
    let req = parse_json(body)?;
    if req.permission_mode.is_none() && req.interaction_mode.is_none() {
        return Err(ApiError::bad_request(
            "invalid_request",
            "at least one of permissionMode or interactionMode is required",
        ));
    }
    if let Some(pm) = req.permission_mode.as_deref()
        && !crate::modes::is_known_permission_mode(pm)
    {
        return Err(ApiError::bad_request(
            "invalid_permission_mode",
            format!("unknown permissionMode `{pm}`"),
        ));
    }
    if let Some(im) = req.interaction_mode.as_deref()
        && !crate::modes::is_known_interaction_mode(im)
    {
        return Err(ApiError::bad_request(
            "invalid_interaction_mode",
            format!("unknown interactionMode `{im}`"),
        ));
    }
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    if let Some(pm) = req.permission_mode.as_deref() {
        let flavor = crate::modes::flavor_for_session(&session);
        if !crate::modes::is_permission_mode_allowed_for_flavor(pm, &flavor) {
            return Err(ApiError::bad_request(
                "invalid_permission_mode",
                format!("permissionMode `{pm}` is not supported for agent `{flavor}`"),
            ));
        }
    }
    if let Some(machine_id) = session
        .machine_id
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
        && let Some(machine) = state
            .store
            .get_machine(machine_id)
            .await
            .map_err(ApiError::from_store)?
    {
        if let Some(pm) = req.permission_mode.as_deref()
            && let Some(allowed) = crate::modes::machine_mode_allowlist(
                machine.capabilities.as_ref(),
                "permissionModes",
                "permission_modes",
            )
            && !allowed.iter().any(|mode| mode == pm)
        {
            return Err(ApiError::conflict(
                "machine_capability_mismatch",
                format!("machine {machine_id} does not support permissionMode `{pm}`"),
            ));
        }
        if let Some(im) = req.interaction_mode.as_deref()
            && let Some(allowed) = crate::modes::machine_mode_allowlist(
                machine.capabilities.as_ref(),
                "interactionModes",
                "interaction_modes",
            )
            && !allowed.iter().any(|mode| mode == im)
        {
            return Err(ApiError::conflict(
                "machine_capability_mismatch",
                format!("machine {machine_id} does not support interactionMode `{im}`"),
            ));
        }
    }
    let command_id = resolve_command_id(&state, req.command_id.as_deref())?;
    let row = state
        .store
        .set_session_modes(
            &id,
            req.permission_mode.as_deref(),
            req.interaction_mode.as_deref(),
        )
        .await
        .map_err(ApiError::from_store)?;
    let event = hub_event(
        &id,
        &format!("mode:{command_id}"),
        BerryEventPayload::SessionModeChanged {
            mode: None,
            permission_mode: req.permission_mode.clone(),
            interaction_mode: req.interaction_mode.clone(),
        },
        Channel::State,
    );
    append_and_broadcast_event(&state, &id, event).await?;

    let mut dispatched = false;
    if let Ok((_, handle)) = runner_for_session(&state, &row).await {
        let params = SessionConfigCommandParams {
            command_id: command_id.clone(),
            session_id: id.clone(),
            permission_mode: req.permission_mode.clone(),
            interaction_mode: req.interaction_mode.clone(),
            model: None,
            reasoning_effort: None,
        };
        if let Ok(value) = serde_json::to_value(&params) {
            let frame = notification(methods::HUB_COMMAND_SESSION_CONFIG, value);
            match send_command_frame(&handle.tx, &frame).await {
                Ok(()) => {
                    dispatched = true;
                    record_command(&state, &command_id, &id, "session_mode").await;
                }
                Err(err) => {
                    tracing::warn!(error = %err, session_id = %id, "failed to route session mode to runner");
                }
            }
        }
    }
    let mode = SessionModeDto {
        mode: None,
        permission_mode: row.permission_mode.clone(),
        interaction_mode: row.interaction_mode.clone(),
    };
    let mut session = crate::session_view::session_dto(&row, false);
    crate::sessions_http::fill_status_summary(&state, &row, &mut session).await;
    Ok(Json(SetSessionModeResponse {
        session,
        mode,
        dispatched,
        command_id,
    }))
}

/// `POST /api/v1/sessions/{id}/goal` body `GoalCommandRequest` (D-05) -> 200
/// `GoalCommandResponse`.
///
/// - `show` is local-only: appends `goal.command{action:"show",
///   executedLocally:true}`, returns the projected goal; no runner needed and
///   allowed during an active turn.
/// - `set` (objective required, <=4000 chars; optional `tokenBudget` >=0),
///   `pause`, `resume`, `clear` require **no active turn** (409 `turn_active`)
///   and an online runner (409 `runner_unavailable`). State conflicts are 409
///   `goal_conflict` / `goal_not_found`. On success the command is routed as
///   `hub.command.goal`, then the hub appends `goal.command{executedLocally:
///   false}` followed by the canonical `goal.updated` / `goal.cleared` event so
///   the projection reflects the transition immediately (a later provider
///   `goal.updated` from the runner remains authoritative).
pub(crate) async fn goal_command_for_caller(
    state: &AppState,
    caller: &Caller,
    id: &str,
    req: GoalCommandRequest,
) -> Result<GoalCommandResponse, ApiError> {
    let command = req.command.trim().to_ascii_lowercase();
    if !matches!(
        command.as_str(),
        "set" | "show" | "clear" | "pause" | "resume"
    ) {
        return Err(ApiError::bad_request(
            "invalid_request",
            "command must be one of set, show, clear, pause, resume",
        ));
    }
    let objective = req
        .objective
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if command == "set" {
        let Some(obj) = objective.as_deref() else {
            return Err(ApiError::bad_request(
                "invalid_request",
                "objective is required for set",
            ));
        };
        if obj.chars().count() > MAX_GOAL_OBJECTIVE_CHARS {
            return Err(ApiError::bad_request(
                "invalid_request",
                format!("objective must be at most {MAX_GOAL_OBJECTIVE_CHARS} characters"),
            ));
        }
    }
    if let Some(budget) = req.token_budget
        && budget < 0
    {
        return Err(ApiError::bad_request(
            "invalid_request",
            "tokenBudget must be >= 0",
        ));
    }
    let command_id = resolve_command_id(state, req.command_id.as_deref())?;
    let session = fetch_session_for_caller(state, caller, id).await?;

    if command == "show" {
        let projection = state
            .store
            .get_session_state(id)
            .await
            .map_err(ApiError::from_store)?
            .unwrap_or_default();
        let event = hub_event(
            id,
            &format!("goal-show:{command_id}"),
            BerryEventPayload::GoalCommand {
                action: "show".to_string(),
                objective: None,
                executed_locally: Some(true),
            },
            Channel::Control,
        );
        let stored = append_and_broadcast_event(state, id, event).await?;
        return Ok(GoalCommandResponse {
            command_id,
            command,
            state: "locally_executed".to_string(),
            goal: projection.goal,
            event_ids: vec![stored.event_id],
        });
    }

    // Serialize the active-turn check + command dispatch + canonical event
    // append under the queue gate (same discipline as prompt dispatch).
    let _gate = state.queue_gate.lock().await;
    if crate::queue::active_turn(state, id).await.is_some() {
        return Err(ApiError::conflict(
            "turn_active",
            format!("session {id} has an active turn; finish or cancel it before `{command}`"),
        ));
    }
    let (_, handle) = runner_for_session(state, &session).await?;
    let projection = state
        .store
        .get_session_state(id)
        .await
        .map_err(ApiError::from_store)?
        .unwrap_or_default();
    let current_goal = projection.goal.clone();
    let now = now_ms();
    let canonical_payload = match command.as_str() {
        "set" => {
            if let Some(goal) = &current_goal
                && matches!(goal.status, GoalStatus::Active | GoalStatus::Paused)
            {
                return Err(ApiError::conflict(
                    "goal_conflict",
                    "a goal is already active or paused; clear it before setting a new one",
                ));
            }
            let goal = GoalRecord {
                goal_id: state.gen_id("goal"),
                thread_id: None,
                turn_id: None,
                objective: objective.clone().unwrap_or_default(),
                status: GoalStatus::Active,
                origin: Some("synthesized".to_string()),
                confidence: None,
                token_budget: req.token_budget,
                tokens_used: Some(0),
                time_used_seconds: Some(0),
                iterations: Some(0),
                last_reason: None,
                checks: None,
                last_check: None,
                created_at: Some(now),
                updated_at: Some(now),
                ..Default::default()
            };
            BerryEventPayload::GoalUpdated { goal }
        }
        "pause" => {
            let Some(mut goal) = current_goal.clone() else {
                return Err(ApiError::conflict(
                    "goal_not_found",
                    "no current goal to pause",
                ));
            };
            if goal.status != GoalStatus::Active {
                return Err(ApiError::conflict(
                    "goal_conflict",
                    "only an active goal can be paused",
                ));
            }
            goal.status = GoalStatus::Paused;
            goal.updated_at = Some(now);
            BerryEventPayload::GoalUpdated { goal }
        }
        "resume" => {
            let Some(mut goal) = current_goal.clone() else {
                return Err(ApiError::conflict(
                    "goal_not_found",
                    "no current goal to resume",
                ));
            };
            if goal.status != GoalStatus::Paused {
                return Err(ApiError::conflict(
                    "goal_conflict",
                    "only a paused goal can be resumed",
                ));
            }
            goal.status = GoalStatus::Active;
            goal.updated_at = Some(now);
            BerryEventPayload::GoalUpdated { goal }
        }
        "clear" => {
            let Some(goal) = current_goal.clone() else {
                return Err(ApiError::conflict(
                    "goal_not_found",
                    "no current goal to clear",
                ));
            };
            BerryEventPayload::GoalCleared {
                goal_id: Some(goal.goal_id.to_string()),
                reason: Some("user".to_string()),
            }
        }
        _ => unreachable!("command validated above"),
    };

    let params = GoalCommandParams {
        command_id: command_id.to_string(),
        session_id: id.to_string(),
        command: command.clone(),
        objective: if command == "set" {
            objective.clone()
        } else {
            None
        },
        token_budget: if command == "set" {
            req.token_budget
        } else {
            None
        },
    };
    let value = serde_json::to_value(&params)
        .map_err(|_| ApiError::internal("failed to serialize command params"))?;
    let frame = notification(methods::HUB_COMMAND_GOAL, value);
    send_command_frame(&handle.tx, &frame).await?;

    let command_event = hub_event(
        id,
        &format!("goal-cmd:{command_id}"),
        BerryEventPayload::GoalCommand {
            action: command.clone(),
            objective: if command == "set" {
                objective.clone()
            } else {
                None
            },
            executed_locally: Some(false),
        },
        Channel::Control,
    );
    let stored_command = append_and_broadcast_event(state, id, command_event).await?;
    let mut event_ids = vec![stored_command.event_id];
    let canonical = hub_event(
        id,
        &format!("goal-state:{command_id}"),
        canonical_payload,
        Channel::State,
    );
    let stored_canonical = append_and_broadcast_event(state, id, canonical).await?;
    event_ids.push(stored_canonical.event_id);
    let goal_after = state
        .store
        .get_session_state(id)
        .await
        .map_err(ApiError::from_store)?
        .and_then(|projection| projection.goal);
    record_command(state, &command_id, id, "goal").await;
    Ok(GoalCommandResponse {
        command_id,
        command,
        state: "dispatched".to_string(),
        goal: goal_after,
        event_ids,
    })
}

async fn goal_command(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<GoalCommandRequest>, JsonRejection>,
) -> Result<Json<GoalCommandResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    goal_command_for_caller(&state, &caller, &id, req)
        .await
        .map(Json)
}

/// `POST /api/v1/sessions/{id}/plan/approve` body `PlanResponseRequest`
/// (`{planId, decision:"approve"|"reject", feedback?, commandId?}`) -> 202
/// `PlanResponseResponse` (D-06).
///
/// Validates plan id (non-empty), decision (`approve`/`reject`), feedback
/// length; requires the session's projected plan to exist and match `planId`
/// (409 `stale_plan`), to be a proposed plan (kind `proposed_plan` or unset;
/// else 409 `plan_not_proposed`) and not already resolved (409 `plan_resolved`).
/// Routes `hub.command.plan_response` to the online runner (409
/// `runner_unavailable`) and appends+broadcasts
/// `plan.updated{status:"approved"|"rejected"}`.
async fn respond_plan(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<PlanResponseRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<PlanResponseResponse>), ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    let plan_id = req.plan_id.trim().to_string();
    if plan_id.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_request",
            "planId must not be empty",
        ));
    }
    let decision = req.decision.trim().to_ascii_lowercase();
    if decision != "approve" && decision != "reject" {
        return Err(ApiError::bad_request(
            "invalid_request",
            "decision must be approve or reject",
        ));
    }
    let feedback = req
        .feedback
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(fb) = feedback.as_deref()
        && fb.chars().count() > MAX_PLAN_FEEDBACK_CHARS
    {
        return Err(ApiError::bad_request(
            "invalid_request",
            format!("feedback must be at most {MAX_PLAN_FEEDBACK_CHARS} characters"),
        ));
    }
    let command_id = resolve_command_id(&state, req.command_id.as_deref())?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let _gate = state.queue_gate.lock().await;
    let projection = state
        .store
        .get_session_state(&id)
        .await
        .map_err(ApiError::from_store)?
        .unwrap_or_default();
    let Some(plan) = projection.plan.clone() else {
        return Err(ApiError::conflict(
            "stale_plan",
            "no current plan to respond to",
        ));
    };
    if plan.plan_id != plan_id {
        return Err(ApiError::conflict(
            "stale_plan",
            format!(
                "plan `{plan_id}` is not the current plan (`{}`)",
                plan.plan_id
            ),
        ));
    }
    if let Some(kind) = plan.kind.as_deref()
        && kind != "proposed_plan"
    {
        return Err(ApiError::conflict(
            "plan_not_proposed",
            format!("plan `{plan_id}` is a `{kind}` plan, not a proposed plan"),
        ));
    }
    if let Some(status) = plan.status.as_deref()
        && matches!(status, "approved" | "rejected")
    {
        return Err(ApiError::conflict(
            "plan_resolved",
            format!("plan `{plan_id}` was already {status}"),
        ));
    }
    let (_, handle) = runner_for_session(&state, &session).await?;
    let new_status = if decision == "approve" {
        "approved"
    } else {
        "rejected"
    };
    let mut updated_plan = plan;
    updated_plan.status = Some(new_status.to_string());
    let params = PlanResponseCommandParams {
        command_id: command_id.clone(),
        session_id: id.clone(),
        plan_id: plan_id.clone(),
        decision: decision.clone(),
        feedback: feedback.clone(),
    };
    let value = serde_json::to_value(&params)
        .map_err(|_| ApiError::internal("failed to serialize command params"))?;
    let frame = notification(methods::HUB_COMMAND_PLAN_RESPONSE, value);
    send_command_frame(&handle.tx, &frame).await?;
    let event = hub_event(
        &id,
        &format!("plan-response:{command_id}"),
        BerryEventPayload::PlanUpdated {
            plan: updated_plan.clone(),
        },
        Channel::State,
    );
    let stored = append_and_broadcast_event(&state, &id, event).await?;
    record_command(&state, &command_id, &id, "plan_response").await;
    Ok((
        StatusCode::ACCEPTED,
        Json(PlanResponseResponse {
            command_id,
            plan_id,
            decision,
            state: "dispatched".to_string(),
            plan: Some(updated_plan),
            event_ids: vec![stored.event_id],
        }),
    ))
}
