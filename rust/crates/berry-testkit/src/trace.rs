//! The shared golden trace fixture (Berry 2.0 Wave 1 / Definition of Done).
//!
//! One deterministic session trace — turns, streams, tools (including an open
//! tool closed by `turn.ended`), goal, plan, subagent, workflow, background
//! task, usage, notice and error — folded by:
//!
//! * `berry-domain` (`fold_delta` / [`SessionCheckpoint`]);
//! * `berry-store` (`SessionStateProjection::rebuild_from_events`);
//! * `berry-client-kernel` (`apply_event` → `SessionView`);
//! * `berry-client-wasm` (`BerryCore::apply_event_json` → `session_view_json`).
//!
//! All four must converge to the same [`GoldenSummary`].

use std::collections::{BTreeMap, BTreeSet};

use berry_domain::{DomainEffect, SessionCheckpoint, TurnLifecycle};
use berry_protocol::{
    BerryEvent, GoalRecord, PlanRecord, ToolCallRecord, close_tool_record, merge_tool_record,
    tool_reading,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// The session id used by [`golden_trace`].
pub const GOLDEN_SESSION_ID: &str = "sess_golden";
/// The epoch every golden-trace event carries.
pub const GOLDEN_EPOCH: i64 = 1;

/// State every Berry 2.0 implementation of the trace must converge to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoldenSummary {
    pub session_id: String,
    pub epoch: i64,
    pub last_seq: i64,
    pub turn_running: bool,
    pub turn_terminal: bool,
    pub turn_outcome: Option<String>,
    /// `(call_id, status)` sorted by call id.
    pub tools: Vec<(String, String)>,
    pub subagents: Vec<(String, String)>,
    pub workflows: Vec<(String, String)>,
    pub background: Vec<(String, String)>,
    pub goal: Option<(String, String)>,
    pub plan: Option<(String, String)>,
    pub notice_ids: Vec<String>,
    pub error_ids: Vec<String>,
}

fn event(seq: i64, turn_id: &str, payload: Value) -> BerryEvent {
    serde_json::from_value(json!({
        "schemaVersion": 1,
        "eventId": format!("ev_g_{seq}"),
        "sessionId": GOLDEN_SESSION_ID,
        "turnId": turn_id,
        "epoch": GOLDEN_EPOCH,
        "seq": seq,
        "timestamp": 10_000 + seq * 100,
        "source": {
            "kind": "agent",
            "agent": "claude",
            "backend": "claude-stream-json"
        },
        "channel": "transcript",
        "origin": "live",
        "payload": payload,
    }))
    .unwrap_or_else(|err| panic!("golden trace event {seq} must decode: {err}"))
}

