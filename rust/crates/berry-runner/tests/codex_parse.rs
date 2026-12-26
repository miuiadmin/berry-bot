use berry_protocol::{BerryEventPayload, Channel, StreamKind, ToolKind, ToolStatus};
use berry_runner::AdapterEvent;
use berry_runner::codex::{
    CodexQuestionMethod, CodexTurnState, build_codex_question_record,
    codex_question_answer_response, codex_question_cancel_response, codex_question_cancelled_event,
    codex_question_method, codex_question_requested_event, codex_question_resolved_event,
    flush_codex_streams, outcome_from_state, parse_codex_notification,
};
use serde_json::{Value, json};

fn parse(method: &str, params: Value, state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    parse_codex_notification(method, &params, state)
}

#[test]
fn message_and_reasoning_streams_fixture() {
    let mut state = CodexTurnState::new("turn_1");
    let started = parse(
        "turn/started",
        json!({"threadId": "th-1", "turn": {"id": "turn-abc", "status": "inProgress"}}),
        &mut state,
    );
    assert!(started.is_empty(), "turn.started is emitted by TurnRunner");
    assert_eq!(state.thread_id.as_deref(), Some("th-1"));
    assert_eq!(state.native_turn_id.as_deref(), Some("turn-abc"));

    // --- agent message deltas accumulate with character offsets ---
    let first = parse(
        "item/agentMessage/delta",
        json!({"threadId": "th-1", "turnId": "turn-abc", "itemId": "msg-1", "delta": "Hel"}),
        &mut state,
    );
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].native_item_id.as_deref(), Some("msg-1"));
    assert_eq!(first[0].native_turn_id.as_deref(), Some("turn-abc"));
    match &first[0].payload {
        BerryEventPayload::MessageDelta {
            stream,
            offset,
            delta,
            revision,
        } => {
            assert_eq!(stream.stream_id, "msg-turn_1");
            assert_eq!(stream.kind, StreamKind::Text);
            assert_eq!(*offset, 0);
            assert_eq!(delta, "Hel");
            assert_eq!(*revision, Some(1));
        }
        other => panic!("expected message.delta, got {other:?}"),
    }

    let second = parse(
        "item/agentMessage/delta",
        json!({"itemId": "msg-1", "delta": "lo"}),
        &mut state,
    );
    assert_eq!(second.len(), 1);
    match &second[0].payload {
        BerryEventPayload::MessageDelta { offset, delta, .. } => {
            assert_eq!(*offset, 3);
            assert_eq!(delta, "lo");
        }
        other => panic!("expected message.delta, got {other:?}"),
    }

    // Duplicate delta for the same item is dropped (legacy converter parity).
    let duplicate = parse(
        "item/agentMessage/delta",
        json!({"itemId": "msg-1", "delta": "lo"}),
        &mut state,
    );
    assert!(duplicate.is_empty());

    // --- completed agentMessage settles the stream ---
    let settled = parse(
        "item/completed",
        json!({
            "threadId": "th-1",
            "turnId": "turn-abc",
            "item": {"id": "msg-1", "type": "agentMessage", "text": "Hello"}
        }),
        &mut state,
    );
    assert_eq!(settled.len(), 1);
    assert_eq!(settled[0].native_item_id.as_deref(), Some("msg-1"));
    match &settled[0].payload {
        BerryEventPayload::MessageSettled {
            stream,
            item_id,
            final_text,
            supersedes_stream_id,
        } => {
            assert_eq!(stream.stream_id, "msg-turn_1");
            assert_eq!(item_id.as_deref(), Some("msg-turn_1"));
            assert_eq!(final_text, "Hello");
            assert_eq!(*supersedes_stream_id, None);
        }
        other => panic!("expected message.settled, got {other:?}"),
    }
    // Repeated completion for the same item is deduplicated.
    let repeated = parse(
        "item/completed",
        json!({"item": {"id": "msg-1", "type": "AgentMessage", "text": "Hello"}}),
        &mut state,
    );
    assert!(repeated.is_empty());

    // --- reasoning summary/text deltas then completed summary ---
    let think1 = parse(
        "item/reasoning/summaryTextDelta",
        json!({"itemId": "r-1", "delta": "step "}),
        &mut state,
    );
    assert_eq!(think1.len(), 1);
    assert_eq!(think1[0].native_item_id.as_deref(), Some("r-1"));
    match &think1[0].payload {
        BerryEventPayload::ThinkingDelta {
            stream,
            offset,
            delta,
            ..
        } => {
            assert_eq!(stream.stream_id, "think-turn_1");
            assert_eq!(stream.kind, StreamKind::Reasoning);
            assert_eq!(*offset, 0);
            assert_eq!(delta, "step ");
        }
        other => panic!("expected thinking.delta, got {other:?}"),
    }
    let think2 = parse(
        "item/reasoning/textDelta",
        json!({"itemId": "r-1", "delta": "1"}),
        &mut state,
    );
    assert_eq!(think2.len(), 1);
    match &think2[0].payload {
        BerryEventPayload::ThinkingDelta { offset, delta, .. } => {
            assert_eq!(*offset, 5);
            assert_eq!(delta, "1");
        }
        other => panic!("expected thinking.delta, got {other:?}"),
    }
    let think_done = parse(
        "item/completed",
        json!({
            "threadId": "th-1",
            "turnId": "turn-abc",
            "item": {"id": "r-1", "type": "reasoning", "summary_text": ["step 1"]}
        }),
        &mut state,
    );
    assert_eq!(think_done.len(), 1);
    match &think_done[0].payload {
        BerryEventPayload::ThinkingSettled {
            stream,
            item_id,
            final_text,
            ..
        } => {
            assert_eq!(stream.stream_id, "think-turn_1");
            assert_eq!(item_id.as_deref(), Some("think-turn_1"));
            assert_eq!(final_text, "step 1");
        }
        other => panic!("expected thinking.settled, got {other:?}"),
    }
    let think_repeated = parse(
        "item/completed",
        json!({"item": {"id": "r-1", "type": "Reasoning", "summary_text": ["step 1"]}}),
        &mut state,
    );
    assert!(think_repeated.is_empty());

    // Everything is settled: flushing produces nothing.
    assert!(flush_codex_streams(&mut state).is_empty());
}

