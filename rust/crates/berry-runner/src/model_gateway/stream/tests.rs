use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::StreamExt;
use serde_json::{Value, json};

use super::super::ir::{Protocol, StopReason};
use super::super::routes_from_value;
use super::super::server::{GatewayState, router};
use super::decode::StreamDecoder;
use super::encode::DownstreamEncoder;
use super::frame::FrameSplitter;
use super::{DEFAULT_KEEPALIVE_INTERVAL, gateway_stream};

const UPSTREAM_MODEL: &str = "up-model";

fn upstream_fixture(protocol: Protocol) -> String {
    match protocol {
        Protocol::Anthropic => [
            r#"event: message_start
data: {"type":"message_start","message":{"model":"up-model","usage":{"input_tokens":10}}}"#,
            r#"event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}"#,
            r#"event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}"#,
            r#"event: content_block_stop
data: {"type":"content_block_stop","index":0}"#,
            r#"event: content_block_start
data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}"#,
            r#"event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hello"}}"#,
            r#"event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":" world"}}"#,
            r#"event: content_block_stop
data: {"type":"content_block_stop","index":1}"#,
            r#"event: content_block_start
data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"call_w","name":"get_weather","input":{}}}"#,
            r#"event: content_block_delta
data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"city\":"}}"#,
            r#"event: content_block_delta
data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\"Paris\"}"}}"#,
            r#"event: content_block_stop
data: {"type":"content_block_stop","index":2}"#,
            r#"event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}"#,
            r#"event: message_stop
data: {"type":"message_stop"}"#,
        ]
        .join("\n\n")
            + "\n\n",
        Protocol::Responses => [
            r#"event: response.created
data: {"type":"response.created","response":{"model":"up-model","status":"in_progress"}}"#,
            r#"event: response.output_item.added
data: {"type":"response.output_item.added","output_index":0,"item":{"id":"rs_1","type":"reasoning","summary":[]}}"#,
            r#"event: response.reasoning_summary_text.delta
data: {"type":"response.reasoning_summary_text.delta","output_index":0,"item_id":"rs_1","summary_index":0,"delta":"hmm"}"#,
            r#"event: response.output_item.done
data: {"type":"response.output_item.done","output_index":0,"item":{"id":"rs_1","type":"reasoning","summary":[{"type":"summary_text","text":"hmm"}]}}"#,
            r#"event: response.output_item.added
data: {"type":"response.output_item.added","output_index":1,"item":{"id":"msg_1","type":"message","status":"in_progress","role":"assistant","content":[]}}"#,
            r#"event: response.output_text.delta
data: {"type":"response.output_text.delta","output_index":1,"item_id":"msg_1","content_index":0,"delta":"Hello"}"#,
            r#"event: response.output_text.delta
data: {"type":"response.output_text.delta","output_index":1,"item_id":"msg_1","content_index":0,"delta":" world"}"#,
            r#"event: response.output_text.done
data: {"type":"response.output_text.done","output_index":1,"item_id":"msg_1","content_index":0,"text":"Hello world"}"#,
            r#"event: response.output_item.done
data: {"type":"response.output_item.done","output_index":1,"item":{"id":"msg_1","type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":"Hello world","annotations":[]}]}}"#,
            r#"event: response.output_item.added
data: {"type":"response.output_item.added","output_index":2,"item":{"id":"fc_call_w","type":"function_call","call_id":"call_w","name":"get_weather","arguments":"","status":"in_progress"}}"#,
            r#"event: response.function_call_arguments.delta
data: {"type":"response.function_call_arguments.delta","output_index":2,"item_id":"fc_call_w","delta":"{\"city\":"}"#,
            r#"event: response.function_call_arguments.delta
data: {"type":"response.function_call_arguments.delta","output_index":2,"item_id":"fc_call_w","delta":"\"Paris\"}"}"#,
            r#"event: response.output_item.done
data: {"type":"response.output_item.done","output_index":2,"item":{"id":"fc_call_w","type":"function_call","call_id":"call_w","name":"get_weather","arguments":"{\"city\":\"Paris\"}","status":"completed"}}"#,
            r#"event: response.completed
data: {"type":"response.completed","response":{"id":"resp_1","object":"response","status":"completed","model":"up-model","output":[{"id":"rs_1","type":"reasoning","summary":[{"type":"summary_text","text":"hmm"}]},{"id":"msg_1","type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":"Hello world","annotations":[]}]},{"id":"fc_call_w","type":"function_call","call_id":"call_w","name":"get_weather","arguments":"{\"city\":\"Paris\"}","status":"completed"}],"usage":{"input_tokens":10,"output_tokens":5,"input_tokens_details":{"cached_tokens":0},"output_tokens_details":{"reasoning_tokens":0}}}}"#,
        ]
        .join("\n\n")
            + "\n\n",
        Protocol::Chat => [
            r#"data: {"model":"up-model","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"hmm"},"finish_reason":null}]}"#,
            r#"data: {"model":"up-model","choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}"#,
            r#"data: {"model":"up-model","choices":[{"index":0,"delta":{"content":" world"},"finish_reason":null}]}"#,
            r#"data: {"model":"up-model","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_w","type":"function","function":{"name":"get_weather","arguments":""}}]},"finish_reason":null}]}"#,
            r#"data: {"model":"up-model","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"city\":"}}]},"finish_reason":null}]}"#,
            r#"data: {"model":"up-model","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"Paris\"}"}}]},"finish_reason":null}]}"#,
            r#"data: {"model":"up-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}"#,
            "data: [DONE]",
        ]
        .join("\n\n")
            + "\n\n",
        Protocol::Gemini => [
            r#"data: {"candidates":[{"content":{"parts":[{"text":"hmm","thought":true}]}}],"modelVersion":"up-model"}"#,
            r#"data: {"candidates":[{"content":{"parts":[{"text":"Hello"}]}}]}"#,
            r#"data: {"candidates":[{"content":{"parts":[{"text":" world"}]}}]}"#,
            r#"data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"get_weather","args":{"city":"Paris"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5},"modelVersion":"up-model"}"#,
        ]
        .join("\n\n")
            + "\n\n",
    }
}

