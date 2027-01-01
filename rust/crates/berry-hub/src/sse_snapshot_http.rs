//! SSE event stream (`GET /api/v1/sessions/{id}/events/stream`) and session
//! snapshot (`GET /api/v1/sessions/{id}/snapshot[?light=1]`) HTTP endpoints
//! extracted from `http.rs` under Berry 2.0 monolith decomposition.

use std::collections::HashMap;
use std::convert::Infallible;
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::response::IntoResponse;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::{Json, Router};
use berry_protocol::{
    BerryEvent, EventBatchKind, EventCursor, HubSnapshotRequired, SessionDto, StreamKind, methods,
};
use berry_store::SessionStateProjection;
use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::error::ApiError;
use crate::http::{
    decorate_session_dto_for_caller, fetch_session_for_caller, parse_limit, require_client_or_query,
};
use crate::state::{
    AppState, CONNECTION_BUFFER, SUBSCRIBER_BUFFER, Subscriber, remove_subscription,
};
use crate::ws_util::hub_event_position;

const SSE_REPLAY_PAGE_LIMIT: i64 = 500;
const SSE_REPLAY_MAX_PAGES: usize = 10;
const SSE_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(15);
const SSE_CONTROL_BUFFER: usize = 8;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/sessions/{id}/events/stream",
            axum::routing::get(stream_events),
        )
        .route(
            "/api/v1/sessions/{id}/snapshot",
            axum::routing::get(get_snapshot),
        )
}

// ---------------------------------------------------------------------------
// SSE event stream + snapshot (M2)
// ---------------------------------------------------------------------------

/// Parse the replay cursor for SSE from `?after=epoch:seq`, falling back to
/// the `Last-Event-ID` header. A malformed cursor is a JSON 400.
fn parse_sse_after(
    headers: &HeaderMap,
    query: &HashMap<String, String>,
) -> Result<Option<EventCursor>, ApiError> {
    let raw = query
        .get("after")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            headers
                .get("last-event-id")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    match raw {
        Some(raw) => EventCursor::parse(raw)
            .map(Some)
            .ok_or_else(|| ApiError::bad_request("invalid_cursor", "after must be epoch:seq")),
        None => Ok(None),
    }
}

/// `GET /api/v1/sessions/{id}/events/stream?after=epoch:seq&token=`
///
/// Server-Sent Events mirror of the WS `client.subscribe` flow (same cursor
/// semantics, same bounded replay):
///
/// - `event: berry-event` / `data: <BerryEvent JSON>` per event — replay pages
///   first, then live broadcasts from the hub subscription;
/// - `event: snapshot-required` / `data: {"sessionId","reason"}` when the
///   cursor is stale, replay exceeds the page cap, or the subscriber lags —
///   this always ends the stream (client then pulls `/snapshot`);
/// - `: ping` comment every 15s as a keep-alive.
///
/// Auth: `Authorization: Bearer <client token>` or `?token=<client token>`.
/// Unknown sessions return JSON 404, malformed `after` returns JSON 400.
async fn stream_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<impl IntoResponse, ApiError> {
    let caller = if let Some(ticket) = query
        .get("ticket")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        state.consume_stream_ticket(ticket, "/api/v1/sessions/events/stream", Some(&id))?
    } else {
        require_client_or_query(&state, &headers, &query).await?
    };
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let after = parse_sse_after(&headers, &query)?;

    let shutdown = state.shutdown.subscribe();
    let already_shutting_down = *shutdown.borrow();
    let (tx, rx) = mpsc::channel::<Event>(CONNECTION_BUFFER);
    tokio::spawn(run_sse_connection(state, session.id, after, tx));

    // A graceful hub shutdown ends the stream cleanly instead of leaving the
    // browser's SSE connection cut; its reconnect then finds the new process.
    let stream = futures_util::stream::unfold(
        (rx, shutdown, already_shutting_down),
        |(mut rx, mut shutdown, already_shutting_down)| async move {
            if already_shutting_down {
                return None;
            }
            tokio::select! {
                biased;
                _ = shutdown.changed() => None,
                item = rx.recv() => item
                    .map(|event| (Ok::<Event, Infallible>(event), (rx, shutdown, false))),
            }
        },
    );
    Ok(Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(SSE_KEEPALIVE_INTERVAL)
            .text("ping"),
    ))
}