#[test]
fn command_execution_tool_fixture() {
    let mut state = CodexTurnState::new("turn_1");
    let _ = parse(
        "turn/started",
        json!({"threadId": "th-1", "turn": {"id": "turn-abc"}}),
        &mut state,
    );

    let started = parse(
        "item/started",
        json!({
            "threadId": "th-1",
            "turnId": "turn-abc",
            "item": {
                "id": "cmd-1",
                "type": "commandExecution",
                "command": ["echo", "hi"],
                "cwd": "/repo"
            }
        }),
        &mut state,
    );
    assert_eq!(started.len(), 1);
    assert_eq!(started[0].native_item_id.as_deref(), Some("cmd-1"));
    match &started[0].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "cmd-1");
            assert_eq!(tool.native_call_id.as_deref(), Some("cmd-1"));
            assert_eq!(tool.name.as_deref(), Some("command_execution"));
            assert_eq!(tool.native_name.as_deref(), Some("commandExecution"));
            assert_eq!(tool.title.as_deref(), Some("echo hi"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(
                tool.input,
                Some(json!({"command": "echo hi", "cwd": "/repo"}))
            );
        }
        other => panic!("expected tool.started, got {other:?}"),
    }

    let out1 = parse(
        "item/commandExecution/outputDelta",
        json!({"itemId": "cmd-1", "delta": "hi\n"}),
        &mut state,
    );
    assert_eq!(out1.len(), 1);
    match &out1[0].payload {
        BerryEventPayload::ToolOutput { tool } => {
            assert_eq!(tool.call_id, "cmd-1");
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(tool.output, Some(json!("hi\n")));
            assert_eq!(tool.kind, ToolKind::Execute);
        }
        other => panic!("expected tool.output, got {other:?}"),
    }
    let out2 = parse(
        "item/commandExecution/outputDelta",
        json!({"itemId": "cmd-1", "delta": "done\n"}),
        &mut state,
    );
    assert_eq!(out2.len(), 1);
    match &out2[0].payload {
        BerryEventPayload::ToolOutput { tool } => {
            assert_eq!(tool.output, Some(json!("hi\ndone\n")));
        }
        other => panic!("expected tool.output, got {other:?}"),
    }
    // Duplicate output delta is dropped.
    let dup = parse(
        "item/commandExecution/outputDelta",
        json!({"itemId": "cmd-1", "delta": "done\n"}),
        &mut state,
    );
    assert!(dup.is_empty());

    let completed = parse(
        "item/completed",
        json!({
            "item": {
                "id": "cmd-1",
                "type": "commandExecution",
                "aggregatedOutput": "hi\ndone\n",
                "exitCode": 0,
                "durationMs": 42,
                "status": "completed"
            }
        }),
        &mut state,
    );
    assert_eq!(completed.len(), 1);
    assert_eq!(completed[0].native_item_id.as_deref(), Some("cmd-1"));
    match &completed[0].payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "cmd-1");
            assert_eq!(tool.name.as_deref(), Some("command_execution"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::Completed);
            assert_eq!(tool.exit_code, Some(0));
            assert_eq!(tool.output, Some(json!("hi\ndone\n")));
            assert_eq!(
                tool.input,
                Some(json!({"command": "echo hi", "cwd": "/repo"}))
            );
            assert!(tool.error.is_none());
        }
        other => panic!("expected tool.completed, got {other:?}"),
    }

    // Non-zero exit code / error maps to tool.failed (completion without start).
    let failed = parse(
        "item/completed",
        json!({
            "item": {
                "id": "cmd-2",
                "type": "commandExecution",
                "command": "false",
                "exitCode": 2,
                "error": "boom",
                "status": "failed"
            }
        }),
        &mut state,
    );
    assert_eq!(failed.len(), 1);
    match &failed[0].payload {
        BerryEventPayload::ToolFailed { tool } => {
            assert_eq!(tool.call_id, "cmd-2");
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::Failed);
            assert_eq!(tool.exit_code, Some(2));
            assert_eq!(tool.error.as_deref(), Some("boom"));
            assert_eq!(tool.input, Some(json!({"command": "false"})));
        }
        other => panic!("expected tool.failed, got {other:?}"),
    }

    // Non-zero exit without an explicit status also fails.
    let failed_exit = parse(
        "item/completed",
        json!({"item": {"id": "cmd-3", "type": "commandExecution", "exitCode": 1}}),
        &mut state,
    );
    match &failed_exit[0].payload {
        BerryEventPayload::ToolFailed { tool } => {
            assert_eq!(tool.error.as_deref(), Some("exit code 1"));
        }
        other => panic!("expected tool.failed, got {other:?}"),
    }
}

