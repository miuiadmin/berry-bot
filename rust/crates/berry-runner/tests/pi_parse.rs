//! Fixture unit tests for the pure Pi RPC event parser (`parse_pi_event`).

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use berry_protocol::{BerryEventPayload, PlanRecord, StreamKind, ToolKind, ToolStatus};
use berry_runner::pi::{
    PiStream, PiTurnState, flush_pi_streams, map_pi_tool_kind, outcome_from_state, parse_pi_event,
};
use berry_runner::{AdapterEvent, AdapterOutcome, AgentAdapter, TurnContext, TurnRunner};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

fn parse(state: &mut PiTurnState, event: Value) -> Vec<AdapterEvent> {
    parse_pi_event(&event, state)
}

fn types(events: &[AdapterEvent]) -> Vec<&'static str> {
    events.iter().map(|e| e.payload.type_name()).collect()
}

fn delta(payload: &BerryEventPayload) -> Option<(&str, StreamKind, u64, &str, Option<u64>)> {
    match payload {
        BerryEventPayload::MessageDelta {
            stream,
            offset,
            delta,
            revision,
        } => Some((
            stream.stream_id.as_str(),
            stream.kind,
            *offset,
            delta.as_str(),
            *revision,
        )),
        BerryEventPayload::ThinkingDelta {
            stream,
            offset,
            delta,
            revision,
        } => Some((
            stream.stream_id.as_str(),
            stream.kind,
            *offset,
            delta.as_str(),
            *revision,
        )),
        _ => None,
    }
}

#[test]
fn text_and_thinking_deltas_accumulate_and_settle_with_stable_streams() {
    let mut state = PiTurnState::new("turn_1");
    assert!(parse(&mut state, json!({"type": "turn_start"})).is_empty());
    assert!(
        parse(
            &mut state,
            json!({"type": "message_start", "message": {"role": "assistant", "content": []}})
        )
        .is_empty()
    );

    // thinking_delta on contentIndex 0.
    let evs = parse(
        &mut state,
        json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "thinking_delta", "contentIndex": 0, "delta": "think "}
        }),
    );
    assert_eq!(types(&evs), vec!["thinking.delta"]);
    assert_eq!(
        evs[0].native_item_id.as_deref(),
        Some("pi-turn_1-m1-thinking-0")
    );
    assert_eq!(
        delta(&evs[0].payload),
        Some((
            "pi-turn_1-m1-thinking-0",
            StreamKind::Reasoning,
            0,
            "think ",
            Some(1)
        ))
    );

    let evs = parse(
        &mut state,
        json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "thinking_delta", "contentIndex": 0, "delta": "hard"}
        }),
    );
    assert_eq!(
        delta(&evs[0].payload),
        Some((
            "pi-turn_1-m1-thinking-0",
            StreamKind::Reasoning,
            6,
            "hard",
            Some(1)
        ))
    );

    // text_delta on contentIndex 1 (separate stream, separate offset).
    let evs = parse(
        &mut state,
        json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 1, "delta": "Hello "}
        }),
    );
    assert_eq!(types(&evs), vec!["message.delta"]);
    assert_eq!(
        evs[0].native_item_id.as_deref(),
        Some("pi-turn_1-m1-text-1")
    );
    assert_eq!(
        delta(&evs[0].payload),
        Some((
            "pi-turn_1-m1-text-1",
            StreamKind::Text,
            0,
            "Hello ",
            Some(1)
        ))
    );

    let evs = parse(
        &mut state,
        json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 1, "delta": "pi"}
        }),
    );
    assert_eq!(
        delta(&evs[0].payload),
        Some(("pi-turn_1-m1-text-1", StreamKind::Text, 6, "pi", Some(1)))
    );

    let evs = parse(
        &mut state,
        json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 1, "delta": "!"}
        }),
    );
    assert_eq!(
        delta(&evs[0].payload),
        Some(("pi-turn_1-m1-text-1", StreamKind::Text, 8, "!", Some(1)))
    );

    // Non-delta assistant sub-events are ignored.
    assert!(
        parse(
            &mut state,
            json!({
                "type": "message_update",
                "assistantMessageEvent": {"type": "text_start", "contentIndex": 1}
            })
        )
        .is_empty()
    );

    // message_end repeats the full content blocks: matching streamed text must
    // not be re-emitted; streams settle once (message first, then thinking).
    let end = json!({
        "type": "message_end",
        "message": {
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": "think hard"},
                {"type": "text", "text": "Hello pi!"}
            ],
            "stopReason": "stop"
        }
    });
    let evs = parse(&mut state, end.clone());
    assert_eq!(types(&evs), vec!["message.settled", "thinking.settled"]);
    match &evs[0].payload {
        BerryEventPayload::MessageSettled {
            stream,
            item_id,
            final_text,
            supersedes_stream_id,
        } => {
            assert_eq!(stream.stream_id, "pi-turn_1-m1-text-1");
            assert_eq!(stream.kind, StreamKind::Text);
            assert_eq!(item_id.as_deref(), Some("pi-turn_1-m1-text-1"));
            assert_eq!(final_text, "Hello pi!");
            assert_eq!(*supersedes_stream_id, None);
        }
        other => panic!("expected message.settled, got {other:?}"),
    }
    match &evs[1].payload {
        BerryEventPayload::ThinkingSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "pi-turn_1-m1-thinking-0");
            assert_eq!(stream.kind, StreamKind::Reasoning);
            assert_eq!(final_text, "think hard");
        }
        other => panic!("expected thinking.settled, got {other:?}"),
    }
    // Idempotent: a repeated boundary never duplicates settled / deltas.
    assert!(parse(&mut state, end).is_empty());
    assert!(
        parse(
            &mut state,
            json!({
                "type": "message_update",
                "assistantMessageEvent": {"type": "text_delta", "contentIndex": 1, "delta": "late"}
            })
        )
        .is_empty()
    );
}

