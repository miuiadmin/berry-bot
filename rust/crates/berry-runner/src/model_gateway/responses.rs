//! Responses: upstream wire JSON -> canonical IR -> inbound wire JSON or SSE
//! events, for Anthropic Messages, OpenAI Responses, Google Gemini and Chat.

use std::collections::{BTreeMap, HashMap};

use bytes::Bytes;
use serde_json::{Value, json};

use super::ir::{
    GatewayResponse, Part, Protocol, StopReason, Usage, error_envelope, i64_at, str_at,
    text_of_content,
};

// ---------------------------------------------------------------------------
// Upstream response JSON -> IR
// ---------------------------------------------------------------------------

pub fn parse_upstream_response(
    protocol: Protocol,
    body: &Value,
) -> Result<GatewayResponse, String> {
    if let Some(error) = body.get("error").filter(|v| !v.is_null()) {
        let message = str_at(error, "message")
            .or_else(|| str_at(body, "message"))
            .unwrap_or("upstream error");
        return Err(message.to_string());
    }
    match protocol {
        Protocol::Anthropic => parse_anthropic_response(body),
        Protocol::Responses => parse_responses_response(body),
        Protocol::Gemini => parse_gemini_response(body),
        Protocol::Chat => parse_chat_response(body),
    }
}

fn parse_anthropic_response(body: &Value) -> Result<GatewayResponse, String> {
    let mut content = Vec::new();
    if let Some(blocks) = body.get("content").and_then(Value::as_array) {
        for block in blocks {
            match str_at(block, "type") {
                Some("text") => {
                    if let Some(text) = str_at(block, "text").filter(|t| !t.is_empty()) {
                        content.push(Part::Text(text.to_string()));
                    }
                }
                Some("thinking") => {
                    if let Some(text) = str_at(block, "thinking").filter(|t| !t.is_empty()) {
                        content.push(Part::Thinking(text.to_string()));
                    }
                }
                Some("tool_use") | Some("server_tool_use") | Some("mcp_tool_use") => {
                    content.push(Part::ToolUse {
                        id: str_at(block, "id").unwrap_or("call_1").to_string(),
                        name: str_at(block, "name").unwrap_or("tool").to_string(),
                        input: block.get("input").cloned().unwrap_or_else(|| json!({})),
                    });
                }
                _ => {}
            }
        }
    }
    let stop_reason = match str_at(body, "stop_reason") {
        Some("max_tokens") => StopReason::MaxTokens,
        Some("tool_use") => StopReason::ToolUse,
        Some("stop_sequence") => StopReason::StopSequence,
        _ => StopReason::EndTurn,
    };
    let usage = body
        .get("usage")
        .map(|u| Usage {
            input_tokens: i64_at(u, "input_tokens").unwrap_or(0),
            output_tokens: i64_at(u, "output_tokens").unwrap_or(0),
            cache_read_tokens: i64_at(u, "cache_read_input_tokens").unwrap_or(0),
            cache_write_tokens: i64_at(u, "cache_creation_input_tokens").unwrap_or(0),
            reasoning_tokens: 0,
        })
        .unwrap_or_default();
    Ok(GatewayResponse {
        content,
        stop_reason,
        usage,
        model: str_at(body, "model").unwrap_or("").to_string(),
    })
}

fn parse_responses_response(body: &Value) -> Result<GatewayResponse, String> {
    let mut content = Vec::new();
    let mut index = 0usize;
    if let Some(output) = body.get("output").and_then(Value::as_array) {
        for item in output {
            match str_at(item, "type") {
                Some("message") => {
                    if let Some(parts) = item.get("content").and_then(Value::as_array) {
                        for part in parts {
                            if let Some(text) = str_at(part, "text").filter(|t| !t.is_empty()) {
                                content.push(Part::Text(text.to_string()));
                            }
                        }
                    }
                }
                Some("function_call") => {
                    let arguments = str_at(item, "arguments")
                        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                        .unwrap_or_else(|| json!({}));
                    content.push(Part::ToolUse {
                        id: str_at(item, "call_id")
                            .or_else(|| str_at(item, "id"))
                            .unwrap_or(&format!("call_{index}"))
                            .to_string(),
                        name: str_at(item, "name").unwrap_or("tool").to_string(),
                        input: arguments,
                    });
                    index += 1;
                }
                Some("reasoning") => {
                    let text = item
                        .get("summary")
                        .and_then(Value::as_array)
                        .map(|parts| text_of_content(&Value::Array(parts.clone())))
                        .unwrap_or_default();
                    if !text.is_empty() {
                        content.push(Part::Thinking(text));
                    }
                }
                _ => {}
            }
        }
    }
    let status = str_at(body, "status").unwrap_or("completed");
    let incomplete_max = body
        .pointer("/incomplete_details/reason")
        .and_then(Value::as_str)
        == Some("max_output_tokens");
    let has_tool = content.iter().any(|p| matches!(p, Part::ToolUse { .. }));
    let stop_reason = if has_tool {
        StopReason::ToolUse
    } else if status == "incomplete" {
        if incomplete_max {
            StopReason::MaxTokens
        } else {
            StopReason::Other
        }
    } else {
        StopReason::EndTurn
    };
    let usage_obj = body.get("usage").cloned().unwrap_or_default();
    let cached = usage_obj
        .pointer("/input_tokens_details/cached_tokens")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let reasoning = usage_obj
        .pointer("/output_tokens_details/reasoning_tokens")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let input_total = i64_at(&usage_obj, "input_tokens").unwrap_or(0);
    let usage = Usage {
        input_tokens: (input_total - cached).max(0),
        output_tokens: i64_at(&usage_obj, "output_tokens").unwrap_or(0),
        cache_read_tokens: cached,
        cache_write_tokens: 0,
        reasoning_tokens: reasoning,
    };
    Ok(GatewayResponse {
        content,
        stop_reason,
        usage,
        model: str_at(body, "model").unwrap_or("").to_string(),
    })
}

