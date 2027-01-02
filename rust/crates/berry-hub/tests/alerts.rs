//! Hub-side alert checks: the 5xx counter and one evaluation over real
//! MySQL rows for each signal (offline runner, prompt never taken, unpaired
//! turn, event ingestion lag).

mod common;

use berry_hub::alerts::{
    AlertMemory, HttpMetrics, TURN_ADMISSION_COOLDOWN_MS, TURN_QUEUE_DEPTH_ALERT, evaluate,
};
use berry_hub::state::{ActiveTurn, now_ms};
use berry_store::NewMachine;
use common::*;
use reqwest::Client;
use serde_json::json;

#[test]
fn http_metrics_counts_and_prunes_a_sliding_minute() {
    let metrics = HttpMetrics::default();
    let t = 1_000_000;
    for i in 0..10 {
        metrics.record_at(200, t + i);
    }
    metrics.record_at(500, t + 5);
    assert_eq!(metrics.window(t + 9), (11, 1), "one 5xx in eleven");
    // The window is 60 seconds: at t+60 the entry at t ages out, the rest
    // stays; 69 seconds later nothing is left.
    assert_eq!(metrics.window(t + 60), (10, 1), "t aged out at t+60");
    assert_eq!(metrics.window(t + 69), (0, 0), "everything aged out");
    metrics.record_at(503, t + 70);
    assert_eq!(metrics.window(t + 70), (1, 1));
}

#[tokio::test]
async fn every_hub_side_signal_fires_once_and_the_live_turn_is_not_an_orphan() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    let created: serde_json::Value = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": "m-alert", "agent": "mock"}))
        .send()
        .await
        .expect("POST /sessions")
        .json()
        .await
        .expect("session json");
    let sid = created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();

    // A machine whose runner is offline.
    db.store
        .upsert_machine(NewMachine {
            id: "m-offline".into(),
            namespace: Some("default".into()),
            name: Some("offline box".into()),
            runner_version: None,
            capabilities: None,
            online: false,
        })
        .await
        .expect("store offline machine");

    let base = now_ms();

    // A prompt dispatched 3 minutes ago whose turn never started: the
    // command is still `dispatched`, the session still names it as its
    // dispatched command and its active turn has no turn.started event.
    let stuck_at = base - PROMPT_AGE_FOR_TEST_MS;
    sqlx::query(
        "INSERT INTO commands (command_id, session_id, kind, state, error, created_at, updated_at) \
         VALUES ('cmd-stuck', ?, 'prompt', 'dispatched', NULL, ?, ?)",
    )
    .bind(&sid)
    .bind(stuck_at)
    .bind(stuck_at)
    .execute(db.store.pool())
    .await
    .expect("insert stuck command");
    sqlx::query(
        "UPDATE sessions SET active_turn_id = 'turn_stuck', dispatched_command_id = 'cmd-stuck', \
         active_turn_started_at = NULL WHERE id = ?",
    )
    .bind(&sid)
    .execute(db.store.pool())
    .await
    .expect("mark session with stuck prompt");

    // A turn.started from two minutes ago with no matching turn.ended and no
    // live turn in the hub's memory.
    let orphan_at = base - 120_000;
    sqlx::query(
        "INSERT INTO session_events (session_id, epoch, seq, event_id, event_type, turn_id, \
         channel, origin, source_seq, timestamp, ingested_at, source_json, parent_event_id, \
         correlation_id, payload) \
         VALUES (?, 0, 901, 'evt-orphan-start', 'turn.started', 'turn_orphan', 'state', 'live', \
         901, ?, ?, NULL, NULL, NULL, '{}')",
    )
    .bind(&sid)
    .bind(orphan_at)
    .bind(orphan_at + 50)
    .execute(db.store.pool())
    .await
    .expect("insert orphan turn.started");

    // An event timestamped 8 seconds ago that only reached MySQL now.
    let lag_at = base - 8_000;
    sqlx::query(
        "INSERT INTO session_events (session_id, epoch, seq, event_id, event_type, turn_id, \
         channel, origin, source_seq, timestamp, ingested_at, source_json, parent_event_id, \
         correlation_id, payload) \
         VALUES (?, 0, 902, 'evt-late', 'message.delta', NULL, 'transcript', 'live', 902, ?, ?, \
         NULL, NULL, NULL, '{}')",
    )
    .bind(&sid)
    .bind(lag_at)
    .bind(base)
    .execute(db.store.pool())
    .await
    .expect("insert late event");

    // 20 HTTP requests in the current second, 3 of them 5xx (15%).
    let sec = base / 1000;
    for _ in 0..17 {
        hub.state.http_metrics.record_at(200, sec);
    }
    for _ in 0..3 {
        hub.state.http_metrics.record_at(500, sec);
    }

    let mut memory = AlertMemory::default();
    let alerts = evaluate(&hub.state, &mut memory, base).await;
    let keys: Vec<&str> = alerts.iter().map(|a| a.key.as_str()).collect();
    for wanted in ["prompt-unpicked", "turn-unpaired", "ingest-lag", "http-5xx"] {
        assert!(keys.contains(&wanted), "missing {wanted}: {keys:?}");
    }
    assert!(
        !keys.iter().any(|key| key.starts_with("runner-offline:")),
        "offline only just started: {keys:?}"
    );
    assert_eq!(keys.len(), 4, "each signal once: {keys:?}");

    // After two minutes the offline machine alerts (once), and the cooled
    // signals stay quiet on the following tick.
    let later = base + RUNNER_OFFLINE_AFTER_MS + 1_000;
    let second = evaluate(&hub.state, &mut memory, later).await;
    assert_eq!(
        second.iter().map(|a| a.key.as_str()).collect::<Vec<_>>(),
        vec!["runner-offline:m-offline"],
        "{second:?}"
    );
    let quiet = evaluate(&hub.state, &mut memory, later + 1_000).await;
    assert!(quiet.is_empty(), "cooldown holds: {quiet:?}");

    // The hub's live turn is not an orphan: mark `turn_orphan` active, use a
    // fresh memory, and it drops out of the unpaired list.
    hub.state.active_turns.write().await.insert(
        sid.clone(),
        ActiveTurn {
            turn_id: Some("turn_orphan".to_string()),
            started_at_ms: orphan_at,
            waiting_since_ms: orphan_at,
            machine_id: None,
            command_id: None,
            prompt_message_id: None,
            started: true,
            conn_id: None,
        },
    );
    let mut fresh = AlertMemory::default();
    let with_active = evaluate(&hub.state, &mut fresh, base + 2_000).await;
    assert!(
        !with_active.iter().any(|a| a.key == "turn-unpaired"),
        "an active turn is not an unpaired one: {with_active:?}"
    );

    db.cleanup().await;
}

