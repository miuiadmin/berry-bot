//! H-09 offline spool integration: events produced while the hub connection
//! drops are persisted and replayed after reconnect in protocol batches.

#[path = "support/mod.rs"]
mod support;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use berry_protocol::{AnyFrame, BerryEvent, BerryEventPayload, RunnerEventBatch};
use berry_runner::RunnerConfig;
use berry_runner::spool::{SPOOL_FILE_NAME, Spool};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

fn events_from_frame(frame: &AnyFrame) -> Option<Vec<BerryEvent>> {
    if frame.method.as_deref() != Some("runner.event") {
        return None;
    }
    let params = frame.params.clone()?;
    let batch: RunnerEventBatch = serde_json::from_value(params).ok()?;
    Some(batch.events)
}

async fn handle_replay<F>(frame: &AnyFrame, ws: &mut support::Ws, on_batch: &mut F) -> bool
where
    F: FnMut(Vec<BerryEvent>),
{
    if let Some(events) = events_from_frame(frame) {
        let n = events.len();
        on_batch(events);
        if let Some(id) = frame.id.clone() {
            support::send_value(
                ws,
                &json!({"id": id, "result": {"accepted": n, "duplicates": 0}}),
            )
            .await;
            return true;
        }
    }
    false
}

#[tokio::test]
async fn a_running_turn_outlives_the_connection_and_the_hub_hears_of_it() {
    let dir = support::temp_dir("spool-replay");
    let spool_dir = dir.join("spool");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-spool".into(),
        agent_spec: format!("acp:{} --delay-ms 150", support::mock_agent_path()),
        heartbeat_ms: 25,
        spool_dir: Some(spool_dir.clone()),
        ..support::isolated()
    };
    let shutdown = CancellationToken::new();
    let runner = tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));

    // --- Connection 1: handshake, send a prompt, drop mid-turn ---
    let mut ws1 = support::accept_ws(&listener).await;
    support::handshake(&mut ws1).await;
    let mut prompt = support::prompt_frame("cmd-1", "sess-1", "hi");
    prompt["params"]["clientMessageId"] = json!("msg-1");
    support::send_value(&mut ws1, &prompt).await;
    let mut seen_ids: HashSet<String> = HashSet::new();
    // Wait until the agent is streaming: by then its session id is recorded
    // with the hub (answered below) and the message has gone out.
    let mut streaming = false;
    let mut turn_id: Option<String> = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !streaming {
        let frame = tokio::time::timeout_at(deadline, support::next_frame(&mut ws1))
            .await
            .expect("first streamed chunk within timeout")
            .expect("frame");
        // H-08: the runner hands the new session's native id up before the
        // first message goes and waits for this answer.
        support::answer_session_state(&mut ws1, &frame).await;
        if let Some(events) = events_from_frame(&frame) {
            for ev in events {
                seen_ids.insert(ev.event_id.clone());
                if matches!(ev.payload, BerryEventPayload::TurnStarted { .. }) {
                    turn_id = ev.turn_id.clone();
                }
                if matches!(ev.payload, BerryEventPayload::MessageDelta { .. }) {
                    streaming = true;
                }
            }
        }
    }
    let turn_id = turn_id.expect("turn.started seen");
    // Abruptly close the hub connection while the turn is streaming.
    drop(ws1);

    // --- Connection 2: the turn is still running, and the runner says so ---
    let mut ws2 = support::accept_ws(&listener).await;
    let hello = support::handshake(&mut ws2).await;
    assert_eq!(hello["capabilities"]["acceptedReceipt"], true, "{hello}");
    assert_eq!(hello["capabilities"]["spoolDrained"], true, "{hello}");
    assert!(
        hello["backgroundSessions"].is_array(),
        "hello names the sessions whose background work is still running: {hello}"
    );
    let reported = hello["activeTurns"]
        .as_array()
        .expect("hello names its running turns");
    assert_eq!(reported.len(), 1, "{hello}");
    assert_eq!(reported[0]["sessionId"], "sess-1");
    assert_eq!(reported[0]["turnId"], turn_id);
    assert!(reported[0]["startedAtMs"].as_i64().unwrap_or(0) > 0);
    assert_eq!(
        reported[0]["promptMessageId"], "msg-1",
        "and which of the hub's messages that turn runs"
    );

    // The events produced while the connection was down are replayed, and
    // the turn goes on to its own end: nothing was cancelled.
    let mut told: HashMap<String, BerryEvent> = HashMap::new();
    let mut receipts: HashMap<String, String> = HashMap::new();
    let mut replayed_seqs: Vec<i64> = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(25);
    let mut heartbeats = 0;
    let mut spool_drained = false;
    while !receipts.contains_key("cmd-1") {
        let frame = tokio::time::timeout_at(deadline, support::next_frame(&mut ws2))
            .await
            .expect("cmd-1 ends after the reconnect")
            .expect("frame");
        support::answer_session_state(&mut ws2, &frame).await;
        if frame.method.as_deref() == Some("runner.heartbeat") {
            heartbeats += 1;
        }
        if frame.method.as_deref() == Some("runner.spool_drained") {
            spool_drained = true;
        }
        // Both replay batches and live batches are requests with an id now
        // (answered above); only the replay ids start with `spool-replay-`.
        // The hub may get an event twice across a drop (once before it, once
        // in the replay): it dedupes by event id, and so does this account.
        let replay = frame
            .id
            .as_deref()
            .is_some_and(|id| !id.starts_with("live-batch-"));
        handle_replay(&frame, &mut ws2, &mut |events| {
            if replay {
                replayed_seqs.extend(events.iter().filter_map(|e| e.source_seq));
            }
            for ev in events {
                told.insert(ev.event_id.clone(), ev);
            }
        })
        .await;
        if let Some(events) = events_from_frame(&frame)
            && !replay
        {
            for ev in events {
                told.insert(ev.event_id.clone(), ev);
            }
        }
        if let Some((command_id, state, _)) = support::receipt_state(&frame)
            && state != "accepted"
        {
            receipts.insert(command_id, state);
        }
    }
    let all_events: Vec<&BerryEvent> = told.values().collect();
    // The receipts flushed before the replay go out ahead of the signal on the
    // same queue; read on until `runner.spool_drained` arrives.
    if !spool_drained {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while !spool_drained {
            let frame = tokio::time::timeout_at(deadline, support::next_frame(&mut ws2))
                .await
                .expect("runner.spool_drained after the replay")
                .expect("frame");
            support::answer_session_state(&mut ws2, &frame).await;
            if frame.method.as_deref() == Some("runner.spool_drained") {
                spool_drained = true;
            }
        }
    }
    assert_eq!(
        receipts["cmd-1"], "applied",
        "the turn was not failed or cancelled by the drop"
    );
    // The connection stays live after the replay. The final receipt can
    // arrive before the first heartbeat tick after it, so wait for one.
    if heartbeats == 0 {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let frame = tokio::time::timeout_at(deadline, support::next_frame(&mut ws2))
                .await
                .expect("a heartbeat after the replay")
                .expect("frame");
            if frame.method.as_deref() == Some("runner.heartbeat") {
                heartbeats += 1;
                break;
            }
        }
    }
    assert!(heartbeats >= 1, "the connection is live after the replay");
    assert!(
        all_events.iter().any(|e| !seen_ids.contains(&e.event_id)),
        "replay must include events the hub never saw before the drop"
    );
    assert!(
        !all_events.iter().any(|e| matches!(
            &e.payload,
            BerryEventPayload::TurnEnded { outcome, .. } if outcome == "cancelled"
        )),
        "a dropped connection must not cancel the turn: {:?}",
        all_events.iter().map(|e| &e.payload).collect::<Vec<_>>()
    );
    let ended: Vec<_> = all_events
        .iter()
        .filter(|e| matches!(e.payload, BerryEventPayload::TurnEnded { .. }))
        .collect();
    assert!(
        ended.iter().any(|e| matches!(
            &e.payload,
            BerryEventPayload::TurnEnded { outcome, .. } if outcome == "completed"
        ) && e.turn_id.as_deref() == Some(turn_id.as_str())),
        "the turn ends completed on the connection that came back"
    );
    // Replayed sourceSeq is strictly increasing (spool preserves producer order).
    assert!(
        replayed_seqs.windows(2).all(|w| w[1] > w[0]),
        "replayed sourceSeq must increase: {replayed_seqs:?}"
    );

    // --- Live traffic works again after replay ---
    support::send_value(&mut ws2, &support::prompt_frame("cmd-2", "sess-1", "again")).await;
    let mut live_events: Vec<BerryEvent> = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(25);
    while !receipts.contains_key("cmd-2") {
        let frame = tokio::time::timeout_at(deadline, support::next_frame(&mut ws2))
            .await
            .expect("cmd-2 completes")
            .expect("frame");
        support::answer_session_state(&mut ws2, &frame).await;
        if let Some(events) = events_from_frame(&frame) {
            // Live events are small batch requests too; the hub answers each
            // with `{accepted, duplicates}`.
            let id = frame
                .id
                .clone()
                .expect("a live event batch is a request with an id");
            assert!(id.starts_with("live-batch-"), "live batch id: {id}");
            support::send_value(
                &mut ws2,
                &json!({"id": id, "result": {"accepted": events.len(), "duplicates": 0}}),
            )
            .await;
            live_events.extend(events);
        }
        if let Some((command_id, state, _)) = support::receipt_state(&frame)
            && state != "accepted"
        {
            receipts.insert(command_id, state);
        }
    }
    assert_eq!(receipts["cmd-2"], "applied");
    assert!(
        live_events.iter().any(|e| matches!(
            &e.payload,
            BerryEventPayload::TurnEnded { outcome, .. } if outcome == "completed"
        )),
        "live turn completed after replay"
    );

    // Spool is drained and its file is compacted once every event was acked.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let snapshot = Spool::open(&spool_dir, 5000, 64 * 1024 * 1024).unwrap();
        if snapshot.pending_len() == 0 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "spool not drained: {} pending",
            snapshot.pending_len()
        );
    }
    let raw = std::fs::read_to_string(spool_dir.join(SPOOL_FILE_NAME)).unwrap_or_default();
    assert!(raw.trim().is_empty(), "spool file compacted: {raw:?}");

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), runner)
        .await
        .expect("runner stops")
        .expect("runner task ok");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A runner that stops (not one whose connection dropped) still cancels its
