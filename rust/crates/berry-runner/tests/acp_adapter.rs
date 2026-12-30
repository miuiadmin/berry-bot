use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, Origin, SourceKind, StreamKind, ToolKind, ToolStatus,
};
use berry_runner::acp::AcpAdapter;
use berry_runner::claude::ClaudeAdapter;
use berry_runner::config::PermissionMode;
use berry_runner::{AgentAdapter, PermissionBroker, QuestionBroker, TurnRunner};
use tokio_util::sync::CancellationToken;

fn mock_agent_path() -> String {
    if let Some(path) = option_env!("CARGO_BIN_EXE_berry-test-mock-agent")
        && Path::new(path).exists()
    {
        return path.to_string();
    }
    // Fallback: derive from the integration test binary location
    // (`target/debug/deps/<test>-<hash>` → `target/debug/berry-test-mock-agent`).
    let exe = std::env::current_exe().expect("current exe");
    let deps = exe.parent().expect("deps dir");
    let debug = deps.parent().expect("debug dir");
    let candidate = debug.join("berry-test-mock-agent");
    assert!(
        candidate.exists(),
        "mock agent binary not found at {} (run `cargo build --bins -p berry-runner` first)",
        candidate.display()
    );
    candidate.to_string_lossy().to_string()
}

fn types(events: &[BerryEvent]) -> Vec<&'static str> {
    events.iter().map(|e| e.payload.type_name()).collect()
}

fn assert_envelope_invariants(events: &[BerryEvent], session_id: &str) {
    let mut ids = std::collections::HashSet::new();
    let mut last_seq = 0i64;
    let mut last_ts = 0i64;
    for ev in events {
        assert!(
            ev.event_id.starts_with("evt_"),
            "event_id shape: {}",
            ev.event_id
        );
        assert_eq!(ev.event_id.len(), 36);
        assert!(
            ids.insert(ev.event_id.clone()),
            "duplicate event_id {}",
            ev.event_id
        );
        assert_eq!(ev.schema_version, 1);
        assert_eq!(ev.session_id, session_id);
        assert_eq!(ev.seq, None);
        assert_eq!(ev.epoch, None);
        assert_eq!(ev.ingested_at, None);
        assert!(ev.turn_id.is_some());
        assert!(ev.timestamp > 0);
        assert!(ev.timestamp >= last_ts);
        last_ts = ev.timestamp;
        let seq = ev.source_seq.expect("source_seq set");
        assert!(seq > last_seq, "source_seq must be strictly increasing");
        last_seq = seq;
        assert_eq!(ev.source.kind, SourceKind::Agent);
        assert_eq!(ev.source.agent.as_deref(), Some("acp"));
        assert_eq!(ev.source.backend.as_deref(), Some("acp"));
        assert_eq!(ev.source.native_turn_id.as_deref(), Some("turn_1"));
        assert_eq!(ev.origin, Some(Origin::Live));
    }
}