#[test]
fn file_change_and_mcp_tool_fixture() {
    let mut state = CodexTurnState::new("turn_1");

    let started = parse(
        "item/started",
        json!({
            "item": {
                "id": "patch-1",
                "type": "fileChange",
                "changes": [
                    {
                        "path": "src/a.rs",
                        "kind": {"type": "update", "move_path": null},
                        "diff": "@@ -1 +1 @@\n-a\n+b\n"
                    }
                ]
            }
        }),
        &mut state,
    );
    assert_eq!(started.len(), 1);
    match &started[0].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "patch-1");
            assert_eq!(tool.native_call_id.as_deref(), Some("patch-1"));
            assert_eq!(tool.name.as_deref(), Some("file_change"));
            assert_eq!(tool.kind, ToolKind::Edit);
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(tool.title.as_deref(), Some("src/a.rs"));
            let changes = tool.changes.as_ref().expect("changes present");
            assert_eq!(changes.len(), 1);
            assert_eq!(changes[0].path, "src/a.rs");
            assert_eq!(changes[0].operation.as_deref(), Some("update"));
            assert_eq!(changes[0].diff.as_deref(), Some("@@ -1 +1 @@\n-a\n+b\n"));
            assert!(changes[0].old_text.is_none());
            assert!(changes[0].new_text.is_none());
        }
        other => panic!("expected tool.started, got {other:?}"),
    }

    let completed = parse(
        "item/completed",
        json!({
            "item": {"id": "patch-1", "type": "fileChange", "success": true, "stdout": "applied"}
        }),
        &mut state,
    );
    assert_eq!(completed.len(), 1);
    match &completed[0].payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "patch-1");
            assert_eq!(tool.kind, ToolKind::Edit);
            assert_eq!(tool.status, ToolStatus::Completed);
            assert_eq!(tool.changes.as_ref().map(|c| c.len()), Some(1));
            assert_eq!(
                tool.output,
                Some(json!({"success": true, "stdout": "applied"}))
            );
            assert!(tool.error.is_none());
        }
        other => panic!("expected tool.completed, got {other:?}"),
    }

    // Legacy map-shaped changes (path -> { type, unified_diff }) and failure.
    let failed = parse(
        "item/completed",
        json!({
            "item": {
                "id": "patch-2",
                "type": "fileChange",
                "changes": {
                    "docs/b.md": {"type": "delete", "unified_diff": "@@ -1 +0,0 @@\n-x\n"}
                },
                "success": false,
                "stderr": "nope"
            }
        }),
        &mut state,
    );
    assert_eq!(failed.len(), 1);
    match &failed[0].payload {
        BerryEventPayload::ToolFailed { tool } => {
            assert_eq!(tool.kind, ToolKind::Edit);
            assert_eq!(tool.status, ToolStatus::Failed);
            let changes = tool.changes.as_ref().expect("changes present");
            assert_eq!(changes.len(), 1);
            assert_eq!(changes[0].path, "docs/b.md");
            assert_eq!(changes[0].operation.as_deref(), Some("delete"));
            assert_eq!(changes[0].diff.as_deref(), Some("@@ -1 +0,0 @@\n-x\n"));
            assert_eq!(
                tool.output,
                Some(json!({"success": false, "stderr": "nope"}))
            );
            assert_eq!(tool.error.as_deref(), Some("file change failed"));
        }
        other => panic!("expected tool.failed, got {other:?}"),
    }

    // MCP tool call: started + completed.
    let mcp_started = parse(
        "item/started",
        json!({
            "item": {
                "id": "mcp-1",
                "type": "mcpToolCall",
                "server": "berry",
                "tool": "change_title",
                "arguments": {"title": "New"}
            }
        }),
        &mut state,
    );
    assert_eq!(mcp_started.len(), 1);
    match &mcp_started[0].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "mcp-1");
            assert_eq!(tool.name.as_deref(), Some("mcp__berry__change_title"));
            assert_eq!(tool.native_name.as_deref(), Some("change_title"));
            assert_eq!(tool.title.as_deref(), Some("berry / change_title"));
            assert_eq!(tool.kind, ToolKind::Other);
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(tool.input, Some(json!({"title": "New"})));
        }
        other => panic!("expected tool.started, got {other:?}"),
    }
    let mcp_done = parse(
        "item/completed",
        json!({
            "item": {
                "id": "mcp-1",
                "type": "mcpToolCall",
                "server": "berry",
                "tool": "change_title",
                "result": {"Ok": "done"},
                "status": "completed"
            }
        }),
        &mut state,
    );
    assert_eq!(mcp_done.len(), 1);
    match &mcp_done[0].payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "mcp-1");
            assert_eq!(tool.kind, ToolKind::Other);
            assert_eq!(tool.status, ToolStatus::Completed);
            assert_eq!(tool.output, Some(json!("done")));
            assert_eq!(tool.name.as_deref(), Some("mcp__berry__change_title"));
        }
        other => panic!("expected tool.completed, got {other:?}"),
    }

    // MCP tool failure via `error` object.
    let mcp_failed = parse(
        "item/completed",
        json!({
            "item": {
                "id": "mcp-2",
                "type": "mcpToolCall",
                "server": "berry",
                "tool": "failing",
                "error": {"message": "nope"}
            }
        }),
        &mut state,
    );
    match &mcp_failed[0].payload {
        BerryEventPayload::ToolFailed { tool } => {
            assert_eq!(tool.kind, ToolKind::Other);
            assert_eq!(tool.status, ToolStatus::Failed);
            assert_eq!(tool.error.as_deref(), Some("nope"));
        }
        other => panic!("expected tool.failed, got {other:?}"),
    }
}