/// turns, and says so before it goes.
#[tokio::test]
async fn a_stopping_runner_cancels_its_turns() {
    let dir = support::temp_dir("stop-cancels");
    let spool_dir = dir.join("spool");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-stop".into(),
        agent_spec: format!("acp:{} --delay-ms 150", support::mock_agent_path()),
        heartbeat_ms: 25,
        spool_dir: Some(spool_dir.clone()),
        ..support::isolated()
    };
    let shutdown = CancellationToken::new();
    let runner = tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));

    let mut ws = support::accept_ws(&listener).await;
    support::handshake(&mut ws).await;
    support::send_value(&mut ws, &support::prompt_frame("cmd-1", "sess-1", "hi")).await;
    let mut streaming = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !streaming {
        let frame = tokio::time::timeout_at(deadline, support::next_frame(&mut ws))
            .await
            .expect("first streamed chunk within timeout")
            .expect("frame");
        support::answer_session_state(&mut ws, &frame).await;
        if let Some(events) = events_from_frame(&frame) {
            streaming = events
                .iter()
                .any(|e| matches!(e.payload, BerryEventPayload::MessageDelta { .. }));
        }
    }
    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(8), runner)
        .await
        .expect("runner stops")
        .expect("runner task ok");
    // The cancelled turn's end is in the spool, for the next start to replay.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let snapshot = Spool::open(&spool_dir, 5000, 64 * 1024 * 1024).unwrap();
        let pending = snapshot.take_pending(5000);
        if pending.iter().any(|e| {
            matches!(
                &e.payload,
                BerryEventPayload::TurnEnded { outcome, .. } if outcome == "cancelled"
            )
        }) {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "a stopping runner cancels its turn: {:?}",
            pending.iter().map(|e| &e.payload).collect::<Vec<_>>()
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spool_replay_splits_into_256_event_batches() {
    let dir = support::temp_dir("spool-batch");
    let spool_dir = dir.join("spool");
    // Seed the spool file directly with 300 events.
    {
        let spool = Arc::new(Spool::open(&spool_dir, 5000, 64 * 1024 * 1024).unwrap());
        for i in 1..=300i64 {
            let mut ev = BerryEvent::new(
                format!("evt-seed-{i}"),
                "sess-seed",
                berry_protocol::Channel::State,
                BerryEventPayload::TurnUpdated {
                    status: Some("streaming".into()),
                    data: None,
                },
            );
            ev.source_seq = Some(i);
            spool.append(&ev);
        }
        spool.flush();
    }
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-batch".into(),
        agent_spec: format!("acp:{}", support::mock_agent_path()),
        heartbeat_ms: 25,
        spool_dir: Some(spool_dir.clone()),
        ..support::isolated()
    };
    let runner = tokio::spawn(async move { berry_runner::run_once(&config).await });

    let mut ws = support::accept_ws(&listener).await;
    support::handshake(&mut ws).await;
    let mut batch_sizes: Vec<usize> = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while batch_sizes.len() < 2 {
        let frame = tokio::time::timeout_at(deadline, support::next_frame(&mut ws))
            .await
            .expect("replay batches within timeout")
            .expect("frame");
        if let Some(events) = events_from_frame(&frame) {
            assert!(frame.id.is_some(), "replay batches are requests");
            batch_sizes.push(events.len());
            let id = frame.id.clone().unwrap();
            support::send_value(
                &mut ws,
                &json!({"id": id, "result": {"accepted": events.len(), "duplicates": 0}}),
            )
            .await;
        } else if frame.method.as_deref() == Some("runner.heartbeat") {
            panic!("heartbeat before replay finished: {batch_sizes:?}");
        }
    }
    assert_eq!(batch_sizes, vec![256, 44], "batches obey the 256-event cap");
    assert!(
        batch_sizes.iter().all(|n| *n <= 256),
        "no batch may exceed 256 events"
    );
    // Close the connection so run_once returns.
    drop(ws);
    let _ = tokio::time::timeout(Duration::from_secs(5), runner)
        .await
        .expect("run_once returns after disconnect");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spool_replay_response_error_drops_batch_and_keeps_runner_alive() {
    let dir = support::temp_dir("spool-reject");
    let spool_dir = dir.join("spool");
    {
        let spool = Arc::new(Spool::open(&spool_dir, 5000, 64 * 1024 * 1024).unwrap());
        let mut ev = BerryEvent::new(
            "evt-stale-1",
            "sess-gone",
            berry_protocol::Channel::State,
            BerryEventPayload::TurnUpdated {
                status: Some("x".into()),
                data: None,
            },
        );
        ev.source_seq = Some(1);
        spool.append(&ev);
        spool.flush();
    }
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-reject".into(),
        agent_spec: format!("acp:{}", support::mock_agent_path()),
        heartbeat_ms: 25,
        spool_dir: Some(spool_dir.clone()),
        ..support::isolated()
    };
    let shutdown = CancellationToken::new();
    let runner = tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));

    let mut ws = support::accept_ws(&listener).await;
    support::handshake(&mut ws).await;
    // Reject the replay batch with a hub error (e.g. session_not_owned).
    let frame = loop {
        let frame = tokio::time::timeout(Duration::from_secs(10), support::next_frame(&mut ws))
            .await
            .expect("replay frame")
            .expect("frame");
        if frame.method.as_deref() == Some("runner.event") {
            break frame;
        }
    };
    let batch: RunnerEventBatch = serde_json::from_value(frame.params.clone().unwrap()).unwrap();
    assert_eq!(batch.events[0].event_id, "evt-stale-1");
    let id = frame.id.clone().expect("replay request id");
    support::send_value(
        &mut ws,
        &json!({
            "id": id,
            "error": {"code": "session_not_owned", "message": "session not found"}
        }),
    )
    .await;
    // The rejected batch is dropped: next thing is a heartbeat (replay done),
    // not an endless retry of the same event.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let frame = tokio::time::timeout_at(deadline, support::next_frame(&mut ws))
            .await
            .expect("heartbeat after replay")
            .expect("frame");
        if frame.method.as_deref() == Some("runner.heartbeat") {
            break;
        }
        if frame.method.as_deref() == Some("runner.event") {
            panic!("rejected batch must not be retried immediately");
        }
    }
    let snapshot = Spool::open(&spool_dir, 5000, 64 * 1024 * 1024).unwrap();
    assert_eq!(snapshot.pending_len(), 0, "rejected batch was dropped");

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), runner)
        .await
        .expect("runner stops");
    let _ = std::fs::remove_dir_all(&dir);
}