/// What one SSE replay-to-caught-up pass ended with.
enum SseReplay {
    CaughtUp(Option<EventCursor>),
    SnapshotRequired(String),
    Failed,
}

/// Send the session's events after `after` (exclusive), page by page, as
/// `berry-event` SSE events. Used before registering the live subscription
/// and, once it is registered, to catch up whatever was appended in between.
async fn sse_replay_events(
    state: &AppState,
    session_id: &str,
    after: Option<EventCursor>,
    tx: &mpsc::Sender<Event>,
) -> SseReplay {
    let mut cursor = after;
    let mut pages = 0usize;
    loop {
        let page = match state
            .store
            .list_events(session_id, cursor, SSE_REPLAY_PAGE_LIMIT)
            .await
        {
            Ok(page) => page,
            Err(err) => {
                tracing::warn!(error = %err, session_id = %session_id, "SSE replay failed");
                return SseReplay::SnapshotRequired("store_error".to_string());
            }
        };
        if page.kind == EventBatchKind::SnapshotRequired {
            return SseReplay::SnapshotRequired(
                page.reason
                    .unwrap_or_else(|| "snapshot_required".to_string()),
            );
        }
        for event in &page.events {
            let ev = match event_to_sse(event) {
                Ok(ev) => ev,
                Err(err) => {
                    tracing::warn!(error = %err, session_id = %session_id, "failed to encode SSE event");
                    continue;
                }
            };
            if tx.send(ev).await.is_err() {
                return SseReplay::Failed;
            }
        }
        if let Some(next) = page.next_cursor {
            cursor = Some(next);
        }
        if !page.has_more {
            return SseReplay::CaughtUp(cursor);
        }
        pages += 1;
        if pages >= SSE_REPLAY_MAX_PAGES {
            return SseReplay::SnapshotRequired("replay_limit_exceeded".to_string());
        }
    }
}

/// Per-SSE-connection driver: replay -> subscribe -> catch up -> forward live frames.
/// Cleans up its subscription when the client disconnects (receiver dropped).
async fn run_sse_connection(
    state: AppState,
    session_id: String,
    after: Option<EventCursor>,
    tx: mpsc::Sender<Event>,
) {
    // 1. Replay from `after` page by page (identical bounds to WS replay).
    let mut cursor = match sse_replay_events(&state, &session_id, after, &tx).await {
        SseReplay::CaughtUp(cursor) => cursor,
        SseReplay::SnapshotRequired(reason) => {
            let _ = send_snapshot_required(&tx, &session_id, &reason).await;
            return;
        }
        SseReplay::Failed => return,
    };

    // 2. Register the live subscription in the shared subscriber table. The
    //    event queue carries WS-shaped `hub.event` notifications (reusing
    //    `broadcast_event`); the control queue carries lag notifications.
    let sub_id = state.next_sub_id();
    let (sub_tx, mut sub_rx) = mpsc::channel::<String>(SUBSCRIBER_BUFFER);
    let (ctrl_tx, mut ctrl_rx) = mpsc::channel::<String>(SSE_CONTROL_BUFFER);
    {
        let mut guard = state.subscribers.write().await;
        guard.entry(session_id.clone()).or_default().insert(
            sub_id,
            Subscriber {
                tx: sub_tx,
                conn_tx: ctrl_tx,
            },
        );
    }

    // 2b. Catch up events appended between the last replay page and the
    //     subscription registration: they were neither replayed nor broadcast
    //     to this subscriber. Frames the live queue already holds for them are
    //     dropped by the cursor floor below.
    match sse_replay_events(&state, &session_id, cursor, &tx).await {
        SseReplay::CaughtUp(next) => cursor = next,
        SseReplay::SnapshotRequired(reason) => {
            remove_subscription(&state, &session_id, sub_id).await;
            let _ = send_snapshot_required(&tx, &session_id, &reason).await;
            return;
        }
        SseReplay::Failed => {
            remove_subscription(&state, &session_id, sub_id).await;
            return;
        }
    }
    let mut floor: Option<(i64, i64)> = cursor.map(|c| (c.epoch, c.seq));

    // 3. Forward live frames until the client goes away or a lag notification
    //    ends the stream.
    let closed = tx.clone();
    loop {
        tokio::select! {
            _ = closed.closed() => break,
            msg = sub_rx.recv() => match msg {
                Some(frame) => {
                    let duplicate = match hub_event_position(&frame) {
                        Some((epoch, seq)) => {
                            let drop = floor.is_some_and(|(fe, fs)| {
                                epoch < fe || (epoch == fe && seq <= fs)
                            });
                            if !drop {
                                floor = Some((epoch, seq));
                            }
                            drop
                        }
                        None => false,
                    };
                    if !duplicate {
                        match ws_frame_to_sse(&frame) {
                            Some(ev) => {
                                if tx.send(ev).await.is_err() {
                                    break;
                                }
                            }
                            None => tracing::debug!(session_id = %session_id, "SSE dropped unrecognized hub frame"),
                        }
                    }
                }
                None => break,
            },
            ctrl = ctrl_rx.recv() => {
                if let Some(frame) = ctrl
                    && let Some(ev) = ws_frame_to_sse(&frame)
                {
                    let _ = tx.send(ev).await;
                }
                // `hub.snapshot-required` (subscriber lagged): send it, then
                // end the stream so the client re-snapshots.
                break;
            }
        }
    }

    remove_subscription(&state, &session_id, sub_id).await;
}