#[test]
fn content_blocks_fallback_streams_missing_suffix_without_duplicating() {
    let mut state = PiTurnState::new("turn_2");
    let evs = parse(
        &mut state,
        json!({
            "type": "message_update",
            "message": {"role": "assistant", "content": [{"type": "text", "text": "Hi"}]}
        }),
    );
    assert_eq!(
        delta(&evs[0].payload),
        Some(("pi-turn_2-m1-text-0", StreamKind::Text, 0, "Hi", Some(1)))
    );

    let evs = parse(
        &mut state,
        json!({
            "type": "message_update",
            "message": {"role": "assistant", "content": [{"type": "text", "text": "Hi there"}]}
        }),
    );
    assert_eq!(
        delta(&evs[0].payload),
        Some((
            "pi-turn_2-m1-text-0",
            StreamKind::Text,
            2,
            " there",
            Some(1)
        ))
    );

    // Thinking block fallback as well (same content layout: text idx0, thinking idx1).
    let evs = parse(
        &mut state,
        json!({
            "type": "message_update",
            "message": {
                "role": "assistant",
                "content": [
                    {"type": "text", "text": "Hi there"},
                    {"type": "thinking", "thinking": "plan"}
                ]
            }
        }),
    );
    assert_eq!(types(&evs), vec!["thinking.delta"]);
    assert_eq!(
        delta(&evs[0].payload),
        Some((
            "pi-turn_2-m1-thinking-1",
            StreamKind::Reasoning,
            0,
            "plan",
            Some(1)
        ))
    );

    let evs = parse(
        &mut state,
        json!({
            "type": "message_end",
            "message": {
                "role": "assistant",
                "content": [
                    {"type": "text", "text": "Hi there"},
                    {"type": "thinking", "thinking": "plan"}
                ],
                "stopReason": "stop"
            }
        }),
    );
    assert_eq!(types(&evs), vec!["message.settled", "thinking.settled"]);
    match &evs[0].payload {
        BerryEventPayload::MessageSettled { final_text, .. } => assert_eq!(final_text, "Hi there"),
        other => panic!("expected message.settled, got {other:?}"),
    }
}

