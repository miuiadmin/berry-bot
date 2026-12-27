//! H-09 offline spool integration: events produced while the hub connection
//! drops are persisted and replayed after reconnect in protocol batches.

#[path = "support/mod.rs"]
mod support;

use std::collections::HashSet;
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
async fn spool_replays_offline_events_after_reconnect() {
    let dir = support::temp_dir("spool-replay");
    let spool_dir = dir.join("spool");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-spool".into(),
        agent_spec: format!("acp:{} --delay-ms 80", support::mock_agent_path()),
        heartbeat_ms: 25,
        spool_dir: Some(spool_dir.clone()),
        ..Default::default()
    };
    let shutdown = CancellationToken::new();
    let runner = tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));

    // --- Connection 1: handshake, send a prompt, drop mid-turn ---
    let mut ws1 = support::accept_ws(&listener).await;
    support::handshake(&mut ws1).await;
    support::send_value(&mut ws1, &support::prompt_frame("cmd-1", "sess-1", "hi")).await;
    let mut seen_ids: HashSet<String> = HashSet::new();
    // Wait until the agent is streaming: by then its session id is recorded
    // with the hub (answered below) and the message has gone out.
    let mut streaming = false;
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
                if matches!(ev.payload, BerryEventPayload::MessageDelta { .. }) {
                    streaming = true;
                }
            }
        }
    }
    // Abruptly close the hub connection while the turn is streaming.
    drop(ws1);

    // --- Connection 2: runner reconnects and replays the spool ---
    let mut ws2 = support::accept_ws(&listener).await;
    support::handshake(&mut ws2).await;
    let mut replayed: Vec<BerryEvent> = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    // Read replay request frames until the runner starts sending heartbeats
    // (which only happens after the replay loop finished and the event loop
    // is running).
    loop {
        let frame = tokio::time::timeout_at(deadline, support::next_frame(&mut ws2))
            .await
            .expect("post-reconnect frame within timeout")
            .expect("frame");
        if frame.method.as_deref() == Some("runner.heartbeat") {
            break;
        }
        handle_replay(&frame, &mut ws2, &mut |events| replayed.extend(events)).await;
    }
    assert!(!replayed.is_empty(), "spool must replay offline events");
    assert!(
        replayed.iter().any(|e| !seen_ids.contains(&e.event_id)),
        "replay must include events the hub never saw before the drop"
    );
    assert!(
        replayed.iter().any(|e| matches!(
            &e.payload,
            BerryEventPayload::TurnEnded { outcome, .. } if outcome == "cancelled"
        )),
        "late cancelled turn.ended must be spooled and replayed: {:?}",
        replayed.iter().map(|e| &e.payload).collect::<Vec<_>>()
    );
    // Replayed sourceSeq is strictly increasing (spool preserves producer order).
    let seqs: Vec<i64> = replayed.iter().filter_map(|e| e.source_seq).collect();
    assert!(
        seqs.windows(2).all(|w| w[1] > w[0]),
        "replayed sourceSeq must increase: {seqs:?}"
    );
    // All replay batches are valid protocol batches (<=256 events) — covered
    // by the dedicated batch-cap test below.

    // --- Live traffic works again after replay ---
    support::send_value(&mut ws2, &support::prompt_frame("cmd-2", "sess-1", "again")).await;
    let mut live_events: Vec<BerryEvent> = Vec::new();
    let mut receipt: Option<(String, String)> = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while receipt.is_none() {
        let frame = tokio::time::timeout_at(deadline, support::next_frame(&mut ws2))
            .await
            .expect("cmd-2 completes")
            .expect("frame");
        support::answer_session_state(&mut ws2, &frame).await;
        if let Some(events) = events_from_frame(&frame) {
            // Live frames are notifications (no id).
            assert!(frame.id.is_none(), "live events are notifications");
            live_events.extend(events);
        }
        if let Some((command_id, state, _)) = support::receipt_state(&frame)
            && command_id == "cmd-2"
        {
            receipt = Some((command_id, state));
        }
    }
    assert_eq!(receipt.unwrap().1, "applied");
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
        ..Default::default()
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
        ..Default::default()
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