fn _assert_value_unused(_: Value) {}

/// The next frame, within the time a turn of the mock agent takes at most.
async fn next_frame_within(ws: &mut support::Ws) -> AnyFrame {
    tokio::time::timeout(Duration::from_secs(25), support::next_frame(ws))
        .await
        .expect("frame within timeout")
        .expect("frame")
}

/// The id of a question the runner puts to the hub (`runner.session.state`),
/// when the frame is one.
fn ask_id(frame: &AnyFrame) -> Option<&str> {
    (frame.method.as_deref() == Some("runner.session.state"))
        .then_some(frame.id.as_deref())
        .flatten()
}

/// Drive a connection until `command`'s receipt shows up, answering the spool
/// replay and every question the runner puts. Returns how often each question
/// went out on this connection, and the receipt's state.
async fn drive_to_receipt(
    ws: &mut support::Ws,
    command: &str,
) -> (HashMap<String, usize>, String, Vec<BerryEvent>) {
    let mut asked: HashMap<String, usize> = HashMap::new();
    let mut receipts: HashMap<String, String> = HashMap::new();
    let mut events: Vec<BerryEvent> = Vec::new();
    while !receipts.contains_key(command) {
        let frame = next_frame_within(ws).await;
        if let Some(id) = ask_id(&frame) {
            *asked.entry(id.to_string()).or_default() += 1;
        }
        support::answer_session_state(ws, &frame).await;
        handle_replay(&frame, ws, &mut |batch| events.extend(batch)).await;
        if let Some(batch) = events_from_frame(&frame)
            && frame.id.is_none()
        {
            events.extend(batch);
        }
        if let Some((command_id, state, _)) = support::receipt_state(&frame)
            && state != "accepted"
        {
            receipts.insert(command_id, state);
        }
    }
    (asked, receipts[command].clone(), events)
}