#[test]
fn plan_updates_fixture() {
    let mut state = CodexTurnState::new("turn_1");
    let _ = parse(
        "turn/started",
        json!({"threadId": "th-1", "turn": {"id": "turn-abc"}}),
        &mut state,
    );

    let plan = parse(
        "turn/plan/updated",
        json!({
            "threadId": "th-1",
            "turnId": "turn-abc",
            "plan": [
                {"step": "Inspect Codex events", "status": "completed"},
                {"content": "Render plan state", "status": "in_progress"},
                {"title": "Verify web DOM", "status": "pending"}
            ]
        }),
        &mut state,
    );
    assert_eq!(plan.len(), 1);
    match &plan[0].payload {
        BerryEventPayload::PlanUpdated { plan } => {
            assert_eq!(plan.plan_id, "codex-plan-turn_1");
            assert_eq!(plan.kind.as_deref(), Some("todo_list"));
            assert_eq!(plan.source.as_deref(), Some("codex"));
            assert!(plan.markdown.is_none());
            let entries = plan.entries.as_ref().expect("entries present");
            assert_eq!(entries.len(), 3);
            assert_eq!(entries[0].content, "Inspect Codex events");
            assert_eq!(entries[0].status.as_deref(), Some("completed"));
            assert_eq!(entries[1].content, "Render plan state");
            assert_eq!(entries[1].status.as_deref(), Some("in_progress"));
            assert_eq!(entries[2].content, "Verify web DOM");
            assert_eq!(entries[2].status.as_deref(), Some("pending"));
        }
        other => panic!("expected plan.updated, got {other:?}"),
    }

    // Proposed plan item: provisional deltas ignored, completed text wins.
    let ignored = parse(
        "item/plan/delta",
        json!({"itemId": "plan-1", "delta": "# provisional"}),
        &mut state,
    );
    assert!(ignored.is_empty());
    let proposed = parse(
        "item/completed",
        json!({"item": {"id": "plan-1", "type": "plan", "text": "  # Final plan \n"}}),
        &mut state,
    );
    assert_eq!(proposed.len(), 1);
    match &proposed[0].payload {
        BerryEventPayload::PlanUpdated { plan } => {
            assert_eq!(plan.plan_id, "codex-plan-plan-1");
            assert_eq!(plan.kind.as_deref(), Some("proposed_plan"));
            assert_eq!(plan.markdown.as_deref(), Some("# Final plan"));
            assert!(plan.entries.is_none());
        }
        other => panic!("expected plan.updated, got {other:?}"),
    }
}

#[test]
fn usage_error_and_turn_completion_fixture() {
    let mut state = CodexTurnState::new("turn_1");
    state.model = Some("gpt-5-codex".to_string());
    let _ = parse(
        "turn/started",
        json!({"threadId": "th-1", "turn": {"id": "turn-abc"}}),
        &mut state,
    );

    // Usage prefers `last` over `total` (matches the legacy web normalizer).
    let usage_events = parse(
        "thread/tokenUsage/updated",
        json!({
            "threadId": "th-1",
            "turnId": "turn-abc",
            "tokenUsage": {
                "total": {"inputTokens": 100, "cachedInputTokens": 20, "outputTokens": 50, "totalTokens": 150},
                "last": {
                    "input_tokens": 10,
                    "cached_input_tokens": 4,
                    "output_tokens": 3,
                    "reasoning_output_tokens": 1
                },
                "model_context_window": 272000
            }
        }),
        &mut state,
    );
    assert_eq!(usage_events.len(), 1);
    match &usage_events[0].payload {
        BerryEventPayload::UsageUpdated { usage } => {
            assert_eq!(usage.input_tokens, 10);
            assert_eq!(usage.output_tokens, 3);
            assert_eq!(usage.cache_read_tokens, Some(4));
            assert_eq!(usage.cache_creation_tokens, None);
            assert_eq!(usage.thought_tokens, Some(1));
            assert_eq!(usage.total_tokens, Some(13));
            assert_eq!(usage.context_tokens, Some(10));
            assert_eq!(usage.context_window, Some(272000));
            assert_eq!(usage.model.as_deref(), Some("gpt-5-codex"));
        }
        other => panic!("expected usage.updated, got {other:?}"),
    }

    // Retryable `error` notifications fold into `error.retry` (D-12; the turn
    // stays open and a duplicate frame is dropped).
    let retryable = parse(
        "error",
        json!({
            "threadId": "th-1",
            "turnId": "turn-abc",
            "error": {"message": "temporary hiccup"},
            "willRetry": true
        }),
        &mut state,
    );
    assert_eq!(retryable.len(), 1);
    match &retryable[0].payload {
        BerryEventPayload::ErrorRetry {
            error: Some(error), ..
        } => {
            assert_eq!(error.id, "codex-error-turn_1");
            assert_eq!(error.message, "temporary hiccup");
            assert_eq!(error.retryable, Some(true));
        }
        other => panic!("expected error.retry, got {other:?}"),
    }
    assert!(
        parse(
            "error",
            json!({
                "threadId": "th-1",
                "turnId": "turn-abc",
                "error": {"message": "temporary hiccup"},
                "willRetry": true
            }),
            &mut state,
        )
        .is_empty()
    );
    assert_eq!(state.outcome, None);
    assert!(!state.terminal);

    // Non-retryable `error` -> error.occurred + terminal failure.
    let error_events = parse(
        "error",
        json!({
            "threadId": "th-1",
            "turnId": "turn-abc",
            "error": {
                "message": "This content was flagged for possible cybersecurity risk.",
                "codexErrorInfo": "cyberPolicy"
            },
            "willRetry": false
        }),
        &mut state,
    );
    assert_eq!(error_events.len(), 1);
    match &error_events[0].payload {
        BerryEventPayload::ErrorOccurred { error } => {
            assert_eq!(error.kind, "provider_error");
            assert_eq!(error.id, "err-turn_1");
            assert_eq!(
                error.message,
                "This content was flagged for possible cybersecurity risk."
            );
            assert_eq!(error.code.as_deref(), Some("cyberPolicy"));
            assert_eq!(error.retryable, Some(false));
        }
        other => panic!("expected error.occurred, got {other:?}"),
    }
    assert_eq!(state.outcome.as_deref(), Some("failed"));
    assert_eq!(
        state.error.as_deref(),
        Some("This content was flagged for possible cybersecurity risk.")
    );
    assert!(state.terminal);
    let outcome = outcome_from_state(&state);
    assert_eq!(outcome.outcome, "failed");
    assert!(outcome.error.is_some());

    // turn/completed (completed) wins when it is the terminal notification.
    let mut done = CodexTurnState::new("turn_1");
    let _ = parse(
        "turn/started",
        json!({"threadId": "th-1", "turn": {"id": "turn-abc"}}),
        &mut done,
    );
    let completed = parse(
        "turn/completed",
        json!({"threadId": "th-1", "turn": {"id": "turn-abc", "status": "Completed"}}),
        &mut done,
    );
    assert!(completed.is_empty());
    assert_eq!(done.outcome.as_deref(), Some("completed"));
    assert_eq!(done.stop_reason.as_deref(), Some("completed"));
    assert!(done.error.is_none());
    assert!(done.terminal);
    let outcome = outcome_from_state(&done);
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(outcome.stop_reason.as_deref(), Some("completed"));
    assert!(outcome.error.is_none());
}

