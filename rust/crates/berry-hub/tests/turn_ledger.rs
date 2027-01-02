//! 2.2-W1-03 hub dual-write ledger: prompt lifecycle mirrors into turn_jobs.

mod common;

use std::time::Duration;

use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, RunnerEventBatch, TurnJobOutcome, TurnJobState,
};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(2);

fn turn_started(event_id: &str, session_id: &str, turn_id: &str, at: i64) -> BerryEvent {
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
    ev.timestamp = at;
    ev
}

fn turn_ended(
    event_id: &str,
    session_id: &str,
    turn_id: &str,
    outcome: &str,
    at: i64,
) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::TurnEnded {
            outcome: outcome.to_string(),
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
    ev.timestamp = at;
    ev
}

fn event_frame(id: &str, events: Vec<BerryEvent>) -> Value {
    let params = serde_json::to_value(RunnerEventBatch { events }).expect("batch");
    json!({"id": id, "method": "runner.event", "params": params})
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
    let value: Value = resp.json().await.expect("POST JSON response");
    (status, value)
}

async fn create_session(client: &Client, hub: &Hub, body: Value) -> Value {
    let (status, body) = post_json(client, hub, "/api/v1/sessions", body, Some(CLIENT_TOKEN)).await;
    assert!(
        status == 200 || status == 201,
        "create session: {status} {body}"
    );
    body["session"].clone()
}

async fn runner_send_event(runner: &mut Ws, id: &str, events: Vec<BerryEvent>) {
    send_json(runner, &event_frame(id, events)).await;
    let resp = recv_response(runner, id, WAIT)
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");
}

async fn recv_prompt_command(runner: &mut Ws) -> Value {
    let frame = recv_until_method(runner, "hub.command.prompt", WAIT)
        .await
        .expect("runner receives hub.command.prompt");
    frame["params"].clone()
}