#[tokio::test]
async fn acp_adapter_emits_expected_event_sequence() {
    let adapter = AcpAdapter::new(vec![mock_agent_path()]);
    assert_eq!(adapter.name(), "acp");
    let runner = TurnRunner::new("sess-1", Arc::new(adapter));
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

    assert_eq!(outcome.outcome, "completed");
    assert_eq!(outcome.stop_reason.as_deref(), Some("end_turn"));

    let events = events.lock().unwrap().clone();
    assert_eq!(
        types(&events),
        vec![
            "turn.started",
            "thinking.delta",
            "message.delta",
            "message.delta",
            "thinking.settled",
            "message.settled",
            "tool.started",
            "tool.updated",
            "tool.completed",
            "plan.updated",
            "turn.ended",
        ]
    );
    assert_envelope_invariants(&events, "sess-1");
    assert_eq!(events[0].source_seq, Some(1));
    assert_eq!(events[0].turn_id.as_deref(), Some("turn_1"));

    // Channels follow payload defaults.
    for ev in &events {
        match ev.payload.type_name() {
            "turn.started" | "turn.ended" => assert_eq!(ev.channel, Channel::State),
            _ => assert_eq!(
                ev.channel,
                Channel::Transcript,
                "type {}",
                ev.payload.type_name()
            ),
        }
    }

    match &events[0].payload {
        BerryEventPayload::TurnStarted {
            trigger,
            started_modes,
            model,
            attempt,
        } => {
            assert_eq!(trigger.as_deref(), Some("user_prompt"));
            assert_eq!(*started_modes, None);
            assert_eq!(*model, None);
            assert_eq!(*attempt, None);
        }
        other => panic!("expected turn.started, got {other:?}"),
    }

    // Thinking stream.
    match &events[1].payload {
        BerryEventPayload::ThinkingDelta {
            stream,
            offset,
            delta,
            revision,
        } => {
            assert_eq!(stream.stream_id, "think-turn_1");
            assert_eq!(stream.kind, StreamKind::Reasoning);
            assert_eq!(*offset, 0);
            assert_eq!(delta, "thinking...");
            assert_eq!(*revision, Some(1));
        }
        other => panic!("expected thinking.delta, got {other:?}"),
    }
    match &events[4].payload {
        BerryEventPayload::ThinkingSettled {
            stream,
            item_id,
            final_text,
            supersedes_stream_id,
        } => {
            assert_eq!(stream.stream_id, "think-turn_1");
            assert_eq!(item_id.as_deref(), Some("think-turn_1"));
            assert_eq!(final_text, "thinking...");
            assert_eq!(*supersedes_stream_id, None);
        }
        other => panic!("expected thinking.settled, got {other:?}"),
    }

    // Message stream: two deltas with cumulative offsets then settled.
    match &events[2].payload {
        BerryEventPayload::MessageDelta {
            stream,
            offset,
            delta,
            ..
        } => {
            assert_eq!(stream.stream_id, "msg-turn_1");
            assert_eq!(stream.kind, StreamKind::Text);
            assert_eq!(*offset, 0);
            assert_eq!(delta, "Hello ");
        }
        other => panic!("expected message.delta, got {other:?}"),
    }
    match &events[3].payload {
        BerryEventPayload::MessageDelta { offset, delta, .. } => {
            assert_eq!(*offset, 6);
            assert_eq!(delta, "world");
        }
        other => panic!("expected message.delta, got {other:?}"),
    }
    match &events[5].payload {
        BerryEventPayload::MessageSettled {
            stream,
            item_id,
            final_text,
            supersedes_stream_id,
        } => {
            assert_eq!(stream.stream_id, "msg-turn_1");
            assert_eq!(item_id.as_deref(), Some("msg-turn_1"));
            assert_eq!(final_text, "Hello world");
            assert_eq!(*supersedes_stream_id, None);
        }
        other => panic!("expected message.settled, got {other:?}"),
    }

    // Tool lifecycle.
    let started = match &events[6].payload {
        BerryEventPayload::ToolStarted { tool } => tool.clone(),
        other => panic!("expected tool.started, got {other:?}"),
    };
    assert_eq!(started.call_id, "tool-1");
    assert_eq!(started.native_call_id.as_deref(), Some("tool-1"));
    assert_eq!(started.name.as_deref(), Some("read_file"));
    assert_eq!(started.title.as_deref(), Some("read_file"));
    assert_eq!(started.kind, ToolKind::Read);
    assert_eq!(started.status, ToolStatus::Pending);
    assert_eq!(started.input, Some(serde_json::json!({"path": "a.txt"})));
    assert_eq!(events[6].source.native_item_id.as_deref(), Some("tool-1"));

    let updated = match &events[7].payload {
        BerryEventPayload::ToolUpdated { tool } => tool.clone(),
        other => panic!("expected tool.updated, got {other:?}"),
    };
    assert_eq!(updated.call_id, "tool-1");
    assert_eq!(updated.status, ToolStatus::InProgress);
    // Missing fields in tool_call_update carry over from the stored record.
    assert_eq!(updated.title.as_deref(), Some("read_file"));
    assert_eq!(updated.kind, ToolKind::Read);
    assert_eq!(updated.input, Some(serde_json::json!({"path": "a.txt"})));

    let completed = match &events[8].payload {
        BerryEventPayload::ToolCompleted { tool } => tool.clone(),
        other => panic!("expected tool.completed, got {other:?}"),
    };
    assert_eq!(completed.call_id, "tool-1");
    assert_eq!(completed.status, ToolStatus::Completed);
    assert_eq!(completed.output, Some(serde_json::json!("content")));
    assert_eq!(completed.title.as_deref(), Some("read_file"));

    // Plan.
    match &events[9].payload {
        BerryEventPayload::PlanUpdated { plan } => {
            assert_eq!(plan.plan_id, "acp-plan-sess-1");
            assert_eq!(plan.kind.as_deref(), Some("todo_list"));
            assert_eq!(plan.status, None);
            assert_eq!(plan.markdown, None);
            assert_eq!(plan.source, None);
            let entries = plan.entries.as_ref().expect("entries present");
            assert_eq!(entries.len(), 2);
            let expected = [
                ("step 1", Some("completed"), Some("high")),
                ("step 2", Some("pending"), Some("medium")),
            ];
            for (entry, (content, status, priority)) in entries.iter().zip(expected) {
                assert_eq!(entry.content, content);
                assert_eq!(entry.status.as_deref(), status);
                assert_eq!(entry.priority.as_deref(), priority);
                assert_eq!(entry.id, None);
                assert_eq!(entry.active_form, None);
            }
        }
        other => panic!("expected plan.updated, got {other:?}"),
    }

    // Turn end.
    // The turn produced a text reply ("Hello world"), so no
    // "ended without a reply" notice is emitted (the earlier thinking/tool
    // events must not erase that reply — Constitution G7).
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
            assert_eq!(stop_reason.as_deref(), Some("end_turn"));
            assert_eq!(*num_turns, None);
            assert!(duration_ms.is_some());
            assert_eq!(*error, None);
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }
}