#[test]
fn turn_completed_failed_and_interrupted() {
    let mut failed_state = CodexTurnState::new("turn_1");
    let events = parse(
        "turn/completed",
        json!({
            "threadId": "th-1",
            "turn": {"id": "turn-abc", "status": "Failed"},
            "message": "boom"
        }),
        &mut failed_state,
    );
    assert_eq!(events.len(), 1);
    match &events[0].payload {
        BerryEventPayload::ErrorOccurred { error } => {
            assert_eq!(error.kind, "provider_error");
            assert_eq!(error.message, "boom");
        }
        other => panic!("expected error.occurred, got {other:?}"),
    }
    assert_eq!(failed_state.outcome.as_deref(), Some("failed"));
    assert_eq!(failed_state.stop_reason.as_deref(), Some("failed"));
    assert_eq!(failed_state.error.as_deref(), Some("boom"));
    let outcome = outcome_from_state(&failed_state);
    assert_eq!(outcome.outcome, "failed");
    assert_eq!(outcome.error.as_deref(), Some("boom"));

    let mut interrupted = CodexTurnState::new("turn_1");
    let events = parse(
        "turn/completed",
        json!({"threadId": "th-1", "turn": {"id": "turn-abc", "status": "Interrupted"}}),
        &mut interrupted,
    );
    assert!(events.is_empty());
    assert_eq!(interrupted.outcome.as_deref(), Some("cancelled"));
    assert_eq!(interrupted.stop_reason.as_deref(), Some("cancelled"));
    assert!(interrupted.terminal);
    let outcome = outcome_from_state(&interrupted);
    assert_eq!(outcome.outcome, "cancelled");
    assert_eq!(outcome.stop_reason.as_deref(), Some("cancelled"));
}

#[test]
fn flush_settles_open_streams_in_order() {
    let mut state = CodexTurnState::new("turn_1");
    let _ = parse(
        "item/reasoning/summaryTextDelta",
        json!({"itemId": "r-1", "delta": "hmm"}),
        &mut state,
    );
    let _ = parse(
        "item/agentMessage/delta",
        json!({"itemId": "msg-1", "delta": "Hello "}),
        &mut state,
    );
    let _ = parse(
        "item/agentMessage/delta",
        json!({"itemId": "msg-1", "delta": "codex"}),
        &mut state,
    );
    let flushed = flush_codex_streams(&mut state);
    assert_eq!(flushed.len(), 2);
    match &flushed[0].payload {
        BerryEventPayload::MessageSettled {
            stream,
            item_id,
            final_text,
            ..
        } => {
            assert_eq!(stream.stream_id, "msg-turn_1");
            assert_eq!(item_id.as_deref(), Some("msg-turn_1"));
            assert_eq!(final_text, "Hello codex");
        }
        other => panic!("expected message.settled, got {other:?}"),
    }
    assert_eq!(flushed[0].native_item_id.as_deref(), Some("msg-1"));
    match &flushed[1].payload {
        BerryEventPayload::ThinkingSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "think-turn_1");
            assert_eq!(final_text, "hmm");
        }
        other => panic!("expected thinking.settled, got {other:?}"),
    }
    // Flushing twice is idempotent.
    assert!(flush_codex_streams(&mut state).is_empty());
}