#[test]
fn content_indexes_stay_separate_and_message_seq_increments() {
    let mut state = PiTurnState::new("turn_3");
    parse(
        &mut state,
        json!({"type": "message_start", "message": {"role": "assistant", "content": []}}),
    );
    let a = parse(
        &mut state,
        json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 0, "delta": "alpha"}
        }),
    );
    let b = parse(
        &mut state,
        json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 1, "delta": "beta"}
        }),
    );
    assert_eq!(
        delta(&a[0].payload),
        Some(("pi-turn_3-m1-text-0", StreamKind::Text, 0, "alpha", Some(1)))
    );
    assert_eq!(
        delta(&b[0].payload),
        Some(("pi-turn_3-m1-text-1", StreamKind::Text, 0, "beta", Some(1)))
    );
    let settled = parse(
        &mut state,
        json!({
            "type": "message_end",
            "message": {
                "role": "assistant",
                "content": [
                    {"type": "text", "text": "alpha"},
                    {"type": "text", "text": "beta"}
                ],
                "stopReason": "stop"
            }
        }),
    );
    assert_eq!(types(&settled), vec!["message.settled", "message.settled"]);
    match &settled[0].payload {
        BerryEventPayload::MessageSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "pi-turn_3-m1-text-0");
            assert_eq!(final_text, "alpha");
        }
        other => panic!("expected message.settled, got {other:?}"),
    }
    match &settled[1].payload {
        BerryEventPayload::MessageSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "pi-turn_3-m1-text-1");
            assert_eq!(final_text, "beta");
        }
        other => panic!("expected message.settled, got {other:?}"),
    }

    // A new message_start starts message 2 with fresh stream ids.
    parse(
        &mut state,
        json!({"type": "message_start", "message": {"role": "assistant", "content": []}}),
    );
    let evs = parse(
        &mut state,
        json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 0, "delta": "gamma"}
        }),
    );
    assert_eq!(
        delta(&evs[0].payload),
        Some(("pi-turn_3-m2-text-0", StreamKind::Text, 0, "gamma", Some(1)))
    );

    // message_start while a stream is still open flushes it first.
    let flushed = parse(
        &mut state,
        json!({"type": "message_start", "message": {"role": "assistant", "content": []}}),
    );
    assert_eq!(types(&flushed), vec!["message.settled"]);
    match &flushed[0].payload {
        BerryEventPayload::MessageSettled { final_text, .. } => assert_eq!(final_text, "gamma"),
        other => panic!("expected message.settled, got {other:?}"),
    }
}

#[test]
fn tool_execution_lifecycle_maps_kinds_status_input_output() {
    let mut state = PiTurnState::new("turn_4");
    let args = json!({"command": "echo hi"});
    let start = parse(
        &mut state,
        json!({
            "type": "tool_execution_start",
            "toolCallId": "tc-1",
            "toolName": "bash",
            "args": args
        }),
    );
    assert_eq!(types(&start), vec!["tool.started"]);
    assert_eq!(start[0].native_item_id.as_deref(), Some("tc-1"));
    match &start[0].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "tc-1");
            assert_eq!(tool.native_call_id.as_deref(), Some("tc-1"));
            assert_eq!(tool.name.as_deref(), Some("bash"));
            assert_eq!(tool.native_name.as_deref(), Some("bash"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(tool.input, Some(json!({"command": "echo hi"})));
        }
        other => panic!("expected tool.started, got {other:?}"),
    }

    let update = parse(
        &mut state,
        json!({
            "type": "tool_execution_update",
            "toolCallId": "tc-1",
            "toolName": "bash",
            "args": args,
            "partialResult": {"line": "hi"}
        }),
    );
    assert_eq!(types(&update), vec!["tool.updated"]);
    match &update[0].payload {
        BerryEventPayload::ToolUpdated { tool } => {
            assert_eq!(tool.call_id, "tc-1");
            assert_eq!(tool.name.as_deref(), Some("bash"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(tool.progress, Some(json!({"line": "hi"})));
            assert_eq!(tool.input, Some(json!({"command": "echo hi"})));
        }
        other => panic!("expected tool.updated, got {other:?}"),
    }

    let end = parse(
        &mut state,
        json!({
            "type": "tool_execution_end",
            "toolCallId": "tc-1",
            "toolName": "bash",
            "result": {
                "content": [{"type": "text", "text": "hi\n"}],
                "details": {"exitCode": 0}
            },
            "isError": false
        }),
    );
    assert_eq!(types(&end), vec!["tool.completed"]);
    match &end[0].payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "tc-1");
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::Completed);
            assert_eq!(tool.output, Some(Value::String("hi\n".into())));
            assert_eq!(tool.exit_code, Some(0));
            assert!(tool.error.is_none());
        }
        other => panic!("expected tool.completed, got {other:?}"),
    }

    // Failed tool: read → Read kind, isError → tool.failed + error text.
    let start = parse(
        &mut state,
        json!({
            "type": "tool_execution_start",
            "toolCallId": "tc-2",
            "toolName": "read",
            "args": {"path": "/missing"}
        }),
    );
    match &start[0].payload {
        BerryEventPayload::ToolStarted { tool } => assert_eq!(tool.kind, ToolKind::Read),
        other => panic!("expected tool.started, got {other:?}"),
    }
    let failed = parse(
        &mut state,
        json!({
            "type": "tool_execution_end",
            "toolCallId": "tc-2",
            "toolName": "read",
            "result": "file not found",
            "isError": true
        }),
    );
    assert_eq!(types(&failed), vec!["tool.failed"]);
    match &failed[0].payload {
        BerryEventPayload::ToolFailed { tool } => {
            assert_eq!(tool.call_id, "tc-2");
            assert_eq!(tool.kind, ToolKind::Read);
            assert_eq!(tool.status, ToolStatus::Failed);
            assert_eq!(tool.output, Some(Value::String("file not found".into())));
            assert_eq!(tool.error.as_deref(), Some("file not found"));
        }
        other => panic!("expected tool.failed, got {other:?}"),
    }
}