/// Build the 26-event golden trace (epoch 1, seq 1..=26).
pub fn golden_trace() -> Vec<BerryEvent> {
    let t1 = "turn_1";
    let t2 = "turn_2";
    vec![
        // ---- turn 1: thinking → text → tool → goal → plan → agents/background ----
        event(
            1,
            t1,
            json!({"type": "turn.started", "model": "gpt-5", "trigger": "user"}),
        ),
        event(
            2,
            t1,
            json!({
                "type": "thinking.delta",
                "stream": {"streamId": "r1", "kind": "reasoning"},
                "offset": 0,
                "delta": "plan the work"
            }),
        ),
        event(
            3,
            t1,
            json!({
                "type": "message.delta",
                "stream": {"streamId": "m1", "kind": "text"},
                "offset": 0,
                "delta": "Hello "
            }),
        ),
        event(
            4,
            t1,
            json!({
                "type": "message.settled",
                "stream": {"streamId": "m1", "kind": "text"},
                "itemId": "item_m1",
                "finalText": "Hello world"
            }),
        ),
        event(
            5,
            t1,
            json!({
                "type": "tool.started",
                "tool": {"callId": "t1", "name": "read_file", "kind": "read"}
            }),
        ),
        event(
            6,
            t1,
            json!({
                "type": "tool.updated",
                "tool": {"callId": "t1", "progress": {"loaded": 1}}
            }),
        ),
        event(
            7,
            t1,
            json!({
                "type": "tool.output",
                "tool": {"callId": "t1", "output": "file contents"}
            }),
        ),
        event(
            8,
            t1,
            json!({
                "type": "tool.completed",
                "tool": {
                    "callId": "t1",
                    "status": "completed",
                    "output": "file contents"
                }
            }),
        ),
        event(
            9,
            t1,
            json!({
                "type": "goal.updated",
                "goal": {
                    "goalId": "g1",
                    "objective": "ship Berry 2.0",
                    "status": "active"
                }
            }),
        ),
        event(
            10,
            t1,
            json!({
                "type": "plan.updated",
                "plan": {
                    "planId": "p1",
                    "kind": "proposed_plan",
                    "status": "proposed",
                    "entries": [
                        {"id": "e1", "content": "close the omissions", "status": "pending"}
                    ]
                }
            }),
        ),
        event(
            11,
            t1,
            json!({
                "type": "subagent.started",
                "subagent": {"agentId": "sa1", "status": "running", "title": "child"}
            }),
        ),
        event(
            12,
            t1,
            json!({
                "type": "subagent.completed",
                "subagent": {"agentId": "sa1", "status": "completed"}
            }),
        ),
        event(
            13,
            t1,
            json!({
                "type": "workflow.started",
                "workflow": {"workflowId": "wf1", "status": "running", "name": "flow"}
            }),
        ),
        event(
            14,
            t1,
            json!({
                "type": "workflow.completed",
                "workflow": {"workflowId": "wf1", "status": "completed"}
            }),
        ),
        event(
            15,
            t1,
            json!({
                "type": "background.started",
                "task": {
                    "taskId": "bg1",
                    "kind": "command",
                    "status": "running",
                    "label": "watch"
                }
            }),
        ),
        event(
            16,
            t1,
            json!({
                "type": "background.finished",
                "task": {
                    "taskId": "bg1",
                    "kind": "command",
                    "status": "completed"
                }
            }),
        ),
        event(
            17,
            t1,
            json!({
                "type": "usage.updated",
                "usage": {
                    "inputTokens": 100,
                    "outputTokens": 50,
                    "basis": "turn",
                    "model": "gpt-5"
                }
            }),
        ),
        event(
            18,
            t1,
            json!({
                "type": "notice",
                "severity": "info",
                "message": "hello notice",
                "code": "model_rerouted",
                "inTranscript": true
            }),
        ),
        event(
            19,
            t1,
            json!({
                "type": "error.occurred",
                "error": {"id": "err1", "kind": "rate_limit", "message": "slow down"}
            }),
        ),
        event(
            20,
            t1,
            json!({
                "type": "tool.started",
                "tool": {"callId": "t2", "name": "bash", "kind": "execute"}
            }),
        ),
        event(
            21,
            t1,
            json!({
                "type": "tool.failed",
                "tool": {"callId": "t2", "status": "failed", "error": "boom"}
            }),
        ),
        event(
            22,
            t1,
            json!({
                "type": "turn.ended",
                "outcome": "completed",
                "stopReason": "end_turn",
                "numTurns": 1,
                "durationMs": 1200
            }),
        ),
        // ---- turn 2: a tool left open is closed by `turn.ended` ----
        event(23, t2, json!({"type": "turn.started"})),
        event(
            24,
            t2,
            json!({
                "type": "message.settled",
                "stream": {"streamId": "m2", "kind": "text"},
                "itemId": "item_m2",
                "finalText": "Second reply"
            }),
        ),
        event(
            25,
            t2,
            json!({
                "type": "tool.started",
                "tool": {"callId": "t3", "name": "grep", "kind": "search"}
            }),
        ),
        event(
            26,
            t2,
            json!({
                "type": "turn.ended",
                "outcome": "completed",
                "stopReason": "end_turn"
            }),
        ),
    ]
}

/// The `content_revision` (last content-event `seq`) the trace must produce.
pub fn golden_content_revision() -> i64 {
    24
}