fn event_to_sse(event: &BerryEvent) -> Result<Event, serde_json::Error> {
    Ok(Event::default()
        .event("berry-event")
        .data(serde_json::to_string(event)?))
}

async fn send_snapshot_required(tx: &mpsc::Sender<Event>, session_id: &str, reason: &str) -> bool {
    let payload = serde_json::to_string(&HubSnapshotRequired {
        session_id: session_id.to_string(),
        reason: reason.to_string(),
    })
    .unwrap_or_else(|_| json!({"sessionId": session_id, "reason": reason}).to_string());
    tx.send(Event::default().event("snapshot-required").data(payload))
        .await
        .is_ok()
}

/// Translate a broadcast WS notification frame (`hub.event` /
/// `hub.snapshot-required`) into its SSE equivalent.
fn ws_frame_to_sse(text: &str) -> Option<Event> {
    let frame: Value = serde_json::from_str(text).ok()?;
    let method = frame.get("method")?.as_str()?;
    let params = frame.get("params")?;
    match method {
        methods::HUB_EVENT => {
            let data = serde_json::to_string(params.get("event")?).ok()?;
            Some(Event::default().event("berry-event").data(data))
        }
        methods::HUB_SNAPSHOT_REQUIRED => {
            let data = serde_json::to_string(params).ok()?;
            Some(Event::default().event("snapshot-required").data(data))
        }
        _ => None,
    }
}

/// `GET /api/v1/sessions/{id}/snapshot?limit=200`
///
/// Response: `{"session": SessionDto, "cursor": {epoch, seq}, "recentEvents":
/// [BerryEvent...], "state": SessionStateProjection}` — `recentEvents` are the
/// last `limit` events (1..=500, default 200) of the session's current epoch in
/// ascending `seq` order, `cursor` is the position to resume streaming after
/// them, and `state` is the persisted `session_state` projection (goal / plan /
/// workflows / background / subagents / pendingPermissions / questions / usage
/// / modes / errors / notices / compactions / ...). `cursor` is always
/// present; a session with no events yields `recentEvents: []`,
/// `cursor: {epoch, seq: 0}` and an empty state with the session's modes.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotResponse {
    session: SessionDto,
    cursor: EventCursor,
    recent_events: Vec<BerryEvent>,
    /// Streams in flight right now, with their whole text so far: the
    /// recent-events window may start in the middle of a long stream.
    active_streams: Vec<ActiveStreamDto>,
    state: SessionStateProjection,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ActiveStreamDto {
    stream_id: String,
    kind: StreamKind,
    text: String,
    offset: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn_id: Option<String>,
    seq: i64,
}