/// An image the agent shows in its answer (dsh-parity-7): the bare ACP block
/// and the one dsh wraps each become an `artifact.image` carrying the bytes
/// inline, for the hub to keep as a file; a block that only names a URL is
/// dropped, as the old launcher dropped it.
#[tokio::test]
async fn an_image_in_the_agents_answer_becomes_an_inline_artifact_image() {
    use base64::Engine as _;
    for flag in ["--image", "--image-wrapped"] {
        let adapter = AcpAdapter::new(vec![mock_agent_path(), flag.to_string()]);
        let runner = TurnRunner::new("sess-image", Arc::new(adapter));
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        runner
            .run_prompt(
                "turn_1".to_string(),
                "hi".to_string(),
                None,
                CancellationToken::new(),
                move |ev| sink.lock().unwrap().push(ev),
            )
            .await;
        let events = events.lock().unwrap().clone();
        let images: Vec<&BerryEvent> = events
            .iter()
            .filter(|e| matches!(e.payload, BerryEventPayload::ArtifactImage { .. }))
            .collect();
        assert_eq!(
            images.len(),
            1,
            "{flag}: one image, the URL-only block dropped"
        );
        match &images[0].payload {
            BerryEventPayload::ArtifactImage {
                image_id,
                mime_type,
                source,
                status,
                ..
            } => {
                assert!(image_id.starts_with("img_"), "{flag}");
                assert_eq!(mime_type.as_deref(), Some("image/png"), "{flag}");
                assert_eq!(status.as_deref(), Some("inline"), "{flag}");
                let source = source.as_ref().expect("the bytes ride inline");
                assert_eq!(source["type"], "base64", "{flag}");
                assert_eq!(source["media_type"], "image/png", "{flag}");
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(source["data"].as_str().expect("base64 data"))
                    .expect("the image decodes");
                assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n", "{flag}: a PNG");
            }
            other => unreachable!("{other:?}"),
        }
        assert_eq!(events.last().unwrap().payload.type_name(), "turn.ended");
    }
}

