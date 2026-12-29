//! Golden trace parity through the wasm core wrapper: the JSON view the web
//! shell reads must converge to the same state as the Rust domain kernel,
//! store projection and client state machine.

use berry_client_wasm::BerryCore;
use berry_testkit::{GoldenSummary, golden_summary, golden_trace};
use serde_json::Value;

fn json_string(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_string()
}

fn summary_from_view(view: &Value) -> GoldenSummary {
    let active_turn = view.get("activeTurn").filter(|v| !v.is_null());
    let turns = view["turns"].as_array().cloned().unwrap_or_default();
    let last_turn = turns.last();
    let turn_running = active_turn.is_some()
        || last_turn.is_some_and(|turn| turn["outcome"].is_null() && turn.get("outcome").is_none());
    let turn_terminal = last_turn.is_some_and(|turn| !turn["outcome"].is_null());
    let turn_outcome = last_turn
        .and_then(|turn| turn.get("outcome"))
        .filter(|v| !v.is_null())
        .map(json_string);

    let mut tools: Vec<(String, String)> = view["tools"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .map(|t| (json_string(&t["callId"]), json_string(&t["status"])))
                .collect()
        })
        .unwrap_or_default();
    tools.sort();

    let mut subagents: Vec<(String, String)> = view["subagents"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .map(|s| (json_string(&s["agentId"]), json_string(&s["status"])))
                .collect()
        })
        .unwrap_or_default();
    subagents.sort();

    let mut workflows: Vec<(String, String)> = view["workflows"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .map(|w| (json_string(&w["workflowId"]), json_string(&w["status"])))
                .collect()
        })
        .unwrap_or_default();
    workflows.sort();

    let mut background: Vec<(String, String)> = view["background"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .map(|b| (json_string(&b["taskId"]), json_string(&b["status"])))
                .collect()
        })
        .unwrap_or_default();
    background.sort();

    let goal = view
        .get("goal")
        .filter(|g| !g.is_null())
        .map(|g| (json_string(&g["goalId"]), json_string(&g["status"])));
    let plan = view
        .get("plan")
        .filter(|p| !p.is_null())
        .map(|p| (json_string(&p["planId"]), json_string(&p["status"])));

    let mut notice_ids: Vec<String> = view["notices"]
        .as_array()
        .map(|rows| rows.iter().map(|n| json_string(&n["id"])).collect())
        .unwrap_or_default();
    notice_ids.sort();
    let mut error_ids: Vec<String> = view["errors"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .map(|e| json_string(&e["error"]["id"]))
                .collect()
        })
        .unwrap_or_default();
    error_ids.sort();

    GoldenSummary {
        session_id: json_string(&view["sessionId"]),
        epoch: view["epoch"].as_i64().unwrap_or_default(),
        last_seq: view["lastSeq"].as_i64().unwrap_or_default(),
        turn_running,
        turn_terminal,
        turn_outcome,
        tools,
        subagents,
        workflows,
        background,
        goal,
        plan,
        notice_ids,
        error_ids,
    }
}

#[test]
fn wasm_core_converges_to_the_golden_summary() {
    let mut core = BerryCore::new();
    for event in golden_trace() {
        let event_json = serde_json::to_string(&event).expect("event serializes");
        core.apply_event_json(&event_json)
            .expect("wasm core accepts the golden trace event");
    }
    let view_json = core
        .session_view_json("sess_golden")
        .expect("golden session view must exist");
    let view: Value = serde_json::from_str(&view_json).expect("view is JSON");
    assert_eq!(summary_from_view(&view), golden_summary());
}

#[test]
fn wasm_core_closes_the_open_tool_on_turn_ended() {
    let mut core = BerryCore::new();
    for event in golden_trace() {
        let event_json = serde_json::to_string(&event).expect("event serializes");
        core.apply_event_json(&event_json).expect("event applies");
    }
    let view: Value =
        serde_json::from_str(&core.session_view_json("sess_golden").unwrap()).unwrap();
    let t3 = view["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["callId"] == "t3")
        .expect("t3 must be in the view");
    assert_eq!(t3["status"], "cancelled");
    assert_eq!(t3["statusDetail"], "turn ended");
}
