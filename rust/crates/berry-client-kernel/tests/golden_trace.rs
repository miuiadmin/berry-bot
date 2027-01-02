//! Golden trace parity: the client pure state machine (`apply_event`) must
//! converge to the same state as the domain kernel, the store projection and
//! the wasm binding (Constitution G1 / G2 / G5).

use berry_client_kernel::{ClientState, StateChange, apply_event};
use berry_protocol::ToolStatus;
use berry_testkit::{GoldenSummary, golden_summary, golden_trace};

fn enum_key<T: serde::Serialize>(value: &T) -> String {
    match serde_json::to_value(value) {
        Ok(serde_json::Value::String(s)) => s,
        Ok(other) => other.to_string(),
        Err(_) => String::new(),
    }
}

fn replay_events(events: &[berry_protocol::BerryEvent]) -> (ClientState, Vec<StateChange>) {
    let mut state = ClientState::default();
    let mut last_changes = Vec::new();
    for event in events {
        last_changes = apply_event(&mut state, event);
    }
    (state, last_changes)
}

fn replay() -> (ClientState, Vec<StateChange>) {
    replay_events(&golden_trace())
}

fn summarize(state: &ClientState) -> GoldenSummary {
    let session = state
        .session("sess_golden")
        .expect("golden session must exist in client state");

    let mut tools: Vec<(String, String)> = session
        .tools
        .iter()
        .map(|(call_id, t)| (call_id.clone(), enum_key(&t.status)))
        .collect();
    tools.sort();

    let mut subagents: Vec<(String, String)> = session
        .subagents
        .values()
        .map(|s| (s.agent_id.clone(), s.status.clone()))
        .collect();
    subagents.sort();

    let mut workflows: Vec<(String, String)> = session
        .workflows
        .values()
        .map(|w| (w.workflow_id.clone(), w.status.clone()))
        .collect();
    workflows.sort();

    let mut background: Vec<(String, String)> = session
        .background
        .values()
        .map(|b| (b.task_id.clone(), b.status.clone()))
        .collect();
    background.sort();

    let last_turn = session.turns.last();
    let turn_running =
        session.active_turn.is_some() || last_turn.is_some_and(|turn| turn.outcome.is_none());
    let turn_terminal = last_turn.is_some_and(|turn| turn.outcome.is_some());
    let turn_outcome = last_turn.and_then(|turn| turn.outcome.clone());

    let mut notices: Vec<String> = session.notices.iter().map(|n| n.id.clone()).collect();
    notices.sort();
    let mut errors: Vec<String> = session.errors.iter().map(|e| e.error.id.clone()).collect();
    errors.sort();

    GoldenSummary {
        session_id: session.session_id.clone(),
        epoch: session.epoch,
        last_seq: session.last_seq,
        turn_running,
        turn_terminal,
        turn_outcome,
        tools,
        subagents,
        workflows,
        background,
        goal: session
            .goal
            .as_ref()
            .map(|g| (g.goal_id.clone(), enum_key(&g.status))),
        plan: session
            .plan
            .as_ref()
            .map(|p| (p.plan_id.clone(), p.status.clone().unwrap_or_default())),
        notice_ids: notices,
        error_ids: errors,
    }
}

#[test]
fn client_state_converges_to_the_golden_summary() {
    let (state, _) = replay();
    assert_eq!(summarize(&state), golden_summary());
}

#[test]
fn duplicated_events_are_absorbed_by_event_id_dedup() {
    use berry_testkit::{FaultControl, apply_faults};

    let trace = golden_trace();
    let duplicate_all: Vec<FaultControl> = (0..trace.len())
        .map(|i| FaultControl::Duplicate { index: 2 * i })
        .collect();
    let damaged = apply_faults(&trace, &duplicate_all);
    assert_eq!(damaged.len(), trace.len() * 2);

    let (state, _) = replay_events(&damaged);
    assert_eq!(summarize(&state), golden_summary());
}

#[test]
fn turn_ended_closes_an_open_tool_and_emits_tool_updated() {
    let (state, last_changes) = replay();
    let session = state.session("sess_golden").unwrap();
    let t3 = session.tools.get("t3").expect("t3 must exist");
    assert_eq!(t3.status, ToolStatus::Cancelled);
    assert_eq!(t3.status_detail.as_deref(), Some("turn ended"));
    assert!(
        last_changes.iter().any(|change| matches!(
            change,
            StateChange::ToolUpdated {
                call_id,
                status: ToolStatus::Cancelled,
                record,
                ..
            } if call_id == "t3"
                && record.call_id == "t3"
                && record.status == ToolStatus::Cancelled
                && record.status_detail.as_deref() == Some("turn ended")
        )),
        "turn.ended must announce the closed tool with its merged record: {last_changes:?}"
    );

    // Already-settled tools keep their terminal status.
    assert_eq!(
        session.tools.get("t1").unwrap().status,
        ToolStatus::Completed
    );
    assert_eq!(session.tools.get("t2").unwrap().status, ToolStatus::Failed);
}