#[tokio::test]
async fn acp_adapter_cancel_mid_turn_returns_cancelled() {
    let adapter = AcpAdapter::new(vec![
        mock_agent_path(),
        "--delay-ms".to_string(),
        "50".to_string(),
    ]);
    let runner = Arc::new(TurnRunner::new("sess-cancel", Arc::new(adapter)));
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

    tokio::time::sleep(Duration::from_millis(150)).await;
    token.cancel();
    let outcome = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("cancelled turn should finish promptly")
        .unwrap();

    assert_eq!(outcome.outcome, "cancelled");
    assert_eq!(outcome.stop_reason.as_deref(), Some("cancelled"));
    assert!(outcome.error.is_none());

    let events = events.lock().unwrap().clone();
    let event_types = types(&events);
    assert_eq!(event_types.first(), Some(&"turn.started"));
    assert_eq!(event_types.last(), Some(&"turn.ended"));
    assert!(
        !event_types.contains(&"plan.updated"),
        "turn was cancelled before plan update; got {event_types:?}"
    );
    match &events.last().unwrap().payload {
        BerryEventPayload::TurnEnded { outcome, error, .. } => {
            assert_eq!(outcome, "cancelled");
            assert_eq!(*error, None);
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }
}

#[tokio::test]
async fn acp_adapter_spawn_failure_emits_error_and_fails() {
    let adapter = AcpAdapter::new(vec![
        "/definitely/not/a/real/berry-agent-binary".to_string(),
    ]);
    let runner = TurnRunner::new("sess-err", Arc::new(adapter));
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
    assert_eq!(outcome.outcome, "failed");
    assert!(outcome.error.is_some());
    let events = events.lock().unwrap().clone();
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

#[test]
fn claude_adapter_spec_name_and_command_override() {
    let adapter = ClaudeAdapter::from_spec("claude");
    assert_eq!(adapter.name(), "claude");
    assert!(!adapter.command().is_empty());
}

#[tokio::test]
async fn acp_adapter_auto_allows_permission_request() {
    let adapter = AcpAdapter::with_permission_mode(
        vec![mock_agent_path(), "--permission".to_string()],
        PermissionMode::Auto,
    );
    assert_eq!(adapter.permission_mode(), PermissionMode::Auto);
    let runner = TurnRunner::new("sess-perm", Arc::new(adapter));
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
    assert_eq!(outcome.outcome, "completed");

    let events = events.lock().unwrap().clone();
    let event_types = types(&events);
    let requested_idx = event_types
        .iter()
        .position(|t| *t == "permission.requested")
        .expect("permission.requested emitted");
    let resolved_idx = event_types
        .iter()
        .position(|t| *t == "permission.resolved")
        .expect("permission.resolved emitted");
    assert!(
        requested_idx + 1 == resolved_idx,
        "resolved right after requested: {event_types:?}"
    );

    match &events[requested_idx].payload {
        BerryEventPayload::PermissionRequested { request } => {
            assert_eq!(request.request_id, "perm-perm-req-1");
            assert_eq!(request.session_id.as_deref(), Some("sess-perm"));
            assert_eq!(request.turn_id.as_deref(), Some("turn_1"));
            assert_eq!(request.tool_call_id.as_deref(), Some("tool-1"));
            assert_eq!(request.kind.as_deref(), Some("approval"));
            assert_eq!(request.title.as_deref(), Some("write_file"));
            assert_eq!(request.input, Some(serde_json::json!({"path": "x.txt"})));
            let ids: Vec<&str> = request
                .options
                .iter()
                .map(|o| o.option_id.as_str())
                .collect();
            assert_eq!(ids, vec!["reject", "allow"]);
        }
        other => panic!("expected permission.requested, got {other:?}"),
    }
    match &events[resolved_idx].payload {
        BerryEventPayload::PermissionResolved {
            request_id,
            option_id,
            outcome,
            resolved_by,
        } => {
            assert_eq!(request_id, "perm-perm-req-1");
            assert_eq!(option_id.as_deref(), Some("allow"));
            assert_eq!(outcome, "selected");
            assert_eq!(resolved_by.as_deref(), Some("runner_auto"));
        }
        other => panic!("expected permission.resolved, got {other:?}"),
    }
    assert_eq!(events[requested_idx].channel, Channel::Control);
    assert_eq!(events[resolved_idx].channel, Channel::Control);
    // Mock agent only proceeds with the turn after receiving our auto-allow response.
    assert!(event_types.contains(&"message.settled"));
}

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

fn permission_request_id(events: &Arc<Mutex<Vec<BerryEvent>>>, idx: usize) -> String {
    match &events.lock().unwrap()[idx].payload {
        BerryEventPayload::PermissionRequested { request } => request.request_id.clone(),
        other => panic!("expected permission.requested, got {other:?}"),
    }
}

#[tokio::test]
async fn acp_adapter_defer_permission_resolved_by_client() {
    let broker = Arc::new(PermissionBroker::new());
    let adapter = AcpAdapter::with_permission_mode(
        vec![mock_agent_path(), "--permission".to_string()],
        PermissionMode::Defer,
    );
    assert_eq!(adapter.permission_mode(), PermissionMode::Defer);
    let runner = TurnRunner::new("sess-defer", Arc::new(adapter)).with_permissions(broker.clone());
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

    let requested_idx =
        wait_for_event(&events, "permission.requested", Duration::from_secs(5)).await;
    let request_id = permission_request_id(&events, requested_idx);
    assert_eq!(request_id, "perm-perm-req-1");
    match &events.lock().unwrap()[requested_idx].payload {
        BerryEventPayload::PermissionRequested { request } => {
            assert_eq!(request.session_id.as_deref(), Some("sess-defer"));
            assert_eq!(request.turn_id.as_deref(), Some("turn_1"));
            assert_eq!(request.tool_call_id.as_deref(), Some("tool-1"));
            assert_eq!(request.kind.as_deref(), Some("approval"));
            assert_eq!(request.title.as_deref(), Some("write_file"));
            assert_eq!(request.input, Some(serde_json::json!({"path": "x.txt"})));
            let ids: Vec<&str> = request
                .options
                .iter()
                .map(|o| o.option_id.as_str())
                .collect();
            assert_eq!(ids, vec!["reject", "allow"]);
        }
        other => panic!("expected permission.requested, got {other:?}"),
    }
    // Defer mode must not answer before the client decides.
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(
        find_event(&events, "permission.resolved").is_none(),
        "defer mode resolved without a client decision"
    );
    assert_eq!(broker.pending_count().await, 1);
    // A decision addressed to another session must not resolve this waiter.
    assert!(
        !broker
            .resolve("sess-other", &request_id, Some("deny".into()), None)
            .await
    );
    assert_eq!(broker.pending_count().await, 1);

    assert!(
        broker
            .resolve("sess-defer", &request_id, Some("allow".into()), None)
            .await
    );
    let outcome = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("turn completes after decision")
        .unwrap();
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(outcome.stop_reason.as_deref(), Some("end_turn"));

    let events = events.lock().unwrap().clone();
    let event_types = types(&events);
    let requested_idx = event_types
        .iter()
        .position(|t| *t == "permission.requested")
        .expect("permission.requested emitted");
    let resolved_idx = event_types
        .iter()
        .position(|t| *t == "permission.resolved")
        .expect("permission.resolved emitted");
    assert_eq!(
        requested_idx + 1,
        resolved_idx,
        "resolved right after requested: {event_types:?}"
    );
    match &events[resolved_idx].payload {
        BerryEventPayload::PermissionResolved {
            request_id: rid,
            option_id,
            outcome,
            resolved_by,
        } => {
            assert_eq!(rid, "perm-perm-req-1");
            assert_eq!(option_id.as_deref(), Some("allow"));
            assert_eq!(outcome, "selected");
            assert_eq!(resolved_by.as_deref(), Some("client"));
        }
        other => panic!("expected permission.resolved, got {other:?}"),
    }
    assert_eq!(events[resolved_idx].channel, Channel::Control);
    assert!(!event_types.contains(&"permission.cancelled"));
    assert!(event_types.contains(&"message.settled"));
    assert_eq!(event_types.last(), Some(&"turn.ended"));
    assert_eq!(broker.pending_count().await, 0);
}

#[tokio::test]
async fn acp_adapter_defer_permission_cancelled_decision() {
    let broker = Arc::new(PermissionBroker::new());
    let adapter = AcpAdapter::new(vec![mock_agent_path(), "--permission".to_string()]);
    assert_eq!(adapter.permission_mode(), PermissionMode::Defer);
    let runner = TurnRunner::new("sess-deny", Arc::new(adapter)).with_permissions(broker.clone());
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

    let requested_idx =
        wait_for_event(&events, "permission.requested", Duration::from_secs(5)).await;
    let request_id = permission_request_id(&events, requested_idx);
    assert!(
        broker
            .resolve(
                "sess-deny",
                &request_id,
                None,
                Some(serde_json::json!({"reason": "user_denied"}))
            )
            .await
    );
    let outcome = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("turn completes after cancellation decision")
        .unwrap();
    // The mock agent ignores the decision value and finishes the turn.
    assert_eq!(outcome.outcome, "completed");

    let events = events.lock().unwrap().clone();
    let event_types = types(&events);
    let requested_idx = event_types
        .iter()
        .position(|t| *t == "permission.requested")
        .unwrap();
    let cancelled_idx = event_types
        .iter()
        .position(|t| *t == "permission.cancelled")
        .expect("permission.cancelled emitted");
    assert_eq!(requested_idx + 1, cancelled_idx);
    match &events[cancelled_idx].payload {
        BerryEventPayload::PermissionCancelled { request_id, reason } => {
            assert_eq!(request_id, "perm-perm-req-1");
            assert_eq!(reason.as_deref(), Some("user_denied"));
        }
        other => panic!("expected permission.cancelled, got {other:?}"),
    }
    assert_eq!(events[cancelled_idx].channel, Channel::Control);
    assert!(!event_types.contains(&"permission.resolved"));
    assert_eq!(event_types.last(), Some(&"turn.ended"));
}

#[tokio::test]
async fn acp_adapter_defer_permission_invalid_option_cancels() {
    let broker = Arc::new(PermissionBroker::new());
    let adapter = AcpAdapter::new(vec![mock_agent_path(), "--permission".to_string()]);
    let runner =
        TurnRunner::new("sess-invalid", Arc::new(adapter)).with_permissions(broker.clone());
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
    let requested_idx =
        wait_for_event(&events, "permission.requested", Duration::from_secs(5)).await;
    let request_id = permission_request_id(&events, requested_idx);
    assert!(
        broker
            .resolve(
                "sess-invalid",
                &request_id,
                Some("does_not_exist".into()),
                None
            )
            .await
    );
    let outcome = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("turn completes")
        .unwrap();
    assert_eq!(outcome.outcome, "completed");

    let events = events.lock().unwrap().clone();
    let event_types = types(&events);
    assert!(!event_types.contains(&"permission.resolved"));
    let cancelled = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::PermissionCancelled { reason, .. } => Some(reason.clone()),
            _ => None,
        })
        .expect("permission.cancelled emitted");
    assert_eq!(cancelled.as_deref(), Some("invalid_option"));
}

