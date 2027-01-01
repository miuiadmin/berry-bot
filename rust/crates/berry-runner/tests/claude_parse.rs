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

#[test]
fn init_emits_config_mode_and_catalog() {
    let mut state = ClaudeTurnState::new("turn_init");
    let events = parse_lines(
        &[
            r#"{"type":"system","subtype":"init","session_id":"s-init","model":"glm-5.4","permissionMode":"acceptEdits","cwd":"/tmp","claude_code_version":"2.1.358","tools":["Read","Bash"],"skills":["pdf"],"slash_commands":["compact","plan"],"mcp_servers":[{"name":"berry"}]}"#,
        ],
        &mut state,
    );
    let config = events
        .iter()
        .find_map(|p| match p {
            BerryEventPayload::SessionConfigChanged { config } => Some(config.clone()),
            _ => None,
        })
        .expect("config event");
    assert_eq!(config.model.as_deref(), Some("glm-5.4"));
    assert_eq!(config.permission_mode.as_deref(), Some("acceptEdits"));
    assert_eq!(config.cwd.as_deref(), Some("/tmp"));
    assert_eq!(config.native_version.as_deref(), Some("2.1.358"));
    assert_eq!(config.reason.as_deref(), Some("init"));
    assert!(events.iter().any(|p| matches!(
        p,
        BerryEventPayload::SessionModeChanged { permission_mode: Some(mode), .. } if mode == "acceptEdits"
    )));
    let catalog = events
        .iter()
        .find_map(|p| match p {
            BerryEventPayload::SessionCommandsChanged { catalog } => Some(catalog.clone()),
            _ => None,
        })
        .expect("catalog event");
    assert_eq!(catalog.tools, vec!["Read", "Bash"]);
    assert_eq!(catalog.skills, vec!["pdf"]);
    assert_eq!(catalog.agents.len(), 0);
    assert_eq!(catalog.commands.len(), 2);
    assert_eq!(catalog.commands[0].name, "compact");
    assert_eq!(catalog.commands[0].kind.as_deref(), Some("slash_command"));
    assert_eq!(catalog.mcp_servers.len(), 1);
}

