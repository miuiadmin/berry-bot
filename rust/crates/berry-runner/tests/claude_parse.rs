use berry_protocol::{BerryEventPayload, StreamKind, ToolKind, ToolStatus};
use berry_runner::claude::{ClaudeTurnState, map_tool_name, parse_claude_line};

fn parse_lines(lines: &[&str], state: &mut ClaudeTurnState) -> Vec<BerryEventPayload> {
    let mut out = Vec::new();
    for line in lines {
        for event in parse_claude_line(line, state) {
            out.push(event.payload);
        }
    }
    out
}

#[test]
fn stream_json_full_turn_streams_text_and_thinking() {
    let mut state = ClaudeTurnState::new("turn_1");
    let lines = [
        r#"{"type":"system","subtype":"init","session_id":"native-sess","tools":[]}"#,
        r#"{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_1"}}}"#,
        r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}}"#,
        r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}}"#,
        r#"{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"hmm"}}}"#,
        // Aggregate line must not duplicate text that was already streamed.
        r#"{"type":"assistant","message":{"id":"msg_1","usage":{"input_tokens":100,"cache_read_input_tokens":900,"cache_creation_input_tokens":0},"content":[{"type":"text","text":"Hello"},{"type":"tool_use","id":"toolu_1","name":"Read","input":{"file_path":"/tmp/a"}}]}}"#,
        r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"file body","is_error":false}]}}"#,
        r#"{"type":"result","subtype":"success","is_error":false,"num_turns":2,"duration_ms":1234,"stop_reason":"end_turn","model":"claude-sonnet-4-5","usage":{"input_tokens":110,"output_tokens":5,"cache_read_input_tokens":903,"cache_creation_input_tokens":2},"modelUsage":{"claude-sonnet-4-5":{"contextWindow":200000,"inputTokens":10,"outputTokens":5}},"result":"done"}"#,
    ];
    let events = parse_lines(&lines, &mut state);

    let message_deltas: Vec<_> = events
        .iter()
        .filter_map(|p| match p {
            BerryEventPayload::MessageDelta {
                stream,
                offset,
                delta,
                revision,
            } => Some((stream, *offset, delta.clone(), *revision)),
            _ => None,
        })
        .collect();
    assert_eq!(
        message_deltas.len(),
        2,
        "assistant aggregate must not duplicate streamed text"
    );
    assert_eq!(message_deltas[0].1, 0);
    assert_eq!(message_deltas[0].2, "Hel");
    assert_eq!(message_deltas[0].3, Some(1));
    assert_eq!(message_deltas[0].0.stream_id, "msg-turn_1");
    assert_eq!(message_deltas[0].0.kind, StreamKind::Text);
    assert_eq!(message_deltas[1].1, 3);
    assert_eq!(message_deltas[1].2, "lo");

    let thinking: Vec<_> = events
        .iter()
        .filter_map(|p| match p {
            BerryEventPayload::ThinkingDelta {
                stream,
                offset,
                delta,
                ..
            } => Some((
                stream.stream_id.clone(),
                stream.kind,
                *offset,
                delta.clone(),
            )),
            _ => None,
        })
        .collect();
    assert_eq!(
        thinking,
        vec![(
            "think-turn_1".to_string(),
            StreamKind::Reasoning,
            0,
            "hmm".to_string()
        )]
    );

    let started = events.iter().find_map(|p| match p {
        BerryEventPayload::ToolStarted { tool } => Some(tool.clone()),
        _ => None,
    });
    let started = started.expect("tool.started emitted from assistant tool_use");
    assert_eq!(started.call_id, "toolu_1");
    assert_eq!(started.native_call_id.as_deref(), Some("toolu_1"));
    assert_eq!(started.name.as_deref(), Some("Read"));
    assert_eq!(started.kind, ToolKind::Read);
    assert_eq!(started.status, ToolStatus::InProgress);
    assert_eq!(
        started.input,
        Some(serde_json::json!({"file_path": "/tmp/a"}))
    );

    let completed = events.iter().find_map(|p| match p {
        BerryEventPayload::ToolCompleted { tool } => Some(tool.clone()),
        _ => None,
    });
    let completed = completed.expect("tool.completed emitted from tool_result");
    assert_eq!(completed.call_id, "toolu_1");
    assert_eq!(completed.status, ToolStatus::Completed);
    assert_eq!(completed.output, Some(serde_json::json!("file body")));
    assert_eq!(completed.name.as_deref(), Some("Read"));

    let usage = events.iter().find_map(|p| match p {
        BerryEventPayload::UsageUpdated { usage } => Some(usage.clone()),
        _ => None,
    });
    let usage = usage.expect("usage.updated emitted from result usage");
    // The result's figures are the turn's cost over its calls…
    assert_eq!(usage.input_tokens, 110);
    assert_eq!(usage.output_tokens, 5);
    assert_eq!(usage.cache_read_tokens, Some(903));
    assert_eq!(usage.cache_creation_tokens, Some(2));
    assert_eq!(usage.total_tokens, Some(115));
    // …and the context is the last call's: its uncached input with the cache it read and wrote.
    assert_eq!(usage.context_tokens, Some(1_000));
    assert_eq!(usage.context_window, Some(200_000));
    assert_eq!(usage.model.as_deref(), Some("claude-sonnet-4-5"));

    assert_eq!(state.text, "Hello");
    assert_eq!(state.thinking, "hmm");
    assert_eq!(state.outcome.as_deref(), Some("completed"));
    assert_eq!(state.stop_reason.as_deref(), Some("end_turn"));
    assert_eq!(state.num_turns, Some(2));
    assert_eq!(state.duration_ms, Some(1234));
    assert!(state.error.is_none());
}