#[tokio::test]
async fn acp_adapter_defer_permission_times_out() {
    let broker = Arc::new(PermissionBroker::new());
    let adapter = AcpAdapter::new(vec![mock_agent_path(), "--permission".to_string()])
        .with_permission_timeout(Duration::from_millis(80));
    let runner =
        TurnRunner::new("sess-timeout", Arc::new(adapter)).with_permissions(broker.clone());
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
    .expect("turn completes after permission timeout");
    assert_eq!(outcome.outcome, "completed");

    let events = events.lock().unwrap().clone();
    let event_types = types(&events);
    assert!(!event_types.contains(&"permission.resolved"));
    let reason = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::PermissionCancelled { reason, .. } => reason.clone(),
            _ => None,
        })
        .expect("permission.cancelled emitted");
    assert_eq!(reason, "timeout");
    assert_eq!(broker.pending_count().await, 0);
}

#[tokio::test]
async fn acp_adapter_defer_permission_cancels_when_turn_cancelled() {
    let broker = Arc::new(PermissionBroker::new());
    let adapter = AcpAdapter::new(vec![
        mock_agent_path(),
        "--permission".to_string(),
        "--delay-ms".to_string(),
        "10".to_string(),
    ]);
    let runner =
        TurnRunner::new("sess-turncancel", Arc::new(adapter)).with_permissions(broker.clone());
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

    wait_for_event(&events, "permission.requested", Duration::from_secs(5)).await;
    token.cancel();
    let outcome = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("cancelled turn finishes promptly")
        .unwrap();
    assert_eq!(outcome.outcome, "cancelled");

    let events = events.lock().unwrap().clone();
    let event_types = types(&events);
    assert!(!event_types.contains(&"permission.resolved"));
    let reason = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::PermissionCancelled { reason, .. } => reason.clone(),
            _ => None,
        })
        .expect("permission.cancelled emitted");
    assert_eq!(reason, "cancelled");
    assert_eq!(event_types.last(), Some(&"turn.ended"));
    assert_eq!(broker.pending_count().await, 0);
}