/// The single expected end state of [`golden_trace`].
pub fn golden_summary() -> GoldenSummary {
    GoldenSummary {
        session_id: GOLDEN_SESSION_ID.to_string(),
        epoch: GOLDEN_EPOCH,
        last_seq: 26,
        turn_running: false,
        turn_terminal: true,
        turn_outcome: Some("completed".to_string()),
        tools: vec![
            ("t1".to_string(), "completed".to_string()),
            ("t2".to_string(), "failed".to_string()),
            ("t3".to_string(), "cancelled".to_string()),
        ],
        subagents: vec![("sa1".to_string(), "completed".to_string())],
        workflows: vec![("wf1".to_string(), "completed".to_string())],
        background: vec![("bg1".to_string(), "completed".to_string())],
        goal: Some(("g1".to_string(), "active".to_string())),
        plan: Some(("p1".to_string(), "proposed".to_string())),
        notice_ids: vec!["ev_g_18".to_string()],
        error_ids: vec!["err1".to_string()],
    }
}

fn status_of<T: Serialize>(value: &T) -> String {
    match serde_json::to_value(value) {
        Ok(Value::String(s)) => s,
        Ok(other) => other.to_string(),
        Err(_) => String::new(),
    }
}

/// Fold `events` through the zero-I/O domain kernel and derive the summary.
///
/// Returns the checkpoint (so callers can assert `content_revision`/`turn`)
/// and the [`GoldenSummary`] the other implementations must equal.
pub fn summarize_via_domain(events: &[BerryEvent]) -> (SessionCheckpoint, GoldenSummary) {
    let session_id = events
        .first()
        .map(|e| e.session_id.clone())
        .unwrap_or_default();
    let mut cp = SessionCheckpoint {
        session_id: session_id.clone(),
        ..Default::default()
    };
    let mut tools: BTreeMap<String, ToolCallRecord> = BTreeMap::new();
    let mut subagents: BTreeMap<String, String> = BTreeMap::new();
    let mut workflows: BTreeMap<String, String> = BTreeMap::new();
    let mut background: BTreeMap<String, String> = BTreeMap::new();
    let mut goal: Option<GoalRecord> = None;
    let mut plan: Option<PlanRecord> = None;
    let mut notices: BTreeSet<String> = BTreeSet::new();
    let mut errors: BTreeSet<String> = BTreeSet::new();
    let mut last_seq = 0;

    for event in events {
        if let Some(seq) = event.seq {
            last_seq = last_seq.max(seq);
        }
        if let Some((record, implied)) = tool_reading(&event.payload) {
            let merged = merge_tool_record(tools.get(&record.call_id), record, implied);
            tools.insert(record.call_id.clone(), merged);
        }
        if matches!(
            event.payload,
            berry_protocol::BerryEventPayload::TurnEnded { .. }
        ) {
            for tool in tools.values_mut() {
                close_tool_record(tool, Some(event.timestamp));
            }
        }
        for effect in cp.apply(event) {
            match effect {
                DomainEffect::UpsertGoal(next) => goal = Some(next),
                DomainEffect::ClearGoal { goal_id } => {
                    let stale = match (&goal, goal_id) {
                        (Some(current), Some(id)) if !id.is_empty() => current.goal_id != id,
                        _ => false,
                    };
                    if !stale {
                        goal = None;
                    }
                }
                DomainEffect::UpsertPlan(next) => plan = Some(next),
                DomainEffect::RemovePlan { plan_id } => {
                    let matches = match &plan {
                        Some(current) => plan_id.is_empty() || current.plan_id == plan_id,
                        None => false,
                    };
                    if matches {
                        plan = None;
                    }
                }
                DomainEffect::UpsertSubagent(s) => {
                    subagents.insert(s.agent_id.clone(), s.status.clone());
                }
                DomainEffect::UpsertWorkflow(w) => {
                    workflows.insert(w.workflow_id.clone(), w.status.clone());
                }
                DomainEffect::RemoveWorkflow { workflow_id } => {
                    workflows.remove(&workflow_id);
                }
                DomainEffect::UpsertBackground(t) => {
                    background.insert(t.task_id.clone(), t.status.clone());
                }
                DomainEffect::ReplaceBackground(tasks) => {
                    background = tasks.into_iter().map(|t| (t.task_id, t.status)).collect();
                }
                DomainEffect::RemoveBackground { task_id } => {
                    background.remove(&task_id);
                }
                DomainEffect::RecordError(e) => {
                    errors.insert(e.id.clone());
                }
                DomainEffect::ResolveError { .. } => {}
                DomainEffect::AppendNotice { event_id, .. } => {
                    notices.insert(event_id);
                }
                _ => {}
            }
        }
    }

    let (turn_running, turn_terminal, turn_outcome) = match &cp.turn {
        TurnLifecycle::Terminal { outcome, .. } => {
            (false, true, Some(outcome.as_str().to_string()))
        }
        other => (other.is_running(), false, None),
    };

    let summary = GoldenSummary {
        session_id,
        epoch: cp.epoch,
        last_seq,
        turn_running,
        turn_terminal,
        turn_outcome,
        tools: tools
            .into_iter()
            .map(|(id, t)| (id, status_of(&t.status)))
            .collect(),
        subagents: subagents.into_iter().collect(),
        workflows: workflows.into_iter().collect(),
        background: background.into_iter().collect(),
        goal: goal.map(|g| (g.goal_id, status_of(&g.status))),
        plan: plan.map(|p| (p.plan_id, p.status.unwrap_or_default())),
        notice_ids: notices.into_iter().collect(),
        error_ids: errors.into_iter().collect(),
    };
    (cp, summary)
}

