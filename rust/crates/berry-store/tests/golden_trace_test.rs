//! Golden trace parity: the store projection must converge to exactly the
//! same state as the domain kernel (and the client) for the shared trace.
//!
//! Pure (no database): `SessionStateProjection::rebuild_from_events` is the
//! in-memory projection used for fork/rewind/rebuild.

use berry_store::SessionStateProjection;
use berry_testkit::{GoldenSummary, golden_summary, golden_trace};

fn enum_key<T: serde::Serialize>(value: &T) -> String {
    match serde_json::to_value(value) {
        Ok(serde_json::Value::String(s)) => s,
        Ok(other) => other.to_string(),
        Err(_) => String::new(),
    }
}

#[test]
fn store_projection_converges_to_the_golden_summary() {
    let trace = golden_trace();
    let proj = SessionStateProjection::rebuild_from_events(trace.iter());

    let mut tools: Vec<(String, String)> = proj
        .tools
        .iter()
        .map(|t| (t.call_id.clone(), enum_key(&t.status)))
        .collect();
    tools.sort();

    let mut subagents: Vec<(String, String)> = proj
        .subagents
        .iter()
        .map(|s| (s.agent_id.clone(), s.status.clone()))
        .collect();
    subagents.sort();

    let mut workflows: Vec<(String, String)> = proj
        .workflows
        .iter()
        .map(|w| (w.workflow_id.clone(), w.status.clone()))
        .collect();
    workflows.sort();

    let mut background: Vec<(String, String)> = proj
        .background
        .iter()
        .map(|b| (b.task_id.clone(), b.status.clone()))
        .collect();
    background.sort();

    let last_turn = proj.turns.last();
    let turn_running =
        proj.active_turn.is_some() || last_turn.is_some_and(|turn| turn.outcome.is_none());
    let turn_terminal = last_turn.is_some_and(|turn| turn.outcome.is_some());
    let turn_outcome = last_turn.and_then(|turn| turn.outcome.clone());

    let mut notices: Vec<String> = proj.notices.iter().map(|n| n.id.clone()).collect();
    notices.sort();
    let mut errors: Vec<String> = proj.errors.iter().map(|e| e.error.id.clone()).collect();
    errors.sort();

    let summary = GoldenSummary {
        session_id: "sess_golden".to_string(),
        epoch: 1,
        last_seq: 26,
        turn_running,
        turn_terminal,
        turn_outcome,
        tools,
        subagents,
        workflows,
        background,
        goal: proj
            .goal
            .as_ref()
            .map(|g| (g.goal_id.clone(), enum_key(&g.status))),
        plan: proj
            .plan
            .as_ref()
            .map(|p| (p.plan_id.clone(), p.status.clone().unwrap_or_default())),
        notice_ids: notices,
        error_ids: errors,
    };

    assert_eq!(summary, golden_summary());
}

#[test]
fn store_closes_an_open_tool_when_its_turn_ends() {
    let trace = golden_trace();
    let proj = SessionStateProjection::rebuild_from_events(trace.iter());
    let t3 = proj
        .tools
        .iter()
        .find(|t| t.call_id == "t3")
        .expect("t3 must be projected");
    assert_eq!(
        serde_json::to_value(t3.status).unwrap(),
        serde_json::json!("cancelled")
    );
    assert_eq!(t3.status_detail.as_deref(), Some("turn ended"));
}
