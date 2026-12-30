//! Integration tests for `PiAdapter` against `berry-test-mock-pi`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use berry_protocol::{
    BerryEvent, BerryEventPayload, Origin, SourceKind, StreamKind, ToolKind, ToolStatus,
};
use berry_runner::adapters_from_spec;
use berry_runner::pi::PiAdapter;
use berry_runner::{AgentAdapter, TurnRunner};
use tokio_util::sync::CancellationToken;

fn mock_pi_path() -> String {
    if let Some(path) = option_env!("CARGO_BIN_EXE_berry-test-mock-pi")
        && Path::new(path).exists()
    {
        return path.to_string();
    }
    let exe = std::env::current_exe().expect("current exe");
    let deps = exe.parent().expect("deps dir");
    let debug = deps.parent().expect("debug dir");
    let candidate = debug.join("berry-test-mock-pi");
    assert!(
        candidate.exists(),
        "mock pi binary not found at {} (run `cargo build --bins -p berry-runner` first)",
        candidate.display()
    );
    candidate.to_string_lossy().to_string()
}

fn types(events: &[BerryEvent]) -> Vec<&'static str> {
    events.iter().map(|e| e.payload.type_name()).collect()
}

fn temp_marker(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    static NEXT_TMP: AtomicU64 = AtomicU64::new(0);
    let unique = NEXT_TMP.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "berry-runner-pi-{name}-{}-{nanos}-{unique:x}.marker",
        std::process::id()
    ))
}

async fn run_turn(
    adapter: Arc<dyn AgentAdapter>,
    session_id: &str,
) -> (berry_runner::AdapterOutcome, Vec<BerryEvent>) {
    let runner = TurnRunner::new(session_id, adapter);
    let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
    let sink = events.clone();
    let outcome = runner
        .run_prompt(
            "turn_1".to_string(),
            "hi".to_string(),
            None,
            CancellationToken::new(),
            move |ev| sink.lock().unwrap().push(ev),
        )
        .await;
    let events = events.lock().unwrap().clone();
    (outcome, events)
}