fn parse_gemini_response(body: &Value) -> Result<GatewayResponse, String> {
    let mut content = Vec::new();
    let Some(candidate) = body.pointer("/candidates/0") else {
        // Prompt feedback / blocked prompt with no candidates.
        let usage = gemini_usage(body);
        return Ok(GatewayResponse {
            content,
            stop_reason: StopReason::Other,
            usage,
            model: String::new(),
        });
    };
    if let Some(parts) = candidate
        .pointer("/content/parts")
        .and_then(Value::as_array)
    {
        for (index, part) in parts.iter().enumerate() {
            if let Some(text) = str_at(part, "text") {
                if part
                    .get("thought")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                {
                    content.push(Part::Thinking(text.to_string()));
                } else if !text.is_empty() {
                    content.push(Part::Text(text.to_string()));
                }
            }
            if let Some(call) = part.get("functionCall") {
                content.push(Part::ToolUse {
                    id: format!("gemini_call_{index}"),
                    name: str_at(call, "name").unwrap_or("tool").to_string(),
                    input: call.get("args").cloned().unwrap_or_else(|| json!({})),
                });
            }
        }
    }
    let finish = str_at(candidate, "finishReason").map(str::to_string);
    let has_tool = content.iter().any(|p| matches!(p, Part::ToolUse { .. }));
    let stop_reason = match finish.as_deref() {
        Some("MAX_TOKENS") => StopReason::MaxTokens,
        Some("STOP") if has_tool => StopReason::ToolUse,
        Some("STOP") | None => StopReason::EndTurn,
        Some("SAFETY") | Some("RECITATION") | Some("MALFORMED_FUNCTION_CALL") | Some("OTHER") => {
            StopReason::Other
        }
        Some(_) => StopReason::EndTurn,
    };
    Ok(GatewayResponse {
        content,
        stop_reason,
        usage: gemini_usage(body),
        model: String::new(),
    })
}

fn gemini_usage(body: &Value) -> Usage {
    let Some(usage) = body.get("usageMetadata") else {
        return Usage::default();
    };
    let cached = i64_at(usage, "cachedContentTokenCount").unwrap_or(0);
    let prompt = i64_at(usage, "promptTokenCount").unwrap_or(0);
    let thoughts = i64_at(usage, "thoughtsTokenCount").unwrap_or(0);
    Usage {
        input_tokens: (prompt - cached).max(0),
        output_tokens: i64_at(usage, "candidatesTokenCount").unwrap_or(0) + thoughts,
        cache_read_tokens: cached,
        cache_write_tokens: 0,
        reasoning_tokens: thoughts,
    }
}

fn parse_chat_response(body: &Value) -> Result<GatewayResponse, String> {
    let choice = body.pointer("/choices/0").cloned().unwrap_or_default();
    let message = choice.get("message").cloned().unwrap_or_default();
    let mut content = Vec::new();
    if let Some(reasoning) = str_at(&message, "reasoning_content").filter(|t| !t.is_empty()) {
        content.push(Part::Thinking(reasoning.to_string()));
    }
    let text = text_of_content(message.get("content").unwrap_or(&Value::Null));
    if !text.is_empty() {
        content.push(Part::Text(text));
    }
    if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
        for call in calls {
            let function = call.get("function").cloned().unwrap_or_default();
            let arguments = str_at(&function, "arguments")
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                .unwrap_or_else(|| json!({}));
            content.push(Part::ToolUse {
                id: str_at(call, "id").unwrap_or("call_1").to_string(),
                name: str_at(&function, "name").unwrap_or("tool").to_string(),
                input: arguments,
            });
        }
    }
    let stop_reason = match str_at(&choice, "finish_reason") {
        Some("length") => StopReason::MaxTokens,
        Some("tool_calls") | Some("function_call") => StopReason::ToolUse,
        Some("content_filter") => StopReason::Other,
        _ => {
            if content.iter().any(|p| matches!(p, Part::ToolUse { .. })) {
                StopReason::ToolUse
            } else {
                StopReason::EndTurn
            }
        }
    };
    let usage_obj = body.get("usage").cloned().unwrap_or_default();
    let cached = usage_obj
        .pointer("/prompt_tokens_details/cached_tokens")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let reasoning = usage_obj
        .pointer("/completion_tokens_details/reasoning_tokens")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let prompt = i64_at(&usage_obj, "prompt_tokens").unwrap_or(0);
    let usage = Usage {
        input_tokens: (prompt - cached).max(0),
        output_tokens: i64_at(&usage_obj, "completion_tokens").unwrap_or(0),
        cache_read_tokens: cached,
        cache_write_tokens: 0,
        reasoning_tokens: reasoning,
    };
    Ok(GatewayResponse {
        content,
        stop_reason,
        usage,
        model: str_at(body, "model").unwrap_or("").to_string(),
    })
}

// ---------------------------------------------------------------------------
// IR -> inbound protocol response JSON / SSE
// ---------------------------------------------------------------------------

pub fn content_type_for(_protocol: Protocol, stream: bool) -> &'static str {
    if stream {
        "text/event-stream"
    } else {
        "application/json"
    }
}

fn anthropic_stop(stop: StopReason) -> &'static str {
    match stop {
        StopReason::MaxTokens => "max_tokens",
        StopReason::ToolUse => "tool_use",
        StopReason::StopSequence => "stop_sequence",
        StopReason::EndTurn | StopReason::Other => "end_turn",
    }
}

fn responses_status(stop: StopReason) -> (&'static str, Option<&'static str>) {
    match stop {
        StopReason::MaxTokens => ("incomplete", Some("max_output_tokens")),
        StopReason::Other => ("incomplete", Some("content_filter")),
        _ => ("completed", None),
    }
}

fn gemini_finish(stop: StopReason) -> &'static str {
    match stop {
        StopReason::MaxTokens => "MAX_TOKENS",
        StopReason::Other => "OTHER",
        _ => "STOP",
    }
}

fn chat_finish(stop: StopReason) -> &'static str {
    match stop {
        StopReason::MaxTokens => "length",
        StopReason::ToolUse => "tool_calls",
        StopReason::Other => "content_filter",
        _ => "stop",
    }
}

fn id_for(prefix: &str, model: &str) -> String {
    // Deterministic-enough short id without a random dependency.
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{prefix}_{:x}_{}", nanos & 0xffff_ffff, model.len())
}

fn anthropic_content_blocks(response: &GatewayResponse) -> Vec<Value> {
    response
        .content
        .iter()
        .filter_map(|part| match part {
            Part::Text(text) => Some(json!({"type": "text", "text": text})),
            Part::Thinking(text) => {
                Some(json!({"type": "thinking", "thinking": text, "signature": ""}))
            }
            Part::ToolUse { id, name, input } => Some(json!({
                "type": "tool_use", "id": id, "name": name, "input": input
            })),
            Part::ToolResult { .. } => None,
        })
        .collect()
}