async fn prompt(client: &Client, hub: &Hub, session_id: &str, text: &str, id: &str) -> Value {
    let (status, body) = post_json(
        client,
        hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({"prompt": text, "commandId": format!("cmd-{id}"), "clientMessageId": id}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "prompt {id}: {body}");
    body
}

async fn job_for_prompt(hub: &Hub, session_id: &str, id: &str) -> berry_protocol::TurnJob {
    hub.state
        .store
        .find_turn_job_by_prompt(session_id, id)
        .await
        .expect("ledger lookup")
        .unwrap_or_else(|| panic!("no turn_jobs row for prompt {id}"))
}

async fn wait_job_state(
    hub: &Hub,
    session_id: &str,
    id: &str,
    check: impl Fn(&berry_protocol::TurnJob) -> bool,
) -> berry_protocol::TurnJob {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let job = job_for_prompt(hub, session_id, id).await;
        if check(&job) {
            return job;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "ledger job for {id} did not reach expected state; last={job:?}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn direct_and_queued_prompts_mirror_into_turn_jobs() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m-ledger"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m-ledger").await;
    let live_conn = hub
        .state
        .runners
        .read()
        .await
        .get("m-ledger")
        .expect("runner handle")
        .conn_id;

    // First prompt takes the direct dispatch path: queued -> offered (Leased)
    // in the same request, carrying the hub-assigned turn id.
    let body = prompt(&client, &hub, &session_id, "first", "cm-first").await;
    assert_eq!(body["state"], "dispatched", "{body}");
    let cmd = recv_prompt_command(&mut runner).await;
    let turn1 = cmd["turnId"].as_str().expect("turnId").to_string();
    let command1 = cmd["commandId"].as_str().expect("commandId").to_string();
    let job1 = job_for_prompt(&hub, &session_id, "cm-first").await;
    assert_eq!(job1.turn_id.as_deref(), Some(turn1.as_str()));
    assert_eq!(job1.attempt, 1);
    assert_eq!(job1.revision, 1);
    assert_eq!(job1.prompt_message_id.as_deref(), Some("cm-first"));
    assert_eq!(job1.command_id.as_deref(), Some(command1.as_str()));
    assert!(
        matches!(job1.state, TurnJobState::Leased { .. }),
        "{:?}",
        job1.state
    );
    assert_eq!(job1.state.lease_conn_id(), Some(live_conn));
    let offered_expiry = job1.state.lease_expires_at_ms().expect("lease expiry");
    assert!(job1.first_leased_at_ms.unwrap_or(0) >= job1.queued_at_ms);

    // The runner's accepted receipt moves Leased -> Accepted under the same lease.
    send_json(
        &mut runner,
        &json!({
            "method": "runner.command.receipt",
            "params": {"commandId": command1, "state": "accepted"}
        }),
    )
    .await;
    let accepted = wait_job_state(&hub, &session_id, "cm-first", |job| {
        matches!(job.state, TurnJobState::Accepted { .. })
    })
    .await;
    assert_eq!(accepted.revision, 2);
    assert_eq!(accepted.attempt, 1);
    assert_eq!(accepted.command_id.as_deref(), Some(command1.as_str()));
    assert_eq!(accepted.state.lease_conn_id(), Some(live_conn));
    assert!(accepted.state.lease_expires_at_ms().unwrap_or(0) >= offered_expiry);

    runner_send_event(
        &mut runner,
        "start-1",
        vec![turn_started(
            "evt-start-1",
            &session_id,
            &turn1,
            1_700_000_000_100,
        )],
    )
    .await;
    let job1 = wait_job_state(&hub, &session_id, "cm-first", |job| {
        matches!(job.state, TurnJobState::Running { .. })
    })
    .await;
    assert_eq!(job1.started_at_ms(), Some(1_700_000_000_100));
    assert_eq!(job1.revision, 3);
    assert_eq!(job1.state.lease_conn_id(), Some(live_conn));
    assert!(
        job1.state.lease_expires_at_ms().unwrap_or(0) >= berry_hub::state::now_ms() + 60_000,
        "turn start renews the lease on the hub clock"
    );

    // Second prompt queues behind the active turn and is a durable Queued job.
    let body = prompt(&client, &hub, &session_id, "second", "cm-second").await;
    assert_eq!(body["state"], "queued", "{body}");
    let job2 = job_for_prompt(&hub, &session_id, "cm-second").await;
    assert!(
        matches!(job2.state, TurnJobState::Queued { .. }),
        "{:?}",
        job2.state
    );
    assert_eq!(job2.attempt, 0);
    assert_eq!(job2.revision, 0);
    assert_eq!(job2.turn_id, None);

    // First turn ends: its ledger job closes with the real start clock, then
    // the scheduler offers the queued second job under a new turn id.
    runner_send_event(
        &mut runner,
        "end-1",
        vec![turn_ended(
            "evt-end-1",
            &session_id,
            &turn1,
            "completed",
            1_700_000_000_200,
        )],
    )
    .await;
    let job1 = wait_job_state(&hub, &session_id, "cm-first", |job| {
        matches!(job.state, TurnJobState::Ended { .. })
    })
    .await;
    assert_eq!(
        job1.state,
        TurnJobState::Ended {
            outcome: TurnJobOutcome::Completed,
            ended_at_ms: 1_700_000_000_200,
            started_at_ms: Some(1_700_000_000_100),
            error_code: None
        }
    );
    let cmd2 = recv_prompt_command(&mut runner).await;
    assert_eq!(cmd2["clientMessageId"], "cm-second");
    let turn2 = cmd2["turnId"].as_str().expect("turnId").to_string();
    let job2 = job_for_prompt(&hub, &session_id, "cm-second").await;
    assert_eq!(job2.turn_id.as_deref(), Some(turn2.as_str()));
    assert_eq!(job2.attempt, 1);
    assert!(
        matches!(job2.state, TurnJobState::Leased { .. }),
        "{:?}",
        job2.state
    );

    runner_send_event(
        &mut runner,
        "start-2",
        vec![turn_started(
            "evt-start-2",
            &session_id,
            &turn2,
            1_700_000_000_300,
        )],
    )
    .await;
    runner_send_event(
        &mut runner,
        "end-2",
        vec![turn_ended(
            "evt-end-2",
            &session_id,
            &turn2,
            "completed",
            1_700_000_000_400,
        )],
    )
    .await;
    let job2 = wait_job_state(&hub, &session_id, "cm-second", |job| {
        job.state.is_terminal()
    })
    .await;
    assert_eq!(job2.state.starts_at_ms(), Some(1_700_000_000_300));

    let all = hub
        .state
        .store
        .list_turn_jobs_for_session(&session_id)
        .await
        .unwrap();
    assert_eq!(all.len(), 2);
    db.cleanup().await;
}

#[tokio::test]
async fn cancelling_queued_and_running_prompts_transitions_the_ledger() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m-cancel"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m-cancel").await;

    let body = prompt(&client, &hub, &session_id, "active", "cm-active").await;
    assert_eq!(body["state"], "dispatched", "{body}");
    let cmd = recv_prompt_command(&mut runner).await;
    let turn_id = cmd["turnId"].as_str().expect("turnId").to_string();
    runner_send_event(
        &mut runner,
        "start-a",
        vec![turn_started(
            "evt-start-a",
            &session_id,
            &turn_id,
            1_700_000_001_000,
        )],
    )
    .await;

    // Queue a prompt and cancel it while waiting: Ended(Cancelled) without a start clock.
    let body = prompt(&client, &hub, &session_id, "waiting", "cm-waiting").await;
    assert_eq!(body["state"], "queued", "{body}");
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/queue/cm-waiting/cancel"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let queued = job_for_prompt(&hub, &session_id, "cm-waiting").await;
    match queued.state {
        TurnJobState::Ended {
            outcome,
            ended_at_ms,
            started_at_ms,
            ..
        } => {
            assert_eq!(outcome, TurnJobOutcome::Cancelled);
            assert_eq!(started_at_ms, None);
            assert!(ended_at_ms > 0);
        }
        other => panic!("queued cancel should end the job, got {other:?}"),
    }

    // Cancel the running turn: the ledger enters Cancelling, then the runner's
    // turn.ended closes it as Cancelled while preserving the original start.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/cancel"),
        json!({"commandId": "cmd-cancel-active", "reason": "user"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    let _cancel = recv_until_method(&mut runner, "hub.command.cancel", WAIT)
        .await
        .expect("cancel reaches runner");
    let running = job_for_prompt(&hub, &session_id, "cm-active").await;
    assert!(
        matches!(running.state, TurnJobState::Cancelling { .. }),
        "{:?}",
        running.state
    );

    runner_send_event(
        &mut runner,
        "end-a",
        vec![turn_ended(
            "evt-end-a",
            &session_id,
            &turn_id,
            "cancelled",
            1_700_000_001_500,
        )],
    )
    .await;
    let active = wait_job_state(&hub, &session_id, "cm-active", |job| {
        job.state.is_terminal()
    })
    .await;
    assert_eq!(
        active.state,
        TurnJobState::Ended {
            outcome: TurnJobOutcome::Cancelled,
            ended_at_ms: 1_700_000_001_500,
            started_at_ms: Some(1_700_000_001_000),
            error_code: None
        }
    );
    db.cleanup().await;
}

#[tokio::test]
async fn duplicate_receipt_ends_the_ledger_job_without_a_turn() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m-dup"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m-dup").await;

    let body = prompt(&client, &hub, &session_id, "dup", "cm-dup").await;
    assert_eq!(body["state"], "dispatched", "{body}");
    let cmd = recv_prompt_command(&mut runner).await;
    let command_id = cmd["commandId"].as_str().expect("commandId").to_string();
    // Runner says it already completed this prompt earlier: no turn events.
    send_json(
        &mut runner,
        &json!({
            "method": "runner.command.receipt",
            "params": {"commandId": command_id, "state": "duplicate"}
        }),
    )
    .await;
    let job = wait_job_state(&hub, &session_id, "cm-dup", |job| job.state.is_terminal()).await;
    match job.state {
        TurnJobState::Ended {
            outcome,
            started_at_ms,
            error_code,
            ..
        } => {
            assert_eq!(outcome, TurnJobOutcome::Cancelled);
            assert_eq!(started_at_ms, None);
            assert_eq!(error_code.as_deref(), Some("duplicate_prompt"));
        }
        other => panic!("duplicate receipt should end the job, got {other:?}"),
    }
    db.cleanup().await;
}