#[test]
fn per_message_streams_and_settled_rows() {
    let mut state = ClaudeTurnState::new("turn_multi");
    let events = parse_lines(
        &[
            r#"{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1","model":"glm-5.4","usage":{"input_tokens":10}}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}}"#,
            r#"{"type":"stream_event","event":{"type":"message_stop"}}"#,
            r#"{"type":"assistant","message":{"id":"m1","model":"glm-5.4","content":[{"type":"text","text":"Hello"}]}}"#,
            r#"{"type":"stream_event","event":{"type":"message_start","message":{"id":"m2","model":"glm-5.4"}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Second"}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":" answer"}}}"#,
            r#"{"type":"stream_event","event":{"type":"message_stop"}}"#,
            r#"{"type":"assistant","message":{"id":"m2","model":"glm-5.4","content":[{"type":"text","text":"Second answer"}]}}"#,
        ],
        &mut state,
    );
    let deltas: Vec<(String, String)> = events
        .iter()
        .filter_map(|p| match p {
            BerryEventPayload::MessageDelta { stream, delta, .. } => {
                Some((stream.stream_id.clone(), delta.clone()))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        deltas,
        vec![
            ("msg-turn_multi".to_string(), "Hello".to_string()),
            ("msg-turn_multi-2".to_string(), "Second".to_string()),
            ("msg-turn_multi-2".to_string(), " answer".to_string()),
        ]
    );
    let settled: Vec<(String, String)> = events
        .iter()
        .filter_map(|p| match p {
            BerryEventPayload::MessageSettled {
                stream, final_text, ..
            } => Some((stream.stream_id.clone(), final_text.clone())),
            _ => None,
        })
        .collect();
    assert_eq!(
        settled,
        vec![
            ("msg-turn_multi".to_string(), "Hello".to_string()),
            ("msg-turn_multi-2".to_string(), "Second answer".to_string()),
        ]
    );
}

#[test]
fn result_cost_model_usage_and_round_summary() {
    let mut state = ClaudeTurnState::new("turn_cost");
    let events = parse_lines(
        &[
            r#"{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1","model":"glm-5.4","usage":{"input_tokens":100,"cache_read_input_tokens":900}}}}"#,
            r#"{"type":"assistant","message":{"id":"m1","model":"glm-5.4","content":[{"type":"text","text":"ok"}]}}"#,
            r#"{"type":"result","subtype":"success","is_error":false,"num_turns":2,"duration_ms":1234,"duration_api_ms":1000,"stop_reason":"end_turn","terminal_reason":"completed","model":"glm-5.4","total_cost_usd":0.25,"usage":{"input_tokens":110,"output_tokens":5,"cache_read_input_tokens":903,"cache_creation_input_tokens":2,"output_tokens_details":{"thinking_tokens":7}},"modelUsage":{"glm-5.4":{"inputTokens":110,"outputTokens":5,"cacheReadInputTokens":903,"cacheCreationInputTokens":2,"thinkingTokens":7,"costUSD":0.25,"contextWindow":1000000,"maxOutputTokens":32000,"webSearchRequests":1,"provider":"firstParty"}},"permission_denials":[{"tool_name":"Bash","tool_use_id":"tu_1"}]}"#,
        ],
        &mut state,
    );
    let usage = events
        .iter()
        .find_map(|p| match p {
            BerryEventPayload::UsageUpdated { usage } => Some(usage.clone()),
            _ => None,
        })
        .expect("usage.updated");
    assert_eq!(usage.thought_tokens, Some(7));
    assert_eq!(usage.cost_usd, Some(0.25));
    assert_eq!(usage.duration_api_ms, Some(1000));
    assert_eq!(usage.basis.as_deref(), Some("turn"));
    let model_usage = usage.model_usage.as_ref().expect("model usage");
    assert_eq!(model_usage.len(), 1);
    assert_eq!(model_usage[0].model, "glm-5.4");
    assert_eq!(model_usage[0].context_window, Some(1_000_000));
    assert_eq!(model_usage[0].web_search_requests, Some(1));
    assert_eq!(model_usage[0].provider.as_deref(), Some("firstParty"));

    let summary = events
        .iter()
        .find_map(|p| match p {
            BerryEventPayload::UsageRoundSummary { summary } => {
                Some(serde_json::to_value(summary).expect("summary json"))
            }
            _ => None,
        })
        .expect("usage.round_summary");
    assert_eq!(summary["total_cost_usd"], 0.25);
    assert_eq!(summary["api_duration_ms"], 1000);
    assert_eq!(summary["terminal_reason"], "completed");
    assert_eq!(summary["modelUsage"]["glm-5.4"]["contextWindow"], 1_000_000);
    assert_eq!(summary["permission_denials"].as_array().unwrap().len(), 1);

    let denial = events.iter().find_map(|p| match p {
        BerryEventPayload::Notice {
            code: Some(code),
            source: Some(source),
            ..
        } if code == "permission_denied" && source == "claude" => Some(()),
        _ => None,
    });
    assert!(denial.is_some());
}

#[test]
fn api_retry_thinking_tokens_and_assistant_error() {
    let mut state = ClaudeTurnState::new("turn_retry");
    let events = parse_lines(
        &[
            r#"{"type":"system","subtype":"api_retry","attempt":2,"max_retries":5,"retry_delay_ms":1500,"error_status":"529","error":"overloaded"}"#,
            r#"{"type":"system","subtype":"thinking_tokens","estimated_tokens":42,"estimated_tokens_delta":5}"#,
            r#"{"type":"assistant","error":{"message":"Prompt is too long","type":"invalid_request_error"}}"#,
        ],
        &mut state,
    );
    let retry = events
        .iter()
        .find_map(|p| match p {
            BerryEventPayload::ErrorRetry {
                attempt,
                max_attempts,
                retry_after_ms,
                error,
            } => Some((*attempt, *max_attempts, *retry_after_ms, error.clone())),
            _ => None,
        })
        .expect("error.retry");
    assert_eq!(retry.0, Some(2));
    assert_eq!(retry.1, Some(5));
    assert_eq!(retry.2, Some(1500));
    assert_eq!(retry.3.unwrap().code.as_deref(), Some("529"));
    assert!(events.iter().any(|p| matches!(
        p,
        BerryEventPayload::UsageThinking {
            tokens: 42,
            delta: Some(5),
            ..
        }
    )));
    assert!(events.iter().any(|p| matches!(
        p,
        BerryEventPayload::ErrorOccurred { error }
            if error.message == "Prompt is too long" && error.source.as_deref() == Some("claude")
    )));
}

#[test]
fn system_task_frames_mirror_background_and_subagent() {
    let mut state = ClaudeTurnState::new("turn_task");
    state.session_id = Some("s-task".into());
    let events = parse_lines(
        &[
            r#"{"type":"system","subtype":"task_started","task_id":"t1","task_type":"local_agent","description":"Explore repo","prompt":"look around","tool_use_id":"tu_9"}"#,
            r#"{"type":"system","subtype":"task_progress","task_id":"t1","last_tool_name":"Read","usage":{"total_tokens":50,"tool_uses":1,"duration_ms":100}}"#,
            r#"{"type":"system","subtype":"task_updated","task_id":"t1","patch":{"status":"in_progress"}}"#,
            r#"{"type":"system","subtype":"task_notification","task_id":"t1","status":"completed","summary":"done"}"#,
        ],
        &mut state,
    );
    let types: Vec<&str> = events.iter().map(|p| p.type_name()).collect();
    assert!(types.contains(&"background.started"));
    assert!(types.contains(&"subagent.started"));
    assert!(types.contains(&"background.updated"));
    assert!(types.contains(&"subagent.updated"));
    assert!(types.contains(&"background.finished"));
    assert!(types.contains(&"subagent.completed"));
    let sub = events.iter().find_map(|p| match p {
        BerryEventPayload::SubagentCompleted { subagent } => Some(subagent.clone()),
        _ => None,
    });
    assert_eq!(sub.unwrap().agent_id, "t1");
    let finished = events.iter().find_map(|p| match p {
        BerryEventPayload::BackgroundFinished { task } => Some(task.clone()),
        _ => None,
    });
    assert_eq!(finished.unwrap().status, "completed");
}

#[test]
fn thinking_block_fallback_tool_progress_and_summary() {
    let mut state = ClaudeTurnState::new("turn_fallback");
    let events = parse_lines(
        &[
            r#"{"type":"assistant","message":{"id":"m1","content":[{"type":"thinking","thinking":"deep thought"},{"type":"text","text":"answer"},{"type":"tool_use","id":"tu_1","name":"Bash","input":{"command":"sleep 1"}}]}}"#,
            r#"{"type":"tool_progress","tool_use_id":"tu_1","elapsed_time_seconds":12}"#,
            r#"{"type":"tool_use_summary","summary":"Ran 1 tool","preceding_tool_use_ids":["tu_1"]}"#,
        ],
        &mut state,
    );
    assert!(events.iter().any(|p| matches!(
        p,
        BerryEventPayload::ThinkingDelta { delta, .. } if delta == "deep thought"
    )));
    assert!(events.iter().any(|p| matches!(
        p,
        BerryEventPayload::ToolUpdated { tool }
            if tool.call_id == "tu_1"
                && tool.progress.as_ref().and_then(|p| p.get("elapsedSeconds")).and_then(|v| v.as_f64()) == Some(12.0)
    )));
    assert!(events.iter().any(|p| matches!(
        p,
        BerryEventPayload::Notice { code: Some(code), .. } if code == "tool_summary"
    )));
}

#[test]
fn claude_tool_progress_heartbeat_resolves_synthetic_id_to_running_call() {
    // Captured from Claude Code 2.1.358 while a foreground Bash ran past 30s
    // and 60s: the heartbeat carries `<call>-heartbeat-<n>` in `tool_use_id`
    // and the real call id in `parent_tool_use_id`. Both older direct-id and
    // the real heartbeat shape must land on the running call.
    let mut state = ClaudeTurnState::new("turn_heartbeat");
    let events = parse_lines(
        &[
            r#"{"type":"assistant","message":{"id":"m1","content":[{"type":"tool_use","id":"call_bash_1","name":"Bash","input":{"command":"for i in 1 2 3; do echo tick$i; sleep 10; done"}}]}}"#,
            r#"{"type":"system","subtype":"task_started","task_id":"bqq3o38rl","run_id":"0mycynskl-3f93b502","tool_use_id":"call_bash_1","description":"Print seven tick markers ten seconds apart","is_backgrounded":false,"task_type":"local_bash"}"#,
            r#"{"type":"tool_progress","tool_use_id":"call_bash_1-heartbeat-0","tool_name":"Bash","parent_tool_use_id":"call_bash_1","elapsed_time_seconds":30,"heartbeat":true,"description":"Print seven tick markers ten seconds apart"}"#,
            r#"{"type":"tool_progress","tool_use_id":"call_bash_1-heartbeat-1","tool_name":"Bash","parent_tool_use_id":"call_bash_1","elapsed_time_seconds":60,"heartbeat":true,"description":"Print seven tick markers ten seconds apart"}"#,
        ],
        &mut state,
    );
    let updates: Vec<_> = events
        .iter()
        .filter_map(|p| match p {
            BerryEventPayload::ToolUpdated { tool } => Some(tool.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(updates.len(), 2);
    for (i, expected) in [30.0_f64, 60.0_f64].into_iter().enumerate() {
        let tool = &updates[i];
        assert_eq!(tool.call_id, "call_bash_1");
        assert_eq!(tool.status, ToolStatus::InProgress);
        let progress = tool.progress.as_ref().expect("progress");
        assert_eq!(progress["elapsedSeconds"].as_f64(), Some(expected));
        assert_eq!(progress["heartbeat"].as_bool(), Some(true));
        assert_eq!(progress["toolName"].as_str(), Some("Bash"));
        assert_eq!(
            progress["description"].as_str(),
            Some("Print seven tick markers ten seconds apart")
        );
    }
    // The synthetic heartbeat id never becomes a tool call of its own.
    assert!(state.tools.contains_key("call_bash_1"));
    assert!(!state.tools.contains_key("call_bash_1-heartbeat-0"));
}

#[test]
fn real_claude_2_1_358_stream_sample_parses_into_unified_events() {
    // Captured from `claude -p ... --output-format stream-json --verbose
    // --include-partial-messages` (Claude Code 2.1.358): init, status,
    // thinking_tokens, stream_event blocks, assistant thinking/text, result.
    let sample = include_str!("fixtures/claude-2.1.358-sample.jsonl");
    let mut state = ClaudeTurnState::new("turn_real");
    let mut events = Vec::new();
    for line in sample.lines() {
        events.extend(parse_claude_line(line, &mut state));
    }
    let types: Vec<&str> = events.iter().map(|e| e.payload.type_name()).collect();
    assert!(types.contains(&"session.config.changed"));
    assert!(types.contains(&"session.commands.changed"));
    assert!(types.contains(&"thinking.delta"));
    assert!(types.contains(&"message.delta"));
    assert!(types.contains(&"message.settled"));
    assert!(types.contains(&"usage.thinking"));
    assert!(types.contains(&"usage.updated"));
    assert!(types.contains(&"usage.round_summary"));
    let summary = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::UsageRoundSummary { summary } => {
                Some(serde_json::to_value(summary).expect("summary json"))
            }
            _ => None,
        })
        .unwrap();
    assert!(summary["total_cost_usd"].as_f64().is_some());
    assert_eq!(summary["modelUsage"]["glm-5.4"]["contextWindow"], 1_000_000);
    let usage = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::UsageUpdated { usage } if usage.basis.as_deref() == Some("turn") => {
                Some(usage.clone())
            }
            _ => None,
        })
        .expect("turn usage");
    assert_eq!(usage.context_window, Some(1_000_000));
    assert!(usage.cost_usd.is_some());
    assert!(usage.model_usage.is_some());
}