#[derive(Debug, PartialEq)]
struct Summary {
    text: String,
    thinking: String,
    tools: Vec<(String, Value)>,
    input_tokens: i64,
    output_tokens: i64,
    stop: StopReason,
}

fn anthropic_stop_from(reason: &str) -> StopReason {
    match reason {
        "max_tokens" => StopReason::MaxTokens,
        "tool_use" => StopReason::ToolUse,
        "stop_sequence" => StopReason::StopSequence,
        _ => StopReason::EndTurn,
    }
}

fn chat_stop_from(reason: &str, has_tool: bool) -> StopReason {
    match reason {
        "length" => StopReason::MaxTokens,
        "tool_calls" | "function_call" => StopReason::ToolUse,
        "content_filter" => StopReason::Other,
        _ if has_tool => StopReason::ToolUse,
        _ => StopReason::EndTurn,
    }
}

fn parse_downstream(protocol: Protocol, bytes: &[u8]) -> Summary {
    let mut splitter = FrameSplitter::new(Some("text/event-stream"));
    let mut frames = Vec::new();
    for chunk in bytes.chunks(509) {
        frames.extend(splitter.push(chunk).expect("split downstream"));
    }
    frames.extend(splitter.finish().expect("finish downstream"));
    let mut text = String::new();
    let mut thinking = String::new();
    let mut input_tokens = 0i64;
    let mut output_tokens = 0i64;
    let mut stop = StopReason::EndTurn;
    let mut tools: Vec<(String, Value)> = Vec::new();
    match protocol {
        Protocol::Anthropic => {
            let mut tool_by_index: std::collections::BTreeMap<u64, (String, String, String)> =
                std::collections::BTreeMap::new();
            for frame in frames {
                let Ok(value) = serde_json::from_str::<Value>(&frame.data) else {
                    continue;
                };
                match value.get("type").and_then(Value::as_str).unwrap_or("") {
                    "message_delta" => {
                        if let Some(usage) = value.get("usage") {
                            input_tokens = usage
                                .get("input_tokens")
                                .and_then(Value::as_i64)
                                .unwrap_or(input_tokens);
                            output_tokens = usage
                                .get("output_tokens")
                                .and_then(Value::as_i64)
                                .unwrap_or(output_tokens);
                        }
                        if let Some(reason) =
                            value.pointer("/delta/stop_reason").and_then(Value::as_str)
                        {
                            stop = anthropic_stop_from(reason);
                        }
                    }
                    "content_block_start" => {
                        let index = value.get("index").and_then(Value::as_u64).unwrap_or(0);
                        if value.pointer("/content_block/type").and_then(Value::as_str)
                            == Some("tool_use")
                        {
                            tool_by_index.insert(
                                index,
                                (
                                    value
                                        .pointer("/content_block/id")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string(),
                                    value
                                        .pointer("/content_block/name")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string(),
                                    String::new(),
                                ),
                            );
                        }
                    }
                    "content_block_delta" => {
                        let index = value.get("index").and_then(Value::as_u64).unwrap_or(0);
                        match value
                            .pointer("/delta/type")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                        {
                            "text_delta" => {
                                if let Some(chunk) =
                                    value.pointer("/delta/text").and_then(Value::as_str)
                                {
                                    text.push_str(chunk);
                                }
                            }
                            "thinking_delta" => {
                                if let Some(chunk) =
                                    value.pointer("/delta/thinking").and_then(Value::as_str)
                                {
                                    thinking.push_str(chunk);
                                }
                            }
                            "input_json_delta" => {
                                if let Some(chunk) =
                                    value.pointer("/delta/partial_json").and_then(Value::as_str)
                                    && let Some(entry) = tool_by_index.get_mut(&index)
                                {
                                    entry.2.push_str(chunk);
                                }
                            }
                            _ => {}
                        }
                    }
                    _ => {}
                }
            }
            for (_, (_, name, args)) in tool_by_index {
                tools.push((name, serde_json::from_str(&args).unwrap_or(Value::Null)));
            }
        }
        Protocol::Responses => {
            let mut final_output: Vec<Value> = Vec::new();
            for frame in frames {
                let Ok(value) = serde_json::from_str::<Value>(&frame.data) else {
                    continue;
                };
                match value.get("type").and_then(Value::as_str).unwrap_or("") {
                    "response.output_text.delta" => {
                        if let Some(chunk) = value.get("delta").and_then(Value::as_str) {
                            text.push_str(chunk);
                        }
                    }
                    "response.reasoning_summary_text.delta" => {
                        if let Some(chunk) = value.get("delta").and_then(Value::as_str) {
                            thinking.push_str(chunk);
                        }
                    }
                    "response.completed" => {
                        let response = value.get("response").cloned().unwrap_or(Value::Null);
                        if let Some(usage) = response.get("usage") {
                            input_tokens = usage
                                .get("input_tokens")
                                .and_then(Value::as_i64)
                                .unwrap_or(0);
                            output_tokens = usage
                                .get("output_tokens")
                                .and_then(Value::as_i64)
                                .unwrap_or(0);
                        }
                        final_output = response
                            .get("output")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                        let status = response
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or("completed");
                        let incomplete = response
                            .pointer("/incomplete_details/reason")
                            .and_then(Value::as_str);
                        let has_tool = final_output.iter().any(|item| {
                            item.get("type").and_then(Value::as_str) == Some("function_call")
                        });
                        stop = if status == "incomplete" && incomplete == Some("max_output_tokens")
                        {
                            StopReason::MaxTokens
                        } else if status == "incomplete" {
                            StopReason::Other
                        } else if has_tool {
                            StopReason::ToolUse
                        } else {
                            StopReason::EndTurn
                        };
                    }
                    _ => {}
                }
            }
            for item in final_output {
                if item.get("type").and_then(Value::as_str) == Some("function_call") {
                    let name = item
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let args = item
                        .get("arguments")
                        .and_then(Value::as_str)
                        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                        .unwrap_or(Value::Null);
                    tools.push((name, args));
                }
            }
        }
        Protocol::Gemini => {
            for frame in frames {
                let Ok(value) = serde_json::from_str::<Value>(&frame.data) else {
                    continue;
                };
                if let Some(parts) = value
                    .pointer("/candidates/0/content/parts")
                    .and_then(Value::as_array)
                {
                    for part in parts {
                        if let Some(chunk) = part.get("text").and_then(Value::as_str) {
                            if part
                                .get("thought")
                                .and_then(Value::as_bool)
                                .unwrap_or(false)
                            {
                                thinking.push_str(chunk);
                            } else {
                                text.push_str(chunk);
                            }
                        }
                        if let Some(call) = part.get("functionCall") {
                            tools.push((
                                call.get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string(),
                                call.get("args").cloned().unwrap_or(Value::Null),
                            ));
                        }
                    }
                }
                if let Some(reason) = value
                    .pointer("/candidates/0/finishReason")
                    .and_then(Value::as_str)
                {
                    stop = match reason {
                        "MAX_TOKENS" => StopReason::MaxTokens,
                        "STOP" => {
                            if tools.is_empty() {
                                StopReason::EndTurn
                            } else {
                                StopReason::ToolUse
                            }
                        }
                        _ => StopReason::Other,
                    };
                }
                if let Some(usage) = value.get("usageMetadata") {
                    input_tokens = usage
                        .get("promptTokenCount")
                        .and_then(Value::as_i64)
                        .unwrap_or(input_tokens);
                    output_tokens = usage
                        .get("candidatesTokenCount")
                        .and_then(Value::as_i64)
                        .unwrap_or(output_tokens)
                        + usage
                            .get("thoughtsTokenCount")
                            .and_then(Value::as_i64)
                            .unwrap_or(0);
                }
            }
        }
        Protocol::Chat => {
            let mut tool_map: std::collections::BTreeMap<i64, (String, String, String)> =
                std::collections::BTreeMap::new();
            for frame in frames {
                if frame.data.trim() == "[DONE]" {
                    continue;
                }
                let Ok(value) = serde_json::from_str::<Value>(&frame.data) else {
                    continue;
                };
                if let Some(usage) = value.get("usage") {
                    input_tokens = usage
                        .get("prompt_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(input_tokens);
                    output_tokens = usage
                        .get("completion_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(output_tokens);
                }
                if let Some(choice) = value.pointer("/choices/0") {
                    if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                        stop = chat_stop_from(reason, !tool_map.is_empty());
                    }
                    if let Some(delta) = choice.get("delta") {
                        if let Some(chunk) = delta.get("content").and_then(Value::as_str) {
                            text.push_str(chunk);
                        }
                        if let Some(chunk) = delta.get("reasoning_content").and_then(Value::as_str)
                        {
                            thinking.push_str(chunk);
                        }
                        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                            for call in calls {
                                let index = call.get("index").and_then(Value::as_i64).unwrap_or(0);
                                let entry = tool_map.entry(index).or_default();
                                if let Some(id) = call.get("id").and_then(Value::as_str) {
                                    entry.0 = id.to_string();
                                }
                                if let Some(name) =
                                    call.pointer("/function/name").and_then(Value::as_str)
                                {
                                    entry.1 = name.to_string();
                                }
                                if let Some(args) =
                                    call.pointer("/function/arguments").and_then(Value::as_str)
                                {
                                    entry.2.push_str(args);
                                }
                            }
                        }
                    }
                }
            }
            for (_, (_, name, args)) in tool_map {
                tools.push((name, serde_json::from_str(&args).unwrap_or(Value::Null)));
            }
        }
    }
    Summary {
        text,
        thinking,
        tools,
        input_tokens,
        output_tokens,
        stop,
    }
}

