//! H-16 concurrency / cancellation / timeout / stall / orphan tests, plus
//! hub-level model extension (`session_config`) and `runner.session.state`.

#[path = "support/mod.rs"]
mod support;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use berry_protocol::{AnyFrame, BerryEvent, BerryEventPayload, RunnerEventBatch};
use berry_runner::RunnerConfig;
use berry_runner::process::{ChildRecord, process_start_marker};
use berry_runner::state::{atomic_write_json, now_ms};
use berry_runner::turn::TurnRunner;
use serde_json::json;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

fn events_from_frame(frame: &AnyFrame) -> Vec<BerryEvent> {
    if frame.method.as_deref() != Some("runner.event") {
        return Vec::new();
    }
    let Some(params) = frame.params.clone() else {
        return Vec::new();
    };
    serde_json::from_value::<RunnerEventBatch>(params)
        .map(|b| b.events)
        .unwrap_or_default()
}

fn base_config(addr: std::net::SocketAddr, agent_spec: String) -> RunnerConfig {
    RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-h16".into(),
        agent_spec,
        heartbeat_ms: 25,
        ..support::isolated()
    }
}

struct CollectOutcome {
    events: Vec<BerryEvent>,
    receipts: Vec<(String, String, Option<serde_json::Value>)>,
    #[allow(dead_code)]
    session_states: Vec<serde_json::Value>,
    max_in_flight: usize,
}

async fn send_prompts_and_collect(
    ws: &mut support::Ws,
    prompts: &[(&str, &str)],
    expected_receipts: usize,
    timeout: Duration,
) -> CollectOutcome {
    for (command_id, session_id) in prompts {
        support::send_value(ws, &support::prompt_frame(command_id, session_id, "hi")).await;
    }
    let mut events = Vec::new();
    let mut receipts = Vec::new();
    let mut session_states = Vec::new();
    let mut in_flight = 0usize;
    let mut max_in_flight = 0usize;
    let deadline = tokio::time::Instant::now() + timeout;
    while receipts.len() < expected_receipts {
        let frame = tokio::time::timeout_at(deadline, support::next_frame(ws))
            .await
            .expect("receipts within timeout")
            .expect("frame");
        match frame.method.as_deref() {
            Some("runner.event") => {
                for ev in events_from_frame(&frame) {
                    match &ev.payload {
                        BerryEventPayload::TurnStarted { .. } => {
                            in_flight += 1;
                            max_in_flight = max_in_flight.max(in_flight);
                        }
                        BerryEventPayload::TurnEnded { .. } => {
                            in_flight = in_flight.saturating_sub(1);
                        }
                        _ => {}
                    }
                    events.push(ev);
                }
            }
            Some("runner.session.state") => {
                session_states.push(frame.params.clone().unwrap_or_default());
                support::answer_session_state(ws, &frame).await;
            }
            Some("runner.command.receipt") => {
                if let Some(r) = support::receipt_state(&frame)
                    && r.1 != "accepted"
                {
                    receipts.push(r);
                }
            }
            _ => {}
        }
    }
    CollectOutcome {
        events,
        receipts,
        session_states,
        max_in_flight,
    }
}

// ---------------------------------------------------------------------------
// Timeout watchdog -> error.occurred + turn.ended(failed) + failed receipt
// ---------------------------------------------------------------------------