/// Fold `events` through the domain kernel only, returning the summary.
pub fn domain_summary(events: &[BerryEvent]) -> GoldenSummary {
    summarize_via_domain(events).1
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::event_class;

    #[test]
    fn trace_has_contiguous_seq_and_unique_event_ids() {
        let trace = golden_trace();
        assert_eq!(trace.len(), 26);
        let mut ids = BTreeSet::new();
        for (idx, event) in trace.iter().enumerate() {
            assert_eq!(event.seq, Some(idx as i64 + 1), "seq must be 1..=N");
            assert_eq!(event.epoch, Some(GOLDEN_EPOCH));
            assert_eq!(event.session_id, GOLDEN_SESSION_ID);
            assert!(ids.insert(event.event_id.clone()), "duplicate event id");
        }
        assert_eq!(trace.first().unwrap().payload.type_name(), "turn.started");
        assert_eq!(trace.last().unwrap().payload.type_name(), "turn.ended");
    }

    #[test]
    fn domain_fold_converges_to_the_golden_summary() {
        let trace = golden_trace();
        let (checkpoint, summary) = summarize_via_domain(&trace);
        assert_eq!(summary, golden_summary());
        assert_eq!(checkpoint.content_revision, golden_content_revision());
        assert_eq!(checkpoint.through_seq, 26);
        assert_eq!(checkpoint.epoch, GOLDEN_EPOCH);
        assert!(checkpoint.turn.is_terminal());
    }

    #[test]
    fn content_revision_is_the_last_content_event_seq() {
        let trace = golden_trace();
        let last_content = trace
            .iter()
            .filter(|e| event_class::is_content_event(e.payload.type_name()))
            .filter_map(|e| e.seq)
            .max()
            .unwrap();
        assert_eq!(golden_content_revision(), last_content);
    }

    #[test]
    fn domain_fold_is_order_insensitive_for_turn_end_reading() {
        // Reordering the settled message and the thinking flush must not
        // change the content revision or the terminal turn state.
        let trace = golden_trace();
        let mut reordered = trace.clone();
        reordered.swap(1, 2); // thinking.delta <-> message.delta
        let (cp, summary) = summarize_via_domain(&reordered);
        assert_eq!(cp.content_revision, golden_content_revision());
        assert_eq!(summary, golden_summary());
    }
}