#[test]
fn tool_name_mapping_matches_contract() {
    assert_eq!(map_pi_tool_kind("bash"), ToolKind::Execute);
    assert_eq!(map_pi_tool_kind("read"), ToolKind::Read);
    assert_eq!(map_pi_tool_kind("edit"), ToolKind::Edit);
    assert_eq!(map_pi_tool_kind("write"), ToolKind::Edit);
    assert_eq!(map_pi_tool_kind("grep"), ToolKind::Search);
    assert_eq!(map_pi_tool_kind("find"), ToolKind::Search);
    assert_eq!(map_pi_tool_kind("ls"), ToolKind::Search);
    assert_eq!(map_pi_tool_kind("fetch"), ToolKind::Fetch);
    assert_eq!(map_pi_tool_kind("web_search"), ToolKind::Fetch);
    assert_eq!(map_pi_tool_kind("read_file"), ToolKind::Read);
    assert_eq!(map_pi_tool_kind("write_file"), ToolKind::Edit);
    assert_eq!(map_pi_tool_kind("mystery_tool"), ToolKind::Other);
    assert_eq!(map_pi_tool_kind("BASH"), ToolKind::Execute);
}

#[test]
fn usage_from_message_end_and_turn_end_dedupes_and_skips_zero() {
    let mut state = PiTurnState::new("turn_5");
    state.model = Some("mock-model".into());
    let evs = parse(
        &mut state,
        json!({
            "type": "message_end",
            "message": {
                "role": "assistant",
                "stopReason": "stop",
                "usage": {
                    "input": 100,
                    "output": 200,
                    "cacheRead": 10,
                    "cacheWrite": 5,
                    "totalTokens": 315
                }
            }
        }),
    );
    assert_eq!(types(&evs), vec!["usage.updated"]);
    match &evs[0].payload {
        BerryEventPayload::UsageUpdated { usage } => {
            assert_eq!(usage.input_tokens, 100);
            assert_eq!(usage.output_tokens, 200);
            assert_eq!(usage.total_tokens, Some(315));
            assert_eq!(usage.cache_read_tokens, Some(10));
            assert_eq!(usage.cache_creation_tokens, Some(5));
            assert_eq!(usage.context_tokens, Some(315));
            assert_eq!(usage.context_window, None);
            assert_eq!(usage.model.as_deref(), Some("mock-model"));
        }
        other => panic!("expected usage.updated, got {other:?}"),
    }
    // Pi repeats the same usage on turn_end for the same message: deduped.
    let dup = parse(
        &mut state,
        json!({
            "type": "turn_end",
            "message": {
                "stopReason": "stop",
                "usage": {
                    "input": 100,
                    "output": 200,
                    "cacheRead": 10,
                    "cacheWrite": 5,
                    "totalTokens": 315
                }
            }
        }),
    );
    assert!(
        dup.is_empty(),
        "duplicate usage should be skipped: {:?}",
        types(&dup)
    );

    // turn_end-only usage (message_end skipped) emits usage.updated.
    let mut state2 = PiTurnState::new("turn_6");
    parse(&mut state2, json!({"type": "turn_start"}));
    let evs = parse(
        &mut state2,
        json!({
            "type": "turn_end",
            "message": {
                "stopReason": "stop",
                "usage": {"input": 5, "output": 7, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 12}
            }
        }),
    );
    assert_eq!(types(&evs), vec!["usage.updated"]);
    match &evs[0].payload {
        BerryEventPayload::UsageUpdated { usage } => {
            assert_eq!(usage.input_tokens, 5);
            assert_eq!(usage.output_tokens, 7);
            assert_eq!(usage.total_tokens, Some(12));
            assert_eq!(usage.cache_read_tokens, Some(0));
            assert_eq!(usage.cache_creation_tokens, Some(0));
        }
        other => panic!("expected usage.updated, got {other:?}"),
    }

    // All-zero usage is skipped (legacy hasMeaningfulUsage).
    let mut state3 = PiTurnState::new("turn_7");
    assert!(
        parse(
            &mut state3,
            json!({
                "type": "turn_end",
                "message": {
                    "usage": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0}
                }
            })
        )
        .is_empty()
    );
}