pub fn encode_response_json(protocol: Protocol, response: &GatewayResponse, model: &str) -> Value {
    let stop = response.effective_stop();
    match protocol {
        Protocol::Anthropic => {
            let mut usage = json!({
                "input_tokens": response.usage.input_tokens,
                "output_tokens": response.usage.output_tokens
            });
            if response.usage.cache_read_tokens > 0 {
                usage["cache_read_input_tokens"] = json!(response.usage.cache_read_tokens);
            }
            if response.usage.cache_write_tokens > 0 {
                usage["cache_creation_input_tokens"] = json!(response.usage.cache_write_tokens);
            }
            json!({
                "id": id_for("msg", model),
                "type": "message",
                "role": "assistant",
                "model": model,
                "content": anthropic_content_blocks(response),
                "stop_reason": anthropic_stop(stop),
                "stop_sequence": null,
                "usage": usage
            })
        }
        Protocol::Responses => {
            let mut output = Vec::new();
            let mut text = String::new();
            for part in &response.content {
                match part {
                    Part::Text(chunk) => text.push_str(chunk),
                    Part::Thinking(chunk) => {
                        output.push(json!({
                            "id": id_for("rs", model),
                            "type": "reasoning",
                            "summary": [{"type": "summary_text", "text": chunk}]
                        }));
                    }
                    Part::ToolUse { id, name, input } => output.push(json!({
                        "id": format!("fc_{id}"),
                        "type": "function_call",
                        "call_id": id,
                        "name": name,
                        "arguments": serde_json::to_string(input).unwrap_or_else(|_| "{}".into()),
                        "status": "completed"
                    })),
                    Part::ToolResult { .. } => {}
                }
            }
            if !text.is_empty() {
                output.push(json!({
                    "id": id_for("msg", model),
                    "type": "message",
                    "status": "completed",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": text, "annotations": []}]
                }));
            }
            let (status, incomplete) = responses_status(stop);
            let mut body = json!({
                "id": id_for("resp", model),
                "object": "response",
                "created_at": 0,
                "status": status,
                "model": model,
                "output": output,
                "usage": {
                    "input_tokens": response.usage.input_tokens + response.usage.cache_read_tokens,
                    "output_tokens": response.usage.output_tokens,
                    "total_tokens": response.usage.input_tokens + response.usage.cache_read_tokens + response.usage.output_tokens,
                    "input_tokens_details": {"cached_tokens": response.usage.cache_read_tokens},
                    "output_tokens_details": {"reasoning_tokens": response.usage.reasoning_tokens}
                }
            });
            if let Some(reason) = incomplete {
                body["incomplete_details"] = json!({"reason": reason});
            }
            body
        }
        Protocol::Gemini => {
            let mut parts = Vec::new();
            for part in &response.content {
                match part {
                    Part::Text(chunk) => parts.push(json!({"text": chunk})),
                    Part::Thinking(chunk) => parts.push(json!({"text": chunk, "thought": true})),
                    Part::ToolUse { name, input, .. } => {
                        parts.push(json!({"functionCall": {"name": name, "args": input}}))
                    }
                    Part::ToolResult { .. } => {}
                }
            }
            let mut frame = json!({
                "candidates": [{
                    "content": {"role": "model", "parts": parts},
                    "finishReason": gemini_finish(stop),
                    "index": 0
                }],
                "usageMetadata": {
                    "promptTokenCount": response.usage.input_tokens + response.usage.cache_read_tokens,
                    "candidatesTokenCount": (response.usage.output_tokens - response.usage.reasoning_tokens).max(0),
                    "thoughtsTokenCount": response.usage.reasoning_tokens,
                    "cachedContentTokenCount": response.usage.cache_read_tokens,
                    "totalTokenCount": response.usage.input_tokens + response.usage.cache_read_tokens + response.usage.output_tokens
                },
                "modelVersion": model
            });
            if response.usage.reasoning_tokens == 0 {
                frame["usageMetadata"]
                    .as_object_mut()
                    .map(|obj| obj.remove("thoughtsTokenCount"));
            }
            frame
        }
        Protocol::Chat => {
            let text = response.text();
            let tool_calls: Vec<Value> = response
                .content
                .iter()
                .filter_map(|part| match part {
                    Part::ToolUse { id, name, input } => Some(json!({
                        "id": id,
                        "type": "function",
                        "function": {
                            "name": name,
                            "arguments": serde_json::to_string(input).unwrap_or_else(|_| "{}".into())
                        }
                    })),
                    _ => None,
                })
                .collect();
            let mut message = json!({"role": "assistant", "content": if text.is_empty() && !tool_calls.is_empty() { Value::Null } else { Value::String(text) }});
            if !tool_calls.is_empty() {
                message["tool_calls"] = Value::Array(tool_calls);
            }
            json!({
                "id": id_for("chatcmpl", model),
                "object": "chat.completion",
                "created": 0,
                "model": model,
                "choices": [{"index": 0, "message": message, "finish_reason": chat_finish(stop)}],
                "usage": {
                    "prompt_tokens": response.usage.input_tokens + response.usage.cache_read_tokens,
                    "completion_tokens": response.usage.output_tokens,
                    "total_tokens": response.usage.input_tokens + response.usage.cache_read_tokens + response.usage.output_tokens,
                    "prompt_tokens_details": {"cached_tokens": response.usage.cache_read_tokens}
                }
            })
        }
    }
}

fn sse_event(name: Option<&str>, data: &Value) -> Bytes {
    let payload = serde_json::to_string(data).unwrap_or_else(|_| "{}".into());
    match name {
        Some(name) => Bytes::from(format!("event: {name}\ndata: {payload}\n\n")),
        None => Bytes::from(format!("data: {payload}\n\n")),
    }
}

/// One SSE stream body from an upstream (already read whole): the complete
/// answer in the canonical IR. Upstreams that answer JSON despite a stream
/// request are read as JSON. Works for Anthropic Messages events, OpenAI
/// Responses events (`response.completed` carries the final response), Chat
/// chunks and Gemini `streamGenerateContent?alt=sse` frames.
pub fn parse_upstream_stream(protocol: Protocol, bytes: &[u8]) -> Result<GatewayResponse, String> {
    let text =
        std::str::from_utf8(bytes).map_err(|_| "upstream stream is not UTF-8".to_string())?;
    let trimmed = text.trim_start();
    if trimmed.starts_with('{') {
        let value: Value = serde_json::from_str(trimmed)
            .map_err(|err| format!("upstream answer is not JSON: {err}"))?;
        return parse_upstream_response(protocol, &value);
    }
    let frames = parse_sse_frames(text);
    match protocol {
        Protocol::Anthropic => parse_anthropic_stream(&frames),
        Protocol::Responses => parse_responses_stream(&frames),
        Protocol::Gemini => parse_gemini_stream(&frames),
        Protocol::Chat => parse_chat_stream(&frames),
    }
}

fn parse_sse_frames(text: &str) -> Vec<(Option<String>, String)> {
    let mut frames = Vec::new();
    let mut event: Option<String> = None;
    let mut data: Vec<String> = Vec::new();
    for line in text.lines() {
        if line.is_empty() {
            if !data.is_empty() {
                frames.push((event.take(), data.join("\n")));
                data.clear();
            }
            event = None;
            continue;
        }
        if line.starts_with(':') {
            continue; // SSE comment / keepalive
        }
        if let Some(name) = line.strip_prefix("event:") {
            event = Some(name.trim().to_string());
        } else if let Some(chunk) = line.strip_prefix("data:") {
            data.push(chunk.trim_start().to_string());
        }
    }
    if !data.is_empty() {
        frames.push((event, data.join("\n")));
    }
    frames
}

