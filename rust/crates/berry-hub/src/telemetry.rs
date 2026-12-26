//! G-14 telemetry:
//! - `POST /api/v1/telemetry/events` — client auth (User/Admin): batch ingest
//!   of lightweight client telemetry events (1..=`BERRY_TELEMETRY_MAX_BATCH`,
//!   default 100). Each event is validated: `type` 1..=64 and `name`
//!   1..=128 chars of `[A-Za-z0-9_.:-]`, `value` finite if present, `ts`
//!   within `[0, now + 5min]` (default `now`), `attributes` a JSON object whose
//!   serialized size is ≤ 4096 bytes. Violations → 400 `invalid_event`; batch
//!   too large → 400 `too_many_events`; empty batch → 400 `invalid_request`.
//! - `GET /api/v1/telemetry/summary?from=&to=&namespace=` — Admin only:
//!   aggregate `count/sum/avg/min/max` grouped by type and by name.
//! - `GET /api/v1/telemetry/events?namespace=&type=&name=&from=&to=&limit=` —
//!   Admin only: newest-first stored events.

use std::collections::HashMap;

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use berry_protocol::{
    TelemetryBucketDto, TelemetryEventDto, TelemetryEventInput, TelemetryEventsResponse,
    TelemetryIngestRequest, TelemetryIngestResponse, TelemetrySummaryResponse,
};

use crate::auth::{Caller, require_admin};
use crate::error::ApiError;
use crate::http::{is_valid_namespace, parse_json, require_client};
use crate::state::{AppState, now_ms};

/// Maximum length of a telemetry `type` (matches DB column).
const MAX_TYPE_CHARS: usize = 64;
/// Maximum length of a telemetry `name` (matches DB column).
const MAX_NAME_CHARS: usize = 128;
/// Maximum serialized size of `attributes` JSON.
const MAX_ATTRIBUTES_BYTES: usize = 4096;
/// Allowed future clock skew for a client-supplied `ts` (5 minutes).
const MAX_TS_FUTURE_SKEW_MS: i64 = 300_000;

fn valid_token_field(value: &str, max_chars: usize) -> bool {
    let len = value.chars().count();
    (1..=max_chars).contains(&len)
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
}

fn invalid_event(index: usize, message: impl Into<String>) -> ApiError {
    ApiError::bad_request(
        "invalid_event",
        format!("events[{index}]: {}", message.into()),
    )
}

fn validate_event(
    index: usize,
    input: &TelemetryEventInput,
    now: i64,
) -> Result<berry_store::NewTelemetryEvent, ApiError> {
    if !valid_token_field(&input.event_type, MAX_TYPE_CHARS) {
        return Err(invalid_event(
            index,
            format!("type must be 1-{MAX_TYPE_CHARS} characters of [A-Za-z0-9_.:-]"),
        ));
    }
    if !valid_token_field(&input.name, MAX_NAME_CHARS) {
        return Err(invalid_event(
            index,
            format!("name must be 1-{MAX_NAME_CHARS} characters of [A-Za-z0-9_.:-]"),
        ));
    }
    if let Some(value) = input.value
        && !value.is_finite()
    {
        return Err(invalid_event(index, "value must be a finite number"));
    }
    let ts = input.ts.unwrap_or(now);
    if ts < 0 || ts > now.saturating_add(MAX_TS_FUTURE_SKEW_MS) {
        return Err(invalid_event(
            index,
            "ts must be a non-negative epoch-ms timestamp not more than 5 minutes in the future",
        ));
    }
    if let Some(attrs) = &input.attributes {
        if !attrs.is_object() {
            return Err(invalid_event(index, "attributes must be a JSON object"));
        }
        let size = serde_json::to_vec(attrs)
            .map_err(|_| invalid_event(index, "attributes is not serializable"))?
            .len();
        if size > MAX_ATTRIBUTES_BYTES {
            return Err(invalid_event(
                index,
                format!("attributes must be at most {MAX_ATTRIBUTES_BYTES} bytes when serialized"),
            ));
        }
    }
    Ok(berry_store::NewTelemetryEvent {
        event_type: input.event_type.clone(),
        name: input.name.clone(),
        value: input.value,
        ts,
        attributes: input.attributes.clone(),
    })
}

/// Resolve the ingest namespace: users are pinned to their own (explicit
/// different namespace → 403 `namespace_forbidden`); Admin uses `?namespace=`
/// (validated) or `"default"`.
fn ingest_namespace(caller: &Caller, query: &HashMap<String, String>) -> Result<String, ApiError> {
    let requested = query
        .get("namespace")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    match caller {
        Caller::Admin => {
            let ns = requested.unwrap_or("default").to_string();
            if !is_valid_namespace(&ns) {
                return Err(ApiError::bad_request(
                    "invalid_namespace",
                    "namespace must match [A-Za-z0-9_.-]{1,64}",
                ));
            }
            Ok(ns)
        }
        Caller::User { namespace, .. } => {
            if let Some(req) = requested
                && req != namespace
            {
                return Err(ApiError::forbidden(
                    "namespace_forbidden",
                    format!("cannot post telemetry to namespace {req}"),
                ));
            }
            Ok(namespace.clone())
        }
    }
}