fn expected_summary() -> Summary {
    Summary {
        text: "Hello world".to_string(),
        thinking: "hmm".to_string(),
        tools: vec![("get_weather".to_string(), json!({"city": "Paris"}))],
        input_tokens: 10,
        output_tokens: 5,
        stop: StopReason::ToolUse,
    }
}

fn run_pipeline(upstream: Protocol, downstream: Protocol, chunk_size: usize) -> Vec<u8> {
    let raw = upstream_fixture(upstream);
    let mut splitter = FrameSplitter::new(Some("text/event-stream"));
    let mut decoder = StreamDecoder::new(upstream);
    let mut encoder = DownstreamEncoder::new(downstream, UPSTREAM_MODEL);
    let mut output: Vec<u8> = Vec::new();
    append_bytes(&mut output, encoder.initial_events());
    let mut feed = |frames: Vec<super::frame::StreamFrame>, output: &mut Vec<u8>| {
        for frame in frames {
            for event in decoder.push_frame(frame).expect("decode frame") {
                for bytes in encoder.push(event) {
                    output.extend_from_slice(&bytes);
                }
            }
        }
    };
    for chunk in raw.as_bytes().chunks(chunk_size) {
        let frames = splitter.push(chunk).expect("split chunk");
        feed(frames, &mut output);
    }
    feed(splitter.finish().expect("split finish"), &mut output);
    for event in decoder.finish().expect("decode finish") {
        for bytes in encoder.push(event) {
            output.extend_from_slice(&bytes);
        }
    }
    append_bytes(&mut output, encoder.finish());
    output
}