fn stream_error_message(value: &Value) -> Option<String> {
    value.get("error").filter(|v| !v.is_null()).map(|error| {
        str_at(error, "message")
            .or_else(|| str_at(value, "message"))
            .unwrap_or("upstream error")
            .to_string()
    })
}

fn anthropic_stream_stop(reason: Option<&str>) -> StopReason {
    match reason {
        Some("max_tokens") => StopReason::MaxTokens,
        Some("tool_use") => StopReason::ToolUse,
        Some("stop_sequence") => StopReason::StopSequence,
        _ => StopReason::EndTurn,
    }
}

fn parse_anthropic_stream(frames: &[(Option<String>, String)]) -> Result<GatewayResponse, String> {
    let mut content: Vec<Part> = Vec::new();
    let mut block_at: HashMap<u64, usize> = HashMap::new();
    let mut tool_json: HashMap<usize, String> = HashMap::new();
    let mut usage = Usage::default();
    let mut stop_reason = StopReason::EndTurn;
    let mut model = String::new();
    let mut saw = false;
    for (event, data) in frames {
        if data.trim() == "[DONE]" || data.trim().is_empty() {
            continue;
        }
        let value: Value = serde_json::from_str(data)
            .map_err(|err| format!("upstream stream frame is not JSON: {err}"))?;
        if event.as_deref() == Some("error") || str_at(&value, "type") == Some("error") {
            let message = stream_error_message(&value)
                .or_else(|| {
                    value
                        .pointer("/error/message")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| "upstream error".to_string());
            return Err(message);
        }
        saw = true;
        match str_at(&value, "type") {
            Some("message_start") => {
                if let Some(message) = value.get("message") {
                    if let Some(name) = str_at(message, "model") {
                        model = name.to_string();
                    }
                    if let Some(u) = message.get("usage") {
                        usage.input_tokens =
                            i64_at(u, "input_tokens").unwrap_or(usage.input_tokens);
                        usage.output_tokens =
                            i64_at(u, "output_tokens").unwrap_or(usage.output_tokens);
                        usage.cache_read_tokens =
                            i64_at(u, "cache_read_input_tokens").unwrap_or(usage.cache_read_tokens);
                        usage.cache_write_tokens = i64_at(u, "cache_creation_input_tokens")
                            .unwrap_or(usage.cache_write_tokens);
                    }
                }
            }
            Some("content_block_start") => {
                let index = value.get("index").and_then(Value::as_u64).unwrap_or(0);
                let Some(block) = value.get("content_block") else {
                    continue;
                };
                let at = content.len();
                match str_at(block, "type") {
                    Some("text") => {
                        content.push(Part::Text(str_at(block, "text").unwrap_or("").to_string()))
                    }
                    Some("thinking") => content.push(Part::Thinking(
                        str_at(block, "thinking").unwrap_or("").to_string(),
                    )),
                    Some("tool_use") | Some("server_tool_use") | Some("mcp_tool_use") => {
                        content.push(Part::ToolUse {
                            id: str_at(block, "id").unwrap_or("call_1").to_string(),
                            name: str_at(block, "name").unwrap_or("tool").to_string(),
                            input: block.get("input").cloned().unwrap_or_else(|| json!({})),
                        });
                        tool_json.insert(at, String::new());
                    }
                    _ => continue,
                }
                block_at.insert(index, at);
            }
            Some("content_block_delta") => {
                let index = value.get("index").and_then(Value::as_u64).unwrap_or(0);
                let Some(&at) = block_at.get(&index) else {
                    continue;
                };
                let Some(delta) = value.get("delta") else {
                    continue;
                };
                match str_at(delta, "type") {
                    Some("text_delta") => {
                        if let Some(text) = str_at(delta, "text")
                            && let Some(Part::Text(existing)) = content.get_mut(at)
                        {
                            existing.push_str(text);
                        }
                    }
                    Some("thinking_delta") => {
                        if let Some(text) = str_at(delta, "thinking")
                            && let Some(Part::Thinking(existing)) = content.get_mut(at)
                        {
                            existing.push_str(text);
                        }
                    }
                    Some("input_json_delta") => {
                        if let Some(partial) = str_at(delta, "partial_json") {
                            tool_json.entry(at).or_default().push_str(partial);
                        }
                    }
                    _ => {}
                }
            }
            Some("content_block_stop") => {
                let index = value.get("index").and_then(Value::as_u64).unwrap_or(0);
                if let Some(at) = block_at.get(&index).copied()
                    && let Some(raw) = tool_json.remove(&at)
                    && !raw.trim().is_empty()
                    && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
                    && let Some(Part::ToolUse { input, .. }) = content.get_mut(at)
                {
                    *input = parsed;
                }
            }
            Some("message_delta") => {
                if let Some(delta) = value.get("delta")
                    && let Some(reason) = str_at(delta, "stop_reason")
                {
                    stop_reason = anthropic_stream_stop(Some(reason));
                }
                if let Some(u) = value.get("usage") {
                    usage.output_tokens = i64_at(u, "output_tokens").unwrap_or(usage.output_tokens);
                    usage.input_tokens = i64_at(u, "input_tokens").unwrap_or(usage.input_tokens);
                    usage.cache_read_tokens =
                        i64_at(u, "cache_read_input_tokens").unwrap_or(usage.cache_read_tokens);
                }
            }
            _ => {}
        }
    }
    if !saw {
        return Err("the upstream stream carried no events".to_string());
    }
    content.retain(|part| match part {
        Part::Text(text) | Part::Thinking(text) => !text.is_empty(),
        _ => true,
    });
    Ok(GatewayResponse {
        content,
        stop_reason,
        usage,
        model,
    })
}

fn parse_responses_stream(frames: &[(Option<String>, String)]) -> Result<GatewayResponse, String> {
    let mut completed: Option<Value> = None;
    let mut text = String::new();
    let mut usage = Usage::default();
    let mut model = String::new();
    let mut stop_reason = StopReason::EndTurn;
    let mut saw = false;
    for (event, data) in frames {
        if data.trim() == "[DONE]" || data.trim().is_empty() {
            continue;
        }
        let value: Value = serde_json::from_str(data)
            .map_err(|err| format!("upstream stream frame is not JSON: {err}"))?;
        if event.as_deref() == Some("error") || str_at(&value, "type") == Some("error") {
            return Err(
                stream_error_message(&value).unwrap_or_else(|| "upstream error".to_string())
            );
        }
        saw = true;
        match str_at(&value, "type") {
            Some("response.completed") | Some("response.incomplete") | Some("response.failed") => {
                if let Some(response) = value.get("response") {
                    if let Some(message) = stream_error_message(response) {
                        return Err(message);
                    }
                    completed = Some(response.clone());
                }
            }
            Some("response.output_text.delta") => {
                if let Some(delta) = str_at(&value, "delta") {
                    text.push_str(delta);
                }
            }
            Some("response.created") | Some("response.in_progress") => {
                if let Some(response) = value.get("response")
                    && let Some(name) = str_at(response, "model")
                {
                    model = name.to_string();
                }
            }
            _ => {}
        }
    }
    if let Some(response) = completed {
        let parsed = parse_responses_response(&response)?;
        return Ok(parsed);
    }
    if !saw {
        return Err("the upstream stream carried no events".to_string());
    }
    let mut content = Vec::new();
    if !text.is_empty() {
        content.push(Part::Text(text));
    }
    if content.iter().any(|p| matches!(p, Part::ToolUse { .. })) {
        stop_reason = StopReason::ToolUse;
    }
    Ok(GatewayResponse {
        content,
        stop_reason,
        usage: std::mem::take(&mut usage),
        model,
    })
}

fn parse_gemini_stream(frames: &[(Option<String>, String)]) -> Result<GatewayResponse, String> {
    let mut synthetic = json!({"candidates": [{"content": {"parts": []}}]});
    let mut saw = false;
    for (_, data) in frames {
        if data.trim() == "[DONE]" || data.trim().is_empty() {
            continue;
        }
        let value: Value = serde_json::from_str(data)
            .map_err(|err| format!("upstream stream frame is not JSON: {err}"))?;
        if let Some(message) = stream_error_message(&value) {
            return Err(message);
        }
        saw = true;
        let frames_values: Vec<&Value> = match &value {
            Value::Array(items) => items.iter().collect(),
            _ => vec![&value],
        };
        for frame in frames_values {
            if let Some(candidates) = frame.get("candidates").and_then(Value::as_array) {
                for candidate in candidates {
                    if let Some(parts) = candidate
                        .pointer("/content/parts")
                        .and_then(Value::as_array)
                        && let Some(dest) = synthetic
                            .pointer_mut("/candidates/0/content/parts")
                            .and_then(Value::as_array_mut)
                    {
                        {
                            for part in parts {
                                if let Some(text) = str_at(part, "text") {
                                    let thought = part
                                        .get("thought")
                                        .and_then(Value::as_bool)
                                        .unwrap_or(false);
                                    let merge = dest.last_mut().is_some_and(|last| {
                                        str_at(last, "text").is_some()
                                            && last
                                                .get("thought")
                                                .and_then(Value::as_bool)
                                                .unwrap_or(false)
                                                == thought
                                    });
                                    if merge {
                                        if let Some(last) = dest.last_mut() {
                                            let prev =
                                                str_at(last, "text").unwrap_or("").to_string();
                                            last["text"] = json!(format!("{prev}{text}"));
                                        }
                                    } else {
                                        let mut item = json!({"text": text});
                                        if thought {
                                            item["thought"] = json!(true);
                                        }
                                        dest.push(item);
                                    }
                                }
                                if let Some(call) = part.get("functionCall") {
                                    dest.push(json!({"functionCall": call.clone()}));
                                }
                            }
                        }
                    }
                    if let Some(reason) = str_at(candidate, "finishReason") {
                        synthetic["candidates"][0]["finishReason"] = json!(reason);
                    }
                }
            }
            if let Some(usage) = frame.get("usageMetadata") {
                synthetic["usageMetadata"] = usage.clone();
            }
        }
    }
    if !saw {
        return Err("the upstream stream carried no events".to_string());
    }
    parse_gemini_response(&synthetic)
}

fn parse_chat_stream(frames: &[(Option<String>, String)]) -> Result<GatewayResponse, String> {
    let mut thinking = String::new();
    let mut text = String::new();
    let mut tool_calls: BTreeMap<i64, (String, String, String)> = BTreeMap::new();
    let mut finish: Option<String> = None;
    let mut usage = Usage::default();
    let mut model = String::new();
    let mut saw = false;
    for (_, data) in frames {
        if data.trim() == "[DONE]" || data.trim().is_empty() {
            continue;
        }
        let value: Value = serde_json::from_str(data)
            .map_err(|err| format!("upstream stream frame is not JSON: {err}"))?;
        if let Some(message) = stream_error_message(&value) {
            return Err(message);
        }
        saw = true;
        if let Some(name) = str_at(&value, "model") {
            model = name.to_string();
        }
        if let Some(u) = value.get("usage").filter(|u| u.is_object()) {
            let cached = u
                .pointer("/prompt_tokens_details/cached_tokens")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let reasoning = u
                .pointer("/completion_tokens_details/reasoning_tokens")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let prompt = i64_at(u, "prompt_tokens").unwrap_or(0);
            usage = Usage {
                input_tokens: (prompt - cached).max(0),
                output_tokens: i64_at(u, "completion_tokens").unwrap_or(0),
                cache_read_tokens: cached,
                cache_write_tokens: 0,
                reasoning_tokens: reasoning,
            };
        }
        if let Some(choice) = value.pointer("/choices/0") {
            if let Some(reason) = str_at(choice, "finish_reason") {
                finish = Some(reason.to_string());
            }
            if let Some(delta) = choice.get("delta") {
                if let Some(reasoning) = str_at(delta, "reasoning_content") {
                    thinking.push_str(reasoning);
                }
                if let Some(content) = str_at(delta, "content") {
                    text.push_str(content);
                }
                if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        let index = call.get("index").and_then(Value::as_i64).unwrap_or(0);
                        let entry = tool_calls.entry(index).or_default();
                        if let Some(id) = str_at(call, "id").filter(|id| !id.is_empty()) {
                            entry.0 = id.to_string();
                        }
                        if let Some(function) = call.get("function") {
                            if let Some(name) = str_at(function, "name").filter(|n| !n.is_empty()) {
                                entry.1 = name.to_string();
                            }
                            if let Some(args) = str_at(function, "arguments") {
                                entry.2.push_str(args);
                            }
                        }
                    }
                }
            }
        }
    }
    if !saw {
        return Err("the upstream stream carried no events".to_string());
    }
    let mut content = Vec::new();
    if !thinking.is_empty() {
        content.push(Part::Thinking(thinking));
    }
    if !text.is_empty() {
        content.push(Part::Text(text));
    }
    for (index, (id, name, args)) in tool_calls {
        let input = serde_json::from_str::<Value>(&args).unwrap_or_else(|_| json!({}));
        content.push(Part::ToolUse {
            id: if id.is_empty() {
                format!("call_{index}")
            } else {
                id
            },
            name: if name.is_empty() {
                "tool".to_string()
            } else {
                name
            },
            input,
        });
    }
    let stop_reason = match finish.as_deref() {
        Some("length") => StopReason::MaxTokens,
        Some("tool_calls") | Some("function_call") => StopReason::ToolUse,
        Some("content_filter") => StopReason::Other,
        _ => {
            if content.iter().any(|p| matches!(p, Part::ToolUse { .. })) {
                StopReason::ToolUse
            } else {
                StopReason::EndTurn
            }
        }
    };
    Ok(GatewayResponse {
        content,
        stop_reason,
        usage,
        model,
    })
}