#[tokio::test]
async fn accepted_prompt_alerts_replay_lag_is_excluded_and_cancel_clears_queued() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // Machine marked online before hub restart → startup reconciliation resets it.
    db.store
        .upsert_machine(NewMachine {
            id: "m-stale".into(),
            namespace: Some("default".into()),
            name: Some("stale box".into()),
            runner_version: None,
            capabilities: None,
            online: true,
        })
        .await
        .expect("upsert online machine");
    let reset = db
        .store
        .mark_all_machines_offline()
        .await
        .expect("mark all offline");
    assert_eq!(reset, 1);
    assert_eq!(
        db.store
            .get_machine("m-stale")
            .await
            .unwrap()
            .unwrap()
            .online_state,
        "offline"
    );

    let created: serde_json::Value = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": "m-stale", "agent": "mock"}))
        .send()
        .await
        .expect("POST /sessions")
        .json()
        .await
        .expect("session json");
    let sid = created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();

    // T0-3: sending a prompt to an offline machine queues it; session-level
    // cancel clears the queued prompt when no turn is active.
    let queued_resp = client
        .post(hub.url(&format!("/api/v1/sessions/{sid}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "queued while offline", "clientMessageId": "cm-q-1"}))
        .send()
        .await
        .expect("POST /prompt");
    assert_eq!(queued_resp.status(), 202);
    let q_before: serde_json::Value = client
        .get(hub.url(&format!("/api/v1/sessions/{sid}/queue")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q_before["items"].as_array().unwrap().len(), 1);

    let cancel_resp = client
        .post(hub.url(&format!("/api/v1/sessions/{sid}/cancel")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"reason": "user_stop"}))
        .send()
        .await
        .expect("POST /cancel");
    assert_eq!(cancel_resp.status(), 202);
    let q_after: serde_json::Value = client
        .get(hub.url(&format!("/api/v1/sessions/{sid}/queue")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        q_after["items"].as_array().unwrap().len(),
        0,
        "session cancel with no active turn clears queued prompts"
    );

    // T0-5: accepted prompt without turn.started fires prompt-unpicked, and
    // replayed events (origin='replay') with 188s lag do NOT fire ingest-lag.
    let base = now_ms();
    let stuck_at = base - PROMPT_AGE_FOR_TEST_MS;
    sqlx::query(
        "INSERT INTO commands (command_id, session_id, kind, state, error, created_at, updated_at) \
         VALUES ('cmd-accepted-stuck', ?, 'prompt', 'accepted', NULL, ?, ?)",
    )
    .bind(&sid)
    .bind(stuck_at)
    .bind(stuck_at)
    .execute(db.store.pool())
    .await
    .expect("insert accepted stuck command");
    sqlx::query(
        "UPDATE sessions SET active_turn_id = 'turn_acc_stuck', dispatched_command_id = NULL, \
         active_turn_started_at = NULL WHERE id = ?",
    )
    .bind(&sid)
    .execute(db.store.pool())
    .await
    .expect("mark accepted stuck session");

    sqlx::query(
        "INSERT INTO session_events (session_id, epoch, seq, event_id, event_type, turn_id, \
         channel, origin, source_seq, timestamp, ingested_at, source_json, parent_event_id, \
         correlation_id, payload) \
         VALUES (?, 0, 991, 'evt-replayed-old', 'message.delta', NULL, 'transcript', 'replay', \
         991, ?, ?, NULL, NULL, NULL, \
         '{\"type\":\"message.delta\",\"stream\":{\"streamId\":\"s1\",\"kind\":\"text\"},\"offset\":0,\"delta\":\"x\"}')",
    )
    .bind(&sid)
    .bind(base - 188_000)
    .bind(base)
    .execute(db.store.pool())
    .await
    .expect("insert replayed event");

    let mut memory = AlertMemory::default();
    let alerts = evaluate(&hub.state, &mut memory, base).await;
    let keys: Vec<&str> = alerts.iter().map(|a| a.key.as_str()).collect();
    assert!(
        keys.contains(&"prompt-unpicked"),
        "accepted prompt with no turn.started must alert: {keys:?}"
    );
    assert!(
        !keys.contains(&"ingest-lag"),
        "replay_lag must not trigger live ingest-lag alert: {keys:?}"
    );

    // Wave 2/4 verification: incremental session_checkpoints rebuild +
    // authoritative GET /api/v1/mcp/catalog contract endpoint.
    let cp = db
        .store
        .rebuild_session_checkpoint(&sid)
        .await
        .expect("rebuild checkpoint");
    assert_eq!(cp.session_id, sid);
    assert!(cp.through_seq >= 0);
    let loaded = db
        .store
        .get_session_checkpoint(&sid)
        .await
        .expect("load checkpoint")
        .expect("checkpoint persisted");
    assert_eq!(loaded, cp);

    let mcp_cat: serde_json::Value = client
        .get(hub.url("/api/v1/mcp/catalog"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET /api/v1/mcp/catalog")
        .json()
        .await
        .expect("mcp catalog json");
    let tool_names: Vec<&str> = mcp_cat["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(tool_names.contains(&"skill_list"), "{tool_names:?}");
    assert!(tool_names.contains(&"spawn_peer"), "{tool_names:?}");
    assert!(tool_names.contains(&"bot_task"), "{tool_names:?}");
    assert!(tool_names.contains(&"local/ping"), "{tool_names:?}");
    assert!(!tool_names.contains(&"session_waiting"), "{tool_names:?}");
    // Berry 2.2 `2.2-W2-01`: Hub catalog is derived 1:1 from `berry-tools`.
    let expected: Vec<&str> = berry_tools::catalog().iter().map(|s| s.name).collect();
    assert_eq!(tool_names, expected);

    db.cleanup().await;
}

const PROMPT_AGE_FOR_TEST_MS: i64 = 3 * 60 * 1000;
const RUNNER_OFFLINE_AFTER_MS: i64 = berry_hub::alerts::RUNNER_OFFLINE_MS;

async fn insert_turn_job(
    store: &berry_store::Store,
    job_id: &str,
    phase: &str,
    queued_at_ms: i64,
    lease_expires_at_ms: Option<i64>,
    first_leased_at_ms: Option<i64>,
) {
    sqlx::query(
        "INSERT INTO turn_jobs \
         (job_id, session_id, phase, queued_at_ms, lease_expires_at_ms, \
          first_leased_at_ms, created_at_ms, updated_at_ms) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(job_id)
    .bind(format!("sess-{job_id}"))
    .bind(phase)
    .bind(queued_at_ms)
    .bind(lease_expires_at_ms)
    .bind(first_leased_at_ms)
    .bind(queued_at_ms)
    .bind(queued_at_ms)
    .execute(store.pool())
    .await
    .expect("insert turn job");
}

/// W1-06: turn admission queue depth and lease timeout alert with bounded
/// cooldown, fire again after the cooldown instead of spamming every tick.
#[tokio::test]
async fn turn_admission_queue_and_lease_alerts_respect_cooldown() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let base = now_ms();
    for index in 0..TURN_QUEUE_DEPTH_ALERT {
        insert_turn_job(
            &db.store,
            &format!("job-queued-{index}"),
            "queued",
            base - 10_000 - index,
            None,
            None,
        )
        .await;
    }
    insert_turn_job(
        &db.store,
        "job-lease-expired",
        "leased",
        base - 30_000,
        Some(base - 5_000),
        Some(base - 20_000),
    )
    .await;

    let mut memory = AlertMemory::default();
    // First tick: lease timeout is immediate, queue depth needs a second tick.
    let first = evaluate(&hub.state, &mut memory, base).await;
    let first_keys: Vec<&str> = first.iter().map(|alert| alert.key.as_str()).collect();
    assert_eq!(first_keys, vec!["turn-admission-lease"], "{first:?}");

    // Second tick: the queue alert fires; the lease alert stays cooled.
    let second = evaluate(&hub.state, &mut memory, base + 60_000).await;
    let second_keys: Vec<&str> = second.iter().map(|alert| alert.key.as_str()).collect();
    assert_eq!(second_keys, vec!["turn-admission-queue"], "{second:?}");

    // Next tick: neither repeats while inside the cooldown.
    let quiet = evaluate(&hub.state, &mut memory, base + 61_000).await;
    assert!(quiet.is_empty(), "cooldown holds: {quiet:?}");

    // After the cooldown both signals are allowed to alert again (retryable
    // contract without spamming every minute).
    let later = base + TURN_ADMISSION_COOLDOWN_MS + 120_000;
    let repeated = evaluate(&hub.state, &mut memory, later).await;
    let repeated_keys: Vec<&str> = repeated.iter().map(|alert| alert.key.as_str()).collect();
    assert!(
        repeated_keys.contains(&"turn-admission-queue")
            && repeated_keys.contains(&"turn-admission-lease"),
        "both signals re-fire after cooldown: {repeated:?}"
    );
    assert_eq!(repeated.len(), 2, "{repeated:?}");

    hub.abort();
    db.cleanup().await;
}

/// W1-06: a full machine with queued prompts raises the slot occupancy alert
/// once the saturation streak holds for two ticks.
#[tokio::test]
async fn turn_admission_slot_saturation_alert_fires_after_streak() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let mut runner = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    send_json(
        &mut runner,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": "m-slot",
                "runnerVersion": "test-runner-0.1.0",
                "capabilities": {"test": true, "maxConcurrentTurns": 1}
            }
        }),
    )
    .await;
    let hello = recv_response(&mut runner, "h1", std::time::Duration::from_secs(2))
        .await
        .expect("runner.hello response");
    assert!(hello.get("error").is_none(), "hello failed: {hello}");

    let base = now_ms();
    insert_turn_job(&db.store, "job-waiting", "queued", base - 2_000, None, None).await;
    hub.state.active_turns.write().await.insert(
        "sess-running".to_string(),
        ActiveTurn {
            turn_id: Some("turn-running".to_string()),
            started_at_ms: base - 1_000,
            waiting_since_ms: base - 1_000,
            machine_id: Some("m-slot".to_string()),
            command_id: None,
            prompt_message_id: None,
            started: true,
            conn_id: None,
        },
    );

    let mut memory = AlertMemory::default();
    let first = evaluate(&hub.state, &mut memory, base).await;
    assert!(
        !first
            .iter()
            .any(|alert| alert.key.starts_with("turn-admission-")),
        "one tick is not enough to alert: {first:?}"
    );
    let second = evaluate(&hub.state, &mut memory, base + 60_000).await;
    let keys: Vec<&str> = second.iter().map(|alert| alert.key.as_str()).collect();
    assert!(
        keys.contains(&"turn-admission-slots"),
        "saturated machine must alert: {second:?}"
    );
    let quiet = evaluate(&hub.state, &mut memory, base + 61_000).await;
    assert!(quiet.is_empty(), "cooldown holds: {quiet:?}");

    hub.abort();
    db.cleanup().await;
}
