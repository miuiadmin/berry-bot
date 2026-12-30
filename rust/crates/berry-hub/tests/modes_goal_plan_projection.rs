//! Hub integration tests for B6h:
//! - D-03 session permission / interaction modes (`POST /sessions/{id}/mode`)
//! - D-05 goal commands (`POST /sessions/{id}/goal`)
//! - D-06 plan approval (`POST /sessions/{id}/plan/approve`)
//! - D-04/D-08/D-09/D-11/D-12/B-11 projection via `GET /sessions/{id}/snapshot`
//!   (`state` field) including error/notice folding and `background.lost` on
//!   runner disconnect.
//!
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use std::time::Duration;

use berry_protocol::{
    BackgroundTaskRecord, BerryEvent, BerryEventPayload, Channel, ErrorRecord, GoalRecord,
    GoalStatus, PermissionRequestRecord, PlanEntry, PlanRecord, QuestionRecord, RunnerEventBatch,
    SubagentRecord, UsageRecord, WorkflowRecord,
};
use berry_store::MAX_PROJECTED_ERRORS;
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(2);

fn event_frame(id: &str, events: Vec<BerryEvent>) -> Value {
    let params = serde_json::to_value(RunnerEventBatch { events }).expect("batch");
    json!({"id": id, "method": "runner.event", "params": params})
}

async fn create_session(client: &Client, hub: &Hub, body: Value) -> Value {
    let resp = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&body)
        .send()
        .await
        .expect("POST /sessions");
    assert!(
        resp.status().is_success(),
        "create session: {}",
        resp.status()
    );
    let body: Value = resp.json().await.expect("create session json");
    body["session"].clone()
}

async fn post_json(
    client: &Client,
    hub: &Hub,
    path: &str,
    body: Value,
    bearer: Option<&str>,
) -> (u16, Value) {
    let mut req = client.post(hub.url(path)).json(&body);
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    let resp = req.send().await.expect("POST request");
    let status = resp.status().as_u16();
    let value = resp.json().await.expect("JSON response");
    (status, value)
}

async fn get_json(client: &Client, hub: &Hub, path: &str, bearer: Option<&str>) -> (u16, Value) {
    let mut req = client.get(hub.url(path));
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    let resp = req.send().await.expect("GET request");
    let status = resp.status().as_u16();
    let value = resp.json().await.expect("JSON response");
    (status, value)
}

async fn snapshot(client: &Client, hub: &Hub, session_id: &str) -> Value {
    let (status, body) = get_json(
        client,
        hub,
        &format!("/api/v1/sessions/{session_id}/snapshot"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "snapshot status: {body}");
    body
}

async fn events(client: &Client, hub: &Hub, session_id: &str) -> Vec<Value> {
    let (status, body) = get_json(
        client,
        hub,
        &format!("/api/v1/sessions/{session_id}/events?limit=500"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    body["events"].as_array().cloned().unwrap_or_default()
}

async fn send_runner_events(runner: &mut Ws, frame_id: &str, events: Vec<BerryEvent>) {
    send_json(runner, &event_frame(frame_id, events)).await;
    let resp = recv_response(runner, frame_id, WAIT)
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");
}

async fn connect_runner_caps(hub: &Hub, machine_id: &str, capabilities: Value) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    send_json(
        &mut ws,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": machine_id,
                "runnerVersion": "test-runner-0.1.0",
                "capabilities": capabilities
            }
        }),
    )
    .await;
    let resp = recv_response(&mut ws, "h1", WAIT)
        .await
        .expect("runner.hello response");
    assert!(resp.get("error").is_none(), "runner.hello failed: {resp}");
    ws
}