#[tokio::test]
async fn turn_timeout_cancels_adapter_and_emits_error_then_failed_receipt() {
    let dir = support::temp_dir("timeout");
    let state_dir = dir.join("state");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let mut config = base_config(
        addr,
        format!("acp:{} --delay-ms 5000", support::mock_agent_path()),
    );
    config.state_dir = Some(state_dir.clone());
    config.turn_timeout_ms = 200;
    let shutdown = CancellationToken::new();
    let runner = tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));

    let mut ws = support::accept_ws(&listener).await;
    support::handshake(&mut ws).await;
    let started = Instant::now();
    let outcome = send_prompts_and_collect(
        &mut ws,
        &[("cmd-1", "sess-timeout")],
        1,
        Duration::from_secs(15),
    )
    .await;
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(6),
        "timeout watchdog must cancel quickly, took {elapsed:?}"
    );
    assert_eq!(outcome.receipts.len(), 1);
    let (command_id, state, error) = &outcome.receipts[0];
    assert_eq!(command_id, "cmd-1");
    assert_eq!(state, "failed", "timed-out turn receipt state");
    let error = error.as_ref().expect("failed receipt carries an error");
    assert_eq!(error["code"], "turn_timeout", "{error}");
    assert!(
        error["message"]
            .as_str()
            .unwrap_or("")
            .contains("timed out"),
        "{error}"
    );

    let types: Vec<&'static str> = outcome
        .events
        .iter()
        .map(|e| e.payload.type_name())
        .collect();
    assert_eq!(
        *types.last().unwrap(),
        "turn.ended",
        "turn.ended is last: {types:?}"
    );
    let error_idx = types
        .iter()
        .position(|t| *t == "error.occurred")
        .unwrap_or_else(|| panic!("error.occurred emitted: {types:?}"));
    assert_eq!(
        error_idx,
        types.len() - 2,
        "error.occurred immediately before turn.ended: {types:?}"
    );
    match &outcome.events[error_idx].payload {
        BerryEventPayload::ErrorOccurred { error } => {
            assert_eq!(error.kind, "timeout");
            assert_eq!(error.code.as_deref(), Some("turn_timeout"));
            assert!(error.message.contains("timed out"), "{}", error.message);
        }
        other => panic!("expected error.occurred, got {other:?}"),
    }
    match outcome.events.last().unwrap().payload.clone() {
        BerryEventPayload::TurnEnded {
            outcome,
            stop_reason,
            error,
            ..
        } => {
            assert_eq!(outcome, "failed");
            assert_eq!(stop_reason.as_deref(), Some("timeout"));
            assert!(error.unwrap_or_default().contains("timed out"));
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }
    // The spawned agent child record is removed when the child is reaped.
    let tracker = berry_runner::process::ProcessTracker::new(&state_dir);
    assert!(
        tracker.records().is_empty(),
        "child record must be cleaned after timeout: {:?}",
        tracker.records()
    );

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), runner)
        .await
        .expect("runner stops");
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// Turn stall watchdog (TurnRunner-level): bounded notices kept in the conversation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn turn_stall_emits_bounded_notices_without_cancelling() {
    let adapter = berry_runner::adapters_from_spec_with_permissions(
        &format!("acp:{} --delay-ms 90", support::mock_agent_path()),
        berry_runner::PermissionMode::Defer,
    )
    .unwrap();
    let runner = TurnRunner::new("sess-stall", Arc::from(adapter)).with_stall_pacing(
        Duration::from_millis(40),
        Duration::from_millis(40),
        2,
    );
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let outcome = runner
        .run_prompt(
            "turn_1".into(),
            "hi".into(),
            None,
            CancellationToken::new(),
            move |ev| sink.lock().unwrap().push(ev),
        )
        .await;
    assert_eq!(outcome.outcome, "completed");
    let events = events.lock().unwrap().clone();
    let stalls: Vec<&BerryEvent> = events
        .iter()
        .filter(|e| {
            matches!(
                &e.payload,
                BerryEventPayload::Notice { code: Some(code), .. } if code == "turn.stalled"
            )
        })
        .collect();
    assert_eq!(stalls.len(), 2, "stall notices capped at max_notices");
    let mut said = Vec::new();
    for notice in stalls {
        match &notice.payload {
            BerryEventPayload::Notice {
                severity,
                message,
                in_transcript,
                ..
            } => {
                assert_eq!(severity.as_deref(), Some("warning"));
                assert_eq!(in_transcript, &Some(true), "a line of the conversation");
                said.push(message.clone().unwrap_or_default());
            }
            _ => unreachable!(),
        }
    }
    assert!(
        said[0].starts_with("acp has sent nothing for 1 minute and the turn is still open."),
        "{said:?}"
    );
    assert!(!said[0].contains("last time"), "{said:?}");
    assert!(
        said[1].contains("This is the last time it is said"),
        "{said:?}"
    );
    assert_eq!(events.last().unwrap().payload.type_name(), "turn.ended");
}