#[test]
fn error_on_message_end_flushes_partial_and_fails_once_across_turn_end() {
    let mut state = PiTurnState::new("turn_8");
    parse(&mut state, json!({"type": "turn_start"}));
    parse(
        &mut state,
        json!({"type": "message_start", "message": {"role": "assistant", "content": []}}),
    );
    let evs = parse(
        &mut state,
        json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 0, "delta": "partial"}
        }),
    );
    assert_eq!(
        delta(&evs[0].payload),
        Some((
            "pi-turn_8-m1-text-0",
            StreamKind::Text,
            0,
            "partial",
            Some(1)
        ))
    );

    let failed_message = json!({
        "role": "assistant",
        "stopReason": "error",
        "errorMessage": "Provider 529: overloaded"
    });
    let evs = parse(
        &mut state,
        json!({"type": "message_end", "message": failed_message}),
    );
    assert_eq!(types(&evs), vec!["message.settled", "error.occurred"]);
    match &evs[0].payload {
        BerryEventPayload::MessageSettled { final_text, .. } => {
            assert_eq!(final_text, "partial")
        }
        other => panic!("expected message.settled, got {other:?}"),
    }
    match &evs[1].payload {
        BerryEventPayload::ErrorOccurred { error } => {
            assert_eq!(error.kind, "provider_error");
            assert_eq!(error.message, "Provider 529: overloaded");
            assert_eq!(error.id, "err-turn_8");
        }
        other => panic!("expected error.occurred, got {other:?}"),
    }
    assert!(state.terminal);
    assert_eq!(state.outcome.as_deref(), Some("failed"));
    assert_eq!(state.error.as_deref(), Some("Provider 529: overloaded"));
    let outcome = outcome_from_state(&state);
    assert_eq!(outcome.outcome, "failed");
    assert_eq!(outcome.error.as_deref(), Some("Provider 529: overloaded"));

    // turn_end repeats the same failed message: no duplicate settled/error.
    let repeated = parse(
        &mut state,
        json!({"type": "turn_end", "message": failed_message}),
    );
    assert!(
        repeated.is_empty(),
        "unexpected repeat: {:?}",
        types(&repeated)
    );
}

#[test]
fn turn_end_error_fallback_without_message_end_and_generic_error() {
    let mut state = PiTurnState::new("turn_9");
    parse(&mut state, json!({"type": "turn_start"}));
    parse(
        &mut state,
        json!({"type": "message_start", "message": {"role": "assistant", "content": []}}),
    );
    let _ = parse(
        &mut state,
        json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 0, "delta": "net"}
        }),
    );
    let evs = parse(
        &mut state,
        json!({
            "type": "turn_end",
            "message": {"stopReason": "error", "errorMessage": "network dropped"}
        }),
    );
    assert_eq!(types(&evs), vec!["message.settled", "error.occurred"]);
    match &evs[1].payload {
        BerryEventPayload::ErrorOccurred { error } => {
            assert_eq!(error.message, "network dropped")
        }
        other => panic!("expected error.occurred, got {other:?}"),
    }

    // Generic error text when errorMessage is absent.
    let mut state2 = PiTurnState::new("turn_10");
    parse(&mut state2, json!({"type": "turn_start"}));
    let evs = parse(
        &mut state2,
        json!({"type": "message_end", "message": {"stopReason": "error"}}),
    );
    assert_eq!(types(&evs), vec!["error.occurred"]);
    match &evs[0].payload {
        BerryEventPayload::ErrorOccurred { error } => {
            assert_eq!(error.message, "Pi agent error")
        }
        other => panic!("expected error.occurred, got {other:?}"),
    }

    // Standalone `error` event.
    let mut state3 = PiTurnState::new("turn_11");
    let evs = parse(&mut state3, json!({"type": "error", "message": "boom"}));
    assert_eq!(types(&evs), vec!["error.occurred"]);
    match &evs[0].payload {
        BerryEventPayload::ErrorOccurred { error } => assert_eq!(error.message, "boom"),
        other => panic!("expected error.occurred, got {other:?}"),
    }
    assert_eq!(outcome_from_state(&state3).outcome, "failed");

    // assistantMessageEvent error sub-type.
    let mut state4 = PiTurnState::new("turn_12");
    let evs = parse(
        &mut state4,
        json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "error", "reason": "bad request"}
        }),
    );
    assert_eq!(types(&evs), vec!["error.occurred"]);
    match &evs[0].payload {
        BerryEventPayload::ErrorOccurred { error } => assert_eq!(error.message, "bad request"),
        other => panic!("expected error.occurred, got {other:?}"),
    }
}