/// `POST /api/v1/telemetry/events?namespace=` → 202 `{accepted}`.
pub async fn ingest_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Result<Json<TelemetryIngestRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<TelemetryIngestResponse>), ApiError> {
    let caller = require_client(&state, &headers).await?;
    let namespace = ingest_namespace(&caller, &query)?;
    let req = parse_json(body)?;
    if req.events.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_request",
            "events must contain at least one event",
        ));
    }
    let max_batch = state.config.telemetry_max_batch.max(1);
    if req.events.len() as u64 > max_batch {
        return Err(ApiError::bad_request(
            "too_many_events",
            format!(
                "at most {max_batch} events per request (got {})",
                req.events.len()
            ),
        ));
    }
    let now = now_ms();
    let mut events = Vec::with_capacity(req.events.len());
    for (index, input) in req.events.iter().enumerate() {
        events.push(validate_event(index, input, now)?);
    }
    let accepted = state
        .store
        .insert_telemetry_events(&namespace, caller.user_id(), &events)
        .await
        .map_err(ApiError::from_store)?;
    Ok((
        StatusCode::ACCEPTED,
        Json(TelemetryIngestResponse { accepted }),
    ))
}

fn parse_opt_i64(query: &HashMap<String, String>, key: &str) -> Result<Option<i64>, ApiError> {
    match query.get(key).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => Ok(None),
        Some(raw) => raw.parse::<i64>().map(Some).map_err(|_| {
            ApiError::bad_request("invalid_query", format!("{key} must be an integer"))
        }),
    }
}

fn summary_namespace(
    caller: &Caller,
    query: &HashMap<String, String>,
) -> Result<Option<String>, ApiError> {
    match caller {
        Caller::Admin => match query
            .get("namespace")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            Some(ns) => {
                if !is_valid_namespace(ns) {
                    return Err(ApiError::bad_request(
                        "invalid_namespace",
                        "namespace must match [A-Za-z0-9_.-]{1,64}",
                    ));
                }
                Ok(Some(ns.to_string()))
            }
            None => Ok(None),
        },
        Caller::User { .. } => Ok(None),
    }
}

/// `GET /api/v1/telemetry/summary?from=&to=&namespace=` — Admin only.
pub async fn summary(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<TelemetrySummaryResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    require_admin(&caller)?;
    let namespace = summary_namespace(&caller, &query)?;
    let from = parse_opt_i64(&query, "from")?;
    let to = parse_opt_i64(&query, "to")?;
    if let (Some(from), Some(to)) = (from, to)
        && from > to
    {
        return Err(ApiError::bad_request(
            "invalid_query",
            "from must be less than or equal to to",
        ));
    }
    let summary = state
        .store
        .telemetry_summary(namespace.as_deref(), from, to)
        .await
        .map_err(ApiError::from_store)?;
    let map_bucket = |b: berry_store::TelemetryBucket| TelemetryBucketDto {
        key: b.key,
        count: b.count,
        sum: b.sum,
        avg: b.avg,
        min: b.min,
        max: b.max,
    };
    Ok(Json(TelemetrySummaryResponse {
        from,
        to,
        total: summary.total,
        by_type: summary.by_type.into_iter().map(map_bucket).collect(),
        by_name: summary.by_name.into_iter().map(map_bucket).collect(),
    }))
}

/// `GET /api/v1/telemetry/events?namespace=&type=&name=&from=&to=&limit=` —
/// Admin only, newest-first (`limit` default 50, clamped 1..=500).
pub async fn list_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<TelemetryEventsResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    require_admin(&caller)?;
    let namespace = summary_namespace(&caller, &query)?;
    let from = parse_opt_i64(&query, "from")?;
    let to = parse_opt_i64(&query, "to")?;
    if let (Some(from), Some(to)) = (from, to)
        && from > to
    {
        return Err(ApiError::bad_request(
            "invalid_query",
            "from must be less than or equal to to",
        ));
    }
    let limit = match query
        .get("limit")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        None => 50,
        Some(raw) => raw
            .parse::<i64>()
            .map(|v| v.clamp(1, 500))
            .map_err(|_| ApiError::bad_request("invalid_query", "limit must be an integer"))?,
    };
    let filter = berry_store::TelemetryFilter {
        namespace,
        event_type: query
            .get("type")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        name: query
            .get("name")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        from,
        to,
        limit,
    };
    let rows = state
        .store
        .list_telemetry_events(&filter)
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(TelemetryEventsResponse {
        events: rows
            .into_iter()
            .map(|row| TelemetryEventDto {
                id: row.id,
                namespace: row.namespace,
                user_id: row.user_id,
                event_type: row.event_type,
                name: row.name,
                value: row.value,
                ts: row.ts,
                attributes: row.attributes,
                received_at: row.received_at,
            })
            .collect(),
    }))
}