#[tokio::test]
async fn lease_renewal_sweep_renews_live_lease_and_expires_stale_connection() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping lease_renewal_sweep_renews_live_lease_and_expires_stale_connection: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m-sweep"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m-sweep").await;
    let live_conn = hub
        .state
        .runners
        .read()
        .await
        .get("m-sweep")
        .expect("runner handle")
        .conn_id;

    let body = prompt(&client, &hub, &session_id, "sweep", "cm-sweep").await;
    assert_eq!(body["state"], "dispatched", "{body}");
    let _cmd = recv_prompt_command(&mut runner).await;
    let job = job_for_prompt(&hub, &session_id, "cm-sweep").await;
    assert_eq!(job.state.lease_conn_id(), Some(live_conn));
    let revision = job.revision;

    // Force the lease deadline into the past, then run the maintenance pass:
    // the online connection's lease is renewed without bumping revision.
    sqlx::query("UPDATE turn_jobs SET lease_expires_at_ms = 1 WHERE job_id = ?")
        .bind(&job.job_id)
        .execute(hub.state.store.pool())
        .await
        .expect("shorten lease");
    berry_hub::turn_ledger::renew_online_machine_leases(&hub.state).await;
    let renewed = job_for_prompt(&hub, &session_id, "cm-sweep").await;
    assert_eq!(renewed.revision, revision);
    assert_eq!(renewed.state.lease_conn_id(), Some(live_conn));
    assert!(
        renewed.state.lease_expires_at_ms().unwrap_or(0) > berry_hub::state::now_ms(),
        "renewed lease is in the future: {:?}",
        renewed.state
    );

    // An expired lease held by a connection that is no longer the machine's
    // cannot block the session single-flight: the sweep closes it.
    sqlx::query("UPDATE turn_jobs SET conn_id = ?, lease_expires_at_ms = 1 WHERE job_id = ?")
        .bind((live_conn as i64) + 1000)
        .bind(&job.job_id)
        .execute(hub.state.store.pool())
        .await
        .expect("simulate stale connection lease");
    berry_hub::turn_ledger::renew_online_machine_leases(&hub.state).await;
    let ended = wait_job_state(&hub, &session_id, "cm-sweep", |job| job.state.is_terminal()).await;
    match ended.state {
        TurnJobState::Ended {
            outcome,
            started_at_ms,
            error_code,
            ..
        } => {
            assert_eq!(outcome, TurnJobOutcome::Interrupted);
            assert_eq!(started_at_ms, None);
            assert_eq!(error_code.as_deref(), Some("lease_expired"));
        }
        other => panic!("stale lease should be closed, got {other:?}"),
    }
    db.cleanup().await;
}