#[test]
fn aborted_stop_reason_is_cancelled_not_an_error() {
    let mut state = PiTurnState::new("turn_13");
    parse(&mut state, json!({"type": "turn_start"}));
    parse(
        &mut state,
        json!({"type": "message_start", "message": {"role": "assistant", "content": []}}),
    );
    let _ = parse(
        &mut state,
        json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 0, "delta": "part"}
        }),
    );
    let evs = parse(
        &mut state,
        json!({
            "type": "message_end",
            "message": {"role": "assistant", "stopReason": "aborted"}
        }),
    );
    assert_eq!(types(&evs), vec!["message.settled"]);
    assert!(!state.error_emitted);
    assert_eq!(state.outcome.as_deref(), Some("cancelled"));
    assert!(!state.terminal);

    let evs = parse(&mut state, json!({"type": "agent_end", "willRetry": false}));
    assert!(evs.is_empty());
    assert!(state.terminal);
    assert_eq!(outcome_from_state(&state).outcome, "cancelled");
    assert_eq!(state.error, None);
}

#[test]
fn compaction_start_end_legacy_alias_and_evidence_gate() {
    let mut state = PiTurnState::new("turn_14");
    // end without start is ignored (evidence gate).
    assert!(
        parse(
            &mut state,
            json!({"type": "compaction_end", "reason": "threshold"})
        )
        .is_empty()
    );

    let evs = parse(
        &mut state,
        json!({"type": "compaction_start", "reason": "threshold"}),
    );
    assert_eq!(types(&evs), vec!["context.compaction.started"]);
    match &evs[0].payload {
        BerryEventPayload::CompactionStarted {
            compaction_id,
            trigger,
            ..
        } => {
            assert_eq!(compaction_id.as_deref(), Some("pi-compaction-turn_14-1"));
            assert_eq!(trigger.as_deref(), Some("threshold"));
        }
        other => panic!("expected context.compaction.started, got {other:?}"),
    }
    // Duplicate start ignored.
    assert!(
        parse(
            &mut state,
            json!({"type": "compaction_start", "reason": "manual"})
        )
        .is_empty()
    );

    let evs = parse(
        &mut state,
        json!({
            "type": "compaction_end",
            "reason": "threshold",
            "aborted": false,
            "willRetry": false,
            "estimatedTokensAfter": 123
        }),
    );
    assert_eq!(types(&evs), vec!["context.compaction.completed"]);
    match &evs[0].payload {
        BerryEventPayload::CompactionCompleted {
            compaction_id,
            tokens_before,
            tokens_after,
            ..
        } => {
            assert_eq!(compaction_id.as_deref(), Some("pi-compaction-turn_14-1"));
            assert_eq!(*tokens_before, None);
            assert_eq!(*tokens_after, Some(123));
        }
        other => panic!("expected context.compaction.completed, got {other:?}"),
    }
    // Second end has no matching start.
    assert!(parse(&mut state, json!({"type": "compaction_end"})).is_empty());

    // Legacy auto_compaction_* aliases normalize to the same lifecycle.
    let evs = parse(&mut state, json!({"type": "auto_compaction_start"}));
    assert_eq!(types(&evs), vec!["context.compaction.started"]);
    match &evs[0].payload {
        BerryEventPayload::CompactionStarted {
            compaction_id,
            trigger,
            ..
        } => {
            assert_eq!(compaction_id.as_deref(), Some("pi-compaction-turn_14-2"));
            assert_eq!(trigger.as_deref(), Some("threshold"));
        }
        other => panic!("expected context.compaction.started, got {other:?}"),
    }
    let evs = parse(
        &mut state,
        json!({"type": "auto_compaction_end", "reason": "manual"}),
    );
    assert_eq!(types(&evs), vec!["context.compaction.completed"]);
    match &evs[0].payload {
        BerryEventPayload::CompactionCompleted {
            compaction_id,
            tokens_before,
            tokens_after,
            ..
        } => {
            assert_eq!(compaction_id.as_deref(), Some("pi-compaction-turn_14-2"));
            assert_eq!(*tokens_before, None);
            assert_eq!(*tokens_after, None);
        }
        other => panic!("expected context.compaction.completed, got {other:?}"),
    }

    // Compaction ending with errorMessage maps to context.compaction.failed.
    let _ = parse(
        &mut state,
        json!({"type": "compaction_start", "reason": "overflow"}),
    );
    let evs = parse(
        &mut state,
        json!({"type": "compaction_end", "errorMessage": "summarizer failed"}),
    );
    assert_eq!(types(&evs), vec!["context.compaction.failed"]);
    match &evs[0].payload {
        BerryEventPayload::CompactionFailed {
            compaction_id,
            error,
        } => {
            assert_eq!(compaction_id.as_deref(), Some("pi-compaction-turn_14-3"));
            assert_eq!(error, "summarizer failed");
        }
        other => panic!("expected context.compaction.failed, got {other:?}"),
    }
}