#[test]
fn wrapped_codex_events_and_unknown_methods() {
    let mut state = CodexTurnState::new("turn_1");

    let started = parse(
        "codex/event/task_started",
        json!({"msg": {"type": "task_started", "thread_id": "th-1", "turn_id": "turn-abc"}}),
        &mut state,
    );
    assert!(started.is_empty());
    assert_eq!(state.native_turn_id.as_deref(), Some("turn-abc"));

    let delta = parse(
        "codex/event/agent_message_delta",
        json!({"msg": {"type": "agent_message_delta", "item_id": "msg-1", "delta": "Hi"}}),
        &mut state,
    );
    assert_eq!(delta.len(), 1);
    assert!(matches!(
        &delta[0].payload,
        BerryEventPayload::MessageDelta { delta: d, .. } if d == "Hi"
    ));

    let wrapped_item = parse(
        "codex/event/item_completed",
        json!({"msg": {
            "type": "item_completed",
            "thread_id": "th-1",
            "turn_id": "turn-abc",
            "item": {"id": "msg-1", "type": "agentMessage", "text": "Hi"}
        }}),
        &mut state,
    );
    assert_eq!(wrapped_item.len(), 1);
    assert!(matches!(
        &wrapped_item[0].payload,
        BerryEventPayload::MessageSettled { final_text, .. } if final_text == "Hi"
    ));

    let wrapped_plan = parse(
        "codex/event/plan_update",
        json!({"msg": {
            "type": "plan_update",
            "update": {"items": [{"text": "Plan from wrapped event", "status": "completed"}]}
        }}),
        &mut state,
    );
    assert_eq!(wrapped_plan.len(), 1);
    assert!(matches!(
        &wrapped_plan[0].payload,
        BerryEventPayload::PlanUpdated { plan }
            if plan.entries.as_ref().is_some_and(|e| e.len() == 1
                && e[0].content == "Plan from wrapped event"
                && e[0].status.as_deref() == Some("completed"))
    ));

    let wrapped_retry = parse(
        "codex/event/error",
        json!({"msg": {"type": "error", "message": "temporary", "will_retry": true}}),
        &mut state,
    );
    assert!(matches!(
        &wrapped_retry[0].payload,
        BerryEventPayload::ErrorRetry { error: Some(error), .. } if error.message == "temporary"
    ));
    let wrapped_error = parse(
        "codex/event/error",
        json!({"msg": {"type": "error", "message": "fatal"}}),
        &mut state,
    );
    assert_eq!(wrapped_error.len(), 1);
    match &wrapped_error[0].payload {
        BerryEventPayload::ErrorOccurred { error } => {
            assert_eq!(error.message, "fatal");
        }
        other => panic!("expected error.occurred, got {other:?}"),
    }
    assert_eq!(state.outcome.as_deref(), Some("failed"));

    // Unknown / unhandled notifications are ignored without panicking.
    let mut fresh = CodexTurnState::new("turn_2");
    for (method, params) in [
        ("thread/started", json!({"thread": {"id": "th-9"}})),
        ("item/plan/delta", json!({"itemId": "plan", "delta": "x"})),
        (
            "item/reasoning/summaryPartAdded",
            json!({"itemId": "r", "summaryIndex": 0}),
        ),
        ("some/future/notification", json!({"whatever": true})),
        (
            "rawResponseItem/completed",
            json!({"item": {"type": "function_call"}}),
        ),
    ] {
        let events = parse(method, params, &mut fresh);
        assert!(
            events.is_empty(),
            "method {method} should be ignored, got {events:?}"
        );
    }
    assert_eq!(fresh.outcome, None);
    assert!(!fresh.terminal);
}

#[test]
fn side_notifications_map_and_unknown_items_are_ignored() {
    let mut state = CodexTurnState::new("turn_1");

    let diff = parse(
        "turn/diff/updated",
        json!({"threadId": "th-1", "turnId": "turn-abc", "diff": "diff --git a b"}),
        &mut state,
    );
    assert_eq!(diff.len(), 1);
    assert!(matches!(
        &diff[0].payload,
        BerryEventPayload::ArtifactDiff { diff: Some(d), .. } if d == "diff --git a b"
    ));

    let rate = parse(
        "account/rateLimits/updated",
        json!({"rateLimits": {"primary": {"usedPercent": 10}}}),
        &mut state,
    );
    assert_eq!(rate.len(), 1);
    assert!(matches!(
        &rate[0].payload,
        BerryEventPayload::UsageRateLimit { .. }
    ));

    let compaction_start = parse(
        "item/started",
        json!({"item": {"id": "compact-1", "type": "contextCompaction"}}),
        &mut state,
    );
    assert!(matches!(
        &compaction_start[0].payload,
        BerryEventPayload::CompactionStarted { compaction_id: Some(id), .. } if id == "compact-1"
    ));
    // Duplicate start is suppressed.
    assert!(
        parse(
            "item/started",
            json!({"item": {"id": "compact-1", "type": "contextCompaction"}}),
            &mut state,
        )
        .is_empty()
    );
    let compaction_end = parse(
        "item/completed",
        json!({"item": {"id": "compact-1", "type": "contextCompaction"}}),
        &mut state,
    );
    assert!(matches!(
        &compaction_end[0].payload,
        BerryEventPayload::CompactionCompleted { compaction_id: Some(id), .. } if id == "compact-1"
    ));

    let thread_error = parse(
        "thread/status/changed",
        json!({"threadId": "th-1", "status": {"type": "systemError", "message": "broken"}}),
        &mut state,
    );
    assert_eq!(thread_error.len(), 1);
    match &thread_error[0].payload {
        BerryEventPayload::ErrorOccurred { error } => {
            assert_eq!(error.kind, "provider_error");
            assert_eq!(error.message, "broken");
        }
        other => panic!("expected error.occurred, got {other:?}"),
    }

    let unknown_item = parse(
        "item/started",
        json!({"item": {"id": "x-1", "type": "someFutureItemType"}}),
        &mut state,
    );
    assert!(unknown_item.is_empty());
}

