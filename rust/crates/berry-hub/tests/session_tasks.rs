//! Integration tests for session tasks (C-06, H-14): a due task's prompt
//! goes out through the ordinary prompt path and settles when the agent
//! answers; a prompt nobody takes is offered again and then given up on; an
//! offline machine keeps the task waiting; an archived session takes the
//! prompt back and pauses the task; pausing, resuming and deleting by hand.
//!
//! The scheduler is driven by hand, with a clock of the test's own.
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use std::time::Duration;

use berry_hub::session_tasks::{GRACE_MIN_MS, Step};
use berry_protocol::{BerryEvent, BerryEventPayload, Channel, RunnerEventBatch, StreamRef};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(2);
const MINUTE: i64 = 60_000;

fn turn_started(event_id: &str, session_id: &str, turn_id: &str) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::TurnStarted {
            trigger: Some("user_prompt".into()),
            started_modes: None,
            model: None,
            attempt: None,
        },
    );
    ev.turn_id = Some(turn_id.to_string());
    ev
}

fn turn_ended(event_id: &str, session_id: &str, turn_id: &str) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::TurnEnded {
            outcome: "completed".to_string(),
            stop_reason: Some("end_turn".into()),
            num_turns: Some(1),
            duration_ms: Some(10),
            error: None,

            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        },
    );
    ev.turn_id = Some(turn_id.to_string());
    ev
}

fn settled(event_id: &str, session_id: &str, text: &str) -> BerryEvent {
    BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::MessageSettled {
            stream: StreamRef::text(format!("stream-{event_id}").as_str()),
            item_id: Some(format!("item-{event_id}")),
            final_text: text.to_string(),
            supersedes_stream_id: None,
        },
    )
}

fn event_frame(id: &str, events: Vec<BerryEvent>) -> Value {
    let params = serde_json::to_value(RunnerEventBatch { events }).expect("batch");
    json!({"id": id, "method": "runner.event", "params": params})
}

async fn request(
    client: &Client,
    method: reqwest::Method,
    hub: &Hub,
    path: &str,
    body: Option<Value>,
) -> (u16, Value) {
    let mut req = client
        .request(method, hub.url(path))
        .bearer_auth(CLIENT_TOKEN);
    if let Some(body) = body {
        req = req.json(&body);
    }
    let resp = req.send().await.expect("request");
    let status = resp.status().as_u16();
    let value: Value = resp.json().await.expect("JSON response");
    (status, value)
}

async fn get(client: &Client, hub: &Hub, path: &str) -> Value {
    let (status, body) = request(client, reqwest::Method::GET, hub, path, None).await;
    assert_eq!(status, 200, "GET {path}: {body}");
    body
}

async fn post(client: &Client, hub: &Hub, path: &str, body: Value) -> (u16, Value) {
    request(client, reqwest::Method::POST, hub, path, Some(body)).await
}

async fn patch(client: &Client, hub: &Hub, path: &str, body: Value) -> (u16, Value) {
    request(client, reqwest::Method::PATCH, hub, path, Some(body)).await
}

async fn delete(client: &Client, hub: &Hub, path: &str) -> (u16, Value) {
    request(client, reqwest::Method::DELETE, hub, path, None).await
}

async fn create_session(client: &Client, hub: &Hub, body: Value) -> Value {
    let (status, body) = post(client, hub, "/api/v1/sessions", body).await;
    assert!(
        status == 200 || status == 201,
        "create session: {status} {body}"
    );
    body["session"].clone()
}

async fn create_task(client: &Client, hub: &Hub, session_id: &str, body: Value) -> Value {
    let (status, body) = post(
        client,
        hub,
        &format!("/api/v1/sessions/{session_id}/tasks"),
        body,
    )
    .await;
    assert_eq!(status, 200, "create task: {body}");
    body["task"].clone()
}