// ---------------------------------------------------------------------------
// Question / elicitation round-trip tests (`--question` mock agent)
// ---------------------------------------------------------------------------

fn question_request_id(events: &Arc<Mutex<Vec<BerryEvent>>>, idx: usize) -> String {
    match &events.lock().unwrap()[idx].payload {
        BerryEventPayload::QuestionRequested { question } => question.request_id.clone(),
        other => panic!("expected question.requested, got {other:?}"),
    }
}

fn final_message_text(events: &[BerryEvent]) -> String {
    events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::MessageSettled { final_text, .. } => Some(final_text.clone()),
            _ => None,
        })
        .unwrap_or_default()
}

fn assert_question_request_shape(events: &Arc<Mutex<Vec<BerryEvent>>>, idx: usize, session: &str) {
    match &events.lock().unwrap()[idx].payload {
        BerryEventPayload::QuestionRequested { question } => {
            assert_eq!(question.request_id, "q-q-req-1");
            assert_eq!(question.session_id.as_deref(), Some(session));
            assert_eq!(question.turn_id.as_deref(), Some("turn_1"));
            assert_eq!(question.tool_call_id.as_deref(), Some("tool-q"));
            assert_eq!(question.prompt.as_deref(), Some("Pick one"));
            let fields = question.fields.as_ref().expect("fields present");
            assert_eq!(fields["type"], "object");
            assert_eq!(fields["properties"]["choice"]["type"], "string");
            assert_eq!(fields["properties"]["choice"]["title"], "Pick one");
            let one_of = fields["properties"]["choice"]["oneOf"]
                .as_array()
                .expect("oneOf options");
            assert_eq!(one_of.len(), 2);
            assert_eq!(one_of[0]["const"], "A");
            assert_eq!(one_of[1]["const"], "B");
        }
        other => panic!("expected question.requested, got {other:?}"),
    }
}