#[test]
fn plan_update_maps_to_plan_updated() {
    let mut state = PiTurnState::new("turn_15");
    let evs = parse(
        &mut state,
        json!({
            "type": "plan_update",
            "plan": [
                {"content": "first", "status": "completed", "priority": "high"},
                "second"
            ]
        }),
    );
    assert_eq!(types(&evs), vec!["plan.updated"]);
    assert_eq!(evs[0].native_item_id.as_deref(), Some("pi-plan-turn_15"));
    match &evs[0].payload {
        BerryEventPayload::PlanUpdated { plan } => {
            let expected = PlanRecord {
                plan_id: "pi-plan-turn_15".into(),
                kind: Some("todo_list".into()),
                status: None,
                entries: None,
                markdown: None,
                source: Some("pi".into()),
                ..Default::default()
            };
            assert_eq!(plan.plan_id, expected.plan_id);
            assert_eq!(plan.kind, expected.kind);
            assert_eq!(plan.source, expected.source);
            let entries = plan.entries.as_ref().unwrap();
            assert_eq!(entries.len(), 2);
            assert_eq!(entries[0].content, "first");
            assert_eq!(entries[0].status.as_deref(), Some("completed"));
            assert_eq!(entries[0].priority.as_deref(), Some("high"));
            assert_eq!(entries[1].content, "second");
        }
        other => panic!("expected plan.updated, got {other:?}"),
    }

    let evs = parse(
        &mut state,
        json!({
            "type": "todo_update",
            "todos": [{"text": "do it", "status": "in_progress", "activeForm": "doing it"}]
        }),
    );
    assert_eq!(types(&evs), vec!["plan.updated"]);
    match &evs[0].payload {
        BerryEventPayload::PlanUpdated { plan } => {
            let entries = plan.entries.as_ref().unwrap();
            assert_eq!(entries[0].content, "do it");
            assert_eq!(entries[0].active_form.as_deref(), Some("doing it"));
        }
        other => panic!("expected plan.updated, got {other:?}"),
    }
    assert!(parse(&mut state, json!({"type": "plan_update", "plan": []})).is_empty());
}

#[test]
fn agent_end_will_retry_is_not_terminal_until_final_end() {
    let mut state = PiTurnState::new("turn_16");
    parse(&mut state, json!({"type": "turn_start"}));
    let evs = parse(
        &mut state,
        json!({"type": "agent_end", "messages": [], "willRetry": true}),
    );
    assert!(evs.is_empty());
    assert!(!state.terminal);
    assert_eq!(state.outcome, None);

    let evs = parse(
        &mut state,
        json!({"type": "agent_end", "messages": [], "willRetry": false}),
    );
    assert!(evs.is_empty());
    assert!(state.terminal);
    assert_eq!(state.outcome.as_deref(), Some("completed"));
    assert_eq!(outcome_from_state(&state).outcome, "completed");

    // agent_settled alone also settles a completed turn.
    let mut state2 = PiTurnState::new("turn_17");
    let _ = parse(&mut state2, json!({"type": "agent_settled"}));
    assert!(state2.terminal);
    assert_eq!(outcome_from_state(&state2).outcome, "completed");
}

#[test]
fn unknown_and_malformed_events_are_ignored_without_panicking() {
    let mut state = PiTurnState::new("turn_18");
    assert!(parse_pi_event(&Value::Null, &mut state).is_empty());
    assert!(parse_pi_event(&json!("text"), &mut state).is_empty());
    assert!(parse_pi_event(&json!([1, 2]), &mut state).is_empty());
    assert!(parse_pi_event(&json!({"no_type": true}), &mut state).is_empty());
    assert!(parse_pi_event(&json!({"type": "mystery_event", "x": 1}), &mut state).is_empty());
    for ignored in [
        json!({"type": "response", "command": "prompt", "success": true}),
        json!({"type": "keep_alive"}),
        json!({"type": "agent_start"}),
        json!({"type": "extension_ui_request", "id": "u1", "method": "notify"}),
        json!({"type": "entry_appended", "entry": {}}),
        json!({"type": "message_update"}),
        json!({"type": "message_update", "assistantMessageEvent": {"type": "text_delta"}}),
        json!({"type": "tool_execution_start", "toolName": "bash"}),
        json!({"type": "tool_execution_end", "toolCallId": "missing-name"}),
    ] {
        assert!(
            parse_pi_event(&ignored, &mut state).is_empty(),
            "unexpected events for {ignored}"
        );
    }
    assert!(!state.terminal);
    assert_eq!(state.outcome, None);
}