/// A turn waiting on the person is not the agent gone quiet: nothing is said
/// while a permission of the session is pending, and the silence is counted
/// from the moment the person answers.
#[tokio::test]
async fn a_turn_waiting_on_the_person_is_not_called_silent() {
    let broker = Arc::new(berry_runner::PermissionBroker::new());
    let adapter = berry_runner::adapters_from_spec_with_permissions(
        &format!(
            "acp:{} --permission --permission-wait-ms 8000",
            support::mock_agent_path()
        ),
        berry_runner::PermissionMode::Defer,
    )
    .unwrap();
    let runner = TurnRunner::new("sess-wait", Arc::from(adapter))
        .with_permissions(broker.clone())
        // Well past the mock's start-up: only the person's reading is timed here.
        .with_stall_pacing(
            Duration::from_millis(1_500),
            Duration::from_millis(1_500),
            6,
        );
    let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
    let sink = events.clone();
    let handle = tokio::spawn(async move {
        runner
            .run_prompt(
                "turn_1".to_string(),
                "hi".to_string(),
                None,
                CancellationToken::new(),
                move |ev| sink.lock().unwrap().push(ev),
            )
            .await
    });
    // The permission comes up; the person takes their time.
    let requested = wait_for_type(&events, "permission.requested", Duration::from_secs(5)).await;
    let request_id = match &events.lock().unwrap()[requested].payload {
        BerryEventPayload::PermissionRequested { request } => request.request_id.clone(),
        other => panic!("expected permission.requested, got {other:?}"),
    };
    tokio::time::sleep(Duration::from_millis(2_200)).await;
    assert!(
        stall_notices(&events).is_empty(),
        "nothing is said while somebody reads"
    );
    assert!(
        broker
            .resolve("sess-wait", &request_id, Some("allow".into()), None)
            .await
    );
    let outcome = tokio::time::timeout(Duration::from_secs(10), handle)
        .await
        .expect("the turn ends")
        .expect("the task joins");
    assert_eq!(outcome.outcome, "completed");
    assert!(
        stall_notices(&events).is_empty(),
        "{:?}",
        stall_notices(&events)
    );
}

/// A turn that ends on a tool call says so — what the last output was, that
/// the turn is over, what to do — as a line kept in the conversation, before
/// the turn's end.
#[tokio::test]
async fn a_turn_that_ends_without_a_text_reply_says_what_it_ended_on() {
    // No text reply: the turn ends on its thinking + tool call, so the
    // "ended without a reply" notice must be said.
    let adapter = berry_runner::adapters_from_spec_with_permissions(
        &format!("acp:{} --no-text", support::mock_agent_path()),
        berry_runner::PermissionMode::Defer,
    )
    .unwrap();
    let runner = TurnRunner::new("sess-end", Arc::from(adapter));
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let outcome = runner
        .run_prompt(
            "turn_1".into(),
            "hi".into(),
            None,
            CancellationToken::new(),
            move |ev| sink.lock().unwrap().push(ev),
        )
        .await;
    assert_eq!(outcome.outcome, "completed");
    let events = events.lock().unwrap().clone();
    let (at, line) = events
        .iter()
        .enumerate()
        .find_map(|(at, e)| match &e.payload {
            BerryEventPayload::Notice {
                code: Some(code),
                message,
                severity,
                in_transcript,
                ..
            } if code == "turn.ended_without_reply" => Some((
                at,
                (
                    message.clone().unwrap_or_default(),
                    severity.clone(),
                    *in_transcript,
                ),
            )),
            _ => None,
        })
        .expect("the end is said");
    let (message, severity, in_transcript) = line;
    assert_eq!(
        message,
        "acp ended this turn without a text reply. Its last output was the tool call read_file. \
         Send a message to continue."
    );
    assert_eq!(severity.as_deref(), Some("info"));
    assert_eq!(in_transcript, Some(true));
    assert_eq!(
        events.get(at + 1).map(|e| e.payload.type_name()),
        Some("turn.ended"),
        "said before the turn's end"
    );
}