#[test]
fn assistant_text_without_streaming_emits_once() {
    let mut state = ClaudeTurnState::new("turn_2");
    let events = parse_lines(
        &[
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"answer only"}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"second block"}]}}"#,
        ],
        &mut state,
    );
    let deltas: Vec<_> = events
        .iter()
        .filter_map(|p| match p {
            BerryEventPayload::MessageDelta {
                offset,
                delta,
                stream,
                ..
            } => Some((*offset, delta.clone(), stream.stream_id.clone())),
            _ => None,
        })
        .collect();
    assert_eq!(
        deltas,
        vec![(0, "answer only".to_string(), "msg-turn_2".to_string())]
    );
    assert_eq!(state.text, "answer only");
    assert!(state.text_streamed);
}

#[test]
fn result_error_marks_failed_with_stop_reason() {
    let mut state = ClaudeTurnState::new("turn_3");
    let events = parse_lines(
        &[
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"pondering"}}}"#,
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"boom","num_turns":1,"duration_ms":50}"#,
        ],
        &mut state,
    );
    assert!(
        events
            .iter()
            .any(|p| matches!(p, BerryEventPayload::ThinkingDelta { .. }))
    );
    assert!(
        !events
            .iter()
            .any(|p| matches!(p, BerryEventPayload::UsageUpdated { .. }))
    );
    assert_eq!(state.outcome.as_deref(), Some("failed"));
    assert_eq!(state.stop_reason.as_deref(), Some("error_during_execution"));
    assert_eq!(state.error.as_deref(), Some("boom"));
    assert_eq!(state.num_turns, Some(1));
    assert_eq!(state.duration_ms, Some(50));
}

#[test]
fn error_subtype_without_is_error_flag_is_failed() {
    let mut state = ClaudeTurnState::new("turn_4");
    let _ = parse_lines(
        &[r#"{"type":"result","subtype":"error_max_turns","num_turns":3}"#],
        &mut state,
    );
    assert_eq!(state.outcome.as_deref(), Some("failed"));
    assert_eq!(state.stop_reason.as_deref(), Some("error_max_turns"));
    assert!(state.error.is_some());
}

#[test]
fn tool_result_error_emits_tool_failed() {
    let mut state = ClaudeTurnState::new("turn_5");
    let events = parse_lines(
        &[
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"false"}}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"exit 1","is_error":true}]}}"#,
        ],
        &mut state,
    );
    let started = events.iter().find_map(|p| match p {
        BerryEventPayload::ToolStarted { tool } => Some(tool.clone()),
        _ => None,
    });
    assert!(started.is_some());
    assert_eq!(started.unwrap().kind, ToolKind::Execute);
    let failed = events.iter().find_map(|p| match p {
        BerryEventPayload::ToolFailed { tool } => Some(tool.clone()),
        _ => None,
    });
    let failed = failed.expect("tool.failed emitted");
    assert_eq!(failed.call_id, "t1");
    assert_eq!(failed.status, ToolStatus::Failed);
    assert_eq!(failed.error.as_deref(), Some("exit 1"));
    assert_eq!(failed.output, Some(serde_json::json!("exit 1")));
}