fn request_user_input_params() -> Value {
    json!({
        "threadId": "th-1",
        "turnId": "turn-abc",
        "itemId": "tool-q",
        "isBlocking": true,
        "questions": [{
            "id": "choice",
            "header": "Choose",
            "question": "Pick one",
            "isOther": true,
            "isSecret": false,
            "options": [
                {"label": "A", "description": "First"},
                {"label": "B", "description": "Second"}
            ]
        }, {
            "id": "note",
            "header": "Details",
            "question": "Anything else?"
        }]
    })
}

#[test]
fn codex_request_user_input_mapping_fixture() {
    assert_eq!(
        codex_question_method("item/tool/requestUserInput"),
        Some(CodexQuestionMethod::RequestUserInput)
    );
    assert_eq!(
        codex_question_method("mcpServer/elicitation/request"),
        Some(CodexQuestionMethod::McpElicitation)
    );
    // Approval and unknown reverse requests keep the -32601 path.
    assert_eq!(
        codex_question_method("item/commandExecution/requestApproval"),
        None
    );
    assert_eq!(codex_question_method("item/tool/requestApproval"), None);
    assert_eq!(
        codex_question_method("item/tool/requestUserInputExtra"),
        None
    );

    let params = request_user_input_params();
    let record = build_codex_question_record(
        CodexQuestionMethod::RequestUserInput,
        "q-q-req-1".into(),
        "sess-1".into(),
        "turn_1".into(),
        &params,
    );
    assert_eq!(record.request_id, "q-q-req-1");
    assert_eq!(record.session_id.as_deref(), Some("sess-1"));
    assert_eq!(record.turn_id.as_deref(), Some("turn_1"));
    assert_eq!(record.tool_call_id.as_deref(), Some("tool-q"));
    assert_eq!(record.prompt.as_deref(), Some("Pick one"));
    let fields = record.fields.as_ref().expect("fields present");
    assert_eq!(fields["isBlocking"], true);
    let questions = fields["questions"].as_array().expect("questions array");
    assert_eq!(questions.len(), 2);
    // Mapped into the web-next Cursor `{questions:[{id,prompt,options}]}` shape
    // while preserving the original header/question/isOther/isSecret metadata.
    assert_eq!(
        questions[0],
        json!({
            "id": "choice",
            "prompt": "Pick one",
            "header": "Choose",
            "question": "Pick one",
            "isOther": true,
            "isSecret": false,
            "options": [
                {"id": "A", "label": "A", "description": "First"},
                {"id": "B", "label": "B", "description": "Second"}
            ]
        })
    );
    assert_eq!(questions[1]["id"], "note");
    assert_eq!(questions[1]["prompt"], "Anything else?");
    assert_eq!(questions[1]["options"], json!([]));
    let serialized = serde_json::to_value(&record).unwrap();
    assert_eq!(serialized["requestId"], "q-q-req-1");
    assert_eq!(serialized["toolCallId"], "tool-q");
    assert_eq!(serialized["fields"]["questions"][0]["prompt"], "Pick one");

    let requested = codex_question_requested_event(record.clone());
    assert_eq!(requested.native_item_id.as_deref(), Some("q-q-req-1"));
    assert_eq!(requested.channel, Some(Channel::Control));
    match &requested.payload {
        BerryEventPayload::QuestionRequested { question } => {
            assert_eq!(question.request_id, "q-q-req-1");
            assert_eq!(question.prompt.as_deref(), Some("Pick one"));
            assert_eq!(question.fields, record.fields);
        }
        other => panic!("expected question.requested, got {other:?}"),
    }

    let resolved = codex_question_resolved_event(
        "q-q-req-1".into(),
        json!({"answers": {"choice": {"answers": ["A"]}}}),
    );
    assert_eq!(resolved.channel, Some(Channel::Control));
    match &resolved.payload {
        BerryEventPayload::QuestionResolved {
            request_id,
            answers,
        } => {
            assert_eq!(request_id, "q-q-req-1");
            assert_eq!(
                answers,
                &Some(json!({"answers": {"choice": {"answers": ["A"]}}}))
            );
        }
        other => panic!("expected question.resolved, got {other:?}"),
    }

    let cancelled = codex_question_cancelled_event("q-q-req-1".into(), "declined");
    assert_eq!(cancelled.channel, Some(Channel::Control));
    match &cancelled.payload {
        BerryEventPayload::QuestionCancelled { request_id, reason } => {
            assert_eq!(request_id, "q-q-req-1");
            assert_eq!(reason.as_deref(), Some("declined"));
        }
        other => panic!("expected question.cancelled, got {other:?}"),
    }
}