async fn get_snapshot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<SnapshotResponse>, ApiError> {
    let caller = crate::http::require_bot_or_human(&state, &headers).await?;
    let light = query
        .get("light")
        .is_some_and(|v| matches!(v.trim(), "1" | "true" | "yes"));
    let limit = parse_limit(&query, 200);
    // A-14: read session, recent events tail, persisted state+tools, and active
    // streams inside one InnoDB REPEATABLE READ snapshot transaction so a
    // concurrent runner append or rewind can never return a torn snapshot.
    let state_for_snap = state.clone();
    let id_for_snap = id.clone();
    let snap = crate::db_exec::run_cancel_safe_guarded(
        crate::db_exec::heavy_read_semaphore(),
        std::time::Duration::from_secs(6),
        async move {
            state_for_snap
                .store
                .read_consistent_snapshot(&id_for_snap, light, limit)
                .await
                .map_err(ApiError::from_store)
        },
    )
    .await?
    .ok_or_else(|| ApiError::not_found("session_not_found", format!("session {id} not found")))?;
    if !caller.can_access_session(&snap.session) {
        return Err(ApiError::not_found(
            "session_not_found",
            format!("session {id} not found"),
        ));
    }
    let session = snap.session;
    // The snapshot's session is the caller's decorated DTO: read state with
    // its authoritative version, manual unread, availability, active turn and
    // tasks. Sending the bare row made the browser rebuild those fields from
    // epoch/seq and lose the caller's state.
    let session_dto = decorate_session_dto_for_caller(&state, &caller, &session).await?;
    let recent_events = snap.recent_events;
    let cursor = snap.cursor;
    let mut projection = snap.state;
    if light {
        prune_projection_for_light_snapshot(&mut projection);
    }
    {
        let mode = projection.mode.get_or_insert_default();
        if session.permission_mode.is_some() {
            mode.permission_mode = session.permission_mode.clone();
        }
        if session.interaction_mode.is_some() {
            mode.interaction_mode = session.interaction_mode.clone();
        }
    }
    let active_streams: Vec<ActiveStreamDto> = snap
        .active_streams
        .into_iter()
        .map(|stream| ActiveStreamDto {
            stream_id: stream.stream_id,
            kind: stream.kind,
            text: stream.text,
            offset: stream.offset,
            turn_id: stream.turn_id,
            seq: stream.seq,
        })
        .collect();
    Ok(Json(SnapshotResponse {
        session: session_dto,
        cursor,
        recent_events,
        active_streams,
        state: projection,
    }))
}

fn keep_tail<T>(items: &mut Vec<T>, max: usize) {
    if items.len() > max {
        let drop_n = items.len() - max;
        items.drain(..drop_n);
    }
}