/// Periodic keepalive bytes while a converted upstream stream is still
/// answering; every protocol accepts SSE comments (and Anthropic gets a ping
/// event it understands).
pub fn stream_keepalive(protocol: Protocol) -> Bytes {
    match protocol {
        Protocol::Anthropic => sse_event(Some("ping"), &json!({"type": "ping"})),
        _ => Bytes::from_static(b": keepalive\n\n"),
    }
}

/// Keepalive bytes sent before the upstream answers, per inbound protocol.
pub fn keepalive_event(protocol: Protocol) -> Vec<Bytes> {
    match protocol {
        Protocol::Anthropic => vec![sse_event(Some("ping"), &json!({"type": "ping"}))],
        _ => Vec::new(),
    }
}

/// The whole answer as SSE events in the inbound protocol.
pub fn response_sse_events(
    protocol: Protocol,
    response: &GatewayResponse,
    model: &str,
) -> Vec<Bytes> {
    let stop = response.effective_stop();
    match protocol {
        Protocol::Anthropic => {
            let id = id_for("msg", model);
            let mut events = Vec::new();
            events.push(sse_event(
                Some("message_start"),
                &json!({
                    "type": "message_start",
                    "message": {
                        "id": id,
                        "type": "message",
                        "role": "assistant",
                        "model": model,
                        "content": [],
                        "stop_reason": null,
                        "stop_sequence": null,
                        "usage": {
                            "input_tokens": response.usage.input_tokens,
                            "output_tokens": 0,
                            "cache_read_input_tokens": response.usage.cache_read_tokens,
                            "cache_creation_input_tokens": response.usage.cache_write_tokens
                        }
                    }
                }),
            ));
            let mut index = 0usize;
            for part in &response.content {
                match part {
                    Part::Text(text) => {
                        events.push(sse_event(
                            Some("content_block_start"),
                            &json!({
                                "type": "content_block_start",
                                "index": index,
                                "content_block": {"type": "text", "text": ""}
                            }),
                        ));
                        events.push(sse_event(
                            Some("content_block_delta"),
                            &json!({
                                "type": "content_block_delta",
                                "index": index,
                                "delta": {"type": "text_delta", "text": text}
                            }),
                        ));
                        events.push(sse_event(
                            Some("content_block_stop"),
                            &json!({"type": "content_block_stop", "index": index}),
                        ));
                        index += 1;
                    }
                    Part::Thinking(text) => {
                        events.push(sse_event(
                            Some("content_block_start"),
                            &json!({
                                "type": "content_block_start",
                                "index": index,
                                "content_block": {"type": "thinking", "thinking": "", "signature": ""}
                            }),
                        ));
                        events.push(sse_event(
                            Some("content_block_delta"),
                            &json!({
                                "type": "content_block_delta",
                                "index": index,
                                "delta": {"type": "thinking_delta", "thinking": text}
                            }),
                        ));
                        events.push(sse_event(
                            Some("content_block_delta"),
                            &json!({
                                "type": "content_block_delta",
                                "index": index,
                                "delta": {"type": "signature_delta", "signature": ""}
                            }),
                        ));
                        events.push(sse_event(
                            Some("content_block_stop"),
                            &json!({"type": "content_block_stop", "index": index}),
                        ));
                        index += 1;
                    }
                    Part::ToolUse { id, name, input } => {
                        events.push(sse_event(
                            Some("content_block_start"),
                            &json!({
                                "type": "content_block_start",
                                "index": index,
                                "content_block": {"type": "tool_use", "id": id, "name": name, "input": {}}
                            }),
                        ));
                        events.push(sse_event(
                            Some("content_block_delta"),
                            &json!({
                                "type": "content_block_delta",
                                "index": index,
                                "delta": {
                                    "type": "input_json_delta",
                                    "partial_json": serde_json::to_string(input).unwrap_or_else(|_| "{}".into())
                                }
                            }),
                        ));
                        events.push(sse_event(
                            Some("content_block_stop"),
                            &json!({"type": "content_block_stop", "index": index}),
                        ));
                        index += 1;
                    }
                    Part::ToolResult { .. } => {}
                }
            }
            events.push(sse_event(
                Some("message_delta"),
                &json!({
                    "type": "message_delta",
                    "delta": {"stop_reason": anthropic_stop(stop), "stop_sequence": null},
                    "usage": {
                        "output_tokens": response.usage.output_tokens,
                        "input_tokens": response.usage.input_tokens,
                        "cache_read_input_tokens": response.usage.cache_read_tokens,
                        "cache_creation_input_tokens": response.usage.cache_write_tokens
                    }
                }),
            ));
            events.push(sse_event(
                Some("message_stop"),
                &json!({"type": "message_stop"}),
            ));
            events
        }
        Protocol::Responses => {
            let full = encode_response_json(Protocol::Responses, response, model);
            let response_id = full["id"].clone();
            let (status, _) = responses_status(stop);
            let mut events = Vec::new();
            let mut seq = 0u64;
            let mut next_seq = || {
                let value = seq;
                seq += 1;
                value
            };
            events.push(sse_event(
                Some("response.created"),
                &json!({
                    "type": "response.created",
                    "sequence_number": next_seq(),
                    "response": {
                        "id": response_id, "object": "response", "status": "in_progress",
                        "model": model, "output": []
                    }
                }),
            ));
            events.push(sse_event(
                Some("response.in_progress"),
                &json!({
                    "type": "response.in_progress",
                    "sequence_number": next_seq(),
                    "response": {
                        "id": response_id, "object": "response", "status": "in_progress",
                        "model": model, "output": []
                    }
                }),
            ));
            let mut output_index = 0usize;
            let mut text_all = String::new();
            let mut has_message = false;
            for part in &response.content {
                match part {
                    Part::Text(text) => {
                        text_all.push_str(text);
                        has_message = true;
                    }
                    Part::Thinking(text) => {
                        events.push(sse_event(
                            Some("response.output_item.added"),
                            &json!({
                                "type": "response.output_item.added",
                                "sequence_number": next_seq(),
                                "output_index": output_index,
                                "item": {
                                    "id": id_for("rs", model), "type": "reasoning",
                                    "summary": []
                                }
                            }),
                        ));
                        events.push(sse_event(
                            Some("response.reasoning_summary_text.delta"),
                            &json!({
                                "type": "response.reasoning_summary_text.delta",
                                "sequence_number": next_seq(),
                                "item_id": id_for("rs", model),
                                "output_index": output_index,
                                "summary_index": 0,
                                "delta": text
                            }),
                        ));
                        events.push(sse_event(
                            Some("response.output_item.done"),
                            &json!({
                                "type": "response.output_item.done",
                                "sequence_number": next_seq(),
                                "output_index": output_index,
                                "item": {
                                    "id": id_for("rs", model), "type": "reasoning",
                                    "summary": [{"type": "summary_text", "text": text}]
                                }
                            }),
                        ));
                        output_index += 1;
                    }
                    Part::ToolUse { id, name, input } => {
                        let item_id = format!("fc_{id}");
                        let args = serde_json::to_string(input).unwrap_or_else(|_| "{}".into());
                        let item = json!({
                            "id": item_id, "type": "function_call", "call_id": id,
                            "name": name, "arguments": args, "status": "completed"
                        });
                        events.push(sse_event(
                            Some("response.output_item.added"),
                            &json!({
                                "type": "response.output_item.added",
                                "sequence_number": next_seq(),
                                "output_index": output_index,
                                "item": {
                                    "id": item_id, "type": "function_call", "call_id": id,
                                    "name": name, "arguments": "", "status": "in_progress"
                                }
                            }),
                        ));
                        events.push(sse_event(
                            Some("response.function_call_arguments.delta"),
                            &json!({
                                "type": "response.function_call_arguments.delta",
                                "sequence_number": next_seq(),
                                "item_id": item_id,
                                "output_index": output_index,
                                "delta": args
                            }),
                        ));
                        events.push(sse_event(
                            Some("response.function_call_arguments.done"),
                            &json!({
                                "type": "response.function_call_arguments.done",
                                "sequence_number": next_seq(),
                                "item_id": item_id,
                                "output_index": output_index,
                                "arguments": args
                            }),
                        ));
                        events.push(sse_event(
                            Some("response.output_item.done"),
                            &json!({
                                "type": "response.output_item.done",
                                "sequence_number": next_seq(),
                                "output_index": output_index,
                                "item": item
                            }),
                        ));
                        output_index += 1;
                    }
                    Part::ToolResult { .. } => {}
                }
            }
            if has_message && !text_all.is_empty() {
                let item_id = id_for("msg", model);
                events.push(sse_event(
                    Some("response.output_item.added"),
                    &json!({
                        "type": "response.output_item.added",
                        "sequence_number": next_seq(),
                        "output_index": output_index,
                        "item": {
                            "id": item_id, "type": "message", "status": "in_progress",
                            "role": "assistant", "content": []
                        }
                    }),
                ));
                events.push(sse_event(
                    Some("response.content_part.added"),
                    &json!({
                        "type": "response.content_part.added",
                        "sequence_number": next_seq(),
                        "item_id": item_id,
                        "output_index": output_index,
                        "content_index": 0,
                        "part": {"type": "output_text", "text": "", "annotations": []}
                    }),
                ));
                events.push(sse_event(
                    Some("response.output_text.delta"),
                    &json!({
                        "type": "response.output_text.delta",
                        "sequence_number": next_seq(),
                        "item_id": item_id,
                        "output_index": output_index,
                        "content_index": 0,
                        "delta": text_all
                    }),
                ));
                events.push(sse_event(
                    Some("response.output_text.done"),
                    &json!({
                        "type": "response.output_text.done",
                        "sequence_number": next_seq(),
                        "item_id": item_id,
                        "output_index": output_index,
                        "content_index": 0,
                        "text": text_all
                    }),
                ));
                events.push(sse_event(
                    Some("response.content_part.done"),
                    &json!({
                        "type": "response.content_part.done",
                        "sequence_number": next_seq(),
                        "item_id": item_id,
                        "output_index": output_index,
                        "content_index": 0,
                        "part": {"type": "output_text", "text": text_all, "annotations": []}
                    }),
                ));
                events.push(sse_event(
                    Some("response.output_item.done"),
                    &json!({
                        "type": "response.output_item.done",
                        "sequence_number": next_seq(),
                        "output_index": output_index,
                        "item": {
                            "id": item_id, "type": "message", "status": "completed",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": text_all, "annotations": []}]
                        }
                    }),
                ));
            }
            let mut completed = full;
            completed["status"] = json!(status);
            events.push(sse_event(
                Some("response.completed"),
                &json!({
                    "type": "response.completed",
                    "sequence_number": next_seq(),
                    "response": completed
                }),
            ));
            events
        }
        Protocol::Gemini => {
            let frame = encode_response_json(Protocol::Gemini, response, model);
            vec![sse_event(None, &frame)]
        }
        Protocol::Chat => {
            let id = id_for("chatcmpl", model);
            let mut events = Vec::new();
            if !response.text().is_empty() {
                events.push(sse_event(
                    None,
                    &json!({
                        "id": id,
                        "object": "chat.completion.chunk",
                        "created": 0,
                        "model": model,
                        "choices": [{"index": 0, "delta": {"role": "assistant", "content": response.text()}, "finish_reason": null}]
                    }),
                ));
            }
            let tool_calls: Vec<Value> = response
                .content
                .iter()
                .enumerate()
                .filter_map(|(index, part)| match part {
                    Part::ToolUse { id: call_id, name, input } => Some(json!({
                        "index": index,
                        "id": call_id,
                        "type": "function",
                        "function": {
                            "name": name,
                            "arguments": serde_json::to_string(input).unwrap_or_else(|_| "{}".into())
                        }
                    })),
                    _ => None,
                })
                .collect();
            if !tool_calls.is_empty() {
                events.push(sse_event(
                    None,
                    &json!({
                        "id": id,
                        "object": "chat.completion.chunk",
                        "created": 0,
                        "model": model,
                        "choices": [{"index": 0, "delta": {"role": "assistant", "tool_calls": tool_calls}, "finish_reason": null}]
                    }),
                ));
            }
            events.push(sse_event(
                None,
                &json!({
                    "id": id,
                    "object": "chat.completion.chunk",
                    "created": 0,
                    "model": model,
                    "choices": [{"index": 0, "delta": {}, "finish_reason": chat_finish(stop)}],
                    "usage": {
                        "prompt_tokens": response.usage.input_tokens + response.usage.cache_read_tokens,
                        "completion_tokens": response.usage.output_tokens,
                        "total_tokens": response.usage.input_tokens + response.usage.cache_read_tokens + response.usage.output_tokens
                    }
                }),
            ));
            events.push(Bytes::from_static(b"data: [DONE]\n\n"));
            events
        }
    }
}