fn append_bytes(output: &mut Vec<u8>, chunks: Vec<Bytes>) {
    for chunk in chunks {
        output.extend_from_slice(&chunk);
    }
}

fn assert_golden(upstream: Protocol, downstream: Protocol) {
    let chunk_size = 5 + (upstream as usize) * 7 + (downstream as usize) * 3;
    let output = run_pipeline(upstream, downstream, chunk_size);
    let summary = parse_downstream(downstream, &output);
    assert_eq!(
        summary,
        expected_summary(),
        "{upstream:?}->{downstream:?} output:\n{}",
        String::from_utf8_lossy(&output)
    );
}

macro_rules! golden_case {
    ($name:ident, $up:expr, $down:expr) => {
        #[test]
        fn $name() {
            assert_golden($up, $down);
        }
    };
}

golden_case!(
    golden_anthropic_to_anthropic,
    Protocol::Anthropic,
    Protocol::Anthropic
);
golden_case!(
    golden_anthropic_to_responses,
    Protocol::Anthropic,
    Protocol::Responses
);
golden_case!(
    golden_anthropic_to_chat,
    Protocol::Anthropic,
    Protocol::Chat
);
golden_case!(
    golden_anthropic_to_gemini,
    Protocol::Anthropic,
    Protocol::Gemini
);
golden_case!(
    golden_responses_to_anthropic,
    Protocol::Responses,
    Protocol::Anthropic
);
golden_case!(
    golden_responses_to_responses,
    Protocol::Responses,
    Protocol::Responses
);
golden_case!(
    golden_responses_to_chat,
    Protocol::Responses,
    Protocol::Chat
);
golden_case!(
    golden_responses_to_gemini,
    Protocol::Responses,
    Protocol::Gemini
);
golden_case!(
    golden_chat_to_anthropic,
    Protocol::Chat,
    Protocol::Anthropic
);
golden_case!(
    golden_chat_to_responses,
    Protocol::Chat,
    Protocol::Responses
);
golden_case!(golden_chat_to_chat, Protocol::Chat, Protocol::Chat);
golden_case!(golden_chat_to_gemini, Protocol::Chat, Protocol::Gemini);
golden_case!(
    golden_gemini_to_anthropic,
    Protocol::Gemini,
    Protocol::Anthropic
);
golden_case!(
    golden_gemini_to_responses,
    Protocol::Gemini,
    Protocol::Responses
);
golden_case!(golden_gemini_to_chat, Protocol::Gemini, Protocol::Chat);
golden_case!(golden_gemini_to_gemini, Protocol::Gemini, Protocol::Gemini);

#[test]
fn incremental_pipeline_emits_first_event_before_the_rest_arrives() {
    let raw = upstream_fixture(Protocol::Chat);
    let first = raw.find("\n\n").unwrap() + 2;
    let mut splitter = FrameSplitter::new(Some("text/event-stream"));
    let mut decoder = StreamDecoder::new(Protocol::Chat);
    let mut encoder = DownstreamEncoder::new(Protocol::Anthropic, UPSTREAM_MODEL);
    let mut output: Vec<u8> = Vec::new();
    append_bytes(&mut output, encoder.initial_events());
    let frames = splitter.push(&raw.as_bytes()[..first]).unwrap();
    for frame in frames {
        for event in decoder.push_frame(frame).unwrap() {
            for bytes in encoder.push(event) {
                output.extend_from_slice(&bytes);
            }
        }
    }
    let first_text = String::from_utf8_lossy(&output);
    assert!(
        first_text.contains("event: content_block_start"),
        "{first_text}"
    );
    for chunk in raw.as_bytes()[first..].chunks(11) {
        for frame in splitter.push(chunk).unwrap() {
            for event in decoder.push_frame(frame).unwrap() {
                for bytes in encoder.push(event) {
                    output.extend_from_slice(&bytes);
                }
            }
        }
    }
    for frame in splitter.finish().unwrap() {
        for event in decoder.push_frame(frame).unwrap() {
            for bytes in encoder.push(event) {
                output.extend_from_slice(&bytes);
            }
        }
    }
    for event in decoder.finish().unwrap() {
        for bytes in encoder.push(event) {
            output.extend_from_slice(&bytes);
        }
    }
    append_bytes(&mut output, encoder.finish());
    assert_eq!(
        parse_downstream(Protocol::Anthropic, &output),
        expected_summary()
    );
}

