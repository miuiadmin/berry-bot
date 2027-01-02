//! The conversation timeline on one cursor (M7.4): messages, tool calls and
//! thinking blocks in the journal's `(epoch, seq)` order.
//!
//! Today the old Web's window reads a page from `/messages` (ordered by the
//! projection's `(createdAt, seq)`) and a stretch of tool calls and thinking
//! blocks from `/transcript` (ordered by time), then merges them in the
//! bridge. The two clocks disagree for queued prompts and delayed events, a
//! page boundary can fall inside a tool call, and the bridge has to invent a
//! sentinel cursor (`BEFORE_ANY_SEQ`) whenever the oldest row is not a
//! message. This endpoint is the single source: every row carries the journal
//! seq of the event it belongs to, and pages are cut on `(epoch, seq)`.
//!
//! Where a row's journal seq comes from (migration 0024):
//! - an answer: its `message.settled` event;
//! - a prompt the runner took: the `turn.started` event that invoked it
//!   (a queued prompt moves here from its `prompt.queued` event at dispatch);
//! - a prompt still waiting: its `prompt.queued` event;
//! - a tool call: its first `tool.*` event (usually `tool.started`), its
//!   result: the terminal event (`tool.completed|failed|cancelled`);
//! - a thinking block: its `thinking.settled` event.
//!
//! Rows projected before the column existed (or by a previous hub after a
//! rollback) have no event seq; they are placed at the latest event at or
//! before their timestamp. A tool call that began before the page boundary
//! contributes only its result row to the page (the call row belongs to the
//! page holding its `tool.started`); one that began inside the page and has
//! not ended yet contributes its call row.

use std::collections::{BTreeMap, HashMap, HashSet};

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use berry_protocol::ToolCallRecord;
use berry_store::{MessageRow, SessionRow, StoreError, TranscriptEventRow, TranscriptKinds};
use serde::Serialize;
use serde_json::Value;

use crate::error::ApiError;
use crate::http::{fetch_session_for_caller, parse_limit, require_client};
use crate::state::AppState;
use crate::transcript::{self, ToolFold};

/// `GET /api/v1/sessions/{id}/timeline?limit=&before=epoch:seq&after=epoch:seq`.
pub async fn handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<TimelineResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let cursor = |name: &str| -> Result<Option<(i64, i64)>, ApiError> {
        match query
            .get(name)
            .map(|raw| raw.trim())
            .filter(|raw| !raw.is_empty())
        {
            None => Ok(None),
            Some(raw) => parse_cursor(raw).map(Some).ok_or_else(|| {
                ApiError::bad_request("invalid_cursor", format!("{name} must be epoch:seq"))
            }),
        }
    };
    let before = cursor("before")?;
    let after = cursor("after")?;
    let limit = parse_limit(&query, 50);
    let preview_mode = matches!(
        query.get("previewMode").map(|s| s.trim()),
        Some("1" | "true")
    );
    let min_conversation = matches!(
        query.get("minConversation").map(|s| s.trim()),
        Some("1" | "true")
    );
    let state_for_task = state.clone();
    let session_for_task = session.clone();
    let mut page = crate::db_exec::run_cancel_safe_guarded(
        crate::db_exec::heavy_read_semaphore(),
        std::time::Duration::from_secs(6),
        async move {
            let mut page = read(&state_for_task, &session_for_task, before, after, limit)
                .await
                .map_err(ApiError::from_store)?;
            // Berry 2.1 (`WB-P12`): when `minConversation=1` on a tail read and
            // the page contains only tool/reasoning rows, widen one bounded hop
            // so the first screen includes at least one conversation message.
            if min_conversation
                && before.is_none()
                && after.is_none()
                && page.next_before.is_some()
                && !page.rows.iter().any(|row| {
                    matches!(
                        row,
                        TimelineRow::Message { .. } | TimelineRow::ArtifactFile { .. }
                    )
                })
            {
                let expanded = (limit.saturating_mul(3)).min(200);
                if expanded > limit {
                    page = read(&state_for_task, &session_for_task, None, None, expanded)
                        .await
                        .map_err(ApiError::from_store)?;
                }
            }
            Ok(page)
        },
    )
    .await?;
    if preview_mode {
        apply_preview_truncation(&mut page.rows);
    }
    Ok(Json(page))
}

