//! G-15 activity / observations:
//! `GET /api/v1/activity`, `GET /api/v1/sessions/{id}/observations` and the
//! best-effort [`record_observation`] helper used by hub hooks.
//!
//! Live tails reuse the existing SSE event stream
//! (`GET /api/v1/sessions/{id}/events/stream`); the observation stream is
//! poll-based with keyset pagination (`before=<seq>`).

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use berry_protocol::{ActivityResponse, ObservationDto};
use berry_store::{NewObservation, ObservationFilter, ObservationRow};
use serde_json::Value;

use crate::auth::Caller;
use crate::error::ApiError;
use crate::http::{is_valid_namespace, require_client};
use crate::state::AppState;

/// Maximum summary length stored (characters; truncated on insert).
pub const MAX_OBSERVATION_SUMMARY_CHARS: usize = 512;
/// Default page size for observation listings.
const DEFAULT_ACTIVITY_LIMIT: i64 = 50;
/// Maximum page size accepted by the observation endpoints.
const MAX_ACTIVITY_LIMIT: i64 = 200;
/// Maximum `kind` length (matches `observations.kind VARCHAR(64)`).
const MAX_KIND_CHARS: usize = 64;

/// Record one best-effort activity observation. Store failures are logged and
/// swallowed so hooks never fail the primary request.
pub async fn record_observation(
    state: &AppState,
    namespace: &str,
    session_id: Option<&str>,
    machine_id: Option<&str>,
    kind: &str,
    summary: Option<&str>,
    payload: Option<Value>,
) {
    let summary = summary.map(|s| s.chars().take(MAX_OBSERVATION_SUMMARY_CHARS).collect());
    let new = NewObservation {
        namespace: namespace.to_string(),
        session_id: session_id.map(str::to_string),
        machine_id: machine_id.map(str::to_string),
        kind: kind.to_string(),
        summary,
        payload,
    };
    if let Err(err) = state.store.insert_observation(new).await {
        tracing::warn!(error = %err, kind = %kind, "failed to record observation");
    }
    if let Some(mid) = machine_id
        && matches!(kind, "machine.online" | "machine.offline")
    {
        let online_state = if kind == "machine.online" {
            "online"
        } else {
            "offline"
        };
        crate::list_changes::notify_machine_changed(state, namespace, mid, online_state, kind)
            .await;
    }
}

fn parse_opt_i64(query: &HashMap<String, String>, key: &str) -> Result<Option<i64>, ApiError> {
    match query.get(key).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => Ok(None),
        Some(raw) => raw.parse::<i64>().map(Some).map_err(|_| {
            ApiError::bad_request("invalid_query", format!("{key} must be an integer"))
        }),
    }
}

fn parse_activity_limit(query: &HashMap<String, String>) -> Result<i64, ApiError> {
    match query
        .get("limit")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        None => Ok(DEFAULT_ACTIVITY_LIMIT),
        Some(raw) => raw
            .parse::<i64>()
            .map(|v| v.clamp(1, MAX_ACTIVITY_LIMIT))
            .map_err(|_| ApiError::bad_request("invalid_query", "limit must be an integer")),
    }
}

fn to_dto(row: ObservationRow) -> ObservationDto {
    ObservationDto {
        seq: row.seq,
        id: row.id,
        namespace: row.namespace,
        session_id: row.session_id,
        machine_id: row.machine_id,
        kind: row.kind,
        summary: row.summary,
        payload: row.payload,
        created_at: row.created_at,
    }
}

/// Run one observation query with `limit + 1` rows to detect a next page.
async fn list_page(
    state: &AppState,
    mut filter: ObservationFilter,
) -> Result<ActivityResponse, ApiError> {
    let requested = filter.limit.clamp(1, MAX_ACTIVITY_LIMIT);
    filter.limit = requested + 1;
    let mut rows = state
        .store
        .list_observations(&filter)
        .await
        .map_err(ApiError::from_store)?;
    let has_more = rows.len() as i64 > requested;
    if has_more {
        rows.truncate(requested as usize);
    }
    let next_cursor = if has_more {
        rows.last().map(|row| row.seq.to_string())
    } else {
        None
    };
    Ok(ActivityResponse {
        items: rows.into_iter().map(to_dto).collect(),
        next_cursor,
    })
}

/// `GET /api/v1/activity?namespace=&sessionId=&machineId=&kind=&since=&before=&limit=`
///
/// Client auth. Users are pinned to their own namespace (query `namespace`
/// ignored); Admin may filter by a validated namespace or omit it (all).
/// `since` is an epoch-ms lower bound (`created_at > since`); `before` is an
/// exclusive `seq` cursor (use `nextCursor` from the previous page); `limit`
/// defaults to 50 (clamped 1..=200).
pub async fn activity(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<ActivityResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let requested_ns = query
        .get("namespace")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let namespace = match &caller {
        Caller::Admin => match requested_ns {
            Some(ns) => {
                if !is_valid_namespace(ns) {
                    return Err(ApiError::bad_request(
                        "invalid_namespace",
                        "namespace must match [A-Za-z0-9_.-]{1,64}",
                    ));
                }
                Some(ns.to_string())
            }
            None => None,
        },
        Caller::User { namespace, .. } => Some(namespace.clone()),
    };
    let kind = query
        .get("kind")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(kind) = &kind
        && kind.chars().count() > MAX_KIND_CHARS
    {
        return Err(ApiError::bad_request(
            "invalid_query",
            format!("kind must be at most {MAX_KIND_CHARS} characters"),
        ));
    }
    let filter = ObservationFilter {
        namespace,
        session_id: query
            .get("sessionId")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        machine_id: query
            .get("machineId")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        kind,
        since: parse_opt_i64(&query, "since")?,
        before_seq: parse_opt_i64(&query, "before")?,
        limit: parse_activity_limit(&query)?,
    };
    Ok(Json(list_page(&state, filter).await?))
}

/// `GET /api/v1/sessions/{id}/observations?kind=&since=&before=&limit=` —
/// observations for one authorized session (cross-namespace → 404
/// `session_not_found`).
pub async fn session_observations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<ActivityResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = state
        .store
        .get_session(&id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|session| caller.can_access_session(session))
        .ok_or_else(|| {
            ApiError::not_found("session_not_found", format!("session {id} not found"))
        })?;
    let kind = query
        .get("kind")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(kind) = &kind
        && kind.chars().count() > MAX_KIND_CHARS
    {
        return Err(ApiError::bad_request(
            "invalid_query",
            format!("kind must be at most {MAX_KIND_CHARS} characters"),
        ));
    }
    let filter = ObservationFilter {
        namespace: Some(session.namespace),
        session_id: Some(id),
        machine_id: None,
        kind,
        since: parse_opt_i64(&query, "since")?,
        before_seq: parse_opt_i64(&query, "before")?,
        limit: parse_activity_limit(&query)?,
    };
    Ok(Json(list_page(&state, filter).await?))
}