async fn register_user(
    client: &Client,
    hub: &Hub,
    username: &str,
    namespace: &str,
) -> (u16, Value) {
    let (status, body) = post_json(
        client,
        hub,
        "/api/v1/auth/register",
        json!({"username": username, "password": "password123", "namespace": namespace}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "register {username}: {body}");
    (status, body)
}

async fn login_user(client: &Client, hub: &Hub, username: &str) -> String {
    let (status, body) = post_json(
        client,
        hub,
        "/api/v1/auth/login",
        json!({"username": username, "password": "password123"}),
        None,
    )
    .await;
    assert_eq!(status, 200, "login {username}: {body}");
    body["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string()
}

// ---------------------------------------------------------------------------
// D-03: session permission / interaction modes
// ---------------------------------------------------------------------------

#[tokio::test]
async fn mode_endpoint_validates_persists_projects_and_routes() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping mode_endpoint_validates_persists_projects_and_routes: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session =
        create_session(&client, &hub, json!({"machineId": "m1", "agent": "claude"})).await;
    let sid = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m1").await;

    // Defaults: no modes set.
    assert!(session["permissionMode"].is_null());
    assert!(session["interactionMode"].is_null());

    // Empty body -> 400 invalid_request.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/mode"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_request");

    // Unknown modes -> 400.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/mode"),
        json!({"permissionMode": "bogus"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_permission_mode");
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/mode"),
        json!({"interactionMode": "nope"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_interaction_mode");

    // Flavor capability: claude allows plan/acceptEdits, rejects yolo.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/mode"),
        json!({"permissionMode": "yolo"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_permission_mode");

    // Valid set: persists, projects, routes to runner.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/mode"),
        json!({
            "permissionMode": "plan",
            "interactionMode": "default",
            "commandId": "cmd-mode-1"
        }),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "set mode: {body}");
    assert_eq!(body["session"]["permissionMode"], "plan");
    assert_eq!(body["session"]["interactionMode"], "default");
    assert_eq!(body["mode"]["permissionMode"], "plan");
    assert_eq!(body["mode"]["interactionMode"], "default");
    assert_eq!(body["dispatched"], true);
    assert_eq!(body["commandId"], "cmd-mode-1");

    let frame = recv_until_method(&mut runner, "hub.command.session_config", WAIT)
        .await
        .expect("hub.command.session_config");
    assert_eq!(frame["params"]["commandId"], "cmd-mode-1");
    assert_eq!(frame["params"]["sessionId"], sid);
    assert_eq!(frame["params"]["permissionMode"], "plan");
    assert_eq!(frame["params"]["interactionMode"], "default");

    // GET session reflects the stored modes.
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["session"]["permissionMode"], "plan");
    assert_eq!(body["session"]["interactionMode"], "default");

    // Snapshot state.mode matches, and the event log carries session.mode.changed.
    let snap = snapshot(&client, &hub, &sid).await;
    assert_eq!(snap["state"]["mode"]["permissionMode"], "plan");
    assert_eq!(snap["state"]["mode"]["interactionMode"], "default");
    let evs = events(&client, &hub, &sid).await;
    assert_eq!(evs.len(), 1);
    assert_eq!(evs[0]["payload"]["type"], "session.mode.changed");
    assert_eq!(evs[0]["payload"]["permissionMode"], "plan");
    assert_eq!(evs[0]["payload"]["interactionMode"], "default");
    assert_eq!(evs[0]["source"]["kind"], "hub");
    assert_eq!(evs[0]["channel"], "state");

    // Retrying the same commandId dedupes the event (still one event) but the
    // state stays consistent.
    let (status, _body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/mode"),
        json!({"permissionMode": "plan", "commandId": "cmd-mode-1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    let evs = events(&client, &hub, &sid).await;
    assert_eq!(evs.len(), 1, "same commandId must dedupe mode event");

    // Offline runner: mode still persists, dispatched=false.
    let codex = create_session(&client, &hub, json!({"agent": "codex"})).await;
    let codex_id = codex["id"].as_str().unwrap().to_string();
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{codex_id}/mode"),
        json!({"permissionMode": "yolo"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "codex yolo: {body}");
    assert_eq!(body["dispatched"], false);
    assert_eq!(body["mode"]["permissionMode"], "yolo");

    // Flavor capability on codex: acceptEdits is claude-only.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{codex_id}/mode"),
        json!({"permissionMode": "acceptEdits"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_permission_mode");

    // Unknown session -> 404.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/missing/mode",
        json!({"permissionMode": "default"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(body["error"]["code"], "session_not_found");

    // Machine capability constraint: explicit permissionModes allowlist.
    let mut caps_runner = connect_runner_caps(
        &hub,
        "m-caps",
        json!({"permissionModes": ["default", "plan"], "interactionModes": ["default"]}),
    )
    .await;
    let capped = create_session(
        &client,
        &hub,
        json!({"machineId": "m-caps", "agent": "claude"}),
    )
    .await;
    let capped_id = capped["id"].as_str().unwrap().to_string();
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{capped_id}/mode"),
        json!({"permissionMode": "acceptEdits"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409, "machine capability mismatch: {body}");
    assert_eq!(body["error"]["code"], "machine_capability_mismatch");
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{capped_id}/mode"),
        json!({"interactionMode": "ask"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409);
    assert_eq!(body["error"]["code"], "machine_capability_mismatch");
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{capped_id}/mode"),
        json!({"permissionMode": "plan", "interactionMode": "default"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "allowed by machine caps: {body}");
    assert_eq!(body["dispatched"], true);
    let frame = recv_until_method(&mut caps_runner, "hub.command.session_config", WAIT)
        .await
        .expect("session_config to capped runner");
    assert_eq!(frame["params"]["sessionId"], capped_id);
    assert_eq!(frame["params"]["permissionMode"], "plan");

    // Namespace isolation: cross-namespace user gets 404.
    register_user(&client, &hub, "modes-a", "ns-a").await;
    register_user(&client, &hub, "modes-b", "ns-b").await;
    let token_b = login_user(&client, &hub, "modes-b").await;
    let ns_a = create_session(
        &client,
        &hub,
        json!({"namespace": "ns-a", "agent": "claude"}),
    )
    .await;
    let ns_a_id = ns_a["id"].as_str().unwrap().to_string();
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{ns_a_id}/mode"),
        json!({"permissionMode": "plan"}),
        Some(&token_b),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(body["error"]["code"], "session_not_found");

    drop(runner);
    drop(caps_runner);
    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// D-05: goal.command
// ---------------------------------------------------------------------------

#[tokio::test]
async fn goal_command_lifecycle_projection_and_runner_route() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping goal_command_lifecycle_projection_and_runner_route: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let sid = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m1").await;

    // Invalid bodies.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/goal"),
        json!({"command": "bogus"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_request");
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/goal"),
        json!({"command": "set"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_request");
    let (status, _body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/goal"),
        json!({"command": "set", "objective": "x", "tokenBudget": -1}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400);

    // show with no goal: local-only, no runner frame.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/goal"),
        json!({"command": "show"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "show: {body}");
    assert_eq!(body["state"], "locally_executed");
    assert!(body["goal"].is_null());
    assert_eq!(body["eventIds"].as_array().unwrap().len(), 1);
    assert!(
        recv_json(&mut runner, Duration::from_millis(200))
            .await
            .is_none(),
        "show is local-only and must not route to runner"
    );

    // set: dispatch + canonical goal.updated, append goal.command event.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/goal"),
        json!({
            "command": "set",
            "objective": "ship it",
            "budget": 5000,
            "commandId": "cmd-goal-1"
        }),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "goal set: {body}");
    assert_eq!(body["state"], "dispatched");
    assert_eq!(body["command"], "set");
    assert_eq!(body["goal"]["objective"], "ship it");
    assert_eq!(body["goal"]["status"], "active");
    assert_eq!(body["goal"]["tokenBudget"], 5000);
    assert_eq!(body["eventIds"].as_array().unwrap().len(), 2);

    let frame = recv_until_method(&mut runner, "hub.command.goal", WAIT)
        .await
        .expect("hub.command.goal set");
    assert_eq!(frame["params"]["commandId"], "cmd-goal-1");
    assert_eq!(frame["params"]["sessionId"], sid);
    assert_eq!(frame["params"]["command"], "set");
    assert_eq!(frame["params"]["objective"], "ship it");
    assert_eq!(frame["params"]["tokenBudget"], 5000);

    let evs = events(&client, &hub, &sid).await;
    assert_eq!(evs.len(), 3);
    assert_eq!(evs[1]["payload"]["type"], "goal.command");
    assert_eq!(evs[1]["payload"]["action"], "set");
    assert_eq!(evs[1]["payload"]["objective"], "ship it");
    assert_eq!(evs[1]["payload"]["executedLocally"], false);
    assert_eq!(evs[2]["payload"]["type"], "goal.updated");
    assert_eq!(evs[2]["payload"]["goal"]["objective"], "ship it");

    // Snapshot projects the goal and the goal.command history.
    let snap = snapshot(&client, &hub, &sid).await;
    assert_eq!(snap["state"]["goal"]["objective"], "ship it");
    assert_eq!(snap["state"]["goal"]["status"], "active");
    let commands = snap["state"]["goalCommands"].as_array().unwrap();
    assert_eq!(commands.len(), 2);
    assert_eq!(commands[0]["action"], "show");
    assert_eq!(commands[0]["executedLocally"], true);
    assert_eq!(commands[1]["action"], "set");

    // Second set while active -> 409 goal_conflict.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/goal"),
        json!({"command": "set", "objective": "another"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409);
    assert_eq!(body["error"]["code"], "goal_conflict");

    // pause: active -> paused.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/goal"),
        json!({"command": "pause", "commandId": "cmd-goal-2"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "pause: {body}");
    assert_eq!(body["goal"]["status"], "paused");
    let frame = recv_until_method(&mut runner, "hub.command.goal", WAIT)
        .await
        .expect("hub.command.goal pause");
    assert_eq!(frame["params"]["command"], "pause");
    let snap = snapshot(&client, &hub, &sid).await;
    assert_eq!(snap["state"]["goal"]["status"], "paused");

    // pause again -> 409 goal_conflict.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/goal"),
        json!({"command": "pause"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409);
    assert_eq!(body["error"]["code"], "goal_conflict");

    // resume: paused -> active.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/goal"),
        json!({"command": "resume", "commandId": "cmd-goal-3"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "resume: {body}");
    assert_eq!(body["goal"]["status"], "active");
    let frame = recv_until_method(&mut runner, "hub.command.goal", WAIT)
        .await
        .expect("hub.command.goal resume");
    assert_eq!(frame["params"]["command"], "resume");

    // Active turn conflict: set is refused, show still allowed.
    let mut turn_started = BerryEvent::new(
        "evt-turn-start",
        &sid,
        Channel::State,
        BerryEventPayload::TurnStarted {
            trigger: Some("user_prompt".into()),
            started_modes: None,
            model: None,
            attempt: Some(1),
        },
    );
    turn_started.turn_id = Some("turn-active".into());
    send_runner_events(&mut runner, "e-turn-start", vec![turn_started]).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/goal"),
        json!({"command": "clear"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409, "active turn conflict: {body}");
    assert_eq!(body["error"]["code"], "turn_active");
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/goal"),
        json!({"command": "show"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "show during active turn: {body}");
    assert_eq!(body["goal"]["objective"], "ship it");

    let mut turn_ended = BerryEvent::new(
        "evt-turn-end",
        &sid,
        Channel::State,
        BerryEventPayload::TurnEnded {
            outcome: "completed".into(),
            stop_reason: Some("end_turn".into()),
            num_turns: None,
            duration_ms: None,
            error: None,

            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        },
    );
    turn_ended.turn_id = Some("turn-active".into());
    send_runner_events(&mut runner, "e-turn-end", vec![turn_ended]).await;
    tokio::time::sleep(Duration::from_millis(50)).await;

    // clear: removes goal + appends goal.cleared.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/goal"),
        json!({"command": "clear", "commandId": "cmd-goal-4"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "clear: {body}");
    assert!(body["goal"].is_null());
    assert_eq!(body["state"], "dispatched");
    let frame = recv_until_method(&mut runner, "hub.command.goal", WAIT)
        .await
        .expect("hub.command.goal clear");
    assert_eq!(frame["params"]["command"], "clear");
    let snap = snapshot(&client, &hub, &sid).await;
    assert!(snap["state"]["goal"].is_null());
    let evs = events(&client, &hub, &sid).await;
    assert!(evs.iter().any(|e| e["payload"]["type"] == "goal.cleared"));

    // clear with no goal -> 409 goal_not_found.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/goal"),
        json!({"command": "clear"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409);
    assert_eq!(body["error"]["code"], "goal_not_found");

    // goal.updated{status:"complete"} projects as complete immediately; a
    // stale goal.cleared for another id is ignored.
    send_runner_events(
        &mut runner,
        "e-goal",
        vec![
            BerryEvent::new(
                "evt-goal-complete",
                &sid,
                Channel::State,
                BerryEventPayload::GoalUpdated {
                    goal: GoalRecord {
                        goal_id: "g-done".into(),
                        objective: "done thing".into(),
                        status: GoalStatus::Complete,
                        ..Default::default()
                    },
                },
            ),
            BerryEvent::new(
                "evt-goal-stale-clear",
                &sid,
                Channel::State,
                BerryEventPayload::GoalCleared {
                    goal_id: Some("other-goal".into()),
                    reason: None,
                },
            ),
        ],
    )
    .await;
    let snap = snapshot(&client, &hub, &sid).await;
    assert_eq!(snap["state"]["goal"]["goalId"], "g-done");
    assert_eq!(snap["state"]["goal"]["status"], "complete");

    // No runner -> 409 runner_unavailable for a mutating goal command.
    let orphan = create_session(&client, &hub, json!({})).await;
    let orphan_id = orphan["id"].as_str().unwrap().to_string();
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{orphan_id}/goal"),
        json!({"command": "set", "objective": "x"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409);
    assert_eq!(body["error"]["code"], "runner_unavailable");

    // Namespace isolation: cross-namespace user -> 404.
    register_user(&client, &hub, "goal-a", "ns-a").await;
    register_user(&client, &hub, "goal-b", "ns-b").await;
    let token_b = login_user(&client, &hub, "goal-b").await;
    let ns_session = create_session(&client, &hub, json!({"namespace": "ns-a"})).await;
    let ns_id = ns_session["id"].as_str().unwrap().to_string();
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{ns_id}/goal"),
        json!({"command": "set", "objective": "nope"}),
        Some(&token_b),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(body["error"]["code"], "session_not_found");

    drop(runner);
    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// D-06: plan approval
// ---------------------------------------------------------------------------

#[tokio::test]
async fn plan_approval_decisions_project_and_route() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping plan_approval_decisions_project_and_route: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let sid = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m1").await;

    // No plan yet -> 409 stale_plan.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/plan/approve"),
        json!({"planId": "p1", "decision": "approve"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409);
    assert_eq!(body["error"]["code"], "stale_plan");

    // Invalid bodies are rejected before any state check.
    for bad in [
        json!({"planId": "", "decision": "approve"}),
        json!({"planId": "p1", "decision": "maybe"}),
    ] {
        let (status, body) = post_json(
            &client,
            &hub,
            &format!("/api/v1/sessions/{sid}/plan/approve"),
            bad,
            Some(CLIENT_TOKEN),
        )
        .await;
        assert_eq!(status, 400, "bad body: {body}");
        assert_eq!(body["error"]["code"], "invalid_request");
    }

    // Runner emits a proposed plan.
    send_runner_events(
        &mut runner,
        "e-plan-1",
        vec![BerryEvent::new(
            "evt-plan-p1",
            &sid,
            Channel::State,
            BerryEventPayload::PlanUpdated {
                plan: PlanRecord {
                    plan_id: "p1".into(),
                    kind: Some("proposed_plan".into()),
                    status: Some("proposed".into()),
                    entries: Some(vec![PlanEntry {
                        id: Some("1".into()),
                        content: "Step one".into(),
                        status: Some("pending".into()),
                        ..Default::default()
                    }]),
                    markdown: Some("# Plan".into()),
                    source: Some("codex".into()),
                    ..Default::default()
                },
            },
        )],
    )
    .await;
    let snap = snapshot(&client, &hub, &sid).await;
    assert_eq!(snap["state"]["plan"]["planId"], "p1");
    assert_eq!(snap["state"]["plan"]["status"], "proposed");

    // Reject with feedback.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/plan/approve"),
        json!({
            "planId": "p1",
            "decision": "reject",
            "feedback": "please simplify",
            "commandId": "cmd-plan-1"
        }),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "reject: {body}");
    assert_eq!(body["state"], "dispatched");
    assert_eq!(body["planId"], "p1");
    assert_eq!(body["decision"], "reject");
    assert_eq!(body["plan"]["status"], "rejected");
    assert_eq!(body["plan"]["entries"][0]["content"], "Step one");
    assert_eq!(body["eventIds"].as_array().unwrap().len(), 1);

    let frame = recv_until_method(&mut runner, "hub.command.plan_response", WAIT)
        .await
        .expect("hub.command.plan_response reject");
    assert_eq!(frame["params"]["commandId"], "cmd-plan-1");
    assert_eq!(frame["params"]["sessionId"], sid);
    assert_eq!(frame["params"]["planId"], "p1");
    assert_eq!(frame["params"]["decision"], "reject");
    assert_eq!(frame["params"]["feedback"], "please simplify");

    let snap = snapshot(&client, &hub, &sid).await;
    assert_eq!(snap["state"]["plan"]["status"], "rejected");
    let evs = events(&client, &hub, &sid).await;
    let last = evs.last().unwrap();
    assert_eq!(last["payload"]["type"], "plan.updated");
    assert_eq!(last["payload"]["plan"]["status"], "rejected");
    assert_eq!(last["source"]["kind"], "hub");

    // Re-responding to the resolved plan -> 409 plan_resolved.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/plan/approve"),
        json!({"planId": "p1", "decision": "approve"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409);
    assert_eq!(body["error"]["code"], "plan_resolved");

    // New plan replaces the old one: stale planId -> 409 stale_plan.
    send_runner_events(
        &mut runner,
        "e-plan-2",
        vec![BerryEvent::new(
            "evt-plan-p2",
            &sid,
            Channel::State,
            BerryEventPayload::PlanUpdated {
                plan: PlanRecord {
                    plan_id: "p2".into(),
                    kind: Some("proposed_plan".into()),
                    status: None,
                    entries: None,
                    markdown: Some("# Plan 2".into()),
                    source: None,
                    ..Default::default()
                },
            },
        )],
    )
    .await;
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/plan/approve"),
        json!({"planId": "p1", "decision": "approve"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409);
    assert_eq!(body["error"]["code"], "stale_plan");

    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/plan/approve"),
        json!({"planId": "p2", "decision": "approve", "commandId": "cmd-plan-2"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "approve: {body}");
    assert_eq!(body["plan"]["status"], "approved");
    let frame = recv_until_method(&mut runner, "hub.command.plan_response", WAIT)
        .await
        .expect("hub.command.plan_response approve");
    assert_eq!(frame["params"]["decision"], "approve");
    let snap = snapshot(&client, &hub, &sid).await;
    assert_eq!(snap["state"]["plan"]["status"], "approved");

    // Non-proposed plan kind -> 409 plan_not_proposed.
    send_runner_events(
        &mut runner,
        "e-plan-todo",
        vec![BerryEvent::new(
            "evt-plan-todo",
            &sid,
            Channel::State,
            BerryEventPayload::PlanUpdated {
                plan: PlanRecord {
                    plan_id: "todo-1".into(),
                    kind: Some("todo_list".into()),
                    status: None,
                    ..Default::default()
                },
            },
        )],
    )
    .await;
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/plan/approve"),
        json!({"planId": "todo-1", "decision": "approve"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409);
    assert_eq!(body["error"]["code"], "plan_not_proposed");

    // No online runner -> 409 runner_unavailable.
    let orphan = create_session(&client, &hub, json!({})).await;
    let orphan_id = orphan["id"].as_str().unwrap().to_string();
    db.store
        .append_event(
            &orphan_id,
            BerryEvent::new(
                "evt-plan-orphan",
                &orphan_id,
                Channel::State,
                BerryEventPayload::PlanUpdated {
                    plan: PlanRecord {
                        plan_id: "p-orphan".into(),
                        kind: Some("proposed_plan".into()),
                        ..Default::default()
                    },
                },
            ),
        )
        .await
        .unwrap();
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{orphan_id}/plan/approve"),
        json!({"planId": "p-orphan", "decision": "approve"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409);
    assert_eq!(body["error"]["code"], "runner_unavailable");

    // Namespace isolation -> 404.
    register_user(&client, &hub, "plan-a", "ns-a").await;
    register_user(&client, &hub, "plan-b", "ns-b").await;
    let token_b = login_user(&client, &hub, "plan-b").await;
    let ns_session = create_session(&client, &hub, json!({"namespace": "ns-a"})).await;
    let ns_id = ns_session["id"].as_str().unwrap().to_string();
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{ns_id}/plan/approve"),
        json!({"planId": "p1", "decision": "approve"}),
        Some(&token_b),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(body["error"]["code"], "session_not_found");

    drop(runner);
    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// D-04/D-08/D-09/D-11/D-12/B-11: projection via snapshot state
// ---------------------------------------------------------------------------

#[tokio::test]
async fn snapshot_state_projects_domain_events_and_matches_rebuild() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping snapshot_state_projects_domain_events_and_matches_rebuild: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session =
        create_session(&client, &hub, json!({"machineId": "m1", "agent": "claude"})).await;
    let sid = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m1").await;

    let batch = vec![
        BerryEvent::new(
            "evt-state",
            &sid,
            Channel::State,
            BerryEventPayload::SessionStateChanged {
                state: "running".into(),
            },
        ),
        BerryEvent::new(
            "evt-perm",
            &sid,
            Channel::State,
            BerryEventPayload::PermissionRequested {
                request: PermissionRequestRecord {
                    request_id: "perm-1".into(),
                    title: Some("Run bash".into()),
                    ..Default::default()
                },
            },
        ),
        BerryEvent::new(
            "evt-q",
            &sid,
            Channel::State,
            BerryEventPayload::QuestionRequested {
                question: QuestionRecord {
                    request_id: "q-1".into(),
                    prompt: Some("Which?".into()),
                    ..Default::default()
                },
            },
        ),
        BerryEvent::new(
            "evt-plan",
            &sid,
            Channel::State,
            BerryEventPayload::PlanUpdated {
                plan: PlanRecord {
                    plan_id: "p-1".into(),
                    kind: Some("proposed_plan".into()),
                    status: Some("proposed".into()),
                    ..Default::default()
                },
            },
        ),
        BerryEvent::new(
            "evt-goal",
            &sid,
            Channel::State,
            BerryEventPayload::GoalUpdated {
                goal: GoalRecord {
                    goal_id: "g-1".into(),
                    objective: "ship".into(),
                    status: GoalStatus::Active,
                    tokens_used: Some(42),
                    ..Default::default()
                },
            },
        ),
        BerryEvent::new(
            "evt-wf-start",
            &sid,
            Channel::State,
            BerryEventPayload::WorkflowStarted {
                workflow: WorkflowRecord {
                    workflow_id: "wf-1".into(),
                    name: Some("audit".into()),
                    status: String::new(),
                    ..Default::default()
                },
            },
        ),
        BerryEvent::new(
            "evt-wf-done",
            &sid,
            Channel::State,
            BerryEventPayload::WorkflowCompleted {
                workflow: WorkflowRecord {
                    workflow_id: "wf-1".into(),
                    return_value: Some("{\"ok\":true}".into()),
                    ..Default::default()
                },
            },
        ),
        BerryEvent::new(
            "evt-bg",
            &sid,
            Channel::State,
            BerryEventPayload::BackgroundStarted {
                task: BackgroundTaskRecord {
                    task_id: "bt-1".into(),
                    kind: "command".into(),
                    status: String::new(),
                    ..Default::default()
                },
            },
        ),
        BerryEvent::new(
            "evt-sub",
            &sid,
            Channel::State,
            BerryEventPayload::SubagentStarted {
                subagent: SubagentRecord {
                    agent_id: "sa-1".into(),
                    title: Some("researcher".into()),
                    ..Default::default()
                },
            },
        ),
        BerryEvent::new(
            "evt-comp-start",
            &sid,
            Channel::State,
            BerryEventPayload::CompactionStarted {
                compaction_id: Some("c-1".into()),
                trigger: Some("auto".into()),
                tokens_before: None,

                context_window: None,
                model: None,
                provider: None,
                source_command_id: None,
            },
        ),
        BerryEvent::new(
            "evt-comp-done",
            &sid,
            Channel::State,
            BerryEventPayload::CompactionCompleted {
                compaction_id: Some("c-1".into()),
                tokens_before: Some(1000),
                tokens_after: Some(300),
                trigger: None,
                duration_ms: None,

                context_window: None,
                model: None,
                provider: None,
                summary_model: None,
                summary_provider: None,
                usage: None,
                source_command_id: None,
            },
        ),
        BerryEvent::new(
            "evt-usage",
            &sid,
            Channel::State,
            BerryEventPayload::UsageUpdated {
                usage: UsageRecord {
                    input_tokens: 10,
                    output_tokens: 5,
                    total_tokens: Some(15),
                    model: Some("glm-5.4".into()),
                    ..Default::default()
                },
            },
        ),
    ];
    send_runner_events(&mut runner, "e-batch", batch).await;

    let snap = snapshot(&client, &hub, &sid).await;
    let state = &snap["state"];
    assert_eq!(state["state"], "running");
    assert_eq!(state["pendingPermissions"][0]["requestId"], "perm-1");
    assert_eq!(state["questions"][0]["requestId"], "q-1");
    assert_eq!(state["plan"]["planId"], "p-1");
    assert_eq!(state["goal"]["goalId"], "g-1");
    assert_eq!(state["goal"]["tokensUsed"], 42);
    assert_eq!(state["workflows"][0]["workflowId"], "wf-1");
    assert_eq!(state["workflows"][0]["status"], "completed");
    assert_eq!(state["workflows"][0]["returnValue"], "{\"ok\":true}");
    assert_eq!(state["background"][0]["taskId"], "bt-1");
    assert_eq!(state["background"][0]["status"], "running");
    assert_eq!(state["subagents"][0]["agentId"], "sa-1");
    assert_eq!(state["subagents"][0]["status"], "running");
    assert_eq!(state["compactions"][0]["compactionId"], "c-1");
    assert_eq!(state["compactions"][0]["status"], "completed");
    assert_eq!(state["compactions"][0]["tokensAfter"], 300);
    assert_eq!(state["usage"]["totalTokens"], 15);
    assert_eq!(state["usage"]["model"], "glm-5.4");

    // Projection consistency: rebuilding from the event log produces the same
    // state object the snapshot exposes.
    let rebuilt = db.store.rebuild_session_state(&sid).await.unwrap();
    assert_eq!(
        serde_json::to_value(&rebuilt).unwrap(),
        snap["state"],
        "snapshot state must equal rebuild from event log"
    );

    // Resolving permission + question removes them from pending lists.
    send_runner_events(
        &mut runner,
        "e-resolve",
        vec![
            BerryEvent::new(
                "evt-perm-res",
                &sid,
                Channel::State,
                BerryEventPayload::PermissionResolved {
                    request_id: "perm-1".into(),
                    option_id: Some("allow".into()),
                    outcome: "approved".into(),
                    resolved_by: Some("client".into()),
                },
            ),
            BerryEvent::new(
                "evt-q-res",
                &sid,
                Channel::State,
                BerryEventPayload::QuestionResolved {
                    request_id: "q-1".into(),
                    answers: Some(json!({"q": "a"})),
                },
            ),
        ],
    )
    .await;
    let snap = snapshot(&client, &hub, &sid).await;
    assert!(
        snap["state"]["pendingPermissions"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(snap["state"]["questions"].as_array().unwrap().is_empty());

    // Rewind clears the projection (new epoch starts empty).
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/rewind"),
        json!({"toSeq": 0}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "rewind: {body}");
    let snap = snapshot(&client, &hub, &sid).await;
    assert!(snap["state"]["goal"].is_null());
    assert!(snap["state"]["plan"].is_null());
    assert!(snap["state"]["workflows"].as_array().unwrap().is_empty());
    assert!(snap["state"]["background"].as_array().unwrap().is_empty());

    drop(runner);
    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn error_and_notice_folding_is_visible_in_snapshot() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping error_and_notice_folding_is_visible_in_snapshot: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let sid = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m1").await;

    // 25 repeated errors (same kind/message/code, distinct event ids) fold.
    let mut repeated = Vec::new();
    for i in 0..25 {
        repeated.push(BerryEvent::new(
            format!("evt-err-rep-{i}"),
            &sid,
            Channel::Diagnostic,
            BerryEventPayload::ErrorOccurred {
                error: ErrorRecord {
                    id: format!("e{i}"),
                    kind: "rate_limit".into(),
                    message: "slow down".into(),
                    code: Some("429".into()),
                    ..Default::default()
                },
            },
        ));
    }
    // 25 identical notices fold too.
    for i in 0..25 {
        repeated.push(BerryEvent::new(
            format!("evt-notice-rep-{i}"),
            &sid,
            Channel::Diagnostic,
            BerryEventPayload::Notice {
                severity: Some("warning".into()),
                title: Some("Retrying".into()),
                description: Some("will retry".into()),
                message: None,
                code: None,
                source: None,
                data: None,
                in_transcript: None,
            },
        ));
    }
    send_runner_events(&mut runner, "e-repeated", repeated).await;

    let snap = snapshot(&client, &hub, &sid).await;
    assert_eq!(snap["state"]["errors"].as_array().unwrap().len(), 1);
    assert_eq!(snap["state"]["errors"][0]["error"]["message"], "slow down");
    assert_eq!(snap["state"]["notices"].as_array().unwrap().len(), 1);
    assert_eq!(snap["state"]["notices"][0]["title"], "Retrying");
    // Event log still keeps every occurrence (folding is projection-only).
    let evs = events(&client, &hub, &sid).await;
    assert_eq!(evs.len(), 50);

    // Distinct errors are bounded to MAX_PROJECTED_ERRORS.
    let mut distinct = Vec::new();
    for i in 0..(MAX_PROJECTED_ERRORS as i64 + 5) {
        distinct.push(BerryEvent::new(
            format!("evt-err-distinct-{i}"),
            &sid,
            Channel::Diagnostic,
            BerryEventPayload::ErrorOccurred {
                error: ErrorRecord {
                    id: format!("d-{i}"),
                    kind: "provider_error".into(),
                    message: format!("failure {i}"),
                    ..Default::default()
                },
            },
        ));
    }
    send_runner_events(&mut runner, "e-distinct", distinct).await;
    let snap = snapshot(&client, &hub, &sid).await;
    assert_eq!(
        snap["state"]["errors"].as_array().unwrap().len(),
        MAX_PROJECTED_ERRORS
    );

    // error.resolved + error.retry fold into the entry.
    send_runner_events(
        &mut runner,
        "e-resolve-err",
        vec![BerryEvent::new(
            "evt-err-resolve",
            &sid,
            Channel::Diagnostic,
            BerryEventPayload::ErrorResolved {
                error_id: Some(format!("d-{}", MAX_PROJECTED_ERRORS + 4)),
            },
        )],
    )
    .await;
    let snap = snapshot(&client, &hub, &sid).await;
    let errors = snap["state"]["errors"].as_array().unwrap();
    assert_eq!(errors.last().unwrap()["resolved"], true);

    drop(runner);
    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn runner_disconnect_marks_running_background_tasks_lost() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping runner_disconnect_marks_running_background_tasks_lost: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let sid = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m1").await;

    send_runner_events(
        &mut runner,
        "e-bg",
        vec![
            BerryEvent::new(
                "evt-bg-running",
                &sid,
                Channel::State,
                BerryEventPayload::BackgroundStarted {
                    task: BackgroundTaskRecord {
                        task_id: "bt-running".into(),
                        kind: "command".into(),
                        status: String::new(),
                        ..Default::default()
                    },
                },
            ),
            BerryEvent::new(
                "evt-bg-done",
                &sid,
                Channel::State,
                BerryEventPayload::BackgroundFinished {
                    task: BackgroundTaskRecord {
                        task_id: "bt-done".into(),
                        exit_code: Some(0),
                        ..Default::default()
                    },
                },
            ),
        ],
    )
    .await;
    send_runner_events(
        &mut runner,
        "e-bg2",
        vec![BerryEvent::new(
            "evt-bg-done-start",
            &sid,
            Channel::State,
            BerryEventPayload::BackgroundStarted {
                task: BackgroundTaskRecord {
                    task_id: "bt-done".into(),
                    kind: "command".into(),
                    status: "completed".into(),
                    ..Default::default()
                },
            },
        )],
    )
    .await;
    let snap = snapshot(&client, &hub, &sid).await;
    let running = snap["state"]["background"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["taskId"] == "bt-running")
        .cloned()
        .expect("running task projected");
    assert_eq!(running["status"], "running");

    // Drop the runner connection: hub cleanup marks non-terminal tasks lost.
    drop(runner);
    let mut lost_broadcast: Option<Value> = None;
    for _ in 0..60 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let evs = events(&client, &hub, &sid).await;
        if let Some(found) = evs
            .iter()
            .find(|e| e["payload"]["type"] == "background.lost")
        {
            lost_broadcast = Some(found.clone());
            break;
        }
    }
    let lost = lost_broadcast.expect("background.lost appended after runner disconnect");
    assert_eq!(lost["payload"]["taskId"], "bt-running");
    assert_eq!(lost["payload"]["reason"], "runner_offline");
    assert_eq!(lost["source"]["kind"], "hub");

    let snap = snapshot(&client, &hub, &sid).await;
    let background = snap["state"]["background"].as_array().unwrap();
    let lost_task = background
        .iter()
        .find(|t| t["taskId"] == "bt-running")
        .unwrap_or_else(|| panic!("real loss kept as a terminal task: {background:?}"));
    assert_eq!(lost_task["status"], "lost");
    assert_eq!(lost_task["needsUserAction"], false);
    assert!(
        background.iter().any(|t| t["taskId"] == "bt-done"),
        "finished task stays projected: {background:?}"
    );

    hub.abort();
    db.cleanup().await;
}

/// A runner hello that says which turns it is still running.
async fn connect_runner_running(hub: &Hub, machine_id: &str, running: Value) -> Ws {
    connect_runner_with_hello(hub, machine_id, json!({"activeTurns": running})).await
}

/// A runner hello with `extra` fields merged over the base params.
async fn connect_runner_with_hello(hub: &Hub, machine_id: &str, extra: Value) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    let mut params = json!({
        "machineId": machine_id,
        "runnerVersion": "test-runner-0.1.0",
        "capabilities": {}
    });
    if let (Some(obj), Some(extra)) = (params.as_object_mut(), extra.as_object()) {
        for (key, value) in extra {
            obj.insert(key.clone(), value.clone());
        }
    }
    send_json(
        &mut ws,
        &json!({"id": "h1", "method": "runner.hello", "params": params}),
    )
    .await;
    let resp = recv_response(&mut ws, "h1", WAIT)
        .await
        .expect("runner.hello response");
    assert!(resp.get("error").is_none(), "runner.hello failed: {resp}");
    ws
}

async fn start_background_task(
    runner: &mut Ws,
    frame: &str,
    event: &str,
    sid: &str,
    task_id: &str,
) {
    send_runner_events(
        runner,
        frame,
        vec![BerryEvent::new(
            event,
            sid,
            Channel::State,
            BerryEventPayload::BackgroundStarted {
                task: BackgroundTaskRecord {
                    task_id: task_id.into(),
                    kind: "command".into(),
                    status: String::new(),
                    ..Default::default()
                },
            },
        )],
    )
    .await;
}

/// The `background.lost` event for `task_id` among `evs`, if the hub appended it.
fn find_lost(evs: Vec<Value>, task_id: &str) -> Option<Value> {
    evs.into_iter()
        .find(|e| e["payload"]["type"] == "background.lost" && e["payload"]["taskId"] == task_id)
}

/// The `background.lost` event for `task_id`, once the hub has appended it.
async fn background_lost_of(client: &Client, hub: &Hub, sid: &str, task_id: &str) -> Option<Value> {
    for _ in 0..60 {
        let found = find_lost(events(client, hub, sid).await, task_id);
        if found.is_some() {
            return found;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    None
}

async fn running_background_ids(client: &Client, hub: &Hub, sid: &str) -> Vec<String> {
    let snap = snapshot(client, hub, sid).await;
    let mut ids: Vec<String> = snap["state"]["background"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .filter(|t| t["status"] != "completed" && t["status"] != "lost")
        .filter_map(|t| t["taskId"].as_str().map(str::to_string))
        .collect();
    ids.sort();
    ids
}

#[tokio::test]
async fn a_runner_that_keeps_its_turns_keeps_their_background_tasks_till_its_hello() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let sid = session["id"].as_str().unwrap().to_string();
    let turn =
        json!([{"sessionId": sid, "turnId": "turn_1", "startedAtMs": 1_700_000_000_000_i64}]);

    // A task of a turn the runner keeps across its connection.
    let mut runner = connect_runner_running(&hub, "m1", json!([])).await;
    start_background_task(&mut runner, "e-bg-1", "evt-bg-1", &sid, "bt-1").await;
    assert_eq!(running_background_ids(&client, &hub, &sid).await, ["bt-1"]);

    // The connection drops while the turn keeps running on the runner: the
    // hub judges nothing yet — a runner that keeps its turns may well still
    // be running the task.
    drop(runner);
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(
        find_lost(events(&client, &hub, &sid).await, "bt-1").is_none(),
        "a task of a turn the runner may still run is not judged on disconnect"
    );
    assert_eq!(running_background_ids(&client, &hub, &sid).await, ["bt-1"]);

    // Back, and still running the turn: the task stays with it.
    let runner = connect_runner_running(&hub, "m1", turn.clone()).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(find_lost(events(&client, &hub, &sid).await, "bt-1").is_none());
    assert_eq!(running_background_ids(&client, &hub, &sid).await, ["bt-1"]);
    drop(runner);
    tokio::time::sleep(Duration::from_millis(400)).await;

    // Back without the turn (it ended while the runner was away, or the
    // runner restarted): the task went with it.
    let runner = connect_runner_running(&hub, "m1", json!([])).await;
    let lost = background_lost_of(&client, &hub, &sid, "bt-1")
        .await
        .expect("a task of a turn the runner no longer runs is lost at its hello");
    assert_eq!(lost["payload"]["reason"], "runner_reconnected");
    assert_eq!(lost["source"]["kind"], "hub");
    assert!(running_background_ids(&client, &hub, &sid).await.is_empty());
    drop(runner);

    // A runner that does not say which turns it runs (an older one) keeps
    // none, and it need not lose its connection first: a hello that replaces
    // its connection settles its tasks right there, where no disconnect of
    // its own would ever come.
    let mut old = connect_runner(&hub, "m1").await;
    start_background_task(&mut old, "e-bg-2", "evt-bg-2", &sid, "bt-2").await;
    assert_eq!(running_background_ids(&client, &hub, &sid).await, ["bt-2"]);
    let _newer = connect_runner(&hub, "m1").await;
    let lost = background_lost_of(&client, &hub, &sid, "bt-2")
        .await
        .expect("a replaced runner's tasks are lost at the replacing hello");
    assert_eq!(lost["payload"]["reason"], "runner_reconnected");
    assert!(running_background_ids(&client, &hub, &sid).await.is_empty());

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn a_warm_runners_background_task_survives_a_reconnect_its_hello_names() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let sid = session["id"].as_str().unwrap().to_string();

    let mut runner = connect_runner_with_hello(&hub, "m1", json!({"activeTurns": []})).await;
    start_background_task(&mut runner, "e-bg-w1", "evt-bg-w1", &sid, "bt-w1").await;
    assert_eq!(running_background_ids(&client, &hub, &sid).await, ["bt-w1"]);

    drop(runner);
    tokio::time::sleep(Duration::from_millis(400)).await;

    // Back with no turn on the session, but naming it as a warm session with
    // background work still running: its task stays alive.
    let runner = connect_runner_with_hello(
        &hub,
        "m1",
        json!({"activeTurns": [], "backgroundSessions": [sid]}),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        find_lost(events(&client, &hub, &sid).await, "bt-w1").is_none(),
        "a warm session's task is not judged on a reconnect that names it"
    );
    assert_eq!(running_background_ids(&client, &hub, &sid).await, ["bt-w1"]);
    drop(runner);
    tokio::time::sleep(Duration::from_millis(400)).await;

    // Back without naming it: the task went with whatever happened before.
    let runner = connect_runner_with_hello(
        &hub,
        "m1",
        json!({"activeTurns": [], "backgroundSessions": []}),
    )
    .await;
    let lost = background_lost_of(&client, &hub, &sid, "bt-w1")
        .await
        .expect("a task no longer named as alive is lost at the hello");
    assert_eq!(lost["payload"]["reason"], "runner_reconnected");
    assert!(running_background_ids(&client, &hub, &sid).await.is_empty());
    drop(runner);

    hub.abort();
    db.cleanup().await;
}
