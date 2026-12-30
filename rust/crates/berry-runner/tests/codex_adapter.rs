use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, Origin, SourceKind, StreamKind, ToolKind, ToolStatus,
};
use berry_runner::adapters_from_spec;
use berry_runner::codex::CodexAdapter;
use berry_runner::{AgentAdapter, QuestionBroker, TurnRunner};
use tokio_util::sync::CancellationToken;

fn mock_codex_path() -> String {
    if let Some(path) = option_env!("CARGO_BIN_EXE_berry-test-mock-codex")
        && Path::new(path).exists()
    {
        return path.to_string();
    }
    let exe = std::env::current_exe().expect("current exe");
    let deps = exe.parent().expect("deps dir");
    let debug = deps.parent().expect("debug dir");
    let candidate = debug.join("berry-test-mock-codex");
    assert!(
        candidate.exists(),
        "mock codex binary not found at {} (run `cargo build --bins -p berry-runner` first)",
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
        "berry-runner-codex-{name}-{}-{nanos}-{unique:x}.marker",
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
async fn codex_adapter_runs_mock_end_to_end() {
    let bin = mock_codex_path();
    let adapter = adapters_from_spec(&format!("codex:{bin}")).expect("codex spec parses");
    assert_eq!(adapter.name(), "codex");
    let (outcome, events) = run_turn(Arc::from(adapter), "sess-codex").await;

    assert_eq!(outcome.outcome, "completed");
    assert_eq!(outcome.stop_reason.as_deref(), Some("completed"));
    assert_eq!(outcome.num_turns, None);
    assert!(outcome.error.is_none());

    assert_eq!(
        types(&events),
        vec![
            "turn.started",
            "message.delta",
            "message.delta",
            "message.settled",
            "tool.started",
            "tool.output",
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
        assert_eq!(ev.session_id, "sess-codex");
        assert_eq!(ev.turn_id.as_deref(), Some("turn_1"));
        assert_eq!(ev.source.kind, SourceKind::Agent);
        assert_eq!(ev.source.agent.as_deref(), Some("codex"));
        assert_eq!(ev.source.backend.as_deref(), Some("codex-app-server"));
        assert_eq!(ev.origin, Some(Origin::Live));
        assert_eq!(ev.epoch, None);
        assert_eq!(ev.seq, None);
    }

    // Adapter events carry the native codex turn/item ids.
    assert_eq!(
        events[1].source.native_turn_id.as_deref(),
        Some("mock-turn-1")
    );
    assert_eq!(events[1].source.native_item_id.as_deref(), Some("msg-1"));
    assert_eq!(events[4].source.native_item_id.as_deref(), Some("cmd-1"));

    // Message stream: two deltas at cumulative offsets then settled.
    match &events[1].payload {
        BerryEventPayload::MessageDelta {
            stream,
            offset,
            delta,
            revision,
        } => {
            assert_eq!(stream.stream_id, "msg-turn_1");
            assert_eq!(stream.kind, StreamKind::Text);
            assert_eq!(*offset, 0);
            assert_eq!(delta, "Hello ");
            assert_eq!(*revision, Some(1));
        }
        other => panic!("expected message.delta, got {other:?}"),
    }
    match &events[2].payload {
        BerryEventPayload::MessageDelta { offset, delta, .. } => {
            assert_eq!(*offset, 6);
            assert_eq!(delta, "codex");
        }
        other => panic!("expected message.delta, got {other:?}"),
    }
    match &events[3].payload {
        BerryEventPayload::MessageSettled {
            stream,
            item_id,
            final_text,
            supersedes_stream_id,
        } => {
            assert_eq!(stream.stream_id, "msg-turn_1");
            assert_eq!(item_id.as_deref(), Some("msg-turn_1"));
            assert_eq!(final_text, "Hello codex");
            assert_eq!(*supersedes_stream_id, None);
        }
        other => panic!("expected message.settled, got {other:?}"),
    }

    // Command execution tool lifecycle.
    match &events[4].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "cmd-1");
            assert_eq!(tool.native_call_id.as_deref(), Some("cmd-1"));
            assert_eq!(tool.name.as_deref(), Some("command_execution"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(
                tool.input,
                Some(serde_json::json!({"command": "echo Hello codex", "cwd": "/tmp"}))
            );
        }
        other => panic!("expected tool.started, got {other:?}"),
    }
    match &events[5].payload {
        BerryEventPayload::ToolOutput { tool } => {
            assert_eq!(tool.call_id, "cmd-1");
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(tool.output, Some(serde_json::json!("Hello codex\n")));
        }
        other => panic!("expected tool.output, got {other:?}"),
    }
    match &events[6].payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "cmd-1");
            assert_eq!(tool.name.as_deref(), Some("command_execution"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::Completed);
            assert_eq!(tool.exit_code, Some(0));
            assert_eq!(tool.output, Some(serde_json::json!("Hello codex\n")));
            assert!(tool.error.is_none());
        }
        other => panic!("expected tool.completed, got {other:?}"),
    }

    // Usage: last-turn usage preferred, model captured from thread/start.
    match &events[7].payload {
        BerryEventPayload::UsageUpdated { usage } => {
            assert_eq!(usage.input_tokens, 12);
            assert_eq!(usage.output_tokens, 6);
            assert_eq!(usage.cache_read_tokens, Some(4));
            assert_eq!(usage.thought_tokens, Some(2));
            assert_eq!(usage.total_tokens, Some(18));
            assert_eq!(usage.context_tokens, Some(12));
            assert_eq!(usage.context_window, Some(272_000));
            assert_eq!(usage.model.as_deref(), Some("mock-model"));
        }
        other => panic!("expected usage.updated, got {other:?}"),
    }

    // The turn produced a text reply, so no "ended without a reply" notice is
    // emitted (Constitution G7).
    match &events[8].payload {
        BerryEventPayload::TurnEnded {
            outcome,
            stop_reason,
            num_turns,
            duration_ms,
            error,
            ..
        } => {
            assert_eq!(outcome, "completed");
            assert_eq!(stop_reason.as_deref(), Some("completed"));
            assert_eq!(*num_turns, None);
            assert!(duration_ms.is_some());
            assert_eq!(*error, None);
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }
}

#[tokio::test]
async fn codex_adapter_cancel_mid_turn_sends_interrupt_and_returns_cancelled() {
    let bin = mock_codex_path();
    let marker = temp_marker("interrupt");
    let _ = std::fs::remove_file(&marker);
    let spec = format!(
        "codex:{} --delay-ms 400 --interrupt-marker {}",
        bin,
        marker.display()
    );
    let adapter = adapters_from_spec(&spec).expect("codex spec parses");
    let runner = Arc::new(TurnRunner::new("sess-codex-cancel", Arc::from(adapter)));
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

    // Wait for the first streamed delta (meaning `turn/started` and the turn
    // are live), then cancel during the 400ms gap before the next notification.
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
            "mock codex did not stream a delta in time"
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
        "turn/interrupt request should have reached the mock codex app-server"
    );

    let events = events.lock().unwrap().clone();
    let event_types = types(&events);
    assert_eq!(event_types.first(), Some(&"turn.started"));
    assert_eq!(event_types.last(), Some(&"turn.ended"));
    // The interrupt landed during the 400ms gap after the first delta, so the
    // second delta and all later notifications never arrived.
    let deltas: Vec<&str> = events
        .iter()
        .filter_map(|e| match &e.payload {
            BerryEventPayload::MessageDelta { delta, .. } => Some(delta.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(deltas, vec!["Hello "], "events: {event_types:?}");
    // Open streams are settled at turn end with the partial text, never the
    // full mock message.
    for ev in &events {
        if let BerryEventPayload::MessageSettled { final_text, .. } = &ev.payload {
            assert_eq!(final_text, "Hello ");
        }
    }
    assert!(
        !event_types.contains(&"tool.started"),
        "cancelled before the mock ran the command: {event_types:?}"
    );
    assert!(
        !event_types.contains(&"tool.completed"),
        "cancelled before the mock completed the command: {event_types:?}"
    );
    assert!(
        !event_types.contains(&"usage.updated"),
        "cancelled before usage was reported: {event_types:?}"
    );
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
async fn codex_adapter_spawn_failure_fails_turn() {
    let adapter =
        CodexAdapter::from_spec("codex:/definitely/not/a/real/codex-binary").expect("spec parses");
    assert_eq!(adapter.name(), "codex");
    let (outcome, events) = run_turn(Arc::new(adapter), "sess-codex-err").await;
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

// ---------------------------------------------------------------------------
// Question bridge tests (`--question` mock codex app-server)
// ---------------------------------------------------------------------------

fn find_event(events: &Arc<Mutex<Vec<BerryEvent>>>, ty: &str) -> Option<usize> {
    let guard = events.lock().unwrap();
    guard.iter().position(|e| e.payload.type_name() == ty)
}

async fn wait_for_event(
    events: &Arc<Mutex<Vec<BerryEvent>>>,
    ty: &str,
    timeout: Duration,
) -> usize {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if let Some(idx) = find_event(events, ty) {
            return idx;
        }
        if tokio::time::Instant::now() >= deadline {
            let seen: Vec<&str> = events
                .lock()
                .unwrap()
                .iter()
                .map(|e| e.payload.type_name())
                .collect();
            panic!("timed out waiting for {ty}; events={seen:?}");
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn question_request_id(events: &Arc<Mutex<Vec<BerryEvent>>>, idx: usize) -> String {
    match &events.lock().unwrap()[idx].payload {
        BerryEventPayload::QuestionRequested { question } => question.request_id.clone(),
        other => panic!("expected question.requested, got {other:?}"),
    }
}

/// The mock codex emits the received question response as a second settled
/// message item (`msg-q-1`) prefixed with `answer:`.
fn final_answer_text(events: &[BerryEvent]) -> String {
    events
        .iter()
        .rev()
        .find_map(|e| match &e.payload {
            BerryEventPayload::MessageSettled { final_text, .. }
                if final_text.starts_with("answer:") =>
            {
                Some(final_text.clone())
            }
            _ => None,
        })
        .unwrap_or_default()
}

fn assert_codex_question_shape(events: &Arc<Mutex<Vec<BerryEvent>>>, idx: usize, session: &str) {
    match &events.lock().unwrap()[idx].payload {
        BerryEventPayload::QuestionRequested { question } => {
            assert_eq!(question.request_id, "q-q-req-1");
            assert_eq!(question.session_id.as_deref(), Some(session));
            assert_eq!(question.turn_id.as_deref(), Some("turn_1"));
            assert_eq!(question.tool_call_id.as_deref(), Some("tool-q"));
            assert_eq!(question.prompt.as_deref(), Some("Pick one"));
            let fields = question.fields.as_ref().expect("fields present");
            assert_eq!(fields["isBlocking"], true);
            let question = &fields["questions"][0];
            assert_eq!(question["id"], "choice");
            assert_eq!(question["prompt"], "Pick one");
            assert_eq!(question["header"], "Choose");
            assert_eq!(question["question"], "Pick one");
            assert_eq!(question["isOther"], false);
            assert_eq!(question["isSecret"], false);
            assert_eq!(question["options"][0]["id"], "A");
            assert_eq!(question["options"][0]["label"], "A");
            assert_eq!(question["options"][1]["id"], "B");
            assert_eq!(question["options"][1]["label"], "B");
        }
        other => panic!("expected question.requested, got {other:?}"),
    }
}

#[tokio::test]
async fn codex_adapter_defer_question_resolved_by_client() {
    let broker = Arc::new(QuestionBroker::new());
    let bin = mock_codex_path();
    let adapter =
        adapters_from_spec(&format!("codex:{bin} --question")).expect("codex spec parses");
    let runner =
        TurnRunner::new("sess-codex-question", Arc::from(adapter)).with_questions(broker.clone());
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

    let requested_idx = wait_for_event(&events, "question.requested", Duration::from_secs(5)).await;
    assert_codex_question_shape(&events, requested_idx, "sess-codex-question");
    assert_eq!(
        events.lock().unwrap()[requested_idx].channel,
        Channel::Control
    );
    // Deferral: no answer before the client decides.
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(find_event(&events, "question.resolved").is_none());
    assert_eq!(broker.pending_count().await, 1);

    let request_id = question_request_id(&events, requested_idx);
    assert_eq!(request_id, "q-q-req-1");
    // A mismatched session must leave the question pending.
    assert!(
        !broker
            .resolve(
                "sess-other",
                &request_id,
                Some(serde_json::json!({"choice": ["B"]}))
            )
            .await
    );
    assert_eq!(broker.pending_count().await, 1);
    assert!(
        broker
            .resolve(
                "sess-codex-question",
                &request_id,
                Some(serde_json::json!({"choice": ["A"]}))
            )
            .await
    );
    let outcome = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("turn completes after question answer")
        .unwrap();
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(outcome.stop_reason.as_deref(), Some("completed"));

    let events = events.lock().unwrap().clone();
    let event_types = types(&events);
    let requested_idx = event_types
        .iter()
        .position(|t| *t == "question.requested")
        .expect("question.requested emitted");
    let resolved_idx = event_types
        .iter()
        .position(|t| *t == "question.resolved")
        .expect("question.resolved emitted");
    assert_eq!(
        requested_idx + 1,
        resolved_idx,
        "resolved right after requested: {event_types:?}"
    );
    match &events[resolved_idx].payload {
        BerryEventPayload::QuestionResolved {
            request_id: rid,
            answers,
        } => {
            assert_eq!(rid, "q-q-req-1");
            assert_eq!(answers, &Some(serde_json::json!({"choice": ["A"]})));
        }
        other => panic!("expected question.resolved, got {other:?}"),
    }
    assert_eq!(events[resolved_idx].channel, Channel::Control);
    assert!(!event_types.contains(&"question.cancelled"));
    assert_eq!(event_types.last(), Some(&"turn.ended"));
    assert_eq!(broker.pending_count().await, 0);
    assert_eq!(
        final_answer_text(&events),
        r#"answer:{"choice":{"answers":["A"]}}"#
    );
    // The mock's original message still settles normally before the answer.
    assert!(
        events.iter().any(|e| matches!(
            &e.payload,
            BerryEventPayload::MessageSettled { final_text, .. } if final_text == "Hello codex"
        )),
        "original message should still settle"
    );
}

#[tokio::test]
async fn codex_adapter_defer_question_declined_by_client() {
    let broker = Arc::new(QuestionBroker::new());
    let bin = mock_codex_path();
    let adapter =
        adapters_from_spec(&format!("codex:{bin} --question")).expect("codex spec parses");
    let runner =
        TurnRunner::new("sess-codex-decline", Arc::from(adapter)).with_questions(broker.clone());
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

    let requested_idx = wait_for_event(&events, "question.requested", Duration::from_secs(5)).await;
    let request_id = question_request_id(&events, requested_idx);
    assert!(
        broker
            .resolve("sess-codex-decline", &request_id, None)
            .await
    );
    let outcome = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("turn completes after decline")
        .unwrap();
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(outcome.stop_reason.as_deref(), Some("completed"));

    let events = events.lock().unwrap().clone();
    let event_types = types(&events);
    let requested_idx = event_types
        .iter()
        .position(|t| *t == "question.requested")
        .unwrap();
    let cancelled_idx = event_types
        .iter()
        .position(|t| *t == "question.cancelled")
        .expect("question.cancelled emitted");
    assert_eq!(requested_idx + 1, cancelled_idx);
    match &events[cancelled_idx].payload {
        BerryEventPayload::QuestionCancelled { request_id, reason } => {
            assert_eq!(request_id, "q-q-req-1");
            assert_eq!(reason.as_deref(), Some("declined"));
        }
        other => panic!("expected question.cancelled, got {other:?}"),
    }
    assert_eq!(events[cancelled_idx].channel, Channel::Control);
    assert!(!event_types.contains(&"question.resolved"));
    assert_eq!(event_types.last(), Some(&"turn.ended"));
    assert_eq!(broker.pending_count().await, 0);
    assert_eq!(final_answer_text(&events), "answer:{}");
}

#[tokio::test]
async fn codex_adapter_question_without_broker_cancels_unavailable() {
    let bin = mock_codex_path();
    let adapter =
        adapters_from_spec(&format!("codex:{bin} --question")).expect("codex spec parses");
    let runner = TurnRunner::new("sess-codex-unavailable", Arc::from(adapter));
    let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
    let sink = events.clone();
    let outcome = tokio::time::timeout(
        Duration::from_secs(5),
        runner.run_prompt(
            "turn_1".to_string(),
            "hi".to_string(),
            None,
            CancellationToken::new(),
            move |ev| sink.lock().unwrap().push(ev),
        ),
    )
    .await
    .expect("turn completes without a question broker");
    assert_eq!(outcome.outcome, "completed");

    let events = events.lock().unwrap().clone();
    let event_types = types(&events);
    let requested_idx = event_types
        .iter()
        .position(|t| *t == "question.requested")
        .expect("question.requested emitted");
    let cancelled_idx = event_types
        .iter()
        .position(|t| *t == "question.cancelled")
        .expect("question.cancelled emitted");
    assert_eq!(requested_idx + 1, cancelled_idx);
    match &events[cancelled_idx].payload {
        BerryEventPayload::QuestionCancelled { request_id, reason } => {
            assert_eq!(request_id, "q-q-req-1");
            assert_eq!(reason.as_deref(), Some("unavailable"));
        }
        other => panic!("expected question.cancelled, got {other:?}"),
    }
    assert!(!event_types.contains(&"question.resolved"));
    assert_eq!(event_types.last(), Some(&"turn.ended"));
    assert_eq!(final_answer_text(&events), "answer:{}");
}

#[tokio::test]
async fn codex_adapter_defer_question_times_out() {
    let broker = Arc::new(QuestionBroker::new());
    let bin = mock_codex_path();
    let adapter = CodexAdapter::from_spec(&format!("codex:{bin} --question"))
        .expect("codex spec parses")
        .with_question_timeout(Duration::from_millis(80));
    let runner =
        TurnRunner::new("sess-codex-q-timeout", Arc::new(adapter)).with_questions(broker.clone());
    let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
    let sink = events.clone();
    let outcome = tokio::time::timeout(
        Duration::from_secs(5),
        runner.run_prompt(
            "turn_1".to_string(),
            "hi".to_string(),
            None,
            CancellationToken::new(),
            move |ev| sink.lock().unwrap().push(ev),
        ),
    )
    .await
    .expect("turn completes after question timeout");
    assert_eq!(outcome.outcome, "completed");

    let events = events.lock().unwrap().clone();
    let event_types = types(&events);
    assert!(!event_types.contains(&"question.resolved"));
    let reason = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::QuestionCancelled { reason, .. } => reason.clone(),
            _ => None,
        })
        .expect("question.cancelled emitted");
    assert_eq!(reason, "timeout");
    assert_eq!(broker.pending_count().await, 0);
    assert_eq!(final_answer_text(&events), "answer:{}");
}

#[tokio::test]
async fn codex_adapter_defer_question_cancels_when_turn_cancelled() {
    let broker = Arc::new(QuestionBroker::new());
    let bin = mock_codex_path();
    let adapter =
        adapters_from_spec(&format!("codex:{bin} --question")).expect("codex spec parses");
    let runner =
        TurnRunner::new("sess-codex-q-cancel", Arc::from(adapter)).with_questions(broker.clone());
    let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
    let token = CancellationToken::new();
    let cancel = token.clone();
    let sink = events.clone();
    let handle = tokio::spawn(async move {
        runner
            .run_prompt(
                "turn_1".to_string(),
                "hi".to_string(),
                None,
                cancel,
                move |ev| sink.lock().unwrap().push(ev),
            )
            .await
    });

    wait_for_event(&events, "question.requested", Duration::from_secs(5)).await;
    token.cancel();
    let outcome = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("cancelled turn finishes promptly")
        .unwrap();
    assert_eq!(outcome.outcome, "cancelled");

    let events = events.lock().unwrap().clone();
    let event_types = types(&events);
    assert!(!event_types.contains(&"question.resolved"));
    let reason = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::QuestionCancelled { reason, .. } => reason.clone(),
            _ => None,
        })
        .expect("question.cancelled emitted");
    assert_eq!(reason, "cancelled");
    assert_eq!(event_types.last(), Some(&"turn.ended"));
    assert_eq!(broker.pending_count().await, 0);
}