async fn tasks(client: &Client, hub: &Hub, session_id: &str) -> Vec<Value> {
    get(client, hub, &format!("/api/v1/sessions/{session_id}/tasks")).await["tasks"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

async fn runs(client: &Client, hub: &Hub, session_id: &str) -> Vec<Value> {
    get(
        client,
        hub,
        &format!("/api/v1/sessions/{session_id}/tasks/history"),
    )
    .await["runs"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

async fn message(client: &Client, hub: &Hub, session_id: &str, id: &str) -> Option<Value> {
    let messages = get(
        client,
        hub,
        &format!("/api/v1/sessions/{session_id}/messages?limit=100"),
    )
    .await["messages"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    messages.into_iter().find(|message| message["id"] == id)
}

async fn runner_send_event(runner: &mut Ws, id: &str, events: Vec<BerryEvent>) {
    send_json(runner, &event_frame(id, events)).await;
    let resp = recv_response(runner, id, WAIT)
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");
}

/// The agent answers a prompt: a turn starts, says something and ends.
async fn agent_answers(runner: &mut Ws, session_id: &str, turn: &str, text: &str) {
    runner_send_event(
        runner,
        "start",
        vec![turn_started("e-start", session_id, turn)],
    )
    .await;
    runner_send_event(runner, "say", vec![settled("e-say", session_id, text)]).await;
    runner_send_event(runner, "end", vec![turn_ended("e-end", session_id, turn)]).await;
}

/// One scheduler pass at `at`; what it did. A pass that failed on a task says
/// so in the test's output (the hub only logs it).
async fn tick(hub: &Hub, at: i64) -> Vec<(String, Step)> {
    let _ = tracing_subscriber::fmt()
        .with_test_writer()
        .with_max_level(tracing::Level::WARN)
        .with_target(false)
        .try_init();
    berry_hub::session_tasks::tick_at(&hub.state, at)
        .await
        .expect("tick")
        .steps
}

async fn next_prompt(runner: &mut Ws) -> Value {
    recv_until_method(runner, "hub.command.prompt", WAIT)
        .await
        .expect("the runner got a prompt")
}

async fn no_prompt(runner: &mut Ws) {
    assert!(
        recv_json(runner, Duration::from_millis(300))
            .await
            .is_none(),
        "the runner got a prompt it should not have"
    );
}

/// The session's next event of a type.
async fn recv_event_of(client_ws: &mut Ws, event_type: &str) -> Value {
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!remaining.is_zero(), "timed out waiting for {event_type}");
        let Some(frame) = recv_json(client_ws, remaining).await else {
            panic!("connection closed while waiting for {event_type}");
        };
        if frame["method"] == "hub.event"
            && frame["params"]["event"]["payload"]["type"] == event_type
        {
            return frame["params"]["event"].clone();
        }
    }
}

/// A session on machine `machine` and a task that repeats every minute.
async fn loop_task(client: &Client, hub: &Hub, machine: &str) -> (String, Value) {
    let session = create_session(client, hub, json!({"machineId": machine})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let task = create_task(
        client,
        hub,
        &session_id,
        json!({"text": "loop", "intervalMs": MINUTE}),
    )
    .await;
    (session_id, task)
}

fn local_id(task: &Value, run: i64) -> String {
    format!("berry-task:{}:{run}", task["id"].as_str().unwrap())
}

// ---------------------------------------------------------------------------
// 1. A due task prompts the session and settles when the agent answers.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_due_task_prompts_the_session_and_settles_when_the_agent_answers() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let now = berry_hub::state::now_ms();
    let (session_id, task) = loop_task(&client, &hub, "m1").await;
    let task_id = task["id"].as_str().unwrap().to_string();
    assert_eq!(task["state"], "active");
    assert_eq!(task["runCount"], 0);
    let first_due = task["nextRunAt"].as_i64().unwrap();
    assert!(first_due <= now + 1_000, "due at once: {task}");

    // The session list says the session has an active task.
    let listed = get(&client, &hub, "/api/v1/sessions").await;
    let row = listed["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == session_id)
        .expect("the session is listed");
    assert_eq!(row["activeTaskCount"], 1);
    assert_eq!(row["nextTaskRunAt"], first_due);

    // Due: the prompt goes straight to the runner.
    let mut runner = connect_runner(&hub, "m1").await;
    assert_eq!(
        tick(&hub, first_due).await,
        vec![(task_id.clone(), Step::Sent)]
    );
    let command = next_prompt(&mut runner).await;
    assert_eq!(command["params"]["clientMessageId"], local_id(&task, 1));
    assert_eq!(command["params"]["prompt"], "loop");
    let after = tasks(&client, &hub, &session_id).await;
    assert_eq!(after[0]["runCount"], 1);
    assert_eq!(after[0]["pendingLocalId"], local_id(&task, 1));
    let next_slot = first_due + MINUTE;
    assert_eq!(after[0]["nextRunAt"], next_slot);
    let history = runs(&client, &hub, &session_id).await;
    assert_eq!(history[0]["outcome"], "sent");
    assert_eq!(history[0]["runNumber"], 1);
    assert_eq!(history[0]["preview"], "loop");
    assert_eq!(
        message(&client, &hub, &session_id, &local_id(&task, 1))
            .await
            .expect("the prompt is projected")["deliveryState"],
        "dispatched"
    );

    // The agent answers: the prompt is taken, and the slot after it stands.
    agent_answers(&mut runner, &session_id, "turn_a", "done once").await;
    assert_eq!(
        tick(&hub, first_due + 1_000).await,
        vec![(task_id.clone(), Step::Taken)]
    );
    let after = tasks(&client, &hub, &session_id).await;
    assert!(after[0]["pendingLocalId"].is_null());
    assert_eq!(after[0]["runCount"], 1);
    assert_eq!(after[0]["nextRunAt"], next_slot);
    assert_eq!(
        runs(&client, &hub, &session_id).await[0]["outcome"],
        "taken"
    );

    // Not due yet, then due again on the grid.
    assert!(tick(&hub, next_slot - 1).await.is_empty());
    assert_eq!(
        tick(&hub, next_slot).await,
        vec![(task_id.clone(), Step::Sent)]
    );
    let second = next_prompt(&mut runner).await;
    assert_eq!(second["params"]["clientMessageId"], local_id(&task, 2));
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 2. A prompt the runner never takes: offered again, then waited out, then
//    given up on at its deadline.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_prompt_nobody_takes_is_offered_again_then_given_up_on() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (session_id, task) = loop_task(&client, &hub, "m1").await;
    let first_due = task["nextRunAt"].as_i64().unwrap();
    let mut runner = connect_runner(&hub, "m1").await;
    assert_eq!(tick(&hub, first_due).await[0].1, Step::Sent);
    let id = local_id(&task, 1);
    next_prompt(&mut runner).await;
    // The runner never starts a turn on it.

    // Under a minute: nothing.
    assert!(tick(&hub, first_due + 30_000).await.is_empty());
    no_prompt(&mut runner).await;
    // A minute: offered again, the same message (nothing is projected twice).
    assert_eq!(tick(&hub, first_due + MINUTE + 1).await[0].1, Step::Woken);
    let again = next_prompt(&mut runner).await;
    assert_eq!(again["params"]["clientMessageId"], id);
    let timeline = get(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/messages?limit=100"),
    )
    .await;
    let messages = timeline["messages"].as_array().cloned().unwrap();
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["id"] == id)
            .count(),
        1
    );
    // 15 s later nothing, then the second and third offers (30 s, 60 s apart).
    assert!(tick(&hub, first_due + MINUTE + 2_000).await.is_empty());
    let second = first_due + MINUTE + 17_000;
    assert_eq!(tick(&hub, second).await[0].1, Step::Woken);
    next_prompt(&mut runner).await;
    let third = second + 31_000;
    assert_eq!(tick(&hub, third).await[0].1, Step::Woken);
    next_prompt(&mut runner).await;
    // Three offers spent: the task waits, with the reason and its deadline.
    assert_eq!(tick(&hub, third + MINUTE + 1).await[0].1, Step::Waiting);
    no_prompt(&mut runner).await;
    let waiting = tasks(&client, &hub, &session_id).await;
    assert_eq!(waiting[0]["state"], "active");
    assert_eq!(waiting[0]["waitingReason"], "prompt_not_taken");
    assert_eq!(waiting[0]["lastError"], "prompt_not_taken");
    assert_eq!(waiting[0]["deadlineAt"], first_due + GRACE_MIN_MS);

    // Past the deadline the prompt is given up on and the task goes on.
    assert_eq!(
        tick(&hub, first_due + GRACE_MIN_MS).await[0].1,
        Step::Released
    );
    let after = tasks(&client, &hub, &session_id).await;
    assert!(after[0]["pendingLocalId"].is_null());
    assert!(after[0]["waitingReason"].is_null());
    assert!(after[0]["deadlineAt"].is_null());
    assert_eq!(after[0]["runCount"], 1);
    // The slot that passed while the prompt waited is not run late: the next
    // one is due from now.
    assert_eq!(after[0]["nextRunAt"], first_due + GRACE_MIN_MS);
    let history = runs(&client, &hub, &session_id).await;
    assert_eq!(history[0]["outcome"], "skipped");
    assert_eq!(history[0]["detail"], "delivery_unresolved");
    assert_eq!(
        message(&client, &hub, &session_id, &id)
            .await
            .expect("the prompt is still there")["deliveryState"],
        "lost"
    );
    // And the next slot goes out as if nothing happened.
    assert_eq!(
        tick(&hub, first_due + GRACE_MIN_MS + 1).await[0].1,
        Step::Sent
    );
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 3. A task on an offline machine waits for the runner and goes out when it
//    returns; the refusal is written once.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_task_on_an_offline_machine_waits_for_the_runner() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (session_id, task) = loop_task(&client, &hub, "m2").await;
    let due = task["nextRunAt"].as_i64().unwrap();

    assert_eq!(tick(&hub, due).await[0].1, Step::Refused);
    let waiting = tasks(&client, &hub, &session_id).await;
    assert_eq!(waiting[0]["state"], "active");
    assert_eq!(waiting[0]["lastError"], "machine_offline");
    assert_eq!(waiting[0]["runCount"], 0);
    let history = runs(&client, &hub, &session_id).await;
    assert_eq!(history.len(), 1);
    assert_eq!(history[0]["outcome"], "failed");
    assert_eq!(history[0]["detail"], "machine_offline");
    // Tries again on a backoff; the same refusal is not written twice.
    assert!(tick(&hub, due + 5_000).await.is_empty());
    assert_eq!(tick(&hub, due + 16_000).await[0].1, Step::Refused);
    assert_eq!(runs(&client, &hub, &session_id).await.len(), 1);

    // The runner comes back: the prompt goes out (30 s after the second
    // refusal, on its backoff).
    let mut runner = connect_runner(&hub, "m2").await;
    assert_eq!(tick(&hub, due + 47_000).await[0].1, Step::Sent);
    let command = next_prompt(&mut runner).await;
    assert_eq!(command["params"]["clientMessageId"], local_id(&task, 1));
    let after = tasks(&client, &hub, &session_id).await;
    assert_eq!(after[0]["runCount"], 1);
    assert!(after[0]["lastError"].is_null());
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 4. An archived session: the prompt waits out its grace, comes back
//    uncounted, and the task is paused with the reason.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn an_archived_session_takes_the_prompt_back_and_pauses_the_task() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (session_id, task) = loop_task(&client, &hub, "m3").await;
    let due = task["nextRunAt"].as_i64().unwrap();
    let id = local_id(&task, 1);
    let mut runner = connect_runner(&hub, "m3").await;
    assert_eq!(tick(&hub, due).await[0].1, Step::Sent);
    next_prompt(&mut runner).await;

    let (status, body) = patch(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}"),
        json!({"status": "archived"}),
    )
    .await;
    assert_eq!(status, 200, "archive: {body}");

    // Said at once, with how long the prompt has; nothing else moves.
    assert_eq!(tick(&hub, due + 1_000).await[0].1, Step::Refused);
    let waiting = tasks(&client, &hub, &session_id).await;
    assert_eq!(waiting[0]["state"], "active");
    assert_eq!(waiting[0]["lastError"], "session_archived");
    assert_eq!(waiting[0]["deadlineAt"], due + GRACE_MIN_MS);
    assert_eq!(tick(&hub, due + GRACE_MIN_MS - 1).await[0].1, Step::Refused);
    assert_eq!(
        message(&client, &hub, &session_id, &id).await.unwrap()["deliveryState"],
        "dispatched"
    );

    // Past the grace: taken back uncounted, and the task paused.
    assert_eq!(tick(&hub, due + GRACE_MIN_MS).await[0].1, Step::Paused);
    let paused = tasks(&client, &hub, &session_id).await;
    assert_eq!(paused[0]["state"], "paused");
    assert_eq!(paused[0]["lastError"], "session_archived");
    assert_eq!(paused[0]["runCount"], 0);
    assert!(paused[0]["pendingLocalId"].is_null());
    assert!(paused[0]["nextRunAt"].is_null());
    assert_eq!(
        message(&client, &hub, &session_id, &id).await.unwrap()["deliveryState"],
        "cancelled"
    );
    let history = runs(&client, &hub, &session_id).await;
    let prompt_run = history
        .iter()
        .find(|run| run["localId"] == id)
        .expect("the prompt's run row");
    assert_eq!(prompt_run["outcome"], "cancelled");
    // It stays paused: only a person resumes it.
    assert!(tick(&hub, due + GRACE_MIN_MS + MINUTE).await.is_empty());
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 5. By hand: pausing pulls back a queued prompt, resuming sends it again,
//    run-now refuses while a prompt is out, deleting says what became of it.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn pausing_resume_and_deleting_a_task_by_hand() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (session_id, task) = loop_task(&client, &hub, "m4").await;
    let task_id = task["id"].as_str().unwrap().to_string();
    let task_path = format!("/api/v1/sessions/{session_id}/tasks/{task_id}");
    let due = task["nextRunAt"].as_i64().unwrap();
    let mut runner = connect_runner(&hub, "m4").await;
    // A turn is running: the task's prompt queues behind it.
    runner_send_event(
        &mut runner,
        "busy",
        vec![turn_started("e-busy", &session_id, "turn_x")],
    )
    .await;
    assert_eq!(tick(&hub, due).await[0].1, Step::Sent);
    no_prompt(&mut runner).await;
    let id = local_id(&task, 1);
    assert_eq!(
        message(&client, &hub, &session_id, &id).await.unwrap()["deliveryState"],
        "queued"
    );
    // Run-now while a prompt is out: refused.
    let (status, body) = post(&client, &hub, &format!("{task_path}/run"), json!({})).await;
    assert_eq!(status, 409, "run now: {body}");
    assert_eq!(body["error"]["code"], "prompt_pending");

    // Pausing pulls the queued prompt back uncounted.
    let (status, body) = patch(&client, &hub, &task_path, json!({"paused": true})).await;
    assert_eq!(status, 200, "pause: {body}");
    assert_eq!(body["task"]["state"], "paused");
    assert!(body["task"]["nextRunAt"].is_null());
    assert_eq!(body["task"]["runCount"], 0);
    assert!(body["task"]["pendingLocalId"].is_null());
    let queue = get(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/queue"),
    )
    .await;
    assert!(
        queue["items"].as_array().unwrap().is_empty(),
        "queue: {queue}"
    );
    assert_eq!(
        message(&client, &hub, &session_id, &id).await.unwrap()["deliveryState"],
        "cancelled"
    );
    assert_eq!(
        runs(&client, &hub, &session_id).await[0]["outcome"],
        "cancelled"
    );

    // Resuming a task that never ran makes it due at once.
    let (status, body) = patch(&client, &hub, &task_path, json!({"state": "active"})).await;
    assert_eq!(status, 200, "resume: {body}");
    assert_eq!(body["task"]["state"], "active");
    let resumed_due = body["task"]["nextRunAt"].as_i64().unwrap();
    assert!(resumed_due >= due);
    // Still behind the running turn.
    assert_eq!(tick(&hub, resumed_due).await[0].1, Step::Sent);
    no_prompt(&mut runner).await;
    // The turn ends: the queue hands the prompt over, the agent takes it.
    runner_send_event(
        &mut runner,
        "free",
        vec![turn_ended("e-free", &session_id, "turn_x")],
    )
    .await;
    let command = next_prompt(&mut runner).await;
    assert_eq!(command["params"]["clientMessageId"], id);
    agent_answers(&mut runner, &session_id, "turn_task", "done").await;
    assert_eq!(tick(&hub, resumed_due + 1_000).await[0].1, Step::Taken);
    assert_eq!(tasks(&client, &hub, &session_id).await[0]["runCount"], 1);

    // Deleting a task whose prompt the runner never took: it comes back.
    assert_eq!(
        tick(&hub, resumed_due + MINUTE + 1_000).await[0].1,
        Step::Sent
    );
    next_prompt(&mut runner).await;
    let (status, body) = delete(&client, &hub, &task_path).await;
    assert_eq!(status, 200, "delete: {body}");
    assert_eq!(body["ok"], true);
    assert_eq!(body["prompt"], "cancelled");
    assert!(tasks(&client, &hub, &session_id).await.is_empty());
    assert_eq!(
        message(&client, &hub, &session_id, &local_id(&task, 2))
            .await
            .unwrap()["deliveryState"],
        "cancelled"
    );
    // Its runs stay.
    assert_eq!(runs(&client, &hub, &session_id).await.len(), 3);
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 6. The terminal's routes: every task of a namespace with its session's
//    title, paused and deleted by task id.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn tasks_are_listed_edited_and_deleted_by_id() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m5"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let (status, body) = patch(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}"),
        json!({"title": "内核调度优化"}),
    )
    .await;
    assert_eq!(status, 200, "title: {body}");
    let task = create_task(
        &client,
        &hub,
        &session_id,
        json!({"kind": "queue", "items": ["first", "second"], "intervalMs": MINUTE}),
    )
    .await;
    let task_id = task["id"].as_str().unwrap().to_string();
    assert_eq!(task["kind"], "queue");
    assert_eq!(task["items"], json!(["first", "second"]));

    // Bad input.
    let (status, body) = post(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/tasks"),
        json!({"text": "x", "intervalMs": 1_000}),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_request");
    let (status, _) = post(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/tasks"),
        json!({"text": "x", "intervalMs": MINUTE, "maxRuns": 0}),
    )
    .await;
    assert_eq!(status, 400);

    // Listed across sessions with the title.
    let all = get(&client, &hub, "/api/v1/session-tasks").await;
    let listed = all["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|task| task["id"] == task_id)
        .expect("listed");
    assert_eq!(listed["sessionTitle"], "内核调度优化");
    let only = get(
        &client,
        &hub,
        &format!("/api/v1/session-tasks?session={session_id}&state=active"),
    )
    .await;
    assert_eq!(only["tasks"].as_array().unwrap().len(), 1);

    // Edited: the interval, which a task that never ran does not reanchor.
    let (status, body) = patch(
        &client,
        &hub,
        &format!("/api/v1/session-tasks/{task_id}"),
        json!({"intervalMs": 2 * MINUTE, "items": ["first", "second", "third"]}),
    )
    .await;
    assert_eq!(status, 200, "edit: {body}");
    assert_eq!(body["task"]["intervalMs"], 2 * MINUTE);
    assert_eq!(body["task"]["items"].as_array().unwrap().len(), 3);

    // Paused and resumed by id, with the old web's word and the new one.
    for (body, state) in [
        (json!({"paused": true}), "paused"),
        (json!({"state": "active"}), "active"),
        (json!({"state": "paused"}), "paused"),
    ] {
        let (status, out) = patch(
            &client,
            &hub,
            &format!("/api/v1/session-tasks/{task_id}"),
            body,
        )
        .await;
        assert_eq!(status, 200, "patch: {out}");
        assert_eq!(out["task"]["state"], state);
    }
    let (status, _) = patch(
        &client,
        &hub,
        &format!("/api/v1/session-tasks/{task_id}"),
        json!({"state": "whenever"}),
    )
    .await;
    assert_eq!(status, 400);

    // Deleted by id, with nothing out.
    let (status, body) = delete(&client, &hub, &format!("/api/v1/session-tasks/{task_id}")).await;
    assert_eq!(status, 200, "delete: {body}");
    assert_eq!(body["prompt"], "none");
    assert!(
        get(
            &client,
            &hub,
            &format!("/api/v1/session-tasks?session={session_id}")
        )
        .await["tasks"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    // A missing task is a 404.
    let (status, _) = patch(
        &client,
        &hub,
        &format!("/api/v1/session-tasks/{task_id}"),
        json!({"paused": true}),
    )
    .await;
    assert_eq!(status, 404);
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 6b. A scheduled send — a one-shot task made by the old Web for a message its
//     person asked to send later — keeps the client id it was made under. A
//     page that lost the create's answer asks again under it and gets the same
//     task; a loop task carries none.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_scheduled_send_keeps_its_client_id_and_is_made_once_under_it() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m6"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let path = format!("/api/v1/sessions/{session_id}/tasks");

    let first = create_task(
        &client,
        &hub,
        &session_id,
        json!({
            "kind": "repeat",
            "text": "at half past",
            "intervalMs": MINUTE,
            "maxRuns": 1,
            "startAt": 1_700_000_000_000_i64,
            "clientLocalId": "web-7f3a",
        }),
    )
    .await;
    let task_id = first["id"].as_str().unwrap().to_string();
    assert_eq!(first["clientLocalId"], "web-7f3a");
    assert_eq!(first["maxRuns"], 1);
    assert_eq!(first["startAt"], 1_700_000_000_000_i64);

    // Asked again under the same client id: the same task, and still one.
    let (status, again) = post(
        &client,
        &hub,
        &path,
        json!({
            "text": "at half past",
            "intervalMs": MINUTE,
            "maxRuns": 1,
            "startAt": 1_700_000_000_000_i64,
            "clientLocalId": "web-7f3a",
        }),
    )
    .await;
    assert_eq!(status, 200, "again: {again}");
    assert_eq!(again["task"]["id"], task_id);
    assert_eq!(tasks(&client, &hub, &session_id).await.len(), 1);

    // A loop task carries no client id, and the list says so.
    let r#loop = create_task(
        &client,
        &hub,
        &session_id,
        json!({"text": "again", "intervalMs": MINUTE}),
    )
    .await;
    assert!(r#loop.get("clientLocalId").is_none());

    // Checked: empty, too long, a control character.
    for bad in [json!(""), json!("x".repeat(129)), json!("a\u{7f}b")] {
        let (status, body) = post(
            &client,
            &hub,
            &path,
            json!({"text": "x", "intervalMs": MINUTE, "clientLocalId": bad}),
        )
        .await;
        assert_eq!(status, 400, "{body}");
        assert_eq!(body["error"]["code"], "invalid_request");
    }

    // Cancelled: the client id stands for nothing, and the next create under
    // it is a new send.
    let (status, body) = delete(&client, &hub, &format!("{path}/{task_id}")).await;
    assert_eq!(status, 200, "delete: {body}");
    let third = create_task(
        &client,
        &hub,
        &session_id,
        json!({"text": "at half past", "intervalMs": MINUTE, "maxRuns": 1, "clientLocalId": "web-7f3a"}),
    )
    .await;
    assert_ne!(third["id"], task_id);
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 7. A task with a run limit deletes itself once its last run is taken, and
//    the session's subscribers hear that its tasks changed.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_finished_task_deletes_itself_and_subscribers_hear_of_tasks() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (session_id, task) = loop_task(&client, &hub, "m6").await;
    // Replace the minute task with one that runs once.
    delete(
        &client,
        &hub,
        &format!(
            "/api/v1/sessions/{session_id}/tasks/{}",
            task["id"].as_str().unwrap()
        ),
    )
    .await;
    let once = create_task(
        &client,
        &hub,
        &session_id,
        json!({"text": "once", "intervalMs": MINUTE, "maxRuns": 1}),
    )
    .await;
    let due = once["nextRunAt"].as_i64().unwrap();
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;
    let mut runner = connect_runner(&hub, "m6").await;

    assert_eq!(tick(&hub, due).await[0].1, Step::Sent);
    let changed = recv_event_of(&mut client_ws, "session.tasks.changed").await;
    assert_eq!(changed["payload"]["reason"], "sent");
    assert_eq!(changed["payload"]["taskId"], once["id"]);
    assert_eq!(changed["source"]["kind"], "hub");

    agent_answers(&mut runner, &session_id, "turn_once", "done").await;
    assert_eq!(tick(&hub, due + 1_000).await[0].1, Step::Deleted);
    assert!(tasks(&client, &hub, &session_id).await.is_empty());
    let history = runs(&client, &hub, &session_id).await;
    assert_eq!(history[0]["outcome"], "taken");
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 8. A run number the session already holds — a prompt the old hub sent under
//    it after the snapshot its task came from, brought over by the import
//    under an id of its own — is passed over: nothing collides, the count
//    becomes the number the prompt went out under.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_run_number_the_old_hub_already_used_is_skipped() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (session_id, task) = loop_task(&client, &hub, "m7").await;
    let task_id = task["id"].as_str().unwrap().to_string();
    let due = task["nextRunAt"].as_i64().unwrap();
    // The old hub's last prompt, as the import left it.
    sqlx::query(
        "INSERT INTO messages (session_id, id, seq, local_id, role, content, created_at) \
         VALUES (?, 'legacy-1539', 1, ?, 'user', '[]', ?)",
    )
    .bind(&session_id)
    .bind(local_id(&task, 1))
    .bind(due - 1)
    .execute(hub.state.store.pool())
    .await
    .unwrap();
    let mut runner = connect_runner(&hub, "m7").await;
    assert_eq!(tick(&hub, due).await, vec![(task_id.clone(), Step::Sent)]);
    let command = next_prompt(&mut runner).await;
    assert_eq!(command["params"]["clientMessageId"], local_id(&task, 2));
    let after = tasks(&client, &hub, &session_id).await;
    assert_eq!(after[0]["runCount"], 2);
    assert_eq!(after[0]["pendingLocalId"], local_id(&task, 2));
    assert_eq!(after[0]["nextRunAt"], due + MINUTE);
    // Both prompts are on the session.
    assert_eq!(
        message(&client, &hub, &session_id, &local_id(&task, 2))
            .await
            .expect("the prompt is projected")["deliveryState"],
        "dispatched"
    );
    assert!(
        message(&client, &hub, &session_id, "legacy-1539")
            .await
            .is_some()
    );
    assert_eq!(runs(&client, &hub, &session_id).await[0]["runNumber"], 2);
    agent_answers(&mut runner, &session_id, "turn_old", "done").await;
    assert_eq!(tick(&hub, due + 1_000).await, vec![(task_id, Step::Taken)]);
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 9. An active task left with neither a schedule nor a prompt out — as the
//    first cutover left its tasks — runs again by itself, and by hand.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn an_active_task_left_without_a_schedule_runs_again() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (session_id, task) = loop_task(&client, &hub, "m8").await;
    let task_id = task["id"].as_str().unwrap().to_string();
    let task_path = format!("/api/v1/sessions/{session_id}/tasks/{task_id}");
    let now = berry_hub::state::now_ms();
    let unschedule =
        || sqlx::query("UPDATE session_tasks SET next_run_at = NULL WHERE id = ?").bind(&task_id);
    unschedule().execute(hub.state.store.pool()).await.unwrap();
    let mut runner = connect_runner(&hub, "m8").await;
    assert_eq!(tick(&hub, now).await, vec![(task_id.clone(), Step::Sent)]);
    let command = next_prompt(&mut runner).await;
    assert_eq!(command["params"]["clientMessageId"], local_id(&task, 1));
    let after = tasks(&client, &hub, &session_id).await;
    assert_eq!(after[0]["runCount"], 1);
    assert_eq!(after[0]["pendingLocalId"], local_id(&task, 1));
    let next_slot = after[0]["nextRunAt"].as_i64().unwrap();
    assert!(
        next_slot > now && next_slot <= now + MINUTE,
        "the next slot is on the grid: {after:?}"
    );

    // The same, by hand: resuming it gives it a schedule, and resuming a task
    // that has one leaves it alone.
    agent_answers(&mut runner, &session_id, "turn_a", "done").await;
    tick(&hub, now + 1_000).await;
    assert!(tasks(&client, &hub, &session_id).await[0]["pendingLocalId"].is_null());
    unschedule().execute(hub.state.store.pool()).await.unwrap();
    let (status, body) = patch(&client, &hub, &task_path, json!({"state": "active"})).await;
    assert_eq!(status, 200, "resume: {body}");
    assert_eq!(body["task"]["state"], "active");
    let resumed = body["task"]["nextRunAt"].as_i64().unwrap();
    assert!(resumed > now, "resumed schedule: {body}");
    let (status, body) = patch(&client, &hub, &task_path, json!({"state": "active"})).await;
    assert_eq!(status, 200, "resume again: {body}");
    assert_eq!(body["task"]["nextRunAt"], resumed);
    db.cleanup().await;
}