#[test]
fn result_success_without_usage() {
    let mut state = ClaudeTurnState::new("turn_6");
    let events = parse_lines(
        &[r#"{"type":"result","subtype":"success","is_error":false,"num_turns":1}"#],
        &mut state,
    );
    assert!(
        !events
            .iter()
            .any(|p| matches!(p, BerryEventPayload::UsageUpdated { .. }))
    );
    assert_eq!(state.outcome.as_deref(), Some("completed"));
    assert_eq!(state.stop_reason.as_deref(), Some("end_turn"));
    assert_eq!(state.num_turns, Some(1));
    assert_eq!(state.duration_ms, None);
}

#[test]
fn malformed_and_unknown_lines_are_ignored() {
    let mut state = ClaudeTurnState::new("turn_7");
    let events = parse_lines(
        &[
            "",
            "   ",
            "not json at all",
            r#"{"type":"system","subtype":"init"}"#,
            r#"{"type":"stream_event","event":{"type":"ping"}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{"}}}"#,
            r#"{"type":"unknown_future_line","x":1}"#,
        ],
        &mut state,
    );
    assert!(events.is_empty());
    assert_eq!(state.outcome, None);
}

#[test]
fn tool_name_mapping() {
    assert_eq!(map_tool_name("Read"), ToolKind::Read);
    assert_eq!(map_tool_name("Edit"), ToolKind::Edit);
    assert_eq!(map_tool_name("Write"), ToolKind::Edit);
    assert_eq!(map_tool_name("NotebookEdit"), ToolKind::Edit);
    assert_eq!(map_tool_name("Bash"), ToolKind::Execute);
    assert_eq!(map_tool_name("Grep"), ToolKind::Search);
    assert_eq!(map_tool_name("Glob"), ToolKind::Search);
    assert_eq!(map_tool_name("WebFetch"), ToolKind::Fetch);
    assert_eq!(map_tool_name("WebSearch"), ToolKind::Fetch);
    assert_eq!(map_tool_name("Task"), ToolKind::Subagent);
    assert_eq!(map_tool_name("Agent"), ToolKind::Subagent);
    assert_eq!(map_tool_name("TodoWrite"), ToolKind::Other);
    assert_eq!(map_tool_name("SomethingNew"), ToolKind::Other);
}

#[test]
fn stream_offsets_count_characters() {
    let mut state = ClaudeTurnState::new("turn_1");
    let lines = [
        r#"{"type":"system","subtype":"init","session_id":"native-sess","tools":[]}"#,
        r#"{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_1"}}}"#,
        r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"当前目录"}}}"#,
        r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"是 /tmp"}}}"#,
        r#"{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"先看"}}}"#,
        r#"{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"再说"}}}"#,
    ];
    let events = parse_lines(&lines, &mut state);
    let said: Vec<(&str, u64, String)> = events
        .iter()
        .filter_map(|payload| match payload {
            BerryEventPayload::MessageDelta { offset, delta, .. } => {
                Some(("message", *offset, delta.clone()))
            }
            BerryEventPayload::ThinkingDelta { offset, delta, .. } => {
                Some(("thinking", *offset, delta.clone()))
            }
            _ => None,
        })
        .collect();
    // In bytes the second text would start at 12: a reader counting
    // characters would read it as a stream that lost its place.
    assert_eq!(
        said,
        vec![
            ("message", 0, "当前目录".to_string()),
            ("message", 4, "是 /tmp".to_string()),
            ("thinking", 0, "先看".to_string()),
            ("thinking", 2, "再说".to_string()),
        ]
    );
}