fn apply_preview_truncation(rows: &mut [TimelineRow]) {
    const MAX_PREVIEW_CHARS: usize = 2048;
    for row in rows {
        match row {
            TimelineRow::ToolResult { tool, .. } | TimelineRow::ToolCall { tool, .. } => {
                if let Some(Value::String(out)) = &mut tool.output
                    && out.chars().count() > MAX_PREVIEW_CHARS
                {
                    let mut truncated: String = out.chars().take(MAX_PREVIEW_CHARS).collect();
                    truncated.push_str("\n…[preview truncated]");
                    *out = truncated;
                }
            }
            TimelineRow::Reasoning { text, .. } if text.chars().count() > MAX_PREVIEW_CHARS => {
                let mut truncated: String = text.chars().take(MAX_PREVIEW_CHARS).collect();
                truncated.push('…');
                *text = truncated;
            }
            _ => {}
        }
    }
}

/// How many tool events one page read may scan; a call's updates are folded
/// into one row, so the event budget is larger than the row limit.
const TOOL_EVENT_BUDGET: i64 = 4_000;
/// Earlier events read to find the start of a call whose first event in the
/// page is a continuation.
const CALL_START_LOOKBACK: i64 = 256;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TimelineHead {
    /// Journal seq of the newest message row.
    pub seq: i64,
    /// Its timeline position timestamp (`createdAt`).
    pub at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TimelineRow {
    #[serde(rename_all = "camelCase")]
    Message {
        seq: i64,
        id: String,
        local_id: Option<String>,
        role: Option<String>,
        content: Value,
        created_at: i64,
        invoked_at: Option<i64>,
        delivery_state: String,
    },
    #[serde(rename_all = "camelCase")]
    ToolCall {
        seq: i64,
        call_id: String,
        started_at: i64,
        tool: ToolCallRecord,
    },
    #[serde(rename_all = "camelCase")]
    ToolResult {
        seq: i64,
        call_id: String,
        completed_at: i64,
        tool: ToolCallRecord,
    },
    #[serde(rename_all = "camelCase")]
    Reasoning {
        seq: i64,
        id: String,
        stream_id: String,
        item_id: Option<String>,
        started_at: i64,
        settled_at: i64,
        text: String,
    },
    /// A line the runner said itself and kept (a notice with `inTranscript`):
    /// a turn still open and silent, a turn that ended without a text reply.
    #[serde(rename_all = "camelCase")]
    Notice {
        seq: i64,
        /// `notice:<epoch>:<seq>` — the id a client gives the same line live.
        id: String,
        at: i64,
        severity: Option<String>,
        title: Option<String>,
        message: String,
    },
    /// A media or file artifact delivered to the session (`artifact.file` /
    /// legacy `artifact.image`), persisted in the timeline so Web / Android /
    /// iOS render the exact same inline video/image/audio or file card across
    /// refreshes and pagination (P11 / `2.2-W2-07`).
    #[serde(rename_all = "camelCase")]
    ArtifactFile {
        seq: i64,
        /// `file:<file_id>` — matches the id live `artifact.file` projection assigns.
        id: String,
        at: i64,
        file_id: String,
        filename: String,
        mime_type: String,
        size: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        sha256: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        caption: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        expires_at: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        call_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        display_mode: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        width: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        height: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        duration_ms: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        poster_file_id: Option<String>,
    },
}

impl TimelineRow {
    pub fn seq(&self) -> i64 {
        match self {
            TimelineRow::Message { seq, .. }
            | TimelineRow::ToolCall { seq, .. }
            | TimelineRow::ToolResult { seq, .. }
            | TimelineRow::Reasoning { seq, .. }
            | TimelineRow::Notice { seq, .. }
            | TimelineRow::ArtifactFile { seq, .. } => *seq,
        }
    }

    /// Order among rows that share one journal seq: message, call, result,
    /// thinking, a line the runner said; then id. (Rows of one event are rare
    /// — a legacy row placed by timestamp can share a seq with a live one.)
    fn rank(&self) -> u8 {
        match self {
            TimelineRow::Message { .. } => 0,
            TimelineRow::ToolCall { .. } => 1,
            TimelineRow::ToolResult { .. } => 2,
            TimelineRow::Reasoning { .. } => 3,
            TimelineRow::Notice { .. } => 4,
            TimelineRow::ArtifactFile { .. } => 5,
        }
    }

    fn id(&self) -> &str {
        match self {
            TimelineRow::Message { id, .. } => id,
            TimelineRow::ToolCall { call_id, .. } | TimelineRow::ToolResult { call_id, .. } => {
                call_id
            }
            TimelineRow::Reasoning { id, .. }
            | TimelineRow::Notice { id, .. }
            | TimelineRow::ArtifactFile { id, .. } => id,
        }
    }

    fn at(&self) -> i64 {
        match self {
            TimelineRow::Message { created_at, .. } => *created_at,
            TimelineRow::ToolCall { started_at, .. } => *started_at,
            TimelineRow::ToolResult { completed_at, .. } => *completed_at,
            TimelineRow::Reasoning { started_at, .. } => *started_at,
            TimelineRow::Notice { at, .. } | TimelineRow::ArtifactFile { at, .. } => *at,
        }
    }

    fn order_key(&self) -> (i64, i64, u8, String) {
        (self.seq(), self.at(), self.rank(), self.id().to_string())
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineResponse {
    /// `timeline`, or `snapshot_required` when a cursor belongs to an old
    /// epoch (a rewind / fork / clear renumbered the journal).
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub epoch: i64,
    pub rows: Vec<TimelineRow>,
    /// Opaque `epoch:seq` cursors: pass as `before=` / `after=`. Both are
    /// exclusive bounds on the journal seq.
    pub next_before: Option<String>,
    pub next_after: Option<String>,
    pub has_more_before: bool,
    pub has_more_after: bool,
    /// The newest message row of the session (for a browser's head/sync
    /// bookkeeping); absent until a message is tied to a journal event.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head: Option<TimelineHead>,
    pub last_seq: i64,
    /// The timestamp of the journal head (`last_seq`), so a reader can pair
    /// `(last_event_at, last_seq)` as a position that bounds every row of the
    /// snapshot — the hub's `head` is the newest *message* row only and may
    /// sit behind tool/thinking rows.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_event_at: Option<i64>,
    pub transcript_seq: i64,
}

fn cursor_string(epoch: i64, seq: i64) -> String {
    format!("{epoch}:{seq}")
}

/// Parse an `epoch:seq` cursor. `None` for anything else.
pub fn parse_cursor(raw: &str) -> Option<(i64, i64)> {
    let (epoch, seq) = raw.trim().split_once(':')?;
    let epoch = epoch.parse::<i64>().ok()?;
    let seq = seq.parse::<i64>().ok()?;
    (epoch >= 0 && seq >= 0).then_some((epoch, seq))
}

fn snapshot_required(session: &SessionRow, reason: &str) -> TimelineResponse {
    TimelineResponse {
        kind: "snapshot_required",
        reason: Some(reason.to_string()),
        epoch: session.epoch,
        rows: Vec::new(),
        next_before: None,
        next_after: None,
        has_more_before: false,
        has_more_after: false,
        head: None,
        last_seq: session.last_seq,
        last_event_at: session.last_event_at,
        transcript_seq: session.transcript_seq,
    }
}

/// Read a timeline page.
///
/// Mode by cursor: neither → the newest `limit` rows; `before` only → the
/// newest rows below that seq; `after` only → the earliest rows above it;
/// both → the newest rows strictly between them. Same epoch as the session
/// or `snapshot_required`.
pub async fn read(
    state: &AppState,
    session: &SessionRow,
    before: Option<(i64, i64)>,
    after: Option<(i64, i64)>,
    limit: i64,
) -> Result<TimelineResponse, StoreError> {
    if let Some((epoch, _)) = before
        && epoch != session.epoch
    {
        return Ok(snapshot_required(session, "epoch_changed"));
    }
    if let Some((epoch, _)) = after
        && epoch != session.epoch
    {
        return Ok(snapshot_required(session, "epoch_changed"));
    }
    let limit = limit.clamp(1, 500);
    let epoch = session.epoch;
    let store = &state.store;
    let after_seq = after.map(|(_, seq)| seq);
    let before_seq = before.map(|(_, seq)| seq);
    let forward = after_seq.is_some() && before_seq.is_none();

    // Fetch each stream with a small margin: a row boundary that lands in a
    // run of rows sharing one seq is widened to the whole run, and the
    // margin lets `hasMore` see the row beyond the page.
    let fetch_margin = 64;
    let row_fetch = limit + fetch_margin;
    let null_rows = store.list_messages_without_event_seq(&session.id).await?;
    let mut fallback_seqs: HashMap<i64, i64> = HashMap::new();
    let mut backfill: Vec<(String, i64)> = Vec::new();
    if !null_rows.is_empty() {
        // A-14: keep `GET /timeline` free of synchronous read-path DB writes.
        // Rows projected before `event_seq` existed take the latest timeline
        // event at or before their timestamp in memory for this response, while
        // persistence runs asynchronously off the request path.
        let positions = store.visible_event_positions(&session.id, epoch).await?;
        for row in &null_rows {
            let seq = match fallback_seqs.get(&row.created_at) {
                Some(seq) => *seq,
                None => {
                    let at = positions.partition_point(|(ts, _)| *ts <= row.created_at);
                    let seq = if at == 0 { 0 } else { positions[at - 1].1 };
                    fallback_seqs.insert(row.created_at, seq);
                    seq
                }
            };
            backfill.push((row.id.clone(), seq));
        }
    }

    // Run the independent reads in two bounded `tokio::join!` waves (<=3
    // concurrent connections per timeline request) and NEVER `try_join!`, so
    // one slow/failed branch never cancels sibling `sqlx-mysql` futures mid-packet.
    let (head_res, message_rows_res, artifact_res) = tokio::join!(
        store.newest_message_position(&session.id),
        store.list_messages_by_event_seq(&session.id, after_seq, before_seq, !forward, row_fetch),
        store.list_transcript_events_by_seq(
            &session.id,
            epoch,
            TranscriptKinds::Artifacts,
            after_seq,
            before_seq,
            !forward,
            row_fetch,
        ),
    );
    let (reasoning_res, notice_res, tool_res) = tokio::join!(
        store.list_transcript_events_by_seq(
            &session.id,
            epoch,
            TranscriptKinds::ReasoningSettled,
            after_seq,
            before_seq,
            !forward,
            row_fetch,
        ),
        store.list_transcript_events_by_seq(
            &session.id,
            epoch,
            TranscriptKinds::Notices,
            after_seq,
            before_seq,
            !forward,
            row_fetch,
        ),
        load_tool_events(
            store,
            &session.id,
            epoch,
            after_seq,
            before_seq,
            forward,
            row_fetch,
        )
    );
    let head = head_res?;
    let message_rows = message_rows_res?;
    let artifact_events = artifact_res?;
    let reasoning_events = reasoning_res?;
    let notice_events = notice_res?;
    let (tool_events, tools_truncated) = tool_res?;
    let mut head = head.map(|(at, seq)| TimelineHead { seq, at });
    let message_truncated = message_rows.len() as i64 >= row_fetch;
    let artifacts_truncated = artifact_events.len() as i64 >= row_fetch;
    let reasoning_truncated = reasoning_events.len() as i64 >= row_fetch;
    let notices_truncated = notice_events.len() as i64 >= row_fetch;

    let mut seen_message_ids: HashSet<String> = HashSet::with_capacity(message_rows.len());
    let mut candidates: Vec<TimelineRow> = Vec::new();
    for row in message_rows {
        seen_message_ids.insert(row.id.clone());
        candidates.push(message_row_to_timeline(row));
    }
    for row in null_rows {
        if seen_message_ids.contains(&row.id) {
            continue;
        }
        let seq = fallback_seqs.get(&row.created_at).copied().unwrap_or(0);
        let candidate_head = TimelineHead {
            seq,
            at: row.created_at,
        };
        if head
            .as_ref()
            .is_none_or(|cur| (candidate_head.seq, candidate_head.at) > (cur.seq, cur.at))
        {
            head = Some(candidate_head);
        }
        if in_bounds(seq, after_seq, before_seq) {
            candidates.push(message_row_to_timeline_at(row, seq));
        }
    }
    if !backfill.is_empty() {
        let bg_store = store.clone();
        let bg_sid = session.id.clone();
        tokio::spawn(async move {
            for (message_id, seq) in backfill {
                if let Err(err) = bg_store
                    .set_message_event_seq(&bg_sid, &message_id, seq)
                    .await
                {
                    tracing::warn!(
                        error = %err,
                        session_id = %bg_sid,
                        message_id = %message_id,
                        "failed to backfill a legacy message's timeline position"
                    );
                }
            }
        });
    }
    candidates.extend(reasoning_rows(state, &reasoning_events, &session.id, epoch).await?);
    candidates.extend(notice_rows(&notice_events, epoch));
    candidates.extend(artifact_rows(&artifact_events));
    candidates.extend(
        tool_rows(
            state,
            &tool_events,
            &session.id,
            epoch,
            after_seq,
            before_seq,
        )
        .await?,
    );
    // The streams were filtered by the bounds in SQL; rows built from a
    // fold's earlier history can sit outside them — filter once more.
    candidates.retain(|row| in_bounds(row.seq(), after_seq, before_seq));
    candidates.sort_by_key(|row| row.order_key());

    let may_truncate = message_truncated
        || reasoning_truncated
        || tools_truncated
        || notices_truncated
        || artifacts_truncated;
    let (rows, has_more_before, has_more_after, next_before, next_after) = if forward {
        let (taken, more) = take_forward(candidates, limit as usize);
        let next_after = taken.last().map(|row| cursor_string(epoch, row.seq()));
        (taken, false, more || may_truncate, None, next_after)
    } else {
        let (taken, more) = take_backward(candidates, limit as usize);
        let next_before = taken.first().map(|row| cursor_string(epoch, row.seq()));
        (taken, more || may_truncate, false, next_before, None)
    };

    Ok(TimelineResponse {
        kind: "timeline",
        reason: None,
        epoch,
        rows,
        next_before,
        next_after,
        has_more_before,
        has_more_after,
        head,
        last_seq: session.last_seq,
        last_event_at: session.last_event_at,
        transcript_seq: session.transcript_seq,
    })
}

fn in_bounds(seq: i64, after: Option<i64>, before: Option<i64>) -> bool {
    after.is_none_or(|a| seq > a) && before.is_none_or(|b| seq < b)
}

/// The smallest boundary scan one page starts with; a runner whose terminal
/// event repeats (`dsh` `tool.completed`) doubles it until the scan names a
/// whole page's worth of calls.
const TOOL_BOUNDARY_SCAN_MIN: i64 = 32;

/// Read only the tool events a page can show. Every timeline tool row has a
/// boundary event behind it — a call row its `tool.started`, a result row its
/// terminal event — so the boundary seqs give the narrowest seq span that can
/// hold the page's tool rows; the full `tool.*` read is confined to that span
/// instead of scanning the session's whole tool history (a session with
/// ~1,800 calls carried ~10 MB of tool events and spent ~0.5 s on every
/// timeline page, even `limit=20`, 2026-12-29). Returns the events and whether
/// tool rows beyond the read span may exist.
async fn load_tool_events(
    store: &berry_store::Store,
    session_id: &str,
    epoch: i64,
    after_seq: Option<i64>,
    before_seq: Option<i64>,
    forward: bool,
    row_fetch: i64,
) -> Result<(Vec<TranscriptEventRow>, bool), StoreError> {
    // Cap per-page tool deserialization budget and doubling hops so repetitive
    // `dsh` tool.completed events cannot trigger 5x 4,000-row LONGTEXT scans
    // (~2.2s) on a single `/timeline` request.
    let tool_budget = TOOL_EVENT_BUDGET
        .min(1_000)
        .max(row_fetch.saturating_mul(4));
    let needed_calls = row_fetch.max(1) as usize;
    let mut boundary_limit = row_fetch
        .saturating_mul(2)
        .clamp(TOOL_BOUNDARY_SCAN_MIN, tool_budget);
    const MAX_SCAN_ROUNDS: u8 = 2;
    let mut round: u8 = 0;
    loop {
        round = round.saturating_add(1);
        let mut boundaries = store
            .list_tool_boundary_seqs(
                session_id,
                epoch,
                after_seq,
                before_seq,
                !forward,
                boundary_limit.saturating_add(1),
            )
            .await?;
        let truncated = boundaries.len() as i64 > boundary_limit;
        if truncated {
            boundaries.truncate(boundary_limit as usize);
        }
        let Some(edge_seq) = boundaries.last().copied() else {
            // No boundary event in reach: no tool row can be produced.
            return Ok((Vec::new(), false));
        };
        let (tool_after, tool_before) = if forward {
            (
                after_seq,
                Some(match before_seq {
                    Some(before) => before.min(edge_seq.saturating_add(1)),
                    None => edge_seq.saturating_add(1),
                }),
            )
        } else {
            (
                Some(match after_seq {
                    Some(after) => after.max(edge_seq.saturating_sub(1)),
                    None => edge_seq.saturating_sub(1),
                }),
                before_seq,
            )
        };
        let events = store
            .list_transcript_events_by_seq(
                session_id,
                epoch,
                TranscriptKinds::Tools,
                tool_after,
                tool_before,
                !forward,
                tool_budget,
            )
            .await?;
        let events_hit_budget = events.len() as i64 >= tool_budget;
        let distinct_calls = events
            .iter()
            .filter_map(transcript::payload_call_id)
            .collect::<HashSet<_>>()
            .len();
        if !truncated
            || distinct_calls >= needed_calls
            || events_hit_budget
            || boundary_limit >= tool_budget
            || round >= MAX_SCAN_ROUNDS
        {
            let truncated_for_page =
                (truncated && distinct_calls < needed_calls) || events_hit_budget;
            return Ok((events, truncated_for_page));
        }
        boundary_limit = boundary_limit.saturating_mul(2).min(tool_budget);
    }
}

fn message_row_to_timeline(row: MessageRow) -> TimelineRow {
    let seq = row.event_seq.unwrap_or(0);
    message_row_to_timeline_at(row, seq)
}

fn message_row_to_timeline_at(row: MessageRow, seq: i64) -> TimelineRow {
    TimelineRow::Message {
        seq,
        id: row.id,
        local_id: row.local_id,
        role: row.role,
        content: row.content,
        created_at: row.created_at,
        invoked_at: row.invoked_at,
        delivery_state: row.delivery_state,
    }
}

async fn reasoning_rows(
    state: &AppState,
    settled: &[TranscriptEventRow],
    session_id: &str,
    epoch: i64,
) -> Result<Vec<TimelineRow>, StoreError> {
    let store = &state.store;
    let asked: Vec<String> = settled
        .iter()
        .filter_map(|row| transcript::stream_id_of(&row.payload))
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let latest_seqs = store
        .latest_reasoning_settled_seqs(session_id, epoch, &asked)
        .await
        .unwrap_or_default();
    // Resolve every cache miss together instead of one DB round-trip per
    // reasoning block: a cold 200-row page has ~60 blocks and used to wait for
    // ~120 sequential queries before serving the page (2026-12-29).
    let mut started_at: Vec<Option<i64>> = Vec::with_capacity(settled.len());
    let mut missing: Vec<(usize, String, i64)> = Vec::new();
    for (index, row) in settled.iter().enumerate() {
        let Some(stream_id) = transcript::stream_id_of(&row.payload) else {
            started_at.push(None);
            continue;
        };
        let key = (session_id.to_string(), epoch, stream_id.clone(), row.seq);
        match state.stream_starts.get(&key) {
            Some(known) => started_at.push(Some(known)),
            None => {
                started_at.push(None);
                missing.push((index, stream_id, row.seq));
            }
        }
    }
    if !missing.is_empty() {
        // Bound per-request concurrency (chunks of 4) so cold-cache thinking
        // pages cannot saturate the shared MySQL pool (Berry 2.1 `2.1-W0-02`).
        let mut found: Vec<Option<i64>> = Vec::with_capacity(missing.len());
        for chunk in missing.chunks(4) {
            let batch = futures_util::future::join_all(chunk.iter().map(
                |(_, stream_id, settled_seq)| async move {
                    store
                        .thinking_stream_started_at(session_id, epoch, stream_id, *settled_seq)
                        .await
                        .ok()
                        .flatten()
                },
            ))
            .await;
            found.extend(batch);
        }
        for ((index, stream_id, settled_seq), found_at) in missing.into_iter().zip(found) {
            let fallback = settled.get(index).map(|row| row.timestamp).unwrap_or(0);
            let resolved = found_at.unwrap_or(fallback);
            state.stream_starts.put(
                (session_id.to_string(), epoch, stream_id, settled_seq),
                resolved,
            );
            started_at[index] = Some(resolved);
        }
    }
    let mut out = Vec::with_capacity(settled.len());
    for (index, row) in settled.iter().enumerate() {
        let Some(stream_id) = transcript::stream_id_of(&row.payload) else {
            continue;
        };
        let started_at = started_at[index].unwrap_or(row.timestamp);
        let is_latest = latest_seqs
            .get(&stream_id)
            .is_none_or(|latest| *latest == row.seq);
        out.push(TimelineRow::Reasoning {
            seq: row.seq,
            id: if is_latest {
                stream_id.clone()
            } else {
                format!("{stream_id}#{}", row.seq)
            },
            stream_id,
            item_id: row
                .payload
                .get("itemId")
                .and_then(Value::as_str)
                .filter(|id| !id.trim().is_empty())
                .map(str::to_string),
            started_at: started_at.min(row.timestamp),
            settled_at: row.timestamp,
            text: transcript::text_of(&row.payload),
        });
    }
    Ok(out)
}

/// The lines the runner kept in the conversation, as rows at the moment each
/// was said. One with no words to show is not a row.
fn notice_rows(events: &[TranscriptEventRow], epoch: i64) -> Vec<TimelineRow> {
    events
        .iter()
        .filter_map(|row| {
            let words = |key: &str| {
                row.payload
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                    .map(str::to_string)
            };
            let message = words("message")
                .or_else(|| words("description"))
                .or_else(|| words("title"))?;
            Some(TimelineRow::Notice {
                seq: row.seq,
                id: format!("notice:{epoch}:{}", row.seq),
                at: row.timestamp,
                severity: row
                    .payload
                    .get("severity")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                title: row
                    .payload
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                message,
            })
        })
        .collect()
}

fn artifact_rows(events: &[TranscriptEventRow]) -> Vec<TimelineRow> {
    events
        .iter()
        .filter_map(|row| {
            if row.event_type == "artifact.file" {
                let file_id = row
                    .payload
                    .get("fileId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())?
                    .to_string();
                let filename = row
                    .payload
                    .get("filename")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&file_id)
                    .to_string();
                let mime_type = row
                    .payload
                    .get("mimeType")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("application/octet-stream")
                    .to_string();
                let size = row
                    .payload
                    .get("size")
                    .and_then(Value::as_i64)
                    .unwrap_or(0)
                    .max(0);
                let opt_str = |k: &str| {
                    row.payload
                        .get(k)
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                };
                return Some(TimelineRow::ArtifactFile {
                    seq: row.seq,
                    id: format!("file:{file_id}"),
                    at: row.timestamp,
                    file_id,
                    filename,
                    mime_type,
                    size,
                    sha256: opt_str("sha256"),
                    title: opt_str("title"),
                    caption: opt_str("caption"),
                    expires_at: row.payload.get("expiresAt").and_then(Value::as_i64),
                    call_id: opt_str("callId"),
                    display_mode: opt_str("displayMode"),
                    width: row
                        .payload
                        .get("width")
                        .and_then(Value::as_u64)
                        .and_then(|v| u32::try_from(v).ok()),
                    height: row
                        .payload
                        .get("height")
                        .and_then(Value::as_u64)
                        .and_then(|v| u32::try_from(v).ok()),
                    duration_ms: row.payload.get("durationMs").and_then(Value::as_i64),
                    poster_file_id: opt_str("posterFileId"),
                });
            }
            if row.event_type == "artifact.image" {
                let file_id = row
                    .payload
                    .get("imageId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())?
                    .to_string();
                let filename = row
                    .payload
                    .get("fileName")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&file_id)
                    .to_string();
                let mime_type = row
                    .payload
                    .get("mimeType")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("image/png")
                    .to_string();
                return Some(TimelineRow::ArtifactFile {
                    seq: row.seq,
                    id: format!("file:{file_id}"),
                    at: row.timestamp,
                    file_id,
                    filename,
                    mime_type,
                    size: 0,
                    sha256: None,
                    title: row
                        .payload
                        .get("title")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                    caption: None,
                    expires_at: None,
                    call_id: None,
                    display_mode: Some("inline".to_string()),
                    width: None,
                    height: None,
                    duration_ms: None,
                    poster_file_id: None,
                });
            }
            None
        })
        .collect()
}

fn named_tool(fold: &ToolFold) -> bool {
    let record = &fold.record;
    record
        .name
        .as_deref()
        .is_some_and(|name| !name.trim().is_empty())
        || record
            .native_name
            .as_deref()
            .is_some_and(|name| !name.trim().is_empty())
        || record
            .title
            .as_deref()
            .is_some_and(|name| !name.trim().is_empty())
}

async fn tool_rows(
    state: &AppState,
    events: &[TranscriptEventRow],
    session_id: &str,
    epoch: i64,
    after: Option<i64>,
    before: Option<i64>,
) -> Result<Vec<TimelineRow>, StoreError> {
    let store = &state.store;
    let mut rows_by_call: BTreeMap<String, Vec<&TranscriptEventRow>> = BTreeMap::new();
    for row in events {
        let Some(call_id) = transcript::payload_call_id(row) else {
            continue;
        };
        rows_by_call.entry(call_id).or_default().push(row);
    }
    // One lookback for the whole page: a call whose first event inside the
    // window is not `tool.started` asks for its earlier part — all of them in
    // one read of the log, not one read per call (a session whose tools were
    // kept without `tool.started`, as dsh records them, made a page take one
    // query per call — tens of seconds, 2026-12-29).
    let lookback: Vec<(String, i64)> = rows_by_call
        .iter()
        .filter(|(_, call_events)| {
            !call_events
                .first()
                .is_some_and(|row| row.event_type == "tool.started")
        })
        .filter_map(|(call_id, call_events)| {
            call_events
                .first()
                .map(|first| (call_id.clone(), first.seq))
        })
        .collect();
    let earlier_by_call = if lookback.is_empty() {
        HashMap::new()
    } else {
        store
            .list_tool_call_events_before_many(session_id, epoch, &lookback, CALL_START_LOOKBACK)
            .await
            .unwrap_or_default()
    };
    let mut out = Vec::new();
    for (call_id, mut call_events) in rows_by_call {
        call_events.sort_by_key(|row| row.seq);
        let starts_with_started = call_events
            .first()
            .is_some_and(|row| row.event_type == "tool.started");
        let earlier: Vec<TranscriptEventRow> =
            earlier_by_call.get(&call_id).cloned().unwrap_or_default();
        let started_in_chain = earlier
            .first()
            .map(|row| row.event_type == "tool.started")
            .unwrap_or(starts_with_started);
        let mut fold = ToolFold::default();
        for row in earlier.iter().chain(call_events.iter().copied()) {
            transcript::fold_tool_event(&mut fold, row);
        }
        if fold.record.call_id.is_empty() || !named_tool(&fold) {
            continue;
        }
        if started_in_chain && in_bounds(fold.first_seq, after, before) {
            out.push(TimelineRow::ToolCall {
                seq: fold.first_seq,
                call_id: fold.record.call_id.clone(),
                started_at: fold.started_at,
                tool: fold.record.clone(),
            });
        }
        if let Some(ended_seq) = fold.ended_seq
            && in_bounds(ended_seq, after, before)
        {
            out.push(TimelineRow::ToolResult {
                seq: ended_seq,
                call_id: fold.record.call_id.clone(),
                completed_at: fold.ended_at.unwrap_or(fold.last_at),
                tool: fold.record.clone(),
            });
        }
    }
    Ok(out)
}

/// Take the earliest `limit` rows (widening to the whole seq group the last
/// row sits in); `true` when older rows remain.
fn take_forward(sorted_asc: Vec<TimelineRow>, limit: usize) -> (Vec<TimelineRow>, bool) {
    let mut taken: Vec<TimelineRow> = Vec::new();
    let mut boundary: Option<i64> = None;
    for row in sorted_asc {
        if taken.len() >= limit {
            let Some(seq) = boundary else { break };
            if row.seq() != seq {
                return (taken, true);
            }
        } else if taken.len() + 1 == limit {
            boundary = Some(row.seq());
        }
        taken.push(row);
    }
    (taken, false)
}

/// Take the newest `limit` rows (from a list sorted ascending), widening to
/// the whole seq group; returned ascending. `true` when older rows remain.
fn take_backward(sorted_asc: Vec<TimelineRow>, limit: usize) -> (Vec<TimelineRow>, bool) {
    let len = sorted_asc.len();
    let mut start = len;
    let mut boundary: Option<i64> = None;
    for (count, index) in (0..len).rev().enumerate() {
        let row = &sorted_asc[index];
        if count >= limit {
            let Some(seq) = boundary else { break };
            if row.seq() != seq {
                break;
            }
        } else if count + 1 == limit {
            boundary = Some(row.seq());
        }
        start = index;
    }
    let more = start > 0;
    (sorted_asc[start..].to_vec(), more)
}