#[test]
fn ndjson_upstream_frames_stream_incrementally() {
    let raw = concat!(
        "{\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"a\"},\"finish_reason\":null}]}\n",
        "{\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"b\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2}}\n",
    );
    let mut splitter = FrameSplitter::new(Some("application/x-ndjson"));
    let mut decoder = StreamDecoder::new(Protocol::Chat);
    let mut encoder = DownstreamEncoder::new(Protocol::Gemini, "m");
    let mut output: Vec<u8> = Vec::new();
    let first_end = raw.find('\n').unwrap() + 1;
    for frame in splitter.push(&raw.as_bytes()[..first_end]).unwrap() {
        for event in decoder.push_frame(frame).unwrap() {
            for bytes in encoder.push(event) {
                output.extend_from_slice(&bytes);
            }
        }
    }
    assert!(String::from_utf8_lossy(&output).contains("\"text\":\"a\""));
    for frame in splitter
        .push(&raw.as_bytes()[first_end..])
        .unwrap()
        .into_iter()
        .chain(splitter.finish().unwrap())
    {
        for event in decoder.push_frame(frame).unwrap() {
            for bytes in encoder.push(event) {
                output.extend_from_slice(&bytes);
            }
        }
    }
    for event in decoder.finish().unwrap() {
        for bytes in encoder.push(event) {
            output.extend_from_slice(&bytes);
        }
    }
    append_bytes(&mut output, encoder.finish());
    let summary = parse_downstream(Protocol::Gemini, &output);
    assert_eq!(summary.text, "ab");
    assert_eq!(summary.input_tokens, 3);
    assert_eq!(summary.output_tokens, 2);
    assert_eq!(summary.stop, StopReason::EndTurn);
}

fn stream_body(chunks: Vec<(u64, Vec<u8>)>) -> Body {
    let stream = futures_util::stream::unfold(chunks.into_iter(), |mut iter| async move {
        let (delay_ms, bytes) = iter.next()?;
        if delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        }
        Some((
            Ok::<Bytes, std::convert::Infallible>(Bytes::from(bytes)),
            iter,
        ))
    });
    Body::from_stream(stream)
}

type Chunks = Arc<Vec<(u64, Vec<u8>)>>;

async fn spawn_streaming_upstream(chunks: Vec<(u64, Vec<u8>)>) -> String {
    let shared: Chunks = Arc::new(chunks);
    let app =
        Router::new()
            .fallback(
                move |State(chunks): State<Chunks>,
                      _uri: Uri,
                      _headers: HeaderMap,
                      _body: Bytes| async move {
                    Response::builder()
                        .status(StatusCode::OK)
                        .header("content-type", "text/event-stream")
                        .body(stream_body(chunks.as_ref().clone()))
                        .unwrap()
                },
            )
            .with_state(shared);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://127.0.0.1:{port}")
}

async fn spawn_gateway(routes: Value) -> String {
    let config = routes_from_value(routes).expect("routes");
    let state = Arc::new(GatewayState::new(config, Some("gateway-token".to_string())).unwrap());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router(state)).await;
    });
    format!("http://127.0.0.1:{port}")
}

fn inbound_request(
    client: &reqwest::Client,
    base: &str,
    protocol: Protocol,
    model: &str,
    stream: bool,
) -> reqwest::RequestBuilder {
    match protocol {
        Protocol::Anthropic => client
            .post(format!("{base}/v1/messages"))
            .header("x-api-key", "gateway-token")
            .json(&json!({
                "model": model,
                "max_tokens": 16,
                "stream": stream,
                "messages": [{"role": "user", "content": "hi"}]
            })),
        Protocol::Responses => client
            .post(format!("{base}/v1/responses"))
            .header("authorization", "Bearer gateway-token")
            .json(&json!({"model": model, "stream": stream, "input": "hi"})),
        Protocol::Chat => client
            .post(format!("{base}/v1/chat/completions"))
            .header("authorization", "Bearer gateway-token")
            .json(&json!({
                "model": model,
                "stream": stream,
                "messages": [{"role": "user", "content": "hi"}]
            })),
        Protocol::Gemini => {
            let method = if stream {
                "streamGenerateContent?alt=sse"
            } else {
                "generateContent"
            };
            client
                .post(format!("{base}/v1beta/models/{model}:{method}"))
                .header("x-goog-api-key", "gateway-token")
                .json(&json!({
                    "contents": [{"role": "user", "parts": [{"text": "hi"}]}]
                }))
        }
    }
}

const UPSTREAM_MODEL_NAMES: [(&str, Protocol); 4] = [
    ("m-anthropic", Protocol::Anthropic),
    ("m-responses", Protocol::Responses),
    ("m-chat", Protocol::Chat),
    ("m-gemini", Protocol::Gemini),
];

fn upstream_model_for(protocol: Protocol) -> &'static str {
    UPSTREAM_MODEL_NAMES
        .iter()
        .find(|(_, candidate)| *candidate == protocol)
        .map(|(name, _)| *name)
        .unwrap()
}

fn routes_for_upstream(base: &str, protocol: Protocol) -> Value {
    let (upstream_protocol, model) = match protocol {
        Protocol::Anthropic => ("anthropic-messages", "m-anthropic"),
        Protocol::Responses => ("openai-responses", "m-responses"),
        Protocol::Chat => ("openai-chat", "m-chat"),
        Protocol::Gemini => ("google-generative-ai", "m-gemini"),
    };
    json!({
        "routes": [{
            "model": model,
            "upstream_protocol": upstream_protocol,
            "base_url": base,
            "apiKey": "upstream-key"
        }]
    })
}