async fn wait_for_type(
    events: &Arc<Mutex<Vec<BerryEvent>>>,
    type_name: &str,
    limit: Duration,
) -> usize {
    let deadline = tokio::time::Instant::now() + limit;
    loop {
        if let Some(at) = events
            .lock()
            .unwrap()
            .iter()
            .position(|e| e.payload.type_name() == type_name)
        {
            return at;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no {type_name} within {limit:?}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn stall_notices(events: &Arc<Mutex<Vec<BerryEvent>>>) -> Vec<String> {
    events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| match &e.payload {
            BerryEventPayload::Notice {
                code: Some(code),
                message,
                ..
            } if code == "turn.stalled" => message.clone(),
            _ => None,
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Global concurrency limit + per-session serialization
// ---------------------------------------------------------------------------

#[tokio::test]
async fn max_concurrent_turns_one_serializes_turns_across_sessions() {
    let dir = support::temp_dir("serial");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let mut config = base_config(
        addr,
        format!("acp:{} --delay-ms 100", support::mock_agent_path()),
    );
    config.max_concurrent_turns = 1;
    let shutdown = CancellationToken::new();
    let runner = tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));

    let mut ws = support::accept_ws(&listener).await;
    support::handshake(&mut ws).await;
    let outcome = send_prompts_and_collect(
        &mut ws,
        &[
            ("cmd-1", "sess-a"),
            ("cmd-2", "sess-b"),
            ("cmd-3", "sess-c"),
        ],
        3,
        Duration::from_secs(20),
    )
    .await;
    assert_eq!(outcome.receipts.len(), 3);
    assert!(
        outcome
            .receipts
            .iter()
            .all(|(_, state, _)| state == "applied")
    );
    assert_eq!(
        outcome.max_in_flight, 1,
        "BERRY_RUNNER_MAX_CONCURRENT_TURNS=1 keeps at most one turn in flight"
    );
    // Strict alternation: every turn.ended precedes the next turn.started.
    let mut in_flight = 0i32;
    for ev in &outcome.events {
        match &ev.payload {
            BerryEventPayload::TurnStarted { .. } => {
                in_flight += 1;
                assert!(in_flight <= 1, "overlap with limit 1");
            }
            BerryEventPayload::TurnEnded { .. } => {
                in_flight -= 1;
                assert!(in_flight >= 0);
            }
            _ => {}
        }
    }
    assert_eq!(in_flight, 0);
    let sessions: Vec<&str> = outcome
        .events
        .iter()
        .filter(|e| matches!(e.payload, BerryEventPayload::TurnStarted { .. }))
        .map(|e| e.session_id.as_str())
        .collect();
    assert_eq!(
        sessions,
        vec!["sess-a", "sess-b", "sess-c"],
        "FIFO queue order"
    );

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), runner)
        .await
        .expect("runner stops");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn parallel_sessions_run_concurrently() {
    let dir = support::temp_dir("parallel");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let mut config = base_config(
        addr,
        format!("acp:{} --delay-ms 120", support::mock_agent_path()),
    );
    config.max_concurrent_turns = 3;
    let shutdown = CancellationToken::new();
    let runner = tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));

    let mut ws = support::accept_ws(&listener).await;
    support::handshake(&mut ws).await;
    let outcome = send_prompts_and_collect(
        &mut ws,
        &[
            ("cmd-1", "sess-a"),
            ("cmd-2", "sess-b"),
            ("cmd-3", "sess-c"),
        ],
        3,
        Duration::from_secs(20),
    )
    .await;
    assert!(
        outcome
            .receipts
            .iter()
            .all(|(_, state, _)| state == "applied")
    );
    assert!(
        outcome.max_in_flight >= 2,
        "sessions must run in parallel (observed max in flight {})",
        outcome.max_in_flight
    );
    assert_eq!(outcome.max_in_flight, 3);

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), runner)
        .await
        .expect("runner stops");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn new_prompt_for_same_session_cancels_previous_turn() {
    let dir = support::temp_dir("supersede");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let config = base_config(
        addr,
        format!("acp:{} --delay-ms 250", support::mock_agent_path()),
    );
    let shutdown = CancellationToken::new();
    let runner = tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));

    let mut ws = support::accept_ws(&listener).await;
    support::handshake(&mut ws).await;
    support::send_value(&mut ws, &support::prompt_frame("cmd-1", "sess-1", "first")).await;
    // Wait for the first turn to start, then send a superseding prompt.
    let mut events: Vec<BerryEvent> = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, support::next_frame(&mut ws))
            .await
            .expect("first turn.started")
            .expect("frame");
        support::answer_session_state(&mut ws, &frame).await;
        events.extend(events_from_frame(&frame));
        if events
            .iter()
            .any(|e| matches!(e.payload, BerryEventPayload::TurnStarted { .. }))
        {
            break;
        }
    }
    support::send_value(&mut ws, &support::prompt_frame("cmd-2", "sess-1", "second")).await;

    let mut receipts: HashMap<String, String> = HashMap::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while receipts.len() < 2 {
        let frame = tokio::time::timeout_at(deadline, support::next_frame(&mut ws))
            .await
            .expect("both receipts")
            .expect("frame");
        support::answer_session_state(&mut ws, &frame).await;
        if frame.method.as_deref() == Some("runner.event") {
            events.extend(events_from_frame(&frame));
        }
        if let Some((command_id, state, _)) = support::receipt_state(&frame)
            && state != "accepted"
        {
            receipts.insert(command_id, state);
        }
    }
    assert_eq!(receipts.get("cmd-1").map(String::as_str), Some("applied"));
    assert_eq!(receipts.get("cmd-2").map(String::as_str), Some("applied"));
    let timeline: Vec<(&str, &str)> = events
        .iter()
        .filter_map(|e| match &e.payload {
            BerryEventPayload::TurnStarted { .. } => {
                Some((e.turn_id.as_deref().unwrap_or(""), "started"))
            }
            BerryEventPayload::TurnEnded { outcome, .. } => {
                Some((e.turn_id.as_deref().unwrap_or(""), outcome.as_str()))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        timeline,
        vec![
            ("turn_1", "started"),
            ("turn_1", "cancelled"),
            ("turn_2", "started"),
            ("turn_2", "completed"),
        ],
        "superseded turn cancelled, next turn runs strictly after"
    );

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), runner)
        .await
        .expect("runner stops");
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// Hub-level: session_config model extension + runner.session.state + state
// persistence
// ---------------------------------------------------------------------------