/// A question the hub never answered because its connection dropped is put
/// again — once — on the connection that comes back, and the turn goes on
/// from where it waited.
#[tokio::test]
async fn an_ask_left_unanswered_by_a_dropped_connection_is_asked_again_once() {
    let dir = support::temp_dir("ask-asked-again");
    let spool_dir = dir.join("spool");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-ask-again".into(),
        agent_spec: format!("acp:{}", support::mock_agent_path()),
        heartbeat_ms: 25,
        spool_dir: Some(spool_dir),
        ..support::isolated()
    };
    let shutdown = CancellationToken::new();
    let runner = tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));

    // --- Connection 1: a turn on a new session; the runner asks the hub to
    // keep the session's native id before the first message; no answer, the
    // connection drops ---
    let mut ws1 = support::accept_ws(&listener).await;
    support::handshake(&mut ws1).await;
    support::send_value(&mut ws1, &support::prompt_frame("cmd-1", "sess-1", "hi")).await;
    let first_ask = loop {
        let frame = next_frame_within(&mut ws1).await;
        if let Some(id) = ask_id(&frame) {
            break id.to_string();
        }
    };
    drop(ws1);

    // --- Connection 2: the same question, by its id, exactly once ---
    let mut ws2 = support::accept_ws(&listener).await;
    support::handshake(&mut ws2).await;
    let (asked, receipt, events) = drive_to_receipt(&mut ws2, "cmd-1").await;
    assert_eq!(
        asked.get(&first_ask).copied(),
        Some(1),
        "asked exactly once on the connection that came back: {asked:?}"
    );
    assert!(
        asked.values().all(|times| *times == 1),
        "no question goes out twice on one connection: {asked:?}"
    );
    assert_eq!(
        receipt, "applied",
        "the turn waited for the answer, not failed"
    );
    assert!(
        events.iter().any(|e| matches!(
            &e.payload,
            BerryEventPayload::TurnEnded { outcome, .. } if outcome == "completed"
        )),
        "the turn ends completed once answered"
    );

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), runner)
        .await
        .expect("runner stops")
        .expect("runner task ok");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A question that comes up while no connection is up (the hub went away as
/// the prompt arrived, and takes a moment to come back) waits for the
/// connection instead of failing the turn.
#[tokio::test]
async fn an_ask_that_comes_up_with_no_connection_waits_for_one() {
    let dir = support::temp_dir("ask-waits");
    let spool_dir = dir.join("spool");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-ask-waits".into(),
        agent_spec: format!("acp:{}", support::mock_agent_path()),
        heartbeat_ms: 25,
        spool_dir: Some(spool_dir),
        ..support::isolated()
    };
    let shutdown = CancellationToken::new();
    let runner = tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));

    // --- Connection 1: the prompt, then the hub is gone at once ---
    let mut ws1 = support::accept_ws(&listener).await;
    support::handshake(&mut ws1).await;
    support::send_value(&mut ws1, &support::prompt_frame("cmd-1", "sess-1", "hi")).await;
    drop(ws1);

    // The runner asks within its first backoff, but the hub takes a moment
    // to come back: nothing answers its hello for a while. The question comes
    // up in that while (the agent has opened its session by then).
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let mut ws2 = support::accept_ws(&listener).await;
    support::handshake(&mut ws2).await;
    let (asked, receipt, events) = drive_to_receipt(&mut ws2, "cmd-1").await;
    assert!(
        !asked.is_empty(),
        "the session's native id was put to the hub once it could be"
    );
    assert!(
        asked.values().all(|times| *times == 1),
        "no question goes out twice on one connection: {asked:?}"
    );
    assert_eq!(
        receipt, "applied",
        "the turn waited for the connection, not failed"
    );
    assert!(
        !events.iter().any(|e| matches!(
            &e.payload,
            BerryEventPayload::TurnEnded { outcome, .. } if outcome != "completed"
        )),
        "nothing was failed or cancelled: {:?}",
        events.iter().map(|e| &e.payload).collect::<Vec<_>>()
    );
    assert!(
        events.iter().any(|e| matches!(
            &e.payload,
            BerryEventPayload::TurnEnded { outcome, .. } if outcome == "completed"
        )),
        "the turn ends completed on the connection that came back"
    );

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), runner)
        .await
        .expect("runner stops")
        .expect("runner task ok");
    let _ = std::fs::remove_dir_all(&dir);
}