fn ttft_fixture(upstream: Protocol) -> (String, String) {
    match upstream {
        Protocol::Anthropic => (
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"fast\"}}\n\n".to_string(),
            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":1}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n".to_string(),
        ),
        Protocol::Responses => (
            "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"output_index\":0,\"item_id\":\"m\",\"content_index\":0,\"delta\":\"fast\"}\n\n".to_string(),
            "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"r\",\"object\":\"response\",\"status\":\"completed\",\"model\":\"up-model\",\"output\":[{\"id\":\"m\",\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"fast\"}]}],\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}}\n\n".to_string(),
        ),
        Protocol::Chat => (
            "data: {\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"fast\"},\"finish_reason\":null}]}\n\n".to_string(),
            "data: {\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n".to_string(),
        ),
        Protocol::Gemini => (
            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"fast\"}]}}]}\n\n".to_string(),
            "data: {\"candidates\":[{\"content\":{\"parts\":[]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":1,\"candidatesTokenCount\":1}}\n\n".to_string(),
        ),
    }
}

#[tokio::test]
async fn ttft_fragmented_upstream_reaches_every_downstream_protocol_under_500ms() {
    let mut worst_ttft = Duration::ZERO;
    let mut pairs = 0usize;
    for upstream in [
        Protocol::Anthropic,
        Protocol::Responses,
        Protocol::Chat,
        Protocol::Gemini,
    ] {
        let (first, finish) = ttft_fixture(upstream);
        let split = first.len() / 2;
        let chunks = vec![
            (0, first.as_bytes()[..split].to_vec()),
            (20, first.as_bytes()[split..].to_vec()),
            (200, finish.into_bytes()),
        ];
        let upstream_base = spawn_streaming_upstream(chunks).await;
        let gateway = spawn_gateway(routes_for_upstream(&upstream_base, upstream)).await;
        let client = reqwest::Client::new();
        for downstream in [
            Protocol::Anthropic,
            Protocol::Responses,
            Protocol::Chat,
            Protocol::Gemini,
        ] {
            let started = Instant::now();
            let response = inbound_request(
                &client,
                &gateway,
                downstream,
                upstream_model_for(upstream),
                true,
            )
            .send()
            .await
            .expect("gateway request");
            assert_eq!(response.status(), 200);
            let mut stream = response.bytes_stream();
            let mut all = Vec::new();
            let mut first_fast = None;
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.expect("body chunk");
                all.extend_from_slice(&chunk);
                if first_fast.is_none() && all.windows(4).any(|window| window == b"fast") {
                    first_fast = Some(started.elapsed());
                }
            }
            let finished = started.elapsed();
            let first_fast = first_fast.unwrap_or_else(|| {
                panic!(
                    "no content before stream end: {upstream:?}->{downstream:?}: {}",
                    String::from_utf8_lossy(&all)
                )
            });
            assert!(
                first_fast <= Duration::from_millis(500),
                "TTFT {first_fast:?} > 500ms for {upstream:?}->{downstream:?}"
            );
            worst_ttft = worst_ttft.max(first_fast);
            pairs += 1;
            assert!(
                finished.saturating_sub(first_fast) >= Duration::from_millis(100),
                "buffered whole-stream for {upstream:?}->{downstream:?}: first={first_fast:?} finished={finished:?}"
            );
        }
    }
    println!(
        "TTFT_RECEIPT W1-05 pairs={pairs} max_ttft_ms={:.2} limit_ms=500",
        worst_ttft.as_secs_f64() * 1000.0
    );
}