/// Prune historical bulk from `SessionStateProjection` for `GET /snapshot?light=1`
/// so the light state header stays strictly bounded well below the 50 KB SLA
/// budget even on multi-hundred-turn sessions with large compaction summaries,
/// while preserving 100% of live/in-flight state (`active_turn`, `mode`,
/// `pending_permissions`, `questions`, `plan`, `goal`, `usage`, `waiting`,
/// non-terminal tools/background/workflows/subagents/prompts, unresolved errors).
fn prune_projection_for_light_snapshot(projection: &mut SessionStateProjection) {
    const LIGHT_TAIL_KEEP: usize = 5;
    const LIGHT_COMPACTIONS_KEEP: usize = 2;

    projection.tools.retain(|tool| !tool.status.is_terminal());
    projection.background.retain(|bg| {
        !matches!(
            bg.status.as_str(),
            "completed" | "failed" | "cancelled" | "lost" | "finished"
        )
    });
    projection.workflows.retain(|wf| {
        !matches!(
            wf.status.as_str(),
            "completed" | "failed" | "cancelled" | "finished"
        )
    });
    projection.subagents.retain(|sa| {
        !matches!(
            sa.status.as_str(),
            "completed" | "failed" | "cancelled" | "finished"
        )
    });
    projection.prompts.retain(|prompt| {
        !matches!(
            prompt.status.as_str(),
            "consumed" | "cancelled" | "failed" | "verified"
        )
    });
    // Keep all unresolved errors; cap resolved historical errors to recent tail.
    let mut unresolved_errors = Vec::new();
    let mut resolved_errors = Vec::new();
    for entry in std::mem::take(&mut projection.errors) {
        if entry.resolved {
            resolved_errors.push(entry);
        } else {
            unresolved_errors.push(entry);
        }
    }
    keep_tail(&mut resolved_errors, LIGHT_TAIL_KEEP);
    resolved_errors.extend(unresolved_errors);
    projection.errors = resolved_errors;

    keep_tail(&mut projection.usage_round_summaries, LIGHT_TAIL_KEEP);
    keep_tail(&mut projection.turns, LIGHT_TAIL_KEEP);
    keep_tail(&mut projection.notices, LIGHT_TAIL_KEEP);
    keep_tail(&mut projection.commands, LIGHT_TAIL_KEEP);
    keep_tail(&mut projection.goal_commands, LIGHT_TAIL_KEEP);
    keep_tail(&mut projection.images, LIGHT_TAIL_KEEP);
    keep_tail(&mut projection.diffs, LIGHT_TAIL_KEEP);
    for diff in &mut projection.diffs {
        // Multi-KB unified diffs live in `/timeline` and full `/snapshot`.
        diff.diff = None;
    }
    keep_tail(&mut projection.compactions, LIGHT_COMPACTIONS_KEEP);
    for compaction in &mut projection.compactions {
        // Multi-KB compaction prose summaries live in `/timeline` and full `/snapshot`.
        compaction.summary = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_store::{CompactionEntry, DiffEntry, NoticeEntry, PromptEntry};

    #[test]
    fn light_snapshot_prunes_large_compactions_notices_and_terminal_history_under_50kb() {
        let mut proj = SessionStateProjection::default();
        for i in 0..10 {
            proj.compactions.push(CompactionEntry {
                id: format!("cmp-{i}"),
                status: "completed".into(),
                summary: Some("x".repeat(8_000)),
                tokens_before: Some(150_000),
                tokens_after: Some(20_000),
                ..Default::default()
            });
        }
        for i in 0..50 {
            proj.notices.push(NoticeEntry {
                id: format!("n-{i}"),
                message: Some("historical notice text".repeat(10)),
                ..Default::default()
            });
        }
        proj.prompts.push(PromptEntry {
            key: "done".into(),
            status: "consumed".into(),
            text: Some("old prompt".repeat(200)),
            ..Default::default()
        });
        proj.prompts.push(PromptEntry {
            key: "live".into(),
            status: "queued".into(),
            text: Some("pending prompt".into()),
            ..Default::default()
        });
        proj.diffs.push(DiffEntry {
            path: Some("src/main.rs".into()),
            diff: Some("+line\n".repeat(4_000)),
            ..Default::default()
        });

        prune_projection_for_light_snapshot(&mut proj);
        assert_eq!(proj.compactions.len(), 2);
        assert!(proj.compactions.iter().all(|c| c.summary.is_none()));
        assert_eq!(proj.notices.len(), 5);
        assert_eq!(proj.prompts.len(), 1);
        assert_eq!(proj.prompts[0].key, "live");
        assert!(proj.diffs[0].diff.is_none());

        let serialized = serde_json::to_vec(&proj).expect("serialize");
        assert!(
            serialized.len() < 10_000,
            "pruned light state must stay far under 50 KB (got {} B)",
            serialized.len()
        );
    }
}