#[tokio::test]
async fn acp_adapter_defer_question_resolved_by_client() {
    let broker = Arc::new(QuestionBroker::new());
    let adapter = AcpAdapter::new(vec![mock_agent_path(), "--question".to_string()]);
    let runner = TurnRunner::new("sess-question", Arc::new(adapter)).with_questions(broker.clone());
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
    assert_question_request_shape(&events, requested_idx, "sess-question");
    assert_eq!(
        events.lock().unwrap()[requested_idx].channel,
        Channel::Control
    );
    // Deferral: no answer before the client decides.
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(find_event(&events, "question.resolved").is_none());
    assert_eq!(broker.pending_count().await, 1);

    let request_id = question_request_id(&events, requested_idx);
    // A mismatched session must leave the question pending.
    assert!(
        !broker
            .resolve(
                "sess-other",
                &request_id,
                Some(serde_json::json!({"choice": "B"}))
            )
            .await
    );
    assert_eq!(broker.pending_count().await, 1);
    assert!(
        broker
            .resolve(
                "sess-question",
                &request_id,
                Some(serde_json::json!({"choice": "A"}))
            )
            .await
    );
    let outcome = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("turn completes after question answer")
        .unwrap();
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(outcome.stop_reason.as_deref(), Some("end_turn"));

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
            assert_eq!(answers, &Some(serde_json::json!({"choice": "A"})));
        }
        other => panic!("expected question.resolved, got {other:?}"),
    }
    assert_eq!(events[resolved_idx].channel, Channel::Control);
    assert!(!event_types.contains(&"question.cancelled"));
    assert_eq!(event_types.last(), Some(&"turn.ended"));
    assert_eq!(broker.pending_count().await, 0);
    let final_text = final_message_text(&events);
    assert!(
        final_text.contains("answer:accept:{\"choice\":\"A\"}"),
        "mock should have received the accepted answer; final text: {final_text:?}"
    );
}

#[tokio::test]
async fn acp_adapter_defer_question_declined_by_client() {
    let broker = Arc::new(QuestionBroker::new());
    let adapter = AcpAdapter::new(vec![mock_agent_path(), "--question".to_string()]);
    let runner = TurnRunner::new("sess-decline", Arc::new(adapter)).with_questions(broker.clone());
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
    assert!(broker.resolve("sess-decline", &request_id, None).await);
    let outcome = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("turn completes after decline")
        .unwrap();
    assert_eq!(outcome.outcome, "completed");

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
    let final_text = final_message_text(&events);
    assert!(
        final_text.contains("answer:decline"),
        "mock should have received a decline; final text: {final_text:?}"
    );
}

#[tokio::test]
async fn acp_adapter_question_without_broker_cancels_unavailable() {
    let adapter = AcpAdapter::new(vec![mock_agent_path(), "--question".to_string()]);
    let runner = TurnRunner::new("sess-unavailable", Arc::new(adapter));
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
    let final_text = final_message_text(&events);
    assert!(
        final_text.contains("answer:cancel"),
        "mock should have received a cancel; final text: {final_text:?}"
    );
}

#[tokio::test]
async fn acp_adapter_defer_question_times_out() {
    let broker = Arc::new(QuestionBroker::new());
    let adapter = AcpAdapter::new(vec![mock_agent_path(), "--question".to_string()])
        .with_question_timeout(Duration::from_millis(80));
    let runner =
        TurnRunner::new("sess-q-timeout", Arc::new(adapter)).with_questions(broker.clone());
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
    let final_text = final_message_text(&events);
    assert!(
        final_text.contains("answer:decline"),
        "mock should have received a decline on timeout; final text: {final_text:?}"
    );
}