#[tokio::test]
async fn session_config_model_extension_and_native_session_state_notification() {
    let dir = support::temp_dir("sess-cfg");
    let state_dir = dir.join("state");
    let marker = dir.join("rpc.jsonl");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let mut config = base_config(
        addr,
        format!(
            "acp:{} --load-session --rpc-marker {}",
            support::mock_agent_path(),
            marker.display()
        ),
    );
    config.state_dir = Some(state_dir.clone());
    let shutdown = CancellationToken::new();
    let runner = tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));

    let mut ws = support::accept_ws(&listener).await;
    support::handshake(&mut ws).await;

    // Forward-compatible model extension on hub.command.session_config.
    support::send_value(
        &mut ws,
        &json!({
            "method": "hub.command.session_config",
            "params": {
                "commandId": "cmd-cfg",
                "sessionId": "sess-1",
                "model": "hub-model",
                "reasoningEffort": "high"
            }
        }),
    )
    .await;
    // Invalid model extension is rejected with a receipt.
    support::send_value(
        &mut ws,
        &json!({
            "method": "hub.command.session_config",
            "params": {"commandId": "cmd-bad", "sessionId": "sess-1", "model": 5}
        }),
    )
    .await;

    let mut receipts: HashMap<String, (String, Option<serde_json::Value>)> = HashMap::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while receipts.len() < 2 {
        let frame = tokio::time::timeout_at(deadline, support::next_frame(&mut ws))
            .await
            .expect("config receipts")
            .expect("frame");
        if let Some((command_id, state, error)) = support::receipt_state(&frame) {
            receipts.insert(command_id, (state, error));
        }
    }
    assert_eq!(receipts["cmd-cfg"].0, "applied");
    assert_eq!(receipts["cmd-bad"].0, "rejected");
    let bad_err = receipts["cmd-bad"].1.clone().unwrap();
    assert_eq!(bad_err["code"], "invalid_params", "{bad_err}");

    support::send_value(&mut ws, &support::prompt_frame("cmd-1", "sess-1", "hi")).await;
    let mut native_state_notifs: Vec<serde_json::Value> = Vec::new();
    let mut got_receipt = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while !got_receipt {
        let frame = tokio::time::timeout_at(deadline, support::next_frame(&mut ws))
            .await
            .expect("turn completes")
            .expect("frame");
        support::answer_session_state(&mut ws, &frame).await;
        if frame.method.as_deref() == Some("runner.session.state") {
            native_state_notifs.push(frame.params.clone().unwrap_or_default());
        }
        if let Some((command_id, state, _)) = support::receipt_state(&frame)
            && command_id == "cmd-1"
            && state != "accepted"
        {
            assert_eq!(state, "applied");
            got_receipt = true;
        }
    }
    assert!(
        native_state_notifs
            .iter()
            .any(|p| { p["sessionId"] == "sess-1" && p["nativeSessionId"] == "mock-session-1" }),
        "runner.session.state carries nativeSessionId: {native_state_notifs:?}"
    );
    // Adapter received the model override from session_config.
    let calls: Vec<serde_json::Value> = std::fs::read_to_string(&marker)
        .unwrap_or_default()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let set_model = calls
        .iter()
        .find(|c| c["method"] == "session/set_model")
        .expect("set_model recorded");
    assert_eq!(set_model["params"]["modelId"], "hub-model");
    // Persisted session state holds model, effort, native id.
    let store = berry_runner::state::StateStore::open(&state_dir);
    let saved = store.load("sess-1").expect("session state saved");
    assert_eq!(saved.model.as_deref(), Some("hub-model"));
    assert_eq!(saved.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(saved.native_session_id.as_deref(), Some("mock-session-1"));
    assert_eq!(saved.agent.as_deref(), Some("acp"));

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), runner)
        .await
        .expect("runner stops");
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// Startup orphan reap through run_forever
// ---------------------------------------------------------------------------