/// In-stream error event(s) in the inbound protocol's own envelope.
pub fn error_sse_events(protocol: Protocol, message: &str) -> Vec<Bytes> {
    match protocol {
        Protocol::Anthropic => vec![sse_event(
            Some("error"),
            &json!({
                "type": "error",
                "error": {"type": "api_error", "message": message}
            }),
        )],
        Protocol::Responses => vec![sse_event(
            Some("error"),
            &json!({"type": "error", "code": "server_error", "message": message}),
        )],
        Protocol::Gemini | Protocol::Chat => {
            vec![sse_event(
                None,
                &error_envelope(protocol, "server_error", message, None),
            )]
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn four_upstream_responses_parse_into_the_same_ir() {
        let anthropic = parse_upstream_response(
            Protocol::Anthropic,
            &json!({
                "model": "c",
                "content": [
                    {"type": "text", "text": "hi"},
                    {"type": "tool_use", "id": "t1", "name": "f", "input": {"a": 1}}
                ],
                "stop_reason": "tool_use",
                "usage": {"input_tokens": 5, "output_tokens": 3}
            }),
        )
        .unwrap();
        assert_eq!(anthropic.text(), "hi");
        assert!(anthropic.has_tool_use());
        assert_eq!(anthropic.effective_stop(), StopReason::ToolUse);
        assert_eq!(anthropic.usage.input_tokens, 5);

        let responses = parse_upstream_response(
            Protocol::Responses,
            &json!({
                "model": "g",
                "status": "completed",
                "output": [
                    {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "yo"}]},
                    {"type": "function_call", "call_id": "c1", "name": "f", "arguments": "{\"a\":2}"}
                ],
                "usage": {"input_tokens": 10, "output_tokens": 4, "input_tokens_details": {"cached_tokens": 2}}
            }),
        )
        .unwrap();
        assert_eq!(responses.text(), "yo");
        assert_eq!(responses.usage.input_tokens, 8);
        assert_eq!(responses.usage.cache_read_tokens, 2);
        assert!(responses.has_tool_use());

        let gemini = parse_upstream_response(
            Protocol::Gemini,
            &json!({
                "candidates": [{"content": {"parts": [{"text": "gm"}]}, "finishReason": "STOP"}],
                "usageMetadata": {"promptTokenCount": 6, "candidatesTokenCount": 2, "thoughtsTokenCount": 1}
            }),
        )
        .unwrap();
        assert_eq!(gemini.text(), "gm");
        assert_eq!(gemini.usage.output_tokens, 3);
        assert_eq!(gemini.usage.reasoning_tokens, 1);

        let chat = parse_upstream_response(
            Protocol::Chat,
            &json!({
                "model": "ch",
                "choices": [{"message": {"role": "assistant", "content": "hey"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 4, "completion_tokens": 1}
            }),
        )
        .unwrap();
        assert_eq!(chat.text(), "hey");
        assert_eq!(chat.usage.input_tokens, 4);
    }

    #[test]
    fn sse_events_have_the_inbound_protocols_native_shapes() {
        let response = GatewayResponse {
            content: vec![
                Part::Text("hello".into()),
                Part::ToolUse {
                    id: "call_1".into(),
                    name: "f".into(),
                    input: json!({"a": 1}),
                },
            ],
            stop_reason: StopReason::ToolUse,
            usage: Usage {
                input_tokens: 7,
                output_tokens: 4,
                ..Default::default()
            },
            model: "m".into(),
        };
        let anthropic: Vec<String> = response_sse_events(Protocol::Anthropic, &response, "m")
            .into_iter()
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .collect();
        assert!(anthropic[0].contains("message_start"));
        assert!(anthropic.iter().any(|e| e.contains("tool_use")));
        assert!(anthropic.iter().any(|e| e.contains("message_stop")));

        let responses: Vec<String> = response_sse_events(Protocol::Responses, &response, "m")
            .into_iter()
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .collect();
        assert!(responses.iter().any(|e| e.contains("response.created")));
        assert!(
            responses
                .iter()
                .any(|e| e.contains("function_call_arguments.delta"))
        );
        assert!(responses.last().unwrap().contains("response.completed"));

        let gemini = response_sse_events(Protocol::Gemini, &response, "m");
        let frame: Value =
            serde_json::from_str(String::from_utf8_lossy(&gemini[0]).trim_start_matches("data: "))
                .unwrap();
        assert_eq!(
            frame["candidates"][0]["content"]["parts"][0]["text"],
            "hello"
        );
        assert_eq!(frame["candidates"][0]["finishReason"], "STOP");

        let chat: Vec<String> = response_sse_events(Protocol::Chat, &response, "m")
            .into_iter()
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .collect();
        assert!(chat.iter().any(|e| e.contains("tool_calls")));
        assert!(chat.last().unwrap().contains("[DONE]"));
    }

    #[test]
    fn json_response_round_trips_usage() {
        let response = GatewayResponse {
            content: vec![Part::Text("x".into())],
            stop_reason: StopReason::EndTurn,
            usage: Usage {
                input_tokens: 3,
                output_tokens: 2,
                ..Default::default()
            },
            model: "m".into(),
        };
        let anthropic = encode_response_json(Protocol::Anthropic, &response, "m");
        assert_eq!(anthropic["usage"]["input_tokens"], 3);
        assert_eq!(anthropic["content"][0]["text"], "x");
        let responses = encode_response_json(Protocol::Responses, &response, "m");
        assert_eq!(responses["usage"]["input_tokens"], 3);
        assert_eq!(responses["output"][0]["content"][0]["text"], "x");
        let chat = encode_response_json(Protocol::Chat, &response, "m");
        assert_eq!(chat["choices"][0]["message"]["content"], "x");
    }
    #[test]
    fn upstream_streams_parse_into_the_same_ir_for_all_four_protocols() {
        let anthropic = b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"m\",\"usage\":{\"input_tokens\":3}}}\n\nevent: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hi\"}}\n\nevent: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":2}}\n\n";
        let parsed = parse_upstream_stream(Protocol::Anthropic, anthropic).unwrap();
        assert_eq!(parsed.text(), "hi");
        assert_eq!(parsed.usage.input_tokens, 3);
        assert_eq!(parsed.usage.output_tokens, 2);
        let responses = b"event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"model\":\"gpt\"}}\n\nevent: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"model\":\"gpt\",\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"content\":[{\"type\":\"output_text\",\"text\":\"hello\"}]}],\"usage\":{\"input_tokens\":5,\"output_tokens\":1}}}\n\n";
        let parsed = parse_upstream_stream(Protocol::Responses, responses).unwrap();
        assert_eq!(parsed.text(), "hello");
        assert_eq!(parsed.usage.input_tokens, 5);
        let chat = b"data: {\"model\":\"c\",\"choices\":[{\"delta\":{\"content\":\"he\"}}]}\n\ndata: {\"model\":\"c\",\"choices\":[{\"delta\":{\"content\":\"llo\"}}],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":2}}\n\ndata: [DONE]\n\n";
        let parsed = parse_upstream_stream(Protocol::Chat, chat).unwrap();
        assert_eq!(parsed.text(), "hello");
        assert_eq!(parsed.usage.output_tokens, 2);
        let gemini = b"data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"he\"}]}}]}\n\ndata: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"llo\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":2,\"candidatesTokenCount\":2}}\n\n";
        let parsed = parse_upstream_stream(Protocol::Gemini, gemini).unwrap();
        assert_eq!(parsed.text(), "hello");
        assert_eq!(parsed.usage.input_tokens, 2);
    }
}
