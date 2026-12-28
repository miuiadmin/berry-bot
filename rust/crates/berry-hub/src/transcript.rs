//! The conversation's tool calls and reasoning blocks, read from the event
//! log for a stretch of time.
//!
//! `messages` keeps a session's prompts and final answers; every tool call
//! and every "thinking" block lives in `session_events` alone. The old Web
//! shell used to learn them from the snapshot's last 200 events — a window
//! that holds the latest turn or two, and that every reconcile wiped before
//! the next snapshot brought a different slice back, which is why a long
//! conversation showed only its newest few calls, then other few, and lost
//! its thinking on the way. This read gives a page of messages the calls and
//! blocks that happened between its rows, so they are rows of the page like
//! any other: every one of them for the stretch the page covers, at the
//! moment it happened, and still there after a resync.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Mutex;

use berry_protocol::{ToolCallRecord, ToolKind, ToolStatus};
use berry_store::{Store, StoreError, TranscriptEventRow, TranscriptKinds};
use serde::Serialize;
use serde_json::Value;

/// What a page asks of the transcript.
#[derive(Debug, Clone, Copy)]
pub struct TranscriptQuery {
    /// Events from this moment on (inclusive).
    pub since: i64,
    /// Events before this moment (exclusive); `None` reads to the end.
    pub until: Option<i64>,
    /// At most this many calls, the window's newest ones.
    pub max_tools: usize,
    /// At most this many reasoning blocks, the window's newest ones.
    pub max_reasoning: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptResponse {
    /// Tool calls with an event in the window, oldest first.
    pub tools: Vec<TranscriptTool>,
    /// Reasoning blocks settled in the window, oldest first.
    pub reasoning: Vec<TranscriptReasoning>,
    /// The window holds more calls than were returned: these are its newest
    /// ones, and what lies before [`Self::oldest_tool_at`] is an older
    /// page's to bring.
    pub tools_truncated: bool,
    pub oldest_tool_at: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptTool {
    pub call_id: String,
    /// When the call began: its first event in the log.
    pub started_at: i64,
    /// When the call reached a terminal state, if it has.
    pub completed_at: Option<i64>,
    /// The call as the client core folds it from the same events.
    pub tool: ToolCallRecord,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptReasoning {
    /// The stream's id as a row of the conversation is keyed by it. A
    /// restarted runner numbers streams again, so an earlier turn can own
    /// the same id: every block but a stream's newest carries the seq of its
    /// settled event after a `#`, and two turns' thinking never stand in for
    /// one another.
    pub id: String,
    pub stream_id: String,
    pub item_id: Option<String>,
    /// When the stream first showed its text.
    pub started_at: i64,
    pub settled_at: i64,
    pub text: String,
}

/// The most events a single call is read as having. A call is one `started`
/// and one terminal event on Claude and Codex; dsh repeats `tool.completed`
/// as a call progresses. Past this, a read limited by rows returns fewer
/// calls than asked for rather than read without bound.
const EVENTS_PER_CALL: usize = 12;

/// When each reasoning stream of a session first showed its text, by the
/// settled event it ended at. A start is a fact of the log and is read from
/// the stream's deltas, which a thinking-heavy session has tens of thousands
/// of: read once per hub life.
#[derive(Default)]
pub struct StreamStarts(Mutex<HashMap<(String, i64, String, i64), i64>>);

impl StreamStarts {
    pub(crate) fn get(&self, key: &(String, i64, String, i64)) -> Option<i64> {
        self.0.lock().ok().and_then(|cache| cache.get(key).copied())
    }

    pub(crate) fn put(&self, key: (String, i64, String, i64), started_at: i64) {
        if let Ok(mut cache) = self.0.lock() {
            cache.insert(key, started_at);
        }
    }
}

/// One call's events of the window, folded the way the client core folds
/// them (`apply_tool_record`): a field the newer record leaves out stays,
/// and a status is taken from the event that states one.
#[derive(Clone, Default)]
pub(crate) struct ToolFold {
    pub(crate) record: ToolCallRecord,
    pub(crate) first_seq: i64,
    pub(crate) started_at: i64,
    pub(crate) last_seq: i64,
    pub(crate) last_at: i64,
    pub(crate) ended_at: Option<i64>,
    /// Seq of the last event that left the call in a terminal state: where
    /// its result row sits on the (epoch, seq) timeline.
    pub(crate) ended_seq: Option<i64>,
}

fn implied_status(event_type: &str) -> Option<Option<ToolStatus>> {
    match event_type {
        "tool.started" => Some(Some(ToolStatus::InProgress)),
        "tool.completed" => Some(Some(ToolStatus::Completed)),
        "tool.failed" => Some(Some(ToolStatus::Failed)),
        "tool.cancelled" => Some(Some(ToolStatus::Cancelled)),
        "tool.updated" | "tool.output" | "tool.diff" => Some(None),
        _ => None,
    }
}

fn is_terminal(status: ToolStatus) -> bool {
    matches!(
        status,
        ToolStatus::Completed | ToolStatus::Failed | ToolStatus::Cancelled
    )
}

/// Fold one event's record into a call's fold. Returns whether the event
/// carried a record of that call at all.
pub(crate) fn fold_tool_event(fold: &mut ToolFold, row: &TranscriptEventRow) -> bool {
    let Some(implied) = implied_status(&row.event_type) else {
        return false;
    };
    let parsed: Result<ToolCallRecord, _> =
        serde_json::from_value(row.payload.get("tool").cloned().unwrap_or(Value::Null));
    let record = match parsed {
        Ok(record) if !record.call_id.is_empty() => record,
        _ => return false,
    };
    let existed = !fold.record.call_id.is_empty();
    if !existed {
        fold.first_seq = row.seq;
        fold.started_at = row.timestamp;
        fold.record = ToolCallRecord::default();
    }
    let existing = fold.record.clone();
    let mut merged = existing.clone();
    merged.call_id = record.call_id.clone();
    if record.native_call_id.is_some() {
        merged.native_call_id = record.native_call_id.clone();
    }
    if record.name.is_some() {
        merged.name = record.name.clone();
    }
    if record.native_name.is_some() {
        merged.native_name = record.native_name.clone();
    }
    if record.title.is_some() {
        merged.title = record.title.clone();
    }
    if record.kind != ToolKind::Other || existing.kind == ToolKind::Other {
        merged.kind = record.kind;
    }
    merged.status = if record.status != ToolStatus::Pending {
        record.status
    } else {
        match implied {
            Some(status) if is_terminal(status) => status,
            Some(status) if !existed || existing.status == ToolStatus::Pending => status,
            Some(_) => existing.status,
            None if !existed || existing.status == ToolStatus::Pending => ToolStatus::InProgress,
            None => existing.status,
        }
    };
    if record.scope.is_some() {
        merged.scope = record.scope.clone();
    }
    if record.input.is_some() {
        merged.input = record.input.clone();
    }
    if record.output.is_some() {
        merged.output = record.output.clone();
    }
    if record.changes.is_some() {
        merged.changes = record.changes.clone();
    }
    if record.progress.is_some() {
        merged.progress = record.progress.clone();
    }
    if record.exit_code.is_some() {
        merged.exit_code = record.exit_code;
    }
    if record.error.is_some() {
        merged.error = record.error.clone();
    }
    if is_terminal(merged.status) {
        fold.ended_at = Some(row.timestamp);
        fold.ended_seq = Some(row.seq);
    }
    fold.record = merged;
    fold.last_seq = row.seq;
    fold.last_at = row.timestamp;
    true
}

pub(crate) fn stream_id_of(payload: &Value) -> Option<String> {
    payload
        .get("stream")?
        .get("streamId")?
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

pub(crate) fn text_of(payload: &Value) -> String {
    payload
        .get("finalText")
        .or_else(|| payload.get("text"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

/// Read a window of a session's transcript.
pub async fn read(
    store: &Store,
    stream_starts: &StreamStarts,
    session_id: &str,
    epoch: i64,
    query: TranscriptQuery,
) -> Result<TranscriptResponse, StoreError> {
    let max_tools = query.max_tools.clamp(1, 2_000);
    let max_reasoning = query.max_reasoning.clamp(1, 2_000);

    // Newest first, bounded by rows: the calls asked for are the window's
    // newest, and a session with thousands of calls in one window is read no
    // further than they need.
    let max_rows = (max_tools * EVENTS_PER_CALL + 16) as i64;
    let tool_rows = store
        .list_transcript_events(
            session_id,
            epoch,
            TranscriptKinds::Tools,
            query.since,
            query.until,
            max_rows,
        )
        .await?;
    let read_to_the_limit = tool_rows.len() as i64 >= max_rows;

    // Group the window's tool events by call, oldest first. A call that
    // began before the window (`since` lands mid-call) has only its later
    // events here; read the call's earlier events so its real start, name
    // and input are folded instead of a nameless card stamped at the
    // window's boundary.
    let mut rows_by_call: BTreeMap<String, Vec<&TranscriptEventRow>> = BTreeMap::new();
    for row in tool_rows.iter().rev() {
        let Some(call_id) = payload_call_id(row) else {
            continue;
        };
        rows_by_call.entry(call_id).or_default().push(row);
    }
    let mut folds: BTreeMap<String, ToolFold> = BTreeMap::new();
    for (call_id, window_rows) in rows_by_call {
        let mut earlier: Vec<TranscriptEventRow> = Vec::new();
        if window_rows
            .first()
            .is_some_and(|row| row.event_type != "tool.started")
            && let Some(first) = window_rows.first()
            && let Ok(rows) = store
                .list_tool_call_events_before(session_id, epoch, &call_id, first.seq, 128)
                .await
        {
            earlier = rows;
        }
        let mut fold = ToolFold::default();
        for row in earlier.iter().chain(window_rows.iter().copied()) {
            fold_tool_event(&mut fold, row);
        }
        let named = fold
            .record
            .name
            .as_deref()
            .is_some_and(|name| !name.trim().is_empty())
            || fold
                .record
                .native_name
                .as_deref()
                .is_some_and(|name| !name.trim().is_empty())
            || fold
                .record
                .title
                .as_deref()
                .is_some_and(|name| !name.trim().is_empty());
        if fold.record.call_id.is_empty() || !named {
            continue;
        }
        folds.insert(call_id, fold);
    }

    let mut calls: Vec<ToolFold> = folds.into_values().collect();
    calls.sort_by(|left, right| {
        right
            .last_at
            .cmp(&left.last_at)
            .then_with(|| right.last_seq.cmp(&left.last_seq))
    });
    let tools_truncated = read_to_the_limit || calls.len() > max_tools;
    calls.truncate(max_tools);
    calls.sort_by(|left, right| {
        left.started_at
            .cmp(&right.started_at)
            .then_with(|| left.first_seq.cmp(&right.first_seq))
    });
    let oldest_tool_at = tools_truncated
        .then(|| calls.iter().map(|fold| fold.started_at).min())
        .flatten();
    let tools = calls
        .into_iter()
        .map(|fold| TranscriptTool {
            call_id: fold.record.call_id.clone(),
            started_at: fold.started_at,
            completed_at: fold.ended_at,
            tool: fold.record,
        })
        .collect();

    let mut settled = store
        .list_transcript_events(
            session_id,
            epoch,
            TranscriptKinds::ReasoningSettled,
            query.since,
            query.until,
            max_reasoning as i64,
        )
        .await?;
    settled.reverse();

    let asked: Vec<String> = settled
        .iter()
        .filter_map(|row| stream_id_of(&row.payload))
        .collect();
    let latest_seqs = store
        .latest_reasoning_settled_seqs(
            session_id,
            epoch,
            &asked
                .iter()
                .cloned()
                .collect::<HashSet<_>>()
                .into_iter()
                .collect::<Vec<_>>(),
        )
        .await
        .unwrap_or_default();

    let mut reasoning = Vec::with_capacity(settled.len());
    for row in &settled {
        let Some(stream_id) = stream_id_of(&row.payload) else {
            continue;
        };
        let key = (session_id.to_string(), epoch, stream_id.clone(), row.seq);
        let started_at = match stream_starts.get(&key) {
            Some(started_at) => started_at,
            None => {
                let started_at = store
                    .thinking_stream_started_at(session_id, epoch, &stream_id, row.seq)
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or(row.timestamp);
                stream_starts.put(key, started_at);
                started_at
            }
        };
        let is_latest = latest_seqs
            .get(&stream_id)
            .is_none_or(|latest| *latest == row.seq);
        reasoning.push(TranscriptReasoning {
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
            text: text_of(&row.payload),
        });
    }

    Ok(TranscriptResponse {
        tools,
        reasoning,
        tools_truncated,
        oldest_tool_at,
    })
}

pub(crate) fn payload_call_id(row: &TranscriptEventRow) -> Option<String> {
    row.payload
        .get("tool")?
        .get("callId")?
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool_row(seq: i64, timestamp: i64, event_type: &str, record: Value) -> TranscriptEventRow {
        TranscriptEventRow {
            seq,
            timestamp,
            event_type: event_type.to_string(),
            payload: serde_json::json!({ "tool": record }),
        }
    }

    #[test]
    fn a_call_is_what_the_client_core_folds_from_the_same_events() {
        let mut fold = ToolFold::default();
        assert!(fold_tool_event(
            &mut fold,
            &tool_row(
                10,
                1_000,
                "tool.started",
                serde_json::json!({
                    "callId": "call_1", "name": "Bash", "nativeName": "Bash", "kind": "execute",
                    "status": "in_progress", "input": { "command": "ls" }
                })
            )
        ));
        assert!(fold_tool_event(
            &mut fold,
            &tool_row(
                11,
                1_500,
                "tool.completed",
                serde_json::json!({
                    "callId": "call_1", "status": "completed", "output": "a\nb", "exitCode": 0
                })
            )
        ));
        assert_eq!(fold.record.status, ToolStatus::Completed);
        // A field the later record leaves out is the earlier one's.
        assert_eq!(fold.record.name.as_deref(), Some("Bash"));
        assert_eq!(
            fold.record.input,
            Some(serde_json::json!({ "command": "ls" }))
        );
        assert_eq!(fold.record.output, Some(serde_json::json!("a\nb")));
        assert_eq!((fold.started_at, fold.ended_at), (1_000, Some(1_500)));
    }

    #[test]
    fn a_failed_call_keeps_its_error_and_an_unknown_event_is_not_a_call() {
        let mut fold = ToolFold::default();
        assert!(fold_tool_event(
            &mut fold,
            &tool_row(
                5,
                2_000,
                "tool.failed",
                serde_json::json!({ "callId": "call_2", "status": "pending", "error": "boom" })
            )
        ));
        assert_eq!(fold.record.status, ToolStatus::Failed);
        assert_eq!(fold.record.error.as_deref(), Some("boom"));
        assert!(!fold_tool_event(
            &mut fold,
            &tool_row(
                6,
                2_001,
                "message.settled",
                serde_json::json!({ "callId": "x" })
            )
        ));
        assert_eq!(fold.record.call_id, "call_2");
    }
}