#[tokio::test]
async fn keepalive_bytes_are_sent_while_upstream_is_silent() {
    let (first, finish) = ttft_fixture(Protocol::Chat);
    let upstream_base =
        spawn_streaming_upstream(vec![(150, first.into_bytes()), (0, finish.into_bytes())]).await;
    let response = reqwest::Client::new()
        .post(format!("{upstream_base}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();
    let mut stream = Box::pin(gateway_stream(
        response,
        Protocol::Chat,
        Protocol::Gemini,
        "m".to_string(),
        Duration::from_millis(25),
    ));
    let mut seen = Vec::new();
    let mut before_content = 0usize;
    let mut all = String::new();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.unwrap();
        let text = String::from_utf8_lossy(&bytes).to_string();
        if !text.contains("\"text\":\"fast\"") {
            before_content += 1;
            seen.push(text.clone());
        }
        all.push_str(&text);
    }
    assert!(
        before_content > 0 && seen.iter().any(|chunk| chunk.contains(": keepalive")),
        "expected keepalive before content: {all}"
    );
    assert!(all.contains("\"text\":\"fast\""), "{all}");
}

async fn spawn_status_upstream(status: Arc<AtomicU16>) -> String {
    let app = Router::new()
        .fallback(
            move |State(status): State<Arc<AtomicU16>>, _uri: Uri, _body: Bytes| async move {
                let code = status.load(Ordering::SeqCst);
                let status =
                    StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                (
                    status,
                    Json(json!({"error": {"message": format!("upstream failed {code}")}})),
                )
                    .into_response()
            },
        )
        .with_state(status);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://127.0.0.1:{port}")
}

#[tokio::test]
async fn error_statuses_keep_original_status_and_native_envelope_4x4() {
    let status = Arc::new(AtomicU16::new(401));
    let upstream_base = spawn_status_upstream(status.clone()).await;
    let gateway = spawn_gateway(json!({
        "routes": [
            {"model": "m-anthropic", "upstream_protocol": "anthropic-messages", "base_url": upstream_base, "apiKey": "k"},
            {"model": "m-responses", "upstream_protocol": "openai-responses", "base_url": upstream_base, "apiKey": "k"},
            {"model": "m-chat", "upstream_protocol": "openai-chat", "base_url": upstream_base, "apiKey": "k"},
            {"model": "m-gemini", "upstream_protocol": "google-generative-ai", "base_url": upstream_base, "apiKey": "k"}
        ]
    }))
    .await;
    let client = reqwest::Client::new();
    for upstream in [
        Protocol::Anthropic,
        Protocol::Responses,
        Protocol::Chat,
        Protocol::Gemini,
    ] {
        for downstream in [
            Protocol::Anthropic,
            Protocol::Responses,
            Protocol::Chat,
            Protocol::Gemini,
        ] {
            for code in [401u16, 429, 500, 503] {
                status.store(code, Ordering::SeqCst);
                let response = inbound_request(
                    &client,
                    &gateway,
                    downstream,
                    upstream_model_for(upstream),
                    true,
                )
                .send()
                .await
                .expect("gateway error request");
                assert_eq!(
                    response.status().as_u16(),
                    code,
                    "{upstream:?}->{downstream:?} keeps {code}"
                );
                let body: Value = response.json().await.expect("native JSON error");
                match downstream {
                    Protocol::Anthropic => {
                        assert_eq!(body["type"], "error");
                        assert_eq!(body["error"]["reasonCode"], "upstream-error");
                        assert!(
                            body["error"]["message"]
                                .as_str()
                                .unwrap_or("")
                                .contains("upstream failed")
                        );
                    }
                    Protocol::Responses | Protocol::Chat => {
                        assert_eq!(body["error"]["code"], "upstream-error");
                        assert!(
                            body["error"]["message"]
                                .as_str()
                                .unwrap_or("")
                                .contains("upstream failed")
                        );
                    }
                    Protocol::Gemini => {
                        assert_eq!(body["error"]["code"], code);
                        assert!(
                            body["error"]["message"]
                                .as_str()
                                .unwrap_or("")
                                .contains("upstream failed")
                        );
                    }
                }
            }
        }
    }
}

async fn spawn_gated_upstream(drop_flag: Arc<std::sync::atomic::AtomicBool>) -> String {
    struct Guard(Arc<std::sync::atomic::AtomicBool>);
    impl Drop for Guard {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }
    struct GuardedStream {
        _guard: Guard,
        inner: std::pin::Pin<
            Box<dyn futures_util::Stream<Item = Result<Bytes, std::convert::Infallible>> + Send>,
        >,
    }
    impl futures_util::Stream for GuardedStream {
        type Item = Result<Bytes, std::convert::Infallible>;
        fn poll_next(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Self::Item>> {
            self.inner.as_mut().poll_next(cx)
        }
    }
    let app = Router::new()
        .fallback(
            move |State(flag): State<Arc<std::sync::atomic::AtomicBool>>,
                  _uri: Uri,
                  _body: Bytes| async move {
                let inner =
                    futures_util::stream::pending::<Result<Bytes, std::convert::Infallible>>();
                let stream = GuardedStream {
                    _guard: Guard(flag),
                    inner: Box::pin(inner),
                };
                Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", "text/event-stream")
                    .body(Body::from_stream(stream))
                    .unwrap()
            },
        )
        .with_state(drop_flag);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://127.0.0.1:{port}")
}

#[tokio::test]
async fn cancelling_the_client_before_first_byte_drops_upstream_stream() {
    let dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let upstream_base = spawn_gated_upstream(dropped.clone()).await;
    let response = reqwest::Client::new()
        .post(format!("{upstream_base}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let mut stream = Box::pin(gateway_stream(
        response,
        Protocol::Chat,
        Protocol::Gemini,
        "m".to_string(),
        Duration::from_millis(20),
    ));
    // Poll once (keepalive) then cancel before any upstream content arrives.
    let first = stream.next().await.expect("first keepalive").unwrap();
    assert!(String::from_utf8_lossy(&first).contains("keepalive"));
    drop(stream);
    let mut observed = false;
    for _ in 0..100 {
        if dropped.load(Ordering::SeqCst) {
            observed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        observed,
        "dropping the downstream stream must cancel upstream"
    );
}

#[tokio::test]
async fn http_caller_cancel_before_first_byte_cancels_upstream() {
    let dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let upstream_base = spawn_gated_upstream(dropped.clone()).await;
    let gateway = spawn_gateway(routes_for_upstream(&upstream_base, Protocol::Chat)).await;
    let response = reqwest::Client::new()
        .post(format!("{gateway}/v1/messages"))
        .header("x-api-key", "gateway-token")
        .json(&json!({
            "model": "m-chat",
            "max_tokens": 8,
            "stream": true,
            "messages": [{"role": "user", "content": "hi"}]
        }))
        .send()
        .await
        .expect("gateway response headers");
    assert_eq!(response.status(), 200);
    // Cancel before the upstream ever produces its first byte.
    drop(response);
    let mut observed = false;
    for _ in 0..100 {
        if dropped.load(Ordering::SeqCst) {
            observed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        observed,
        "dropping the HTTP caller must cancel the upstream response body"
    );
}

#[tokio::test]
async fn passthrough_same_protocol_streams_incrementally() {
    for protocol in [
        Protocol::Anthropic,
        Protocol::Responses,
        Protocol::Chat,
        Protocol::Gemini,
    ] {
        let (first, finish) = ttft_fixture(protocol);
        let upstream_base = spawn_streaming_upstream(vec![
            (0, first.clone().into_bytes()),
            (150, finish.clone().into_bytes()),
        ])
        .await;
        let gateway = spawn_gateway(routes_for_upstream(&upstream_base, protocol)).await;
        let client = reqwest::Client::new();
        let started = Instant::now();
        let response = inbound_request(
            &client,
            &gateway,
            protocol,
            upstream_model_for(protocol),
            true,
        )
        .send()
        .await
        .expect("passthrough request");
        assert_eq!(response.status(), 200);
        let mut stream = response.bytes_stream();
        let mut all = Vec::new();
        let mut first_fast = None;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.unwrap();
            all.extend_from_slice(&chunk);
            if first_fast.is_none() && all.windows(4).any(|window| window == b"fast") {
                first_fast = Some(started.elapsed());
            }
        }
        let finished = started.elapsed();
        let first_fast = first_fast.expect("passthrough content arrived");
        assert!(
            first_fast <= Duration::from_millis(500),
            "{protocol:?} passthrough first byte {first_fast:?}"
        );
        assert!(
            finished.saturating_sub(first_fast) >= Duration::from_millis(80),
            "{protocol:?} passthrough was buffered"
        );
        assert_eq!(
            String::from_utf8_lossy(&all),
            format!("{first}{finish}"),
            "{protocol:?} passthrough must stay byte-exact"
        );
    }
}

#[tokio::test]
async fn large_request_body_over_6_mib_passes_through_conversion() {
    let seen_body = Arc::new(Mutex::new(Vec::<u8>::new()));
    let shared = seen_body.clone();
    let app = Router::new().fallback(
        move |State(seen): State<Arc<Mutex<Vec<u8>>>>, _uri: Uri, body: Bytes| async move {
            seen.lock().unwrap().extend_from_slice(&body);
            Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "text/event-stream")
                .body(Body::from(
                    "data: {\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
                ))
                .unwrap()
        },
    )
    .layer(DefaultBodyLimit::max(32 * 1024 * 1024))
    .with_state(shared);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let upstream_base = format!("http://127.0.0.1:{port}");
    let gateway = spawn_gateway(routes_for_upstream(&upstream_base, Protocol::Chat)).await;
    let big = "x".repeat(6_500_000);
    let response = reqwest::Client::new()
        .post(format!("{gateway}/v1/messages"))
        .header("x-api-key", "gateway-token")
        .json(&json!({
            "model": "m-chat",
            "max_tokens": 8,
            "stream": true,
            "messages": [{"role": "user", "content": [{"type": "text", "text": big}]}]
        }))
        .send()
        .await
        .expect("6.5MiB request");
    let status = response.status();
    let text = response.text().await.unwrap();
    assert_eq!(status, 200, "gateway body: {text}");
    let body = seen_body.lock().unwrap().clone();
    assert!(
        body.len() > 6 * 1024 * 1024,
        "upstream should receive >6MiB converted body, got {} bytes",
        body.len()
    );
    let sent: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        sent.pointer("/messages/0/content")
            .and_then(Value::as_str)
            .map(str::len),
        Some(6_500_000)
    );
}

#[test]
fn large_upstream_stream_over_6_mib_streams_without_whole_body_buffering() {
    let mut raw = String::new();
    let piece = "x".repeat(100_000);
    for _ in 0..70 {
        raw.push_str(&format!(
            "data: {{\"model\":\"up-model\",\"choices\":[{{\"index\":0,\"delta\":{{\"content\":\"{piece}\"}},\"finish_reason\":null}}]}}\n\n"
        ));
    }
    raw.push_str("data: {\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":70000}}\n\ndata: [DONE]\n\n");
    assert!(raw.len() > 6 * 1024 * 1024);
    let mut splitter = FrameSplitter::new(Some("text/event-stream"));
    let mut decoder = StreamDecoder::new(Protocol::Chat);
    let mut encoder = DownstreamEncoder::new(Protocol::Anthropic, UPSTREAM_MODEL);
    let mut output: Vec<u8> = Vec::new();
    append_bytes(&mut output, encoder.initial_events());
    let first_frame_end = raw.find("\n\n").unwrap() + 2;
    for frame in splitter.push(&raw.as_bytes()[..first_frame_end]).unwrap() {
        for event in decoder.push_frame(frame).unwrap() {
            for bytes in encoder.push(event) {
                output.extend_from_slice(&bytes);
            }
        }
    }
    assert!(
        String::from_utf8_lossy(&output).contains("content_block_delta"),
        "first delta must be emitted before the rest of a >6MiB stream arrives"
    );
    let mut rest = &raw.as_bytes()[first_frame_end..];
    while !rest.is_empty() {
        let take = rest.len().min(65_536);
        for frame in splitter.push(&rest[..take]).unwrap() {
            for event in decoder.push_frame(frame).unwrap() {
                for bytes in encoder.push(event) {
                    output.extend_from_slice(&bytes);
                }
            }
        }
        rest = &rest[take..];
    }
    for frame in splitter.finish().unwrap() {
        for event in decoder.push_frame(frame).unwrap() {
            for bytes in encoder.push(event) {
                output.extend_from_slice(&bytes);
            }
        }
    }
    for event in decoder.finish().unwrap() {
        for bytes in encoder.push(event) {
            output.extend_from_slice(&bytes);
        }
    }
    append_bytes(&mut output, encoder.finish());
    let summary = parse_downstream(Protocol::Anthropic, &output);
    assert_eq!(summary.text.len(), 7_000_000);
    assert_eq!(summary.output_tokens, 70_000);
}

#[test]
fn default_keepalive_is_ten_seconds() {
    assert_eq!(DEFAULT_KEEPALIVE_INTERVAL, Duration::from_secs(10));
}