#[tokio::test]
async fn acp_adapter_defer_question_cancels_when_turn_cancelled() {
    let broker = Arc::new(QuestionBroker::new());
    let adapter = AcpAdapter::new(vec![mock_agent_path(), "--question".to_string()]);
    let runner = TurnRunner::new("sess-q-cancel", Arc::new(adapter)).with_questions(broker.clone());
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

#[tokio::test]
async fn acp_adapter_an_always_allow_answers_later_turns_and_the_valve_is_what_auto_still_asks() {
    // One turn of the mock agent asking to edit `path`; `answer` is what the
    // client decides when asked; answers what was asked and how it was resolved.
    let run = |mode: PermissionMode,
               path: &'static str,
               always: bool,
               answer: Option<&'static str>| {
        let broker = broker_clone();
        let mut args = vec![
            mock_agent_path(),
            "--permission".to_string(),
            "--permission-path".to_string(),
            path.to_string(),
        ];
        if always {
            args.push("--permission-allow-always".to_string());
        }
        let adapter = AcpAdapter::with_permission_mode(args, mode);
        let runner =
            TurnRunner::new("sess-rules-acp", Arc::new(adapter)).with_permissions(broker.clone());
        let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
        let sink = events.clone();
        async move {
            let outcome = runner
                .run_prompt(
                    "turn_1".to_string(),
                    "hi".to_string(),
                    None,
                    CancellationToken::new(),
                    move |ev| {
                        if let BerryEventPayload::PermissionRequested { request } = &ev.payload {
                            let broker = broker.clone();
                            let session = ev.session_id.clone();
                            let request_id = request.request_id.clone();
                            let answer = answer.map(str::to_string);
                            tokio::spawn(async move {
                                let _ = broker.resolve(&session, &request_id, answer, None).await;
                            });
                        }
                        sink.lock().unwrap().push(ev);
                    },
                )
                .await;
            let events = events.lock().unwrap().clone();
            let requested = events
                .iter()
                .filter(|e| e.payload.type_name() == "permission.requested")
                .count();
            let resolved_by = events.iter().find_map(|e| match &e.payload {
                BerryEventPayload::PermissionResolved { resolved_by, .. } => resolved_by.clone(),
                _ => None,
            });
            (outcome.outcome, requested, resolved_by)
        }
    };
    // The broker is one for the whole session: its rules outlive each turn.
    static BROKER: std::sync::OnceLock<Arc<PermissionBroker>> = std::sync::OnceLock::new();
    fn broker_clone() -> Arc<PermissionBroker> {
        BROKER
            .get_or_init(|| Arc::new(PermissionBroker::new()))
            .clone()
    }

    // Asked, and the person says always.
    let (outcome, requested, resolved_by) = run(
        PermissionMode::Defer,
        "~/code/app/src/a.rs",
        true,
        Some("allow"),
    )
    .await;
    assert_eq!(
        (outcome.as_str(), requested, resolved_by.as_deref()),
        ("completed", 1, Some("client"))
    );

    // The same exact file in a later turn: not asked, answered by the rule.
    let (outcome, requested, resolved_by) =
        run(PermissionMode::Defer, "~/code/app/src/a.rs", false, None).await;
    assert_eq!(
        (outcome.as_str(), requested, resolved_by.as_deref()),
        ("completed", 0, Some("rule"))
    );

    // Another file or directory is not what was allowed: asked.
    let (outcome, requested, _) = run(
        PermissionMode::Defer,
        "~/code/app/src/deep/b.rs",
        false,
        Some("reject"),
    )
    .await;
    assert_eq!((outcome.as_str(), requested), ("completed", 1));

    // Another directory is not what was allowed: asked.
    let (outcome, requested, _) = run(
        PermissionMode::Defer,
        "~/code/other/c.rs",
        false,
        Some("reject"),
    )
    .await;
    assert_eq!((outcome.as_str(), requested), ("completed", 1));

    // The valve: an edit to a credential is asked every time, "always" leaves nothing behind for it.
    let (_, requested, _) = run(
        PermissionMode::Defer,
        "~/.aws/credentials",
        true,
        Some("allow"),
    )
    .await;
    assert_eq!(requested, 1);
    let (_, requested, _) = run(
        PermissionMode::Defer,
        "~/.aws/credentials",
        false,
        Some("reject"),
    )
    .await;
    assert_eq!(
        requested, 1,
        "asked again: nothing was recorded for a guarded request"
    );

    // `auto` mode answers itself what is not guarded, and asks what is.
    let (_, requested, resolved_by) =
        run(PermissionMode::Auto, "~/code/app/d.md", false, None).await;
    assert_eq!(
        (requested, resolved_by.as_deref()),
        (1, Some("runner_auto"))
    );
    let (_, requested, resolved_by) =
        run(PermissionMode::Auto, "~/.ssh/config", false, Some("reject")).await;
    assert_eq!((requested, resolved_by.as_deref()), (1, Some("client")));
}