#[cfg(unix)]
#[tokio::test]
async fn runner_startup_reaps_live_orphan_child_from_dead_runner() {
    let dir = support::temp_dir("orphan-startup");
    let state_dir = dir.join("state");
    let mut child = std::process::Command::new("sleep")
        .arg("30")
        .spawn()
        .expect("spawn sleep");
    let pid = child.id();
    let record = ChildRecord {
        pid,
        session_id: Some("sess-dead".into()),
        agent: Some("acp".into()),
        turn_id: Some("turn_1".into()),
        // Guaranteed-dead runner pid.
        runner_pid: 1_000_000_000,
        started_at: now_ms(),
        start_marker: process_start_marker(pid),
        owner_slot: None,
        owner_generation: None,
    };
    atomic_write_json(
        &state_dir.join("children").join(format!("{pid}.json")),
        &record,
    )
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    // No hub is served in this test: dropping the listener makes the runner's
    // connect fail immediately so shutdown is honored promptly.
    drop(listener);
    let mut config = base_config(addr, format!("acp:{}", support::mock_agent_path()));
    config.state_dir = Some(state_dir.clone());
    let shutdown = CancellationToken::new();
    let runner = tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));
    // Startup cleanup runs before the WS connect; wait for the child to exit.
    let deadline = Instant::now() + Duration::from_secs(5);
    let status = loop {
        if let Ok(Some(s)) = child.try_wait() {
            break Some(s);
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    };
    let status = status.expect("orphan child from a dead runner must be reaped");
    assert!(
        !status.success(),
        "orphan child should be terminated: {status:?}"
    );
    let _ = child.wait();
    let tracker = berry_runner::process::ProcessTracker::new(&state_dir);
    assert!(tracker.records().is_empty(), "orphan record removed");
    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), runner)
        .await
        .expect("runner stops");
    let _ = std::fs::remove_dir_all(&dir);
}