#[test]
fn codex_request_user_input_responses_fixture() {
    let params = request_user_input_params();
    let expected = json!({"answers": {"choice": {"answers": ["A"]}}});

    // Bare arrays, plain strings, and the nested `{answers:{...}}` envelope are
    // all accepted (web-next submits option ids as arrays, text as strings).
    assert_eq!(
        codex_question_answer_response(
            CodexQuestionMethod::RequestUserInput,
            &params,
            &json!({"choice": ["A"]})
        ),
        expected
    );
    assert_eq!(
        codex_question_answer_response(
            CodexQuestionMethod::RequestUserInput,
            &params,
            &json!({"choice": "A"})
        ),
        expected
    );
    assert_eq!(
        codex_question_answer_response(
            CodexQuestionMethod::RequestUserInput,
            &params,
            &json!({"answers": {"choice": {"answers": ["A"]}}})
        ),
        expected
    );
    assert_eq!(
        codex_question_answer_response(
            CodexQuestionMethod::RequestUserInput,
            &params,
            &json!({"choice": ["A", "B"], "note": "extra"})
        ),
        json!({"answers": {
            "choice": {"answers": ["A", "B"]},
            "note": {"answers": ["extra"]}
        }})
    );

    // Declined / timed-out / cancelled / unavailable all answer the schema-valid
    // empty-answers result (`ToolRequestUserInputResponse` has no decline case).
    for outcome in ["decline", "timeout", "cancel", "unavailable"] {
        assert_eq!(
            codex_question_cancel_response(CodexQuestionMethod::RequestUserInput, outcome),
            json!({"answers": {}})
        );
    }
}

#[test]
fn codex_mcp_elicitation_mapping_and_responses_fixture() {
    let params = json!({
        "serverName": "demo",
        "threadId": "th-1",
        "turnId": "turn-abc",
        "elicitationId": "elic-1",
        "mode": "form",
        "message": "Pick one",
        "requestedSchema": {
            "type": "object",
            "properties": {
                "choice": {
                    "type": "string",
                    "title": "Pick one",
                    "oneOf": [
                        {"const": "A", "title": "A"},
                        {"const": "B", "title": "B"}
                    ]
                },
                "confirm": {"type": "boolean", "title": "Confirm"},
                "count": {"type": "integer", "title": "Count"}
            },
            "required": ["choice"]
        }
    });
    let record = build_codex_question_record(
        CodexQuestionMethod::McpElicitation,
        "q-q-elic-1".into(),
        "sess-1".into(),
        "turn_1".into(),
        &params,
    );
    assert_eq!(record.tool_call_id.as_deref(), Some("elic-1"));
    assert_eq!(record.prompt.as_deref(), Some("Pick one"));
    assert_eq!(record.fields.as_ref(), params.get("requestedSchema"));

    assert_eq!(
        codex_question_answer_response(
            CodexQuestionMethod::McpElicitation,
            &params,
            &json!({"choice": "A", "confirm": true, "count": 3})
        ),
        json!({"action": "accept", "content": {"choice": "A", "confirm": true, "count": 3}})
    );
    assert_eq!(
        codex_question_answer_response(
            CodexQuestionMethod::McpElicitation,
            &params,
            &json!({"choice": ["B"], "confirm": "false", "count": "7"})
        ),
        json!({"action": "accept", "content": {"choice": "B", "confirm": false, "count": 7}})
    );
    assert_eq!(
        codex_question_cancel_response(CodexQuestionMethod::McpElicitation, "decline"),
        json!({"action": "decline", "content": null})
    );
    for outcome in ["timeout", "cancel", "unavailable"] {
        assert_eq!(
            codex_question_cancel_response(CodexQuestionMethod::McpElicitation, outcome),
            json!({"action": "cancel", "content": null})
        );
    }

    // URL-mode elicitation maps to a confirmation question and accepts with {}.
    let url_params = json!({
        "serverName": "demo",
        "threadId": "th-1",
        "mode": "url",
        "elicitationId": "elic-url",
        "message": "Sign in",
        "url": "https://example.com/login"
    });
    let url_record = build_codex_question_record(
        CodexQuestionMethod::McpElicitation,
        "q-q-elic-url".into(),
        "sess-1".into(),
        "turn_1".into(),
        &url_params,
    );
    assert_eq!(url_record.tool_call_id.as_deref(), Some("elic-url"));
    let fields = url_record.fields.as_ref().expect("fields present");
    assert_eq!(fields["url"], "https://example.com/login");
    assert_eq!(fields["questions"][0]["id"], "__mcp_url_confirmation");
    assert_eq!(
        fields["questions"][0]["options"][0]["description"],
        "https://example.com/login"
    );
    assert_eq!(
        codex_question_answer_response(
            CodexQuestionMethod::McpElicitation,
            &url_params,
            &json!({"__mcp_url_confirmation": ["continue"]})
        ),
        json!({"action": "accept", "content": {}})
    );

    // Some Codex builds wrap the payload in a `request` object; unwrap it.
    let wrapped = json!({
        "serverName": "demo",
        "threadId": "th-1",
        "request": {
            "mode": "form",
            "message": "Wrapped?",
            "elicitationId": "elic-w",
            "requestedSchema": {
                "type": "object",
                "properties": {"answer": {"type": "string"}}
            }
        }
    });
    let wrapped_record = build_codex_question_record(
        CodexQuestionMethod::McpElicitation,
        "q-q-elic-w".into(),
        "sess-1".into(),
        "turn_1".into(),
        &wrapped,
    );
    assert_eq!(wrapped_record.tool_call_id.as_deref(), Some("elic-w"));
    assert_eq!(wrapped_record.prompt.as_deref(), Some("Wrapped?"));
    assert_eq!(
        wrapped_record.fields.as_ref().unwrap()["properties"]["answer"]["type"],
        "string"
    );
    assert_eq!(
        codex_question_answer_response(
            CodexQuestionMethod::McpElicitation,
            &wrapped,
            &json!({"answer": "yes"})
        ),
        json!({"action": "accept", "content": {"answer": "yes"}})
    );
}