#[test]
fn session_info_changed_maps_to_title_event() {
    let mut state = PiTurnState::new("turn_19");
    let evs = parse(
        &mut state,
        json!({"type": "session_info_changed", "name": "Renamed Pi Session"}),
    );
    assert_eq!(types(&evs), vec!["session.title.changed"]);
    match &evs[0].payload {
        BerryEventPayload::SessionTitleChanged { title } => {
            assert_eq!(title, "Renamed Pi Session")
        }
        other => panic!("expected session.title.changed, got {other:?}"),
    }
    assert!(
        parse(
            &mut state,
            json!({"type": "session_info_changed", "name": "  "})
        )
        .is_empty()
    );
}

#[test]
fn flush_pi_streams_is_idempotent_and_direct_stream_fields_are_default() {
    let mut state = PiTurnState::new("turn_20");
    state.text_streams.insert(
        0,
        PiStream {
            stream_id: "pi-turn_20-m1-text-0".into(),
            text: "hi".into(),
            settled: false,
        },
    );
    let first = flush_pi_streams(&mut state);
    assert_eq!(types(&first), vec!["message.settled"]);
    assert!(flush_pi_streams(&mut state).is_empty());
}

// ---------------------------------------------------------------------------
// TurnRunner envelope: event_id stability across identical fixture runs
// ---------------------------------------------------------------------------

struct FixturePiAdapter {
    fixture: Vec<Value>,
}

#[async_trait]
impl AgentAdapter for FixturePiAdapter {
    fn name(&self) -> &'static str {
        "pi"
    }

    async fn run_turn(
        &self,
        ctx: TurnContext,
        _prompt: String,
        events: mpsc::UnboundedSender<AdapterEvent>,
    ) -> AdapterOutcome {
        let mut state = PiTurnState::new(ctx.turn_id.clone());
        for value in &self.fixture {
            for event in parse_pi_event(value, &mut state) {
                let _ = events.send(event);
            }
        }
        for event in flush_pi_streams(&mut state) {
            let _ = events.send(event);
        }
        outcome_from_state(&state)
    }
}

fn fixture_events() -> Vec<Value> {
    vec![
        json!({"type": "turn_start"}),
        json!({"type": "message_start", "message": {"role": "assistant", "content": []}}),
        json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "thinking_delta", "contentIndex": 0, "delta": "hmm"}
        }),
        json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 1, "delta": "Hi"}
        }),
        json!({
            "type": "message_end",
            "message": {
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": "hmm"},
                    {"type": "text", "text": "Hi"}
                ],
                "stopReason": "stop"
            }
        }),
        json!({"type": "tool_execution_start", "toolCallId": "c1", "toolName": "read", "args": {"path": "a"}}),
        json!({"type": "tool_execution_end", "toolCallId": "c1", "toolName": "read", "result": "data", "isError": false}),
        json!({
            "type": "turn_end",
            "message": {
                "stopReason": "stop",
                "usage": {"input": 1, "output": 2, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 3}
            }
        }),
        json!({"type": "agent_end", "messages": [], "willRetry": false}),
    ]
}

async fn run_fixture_once(fixture: Vec<Value>) -> Vec<berry_protocol::BerryEvent> {
    let adapter: Arc<dyn AgentAdapter> = Arc::new(FixturePiAdapter { fixture });
    let runner = TurnRunner::new("sess-pi-fixture", adapter);
    let events = Arc::new(Mutex::new(Vec::new()));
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
    assert_eq!(outcome.stop_reason.as_deref(), Some("stop"));
    events.lock().unwrap().clone()
}

#[tokio::test]
async fn event_ids_are_stable_and_unique_across_identical_runs() {
    let first = run_fixture_once(fixture_events()).await;
    let second = run_fixture_once(fixture_events()).await;

    let types: Vec<&str> = first.iter().map(|e| e.payload.type_name()).collect();
    assert_eq!(
        types,
        vec![
            "turn.started",
            "thinking.delta",
            "message.delta",
            "message.settled",
            "thinking.settled",
            "tool.started",
            "tool.completed",
            "usage.updated",
            "notice",
            "turn.ended",
        ]
    );

    let ids: Vec<&str> = first.iter().map(|e| e.event_id.as_str()).collect();
    let ids_again: Vec<&str> = second.iter().map(|e| e.event_id.as_str()).collect();
    assert_eq!(
        ids, ids_again,
        "event ids must be deterministic for the same fixture"
    );
    let mut unique = std::collections::HashSet::new();
    for id in &ids {
        assert!(id.starts_with("evt_"));
        assert!(unique.insert(*id), "duplicate event_id {id}");
    }
    for ev in &first {
        assert_eq!(ev.session_id, "sess-pi-fixture");
        assert_eq!(ev.turn_id.as_deref(), Some("turn_1"));
    }
}