#[tokio::test]
async fn pi_adapter_runs_mock_end_to_end() {
    let bin = mock_pi_path();
    let adapter = adapters_from_spec(&format!("pi:{bin}")).expect("pi spec parses");
    assert_eq!(adapter.name(), "pi");
    let (outcome, events) = run_turn(Arc::from(adapter), "sess-pi").await;

    assert_eq!(outcome.outcome, "completed");
    assert_eq!(outcome.stop_reason.as_deref(), Some("stop"));
    assert_eq!(outcome.num_turns, None);
    assert!(outcome.error.is_none());

    assert_eq!(
        types(&events),
        vec![
            "turn.started",
            "thinking.delta",
            "message.delta",
            "message.delta",
            "message.settled",
            "thinking.settled",
            "tool.started",
            "tool.updated",
            "tool.completed",
            "usage.updated",
            "turn.ended",
        ]
    );

    let mut ids = std::collections::HashSet::new();
    let mut last_seq = 0i64;
    for ev in &events {
        assert!(ev.event_id.starts_with("evt_"));
        assert!(ids.insert(ev.event_id.clone()), "duplicate event_id");
        let seq = ev.source_seq.expect("source_seq");
        assert!(seq > last_seq);
        last_seq = seq;
        assert_eq!(ev.session_id, "sess-pi");
        assert_eq!(ev.turn_id.as_deref(), Some("turn_1"));
        assert_eq!(ev.source.kind, SourceKind::Agent);
        assert_eq!(ev.source.agent.as_deref(), Some("pi"));
        assert_eq!(ev.source.backend.as_deref(), Some("pi-rpc"));
        assert_eq!(ev.origin, Some(Origin::Live));
        assert_eq!(ev.epoch, None);
        assert_eq!(ev.seq, None);
    }

    // Adapter events carry the native pi stream / tool ids.
    assert_eq!(
        events[1].source.native_item_id.as_deref(),
        Some("pi-turn_1-m1-thinking-0")
    );
    assert_eq!(
        events[2].source.native_item_id.as_deref(),
        Some("pi-turn_1-m1-text-1")
    );
    assert_eq!(events[6].source.native_item_id.as_deref(), Some("call-1"));

    // Thinking delta stream.
    match &events[1].payload {
        BerryEventPayload::ThinkingDelta {
            stream,
            offset,
            delta,
            revision,
        } => {
            assert_eq!(stream.stream_id, "pi-turn_1-m1-thinking-0");
            assert_eq!(stream.kind, StreamKind::Reasoning);
            assert_eq!(*offset, 0);
            assert_eq!(delta, "Let me think.");
            assert_eq!(*revision, Some(1));
        }
        other => panic!("expected thinking.delta, got {other:?}"),
    }

    // Message stream: two deltas at cumulative offsets then settled.
    match &events[2].payload {
        BerryEventPayload::MessageDelta {
            stream,
            offset,
            delta,
            revision,
        } => {
            assert_eq!(stream.stream_id, "pi-turn_1-m1-text-1");
            assert_eq!(stream.kind, StreamKind::Text);
            assert_eq!(*offset, 0);
            assert_eq!(delta, "Hello ");
            assert_eq!(*revision, Some(1));
        }
        other => panic!("expected message.delta, got {other:?}"),
    }
    match &events[3].payload {
        BerryEventPayload::MessageDelta { offset, delta, .. } => {
            assert_eq!(*offset, 6);
            assert_eq!(delta, "pi");
        }
        other => panic!("expected message.delta, got {other:?}"),
    }
    match &events[4].payload {
        BerryEventPayload::MessageSettled {
            stream,
            item_id,
            final_text,
            supersedes_stream_id,
        } => {
            assert_eq!(stream.stream_id, "pi-turn_1-m1-text-1");
            assert_eq!(item_id.as_deref(), Some("pi-turn_1-m1-text-1"));
            assert_eq!(final_text, "Hello pi");
            assert_eq!(*supersedes_stream_id, None);
        }
        other => panic!("expected message.settled, got {other:?}"),
    }
    match &events[5].payload {
        BerryEventPayload::ThinkingSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "pi-turn_1-m1-thinking-0");
            assert_eq!(stream.kind, StreamKind::Reasoning);
            assert_eq!(final_text, "Let me think.");
        }
        other => panic!("expected thinking.settled, got {other:?}"),
    }

    // Tool lifecycle.
    match &events[6].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-1");
            assert_eq!(tool.native_call_id.as_deref(), Some("call-1"));
            assert_eq!(tool.name.as_deref(), Some("bash"));
            assert_eq!(tool.native_name.as_deref(), Some("bash"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(
                tool.input,
                Some(serde_json::json!({"command": "echo Hello pi"}))
            );
        }
        other => panic!("expected tool.started, got {other:?}"),
    }
    match &events[7].payload {
        BerryEventPayload::ToolUpdated { tool } => {
            assert_eq!(tool.call_id, "call-1");
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(tool.progress, Some(serde_json::json!({"line": "Hello pi"})));
        }
        other => panic!("expected tool.updated, got {other:?}"),
    }
    match &events[8].payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "call-1");
            assert_eq!(tool.name.as_deref(), Some("bash"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::Completed);
            assert_eq!(tool.output, Some(serde_json::json!("Hello pi\n")));
            assert_eq!(tool.exit_code, Some(0));
            assert!(tool.error.is_none());
        }
        other => panic!("expected tool.completed, got {other:?}"),
    }

    // Usage from turn_end.
    match &events[9].payload {
        BerryEventPayload::UsageUpdated { usage } => {
            assert_eq!(usage.input_tokens, 12);
            assert_eq!(usage.output_tokens, 3);
            assert_eq!(usage.total_tokens, Some(15));
            assert_eq!(usage.cache_read_tokens, Some(2));
            assert_eq!(usage.cache_creation_tokens, Some(1));
            assert_eq!(usage.context_tokens, Some(15));
            assert_eq!(usage.model.as_deref(), Some("mock-model"));
        }
        other => panic!("expected usage.updated, got {other:?}"),
    }

    // The turn produced a text reply, so no "ended without a reply" notice is
    // emitted (Constitution G7).
    match &events[10].payload {
        BerryEventPayload::TurnEnded {
            outcome,
            stop_reason,
            num_turns,
            duration_ms,
            error,
            ..
        } => {
            assert_eq!(outcome, "completed");
            assert_eq!(stop_reason.as_deref(), Some("stop"));
            assert_eq!(*num_turns, None);
            assert!(duration_ms.is_some());
            assert_eq!(*error, None);
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }
}

#[tokio::test]
async fn pi_adapter_cancel_mid_turn_sends_abort_and_returns_cancelled() {
    let bin = mock_pi_path();
    let marker = temp_marker("abort");
    let _ = std::fs::remove_file(&marker);
    let spec = format!(
        "pi:{} --delay-ms 50 --abort-marker {}",
        bin,
        marker.display()
    );
    let adapter = adapters_from_spec(&spec).expect("pi spec parses");
    let runner = Arc::new(TurnRunner::new("sess-pi-cancel", Arc::from(adapter)));
    let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
    let token = CancellationToken::new();
    let cancel = token.clone();
    let sink = events.clone();
    let handle = tokio::spawn(async move {
        runner
            .run_prompt(
                "turn_1".to_string(),
                "slow".to_string(),
                None,
                cancel,
                move |ev| sink.lock().unwrap().push(ev),
            )
            .await
    });

    // Wait for the first streamed text delta (meaning the turn is live), then
    // cancel during the 50ms gap before the next delta.
    let start = std::time::Instant::now();
    loop {
        let saw_delta = events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.payload.type_name() == "message.delta");
        if saw_delta {
            break;
        }
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "mock pi did not stream a delta in time"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    token.cancel();
    let outcome = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("cancelled turn should finish promptly")
        .unwrap();

    assert_eq!(outcome.outcome, "cancelled");
    assert_eq!(outcome.stop_reason.as_deref(), Some("cancelled"));
    assert!(outcome.error.is_none());
    assert!(
        marker.exists(),
        "abort command should have reached the mock pi process"
    );

    let events = events.lock().unwrap().clone();
    let event_types = types(&events);
    assert_eq!(event_types.first(), Some(&"turn.started"));
    assert_eq!(event_types.last(), Some(&"turn.ended"));
    // Cancelled during the 50ms gap after the first text delta, so the second
    // delta and all later notifications never arrived.
    let deltas: Vec<&str> = events
        .iter()
        .filter_map(|e| match &e.payload {
            BerryEventPayload::MessageDelta { delta, .. } => Some(delta.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(deltas, vec!["Hello "], "events: {event_types:?}");
    // Accumulated partial streams are settled at cancellation (same as ACP).
    let message_settled: Vec<&str> = events
        .iter()
        .filter_map(|e| match &e.payload {
            BerryEventPayload::MessageSettled { final_text, .. } => Some(final_text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(message_settled, vec!["Hello "]);
    let thinking_settled: Vec<&str> = events
        .iter()
        .filter_map(|e| match &e.payload {
            BerryEventPayload::ThinkingSettled { final_text, .. } => Some(final_text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(thinking_settled, vec!["Let me think."]);
    assert!(!event_types.contains(&"tool.started"));
    assert!(!event_types.contains(&"tool.completed"));
    assert!(!event_types.contains(&"usage.updated"));
    assert!(!event_types.contains(&"error.occurred"));
    match &events.last().unwrap().payload {
        BerryEventPayload::TurnEnded { outcome, error, .. } => {
            assert_eq!(outcome, "cancelled");
            assert_eq!(*error, None);
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }
    let _ = std::fs::remove_file(&marker);
}

#[tokio::test]
async fn pi_adapter_spawn_failure_fails_turn() {
    let adapter = PiAdapter::from_spec("pi:/definitely/not/a/real/pi-binary").expect("spec parses");
    assert_eq!(adapter.name(), "pi");
    assert_eq!(adapter.command()[0], "/definitely/not/a/real/pi-binary");
    assert!(adapter.command().contains(&"--mode".to_string()));
    let (outcome, events) = run_turn(Arc::new(adapter), "sess-pi-err").await;
    assert_eq!(outcome.outcome, "failed");
    assert!(
        outcome
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("failed to spawn")
    );
    assert_eq!(
        types(&events),
        vec!["turn.started", "error.occurred", "turn.ended"]
    );
    match &events[1].payload {
        BerryEventPayload::ErrorOccurred { error } => {
            assert_eq!(error.kind, "provider_error");
            assert!(error.message.contains("failed to spawn"));
        }
        other => panic!("expected error.occurred, got {other:?}"),
    }
    match &events[2].payload {
        BerryEventPayload::TurnEnded { outcome, error, .. } => {
            assert_eq!(outcome, "failed");
            assert!(error.is_some());
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }
}

#[tokio::test]
async fn pi_adapter_handshake_eof_fails_turn() {
    // `/usr/bin/false` spawns successfully then exits immediately: get_state
    // can never answer, so the handshake fails instead of hanging.
    let adapter = PiAdapter::from_spec("pi:/usr/bin/false").expect("spec parses");
    let (outcome, events) = run_turn(Arc::new(adapter), "sess-pi-eof").await;
    assert_eq!(outcome.outcome, "failed");
    assert!(
        outcome
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("get_state failed"),
        "unexpected error: {:?}",
        outcome.error
    );
    assert_eq!(
        types(&events),
        vec!["turn.started", "error.occurred", "turn.ended"]
    );
    match &events[1].payload {
        BerryEventPayload::ErrorOccurred { error } => {
            assert_eq!(error.kind, "provider_error");
            assert!(error.message.contains("get_state failed"));
        }
        other => panic!("expected error.occurred, got {other:?}"),
    }
    match &events[2].payload {
        BerryEventPayload::TurnEnded { outcome, error, .. } => {
            assert_eq!(outcome, "failed");
            assert!(error.is_some());
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }
}
