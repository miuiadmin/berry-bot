//! Requests: inbound wire JSON -> canonical IR -> outbound wire JSON, for
//! Anthropic Messages, OpenAI Responses, Google Gemini and OpenAI Chat.

use serde_json::{Value, json};

use super::ir::{GatewayRequest, Part, Protocol, Role, Tool, f64_at, str_at, text_of_content};

// ---------------------------------------------------------------------------
// Inbound -> IR
// ---------------------------------------------------------------------------

pub fn parse_inbound(
    protocol: Protocol,
    body: &Value,
    path_model: Option<&str>,
    stream_hint: bool,
) -> Result<GatewayRequest, String> {
    let mut request = match protocol {
        Protocol::Anthropic => parse_anthropic_request(body)?,
        Protocol::Responses => parse_responses_request(body)?,
        Protocol::Gemini => parse_gemini_request(body, path_model)?,
        Protocol::Chat => parse_chat_request(body)?,
    };
    if let Some(model) = path_model {
        request.model = model.to_string();
    }
    if request.model.trim().is_empty() {
        return Err("the request names no model".to_string());
    }
    if stream_hint {
        request.stream = true;
    }
    Ok(request)
}

fn system_text(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::String(text)) if !text.trim().is_empty() => vec![text.clone()],
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|part| {
                part.as_str()
                    .map(str::to_string)
                    .or_else(|| str_at(part, "text").map(str::to_string))
            })
            .filter(|text| !text.trim().is_empty())
            .collect(),
        Some(Value::Object(_)) => {
            let text = text_of_content(value.unwrap_or(&Value::Null));
            (!text.trim().is_empty())
                .then_some(text)
                .into_iter()
                .collect()
        }
        _ => Vec::new(),
    }
}

fn anthropic_block_parts(part: &Value, parts: &mut Vec<Part>) {
    match str_at(part, "type") {
        Some("text") => {
            if let Some(text) = str_at(part, "text").filter(|text| !text.is_empty()) {
                parts.push(Part::Text(text.to_string()));
            }
        }
        Some("thinking") => {
            if let Some(text) = str_at(part, "thinking").filter(|text| !text.is_empty()) {
                parts.push(Part::Thinking(text.to_string()));
            }
        }
        Some("tool_use") | Some("server_tool_use") | Some("mcp_tool_use") => {
            let id = str_at(part, "id").unwrap_or("call_1").to_string();
            let name = str_at(part, "name").unwrap_or("tool").to_string();
            let input = part.get("input").cloned().unwrap_or_else(|| json!({}));
            parts.push(Part::ToolUse { id, name, input });
        }
        Some("tool_result") => {
            let tool_use_id = str_at(part, "tool_use_id").unwrap_or("call_1").to_string();
            let content = text_of_content(part.get("content").unwrap_or(&Value::Null));
            let is_error = part
                .get("is_error")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            parts.push(Part::ToolResult {
                tool_use_id,
                content,
                is_error,
            });
        }
        Some("image") => {
            // Images cannot cross protocols faithfully yet; keep a marker so
            // the model knows an image was attached rather than dropping it.
            parts.push(Part::Text("[image]".to_string()));
        }
        _ => {
            if let Some(text) = str_at(part, "text").filter(|text| !text.is_empty()) {
                parts.push(Part::Text(text.to_string()));
            }
        }
    }
}

fn parse_anthropic_request(body: &Value) -> Result<GatewayRequest, String> {
    let mut request = GatewayRequest {
        model: str_at(body, "model").unwrap_or("").to_string(),
        system: system_text(body.get("system")),
        max_tokens: body
            .get("max_tokens")
            .and_then(Value::as_u64)
            .map(|n| n as u32),
        temperature: f64_at(body, "temperature"),
        stream: body.get("stream").and_then(Value::as_bool).unwrap_or(false),
        ..Default::default()
    };
    let messages = body
        .get("messages")
        .and_then(Value::as_array)
        .ok_or("messages is required")?;
    for message in messages {
        let role = match str_at(message, "role") {
            Some("assistant") => Role::Assistant,
            Some("system") => {
                // Mid-conversation system messages are tolerated: fold the
                // text into the system prompt rather than rejecting.
                request.system.extend(system_text(message.get("content")));
                continue;
            }
            _ => Role::User,
        };
        let mut parts = Vec::new();
        match message.get("content") {
            Some(Value::String(text)) => parts.push(Part::Text(text.clone())),
            Some(Value::Array(blocks)) => {
                for block in blocks {
                    anthropic_block_parts(block, &mut parts);
                }
            }
            _ => {}
        }
        request.push_message(role, parts);
    }
    if let Some(tools) = body.get("tools").and_then(Value::as_array) {
        for tool in tools {
            let Some(name) = str_at(tool, "name") else {
                continue;
            };
            request.tools.push(Tool {
                name: name.to_string(),
                description: str_at(tool, "description").unwrap_or("").to_string(),
                input_schema: tool
                    .get("input_schema")
                    .cloned()
                    .unwrap_or_else(|| json!({"type": "object"})),
            });
        }
    }
    Ok(request)
}

fn responses_content_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|part| {
                str_at(part, "text")
                    .or_else(|| str_at(part, "content"))
                    .map(str::to_string)
            })
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

fn parse_responses_request(body: &Value) -> Result<GatewayRequest, String> {
    let mut request = GatewayRequest {
        model: str_at(body, "model").unwrap_or("").to_string(),
        system: system_text(body.get("instructions")),
        max_tokens: body
            .get("max_output_tokens")
            .and_then(Value::as_u64)
            .map(|n| n as u32),
        temperature: f64_at(body, "temperature"),
        stream: body.get("stream").and_then(Value::as_bool).unwrap_or(false),
        ..Default::default()
    };
    match body.get("input") {
        Some(Value::String(text)) => {
            request.push_message(Role::User, vec![Part::Text(text.clone())])
        }
        Some(Value::Array(items)) => {
            for item in items {
                match str_at(item, "type") {
                    Some("function_call") => {
                        let id = str_at(item, "call_id")
                            .or_else(|| str_at(item, "id"))
                            .unwrap_or("call_1")
                            .to_string();
                        let name = str_at(item, "name").unwrap_or("tool").to_string();
                        let input = str_at(item, "arguments")
                            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                            .unwrap_or_else(|| json!({}));
                        request
                            .push_message(Role::Assistant, vec![Part::ToolUse { id, name, input }]);
                    }
                    Some("function_call_output") => {
                        let tool_use_id = str_at(item, "call_id")
                            .or_else(|| str_at(item, "id"))
                            .unwrap_or("call_1")
                            .to_string();
                        let output = match item.get("output") {
                            Some(Value::String(text)) => text.clone(),
                            Some(other) => other.to_string(),
                            None => String::new(),
                        };
                        request.push_message(
                            Role::User,
                            vec![Part::ToolResult {
                                tool_use_id,
                                content: output,
                                is_error: false,
                            }],
                        );
                    }
                    Some("reasoning") => {
                        // Reasoning items are preserved only as visible
                        // summaries when present; opaque data cannot cross.
                        let summary = item
                            .get("summary")
                            .and_then(Value::as_array)
                            .map(|parts| responses_content_text(Some(&Value::Array(parts.clone()))))
                            .unwrap_or_default();
                        if !summary.is_empty() {
                            request.push_message(Role::Assistant, vec![Part::Thinking(summary)]);
                        }
                    }
                    _ => {
                        let role = match str_at(item, "role") {
                            Some("assistant") => Role::Assistant,
                            Some("system") | Some("developer") => {
                                request.system.extend(system_text(item.get("content")));
                                continue;
                            }
                            _ => Role::User,
                        };
                        let text = responses_content_text(item.get("content"));
                        if !text.is_empty() {
                            request.push_message(role, vec![Part::Text(text)]);
                        }
                    }
                }
            }
        }
        _ => {}
    }
    if let Some(tools) = body.get("tools").and_then(Value::as_array) {
        for tool in tools {
            let Some(name) = str_at(tool, "name") else {
                continue;
            };
            request.tools.push(Tool {
                name: name.to_string(),
                description: str_at(tool, "description").unwrap_or("").to_string(),
                input_schema: tool
                    .get("parameters")
                    .cloned()
                    .unwrap_or_else(|| json!({"type": "object"})),
            });
        }
    }
    Ok(request)
}

/// Gemini declarations spell schema types in caps (`OBJECT`, `STRING`).
/// Anthropic / OpenAI upstreams expect ordinary JSON Schema: lower-case the
/// type keywords recursively before handing the IR to an encoder.
fn gemini_schema_to_json_schema(schema: &Value) -> Value {
    match schema {
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (key, value) in map {
                let converted = match (key.as_str(), value) {
                    ("type", Value::String(kind)) => Value::String(kind.to_ascii_lowercase()),
                    ("properties", Value::Object(props)) => Value::Object(
                        props
                            .iter()
                            .map(|(name, schema)| {
                                (name.clone(), gemini_schema_to_json_schema(schema))
                            })
                            .collect(),
                    ),
                    ("items", _) | ("anyOf", _) | ("oneOf", _) | ("allOf", _) => {
                        gemini_schema_to_json_schema(value)
                    }
                    _ => value.clone(),
                };
                out.insert(key.clone(), converted);
            }
            Value::Object(out)
        }
        Value::Array(items) => {
            Value::Array(items.iter().map(gemini_schema_to_json_schema).collect())
        }
        other => other.clone(),
    }
}

fn parse_gemini_request(body: &Value, path_model: Option<&str>) -> Result<GatewayRequest, String> {
    let mut request = GatewayRequest {
        model: path_model.unwrap_or("").to_string(),
        system: system_text(body.get("systemInstruction").and_then(|v| v.get("parts"))),
        max_tokens: body
            .pointer("/generationConfig/maxOutputTokens")
            .and_then(Value::as_u64)
            .map(|n| n as u32),
        temperature: body
            .pointer("/generationConfig/temperature")
            .and_then(Value::as_f64),
        stream: false,
        ..Default::default()
    };
    let mut call_ids: Vec<(String, String)> = Vec::new();
    let mut call_count = 0usize;
    if let Some(contents) = body.get("contents").and_then(Value::as_array) {
        for content in contents {
            let role = match str_at(content, "role") {
                Some("model") | Some("assistant") => Role::Assistant,
                _ => Role::User,
            };
            let mut parts = Vec::new();
            let mut pending_calls: Vec<(String, String, Value)> = Vec::new();
            if let Some(items) = content.get("parts").and_then(Value::as_array) {
                for part in items {
                    if let Some(text) = str_at(part, "text") {
                        if part
                            .get("thought")
                            .and_then(Value::as_bool)
                            .unwrap_or(false)
                        {
                            if !text.is_empty() {
                                parts.push(Part::Thinking(text.to_string()));
                            }
                        } else if !text.is_empty() {
                            parts.push(Part::Text(text.to_string()));
                        }
                    } else if let Some(call) = part.get("functionCall") {
                        let name = str_at(call, "name").unwrap_or("tool").to_string();
                        let args = call.get("args").cloned().unwrap_or_else(|| json!({}));
                        let id = format!("gemini_{call_count}_{name}");
                        call_count += 1;
                        call_ids.push((name.clone(), id.clone()));
                        pending_calls.push((name, id, args));
                    } else if let Some(response) = part.get("functionResponse") {
                        let name = str_at(response, "name").unwrap_or("tool").to_string();
                        let content_value = response
                            .get("response")
                            .map(|value| match value {
                                Value::String(text) => text.clone(),
                                other => other.to_string(),
                            })
                            .unwrap_or_default();
                        let tool_use_id = call_ids
                            .iter()
                            .rev()
                            .find(|(called, _)| called == &name)
                            .map(|(_, id)| id.clone())
                            .unwrap_or_else(|| format!("gemini:{name}"));
                        parts.push(Part::ToolResult {
                            tool_use_id,
                            content: content_value,
                            is_error: false,
                        });
                    }
                }
            }
            for (name, id, args) in pending_calls {
                parts.push(Part::ToolUse {
                    id,
                    name,
                    input: args,
                });
            }
            request.push_message(role, parts);
        }
    }
    if let Some(tools) = body.get("tools").and_then(Value::as_array) {
        for tool in tools {
            if let Some(declarations) = tool.get("functionDeclarations").and_then(Value::as_array) {
                for declaration in declarations {
                    let Some(name) = str_at(declaration, "name") else {
                        continue;
                    };
                    let raw_schema = declaration
                        .get("parameters")
                        .or_else(|| declaration.get("parametersJsonSchema"))
                        .cloned()
                        .unwrap_or_else(|| json!({"type": "object"}));
                    request.tools.push(Tool {
                        name: name.to_string(),
                        description: str_at(declaration, "description").unwrap_or("").to_string(),
                        input_schema: gemini_schema_to_json_schema(&raw_schema),
                    });
                }
            }
        }
    }
    Ok(request)
}

fn parse_chat_request(body: &Value) -> Result<GatewayRequest, String> {
    let mut request = GatewayRequest {
        model: str_at(body, "model").unwrap_or("").to_string(),
        max_tokens: body
            .get("max_tokens")
            .or_else(|| body.get("max_completion_tokens"))
            .and_then(Value::as_u64)
            .map(|n| n as u32),
        temperature: f64_at(body, "temperature"),
        stream: body.get("stream").and_then(Value::as_bool).unwrap_or(false),
        ..Default::default()
    };
    if let Some(messages) = body.get("messages").and_then(Value::as_array) {
        for message in messages {
            match str_at(message, "role") {
                Some("system") | Some("developer") => {
                    request.system.extend(system_text(message.get("content")));
                }
                Some("assistant") => {
                    let mut parts = Vec::new();
                    if let Some(reasoning) = str_at(message, "reasoning_content")
                        && !reasoning.is_empty()
                    {
                        parts.push(Part::Thinking(reasoning.to_string()));
                    }
                    let content = text_of_content(message.get("content").unwrap_or(&Value::Null));
                    if !content.is_empty() {
                        parts.push(Part::Text(content));
                    }
                    if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
                        for call in calls {
                            let id = str_at(call, "id").unwrap_or("call_1").to_string();
                            let function = call.get("function").cloned().unwrap_or_default();
                            let name = str_at(&function, "name").unwrap_or("tool").to_string();
                            let input = str_at(&function, "arguments")
                                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                                .unwrap_or_else(|| json!({}));
                            parts.push(Part::ToolUse { id, name, input });
                        }
                    }
                    request.push_message(Role::Assistant, parts);
                }
                Some("tool") => {
                    let tool_use_id = str_at(message, "tool_call_id")
                        .unwrap_or("call_1")
                        .to_string();
                    let content = text_of_content(message.get("content").unwrap_or(&Value::Null));
                    request.push_message(
                        Role::User,
                        vec![Part::ToolResult {
                            tool_use_id,
                            content,
                            is_error: false,
                        }],
                    );
                }
                _ => {
                    let text = text_of_content(message.get("content").unwrap_or(&Value::Null));
                    if !text.is_empty() {
                        request.push_message(Role::User, vec![Part::Text(text)]);
                    }
                }
            }
        }
    }
    if let Some(tools) = body.get("tools").and_then(Value::as_array) {
        for tool in tools {
            let function = tool.get("function").unwrap_or(tool);
            let Some(name) = str_at(function, "name") else {
                continue;
            };
            request.tools.push(Tool {
                name: name.to_string(),
                description: str_at(function, "description").unwrap_or("").to_string(),
                input_schema: function
                    .get("parameters")
                    .cloned()
                    .unwrap_or_else(|| json!({"type": "object"})),
            });
        }
    }
    Ok(request)
}

// ---------------------------------------------------------------------------
// IR -> outbound wire JSON
// ---------------------------------------------------------------------------

fn json_arguments(input: &Value) -> String {
    serde_json::to_string(input).unwrap_or_else(|_| "{}".to_string())
}

pub fn encode_request(protocol: Protocol, request: &GatewayRequest, stream: bool) -> Value {
    match protocol {
        Protocol::Anthropic => encode_anthropic_request(request, stream),
        Protocol::Responses => encode_responses_request(request, stream),
        Protocol::Gemini => encode_gemini_request(request),
        Protocol::Chat => encode_chat_request(request, stream),
    }
}

fn encode_anthropic_request(request: &GatewayRequest, stream: bool) -> Value {
    let mut messages = Vec::new();
    for message in &request.messages {
        let mut blocks = Vec::new();
        for part in &message.parts {
            match part {
                Part::Text(text) => blocks.push(json!({"type": "text", "text": text})),
                Part::Thinking(text) => blocks.push(json!({"type": "thinking", "thinking": text})),
                Part::ToolUse { id, name, input } => blocks.push(json!({
                    "type": "tool_use", "id": id, "name": name, "input": input
                })),
                Part::ToolResult {
                    tool_use_id,
                    content,
                    is_error,
                } => blocks.push(json!({
                    "type": "tool_result",
                    "tool_use_id": tool_use_id,
                    "content": content,
                    "is_error": is_error
                })),
            }
        }
        if blocks.is_empty() {
            continue;
        }
        messages.push(json!({
            "role": if message.role == Role::Assistant { "assistant" } else { "user" },
            "content": blocks
        }));
    }
    let mut body = json!({
        "model": request.model,
        "max_tokens": request.max_tokens.unwrap_or(4096),
        "messages": messages,
        "stream": stream
    });
    if !request.system.is_empty() {
        body["system"] = Value::String(request.system.join("\n\n"));
    }
    if let Some(temperature) = request.temperature {
        body["temperature"] = json!(temperature);
    }
    if !request.tools.is_empty() {
        body["tools"] = Value::Array(
            request
                .tools
                .iter()
                .map(|tool| {
                    json!({
                        "name": tool.name,
                        "description": tool.description,
                        "input_schema": tool.input_schema
                    })
                })
                .collect(),
        );
    }
    body
}

fn encode_responses_request(request: &GatewayRequest, stream: bool) -> Value {
    let mut input = Vec::new();
    for message in &request.messages {
        for part in &message.parts {
            match part {
                Part::Text(text) => {
                    let (role, kind) = if message.role == Role::Assistant {
                        ("assistant", "output_text")
                    } else {
                        ("user", "input_text")
                    };
                    input.push(json!({
                        "role": role,
                        "content": [{"type": kind, "text": text}]
                    }));
                }
                Part::Thinking(_) => {}
                Part::ToolUse {
                    id,
                    name,
                    input: args,
                } => input.push(json!({
                    "type": "function_call",
                    "call_id": id,
                    "name": name,
                    "arguments": json_arguments(args)
                })),
                Part::ToolResult {
                    tool_use_id,
                    content,
                    ..
                } => input.push(json!({
                    "type": "function_call_output",
                    "call_id": tool_use_id,
                    "output": content
                })),
            }
        }
    }
    let mut body = json!({
        "model": request.model,
        "input": input,
        "stream": stream,
        "store": false
    });
    if !request.system.is_empty() {
        body["instructions"] = Value::String(request.system.join("\n\n"));
    }
    if let Some(max) = request.max_tokens {
        body["max_output_tokens"] = json!(max);
    }
    if let Some(temperature) = request.temperature {
        body["temperature"] = json!(temperature);
    }
    if !request.tools.is_empty() {
        body["tools"] = Value::Array(
            request
                .tools
                .iter()
                .map(|tool| {
                    json!({
                        "type": "function",
                        "name": tool.name,
                        "description": tool.description,
                        "parameters": tool.input_schema
                    })
                })
                .collect(),
        );
    }
    body
}

fn encode_gemini_request(request: &GatewayRequest) -> Value {
    let mut contents = Vec::new();
    // Gemini has no tool-call ids; a functionResponse is matched to its
    // functionCall by name. Remember every id→name from the preceding tool
    // calls (including synthesized `gemini_call_N` ids from a Gemini reply)
    // so a tool result carries the function's real name, not the id.
    let mut tool_names: std::collections::HashMap<&str, &str> = std::collections::HashMap::new();
    for message in &request.messages {
        for part in &message.parts {
            if let Part::ToolUse { id, name, .. } = part {
                tool_names.insert(id.as_str(), name.as_str());
            }
        }
    }
    for message in &request.messages {
        let mut parts = Vec::new();
        for part in &message.parts {
            match part {
                Part::Text(text) => parts.push(json!({"text": text})),
                Part::Thinking(text) => parts.push(json!({"text": text, "thought": true})),
                Part::ToolUse { name, input, .. } => parts.push(json!({
                    "functionCall": {"name": name, "args": input}
                })),
                Part::ToolResult {
                    tool_use_id,
                    content,
                    ..
                } => {
                    let name = tool_names
                        .get(tool_use_id.as_str())
                        .copied()
                        .or_else(|| tool_use_id.split_once(':').map(|(_, name)| name))
                        .unwrap_or(tool_use_id);
                    let response = serde_json::from_str::<Value>(content)
                        .map(|value| match value {
                            Value::Object(_) => value,
                            other => json!({"content": other}),
                        })
                        .unwrap_or_else(|_| json!({"content": content}));
                    parts.push(json!({
                        "functionResponse": {"name": name, "response": response}
                    }));
                }
            }
        }
        if parts.is_empty() {
            continue;
        }
        contents.push(json!({
            "role": if message.role == Role::Assistant { "model" } else { "user" },
            "parts": parts
        }));
    }
    let mut body = json!({"contents": contents});
    if !request.system.is_empty() {
        body["systemInstruction"] = json!({"parts": [{"text": request.system.join("\n\n")}]});
    }
    let mut generation = serde_json::Map::new();
    if let Some(max) = request.max_tokens {
        generation.insert("maxOutputTokens".to_string(), json!(max));
    }
    if let Some(temperature) = request.temperature {
        generation.insert("temperature".to_string(), json!(temperature));
    }
    if !generation.is_empty() {
        body["generationConfig"] = Value::Object(generation);
    }
    if !request.tools.is_empty() {
        let declarations: Vec<Value> = request
            .tools
            .iter()
            .map(|tool| {
                json!({
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": clean_gemini_schema(&tool.input_schema)
                })
            })
            .collect();
        body["tools"] = json!([{"functionDeclarations": declarations}]);
    }
    body
}

/// Gemini accepts an OpenAPI subset; drop JSON-schema keys it rejects while
/// keeping properties/required/type/enum/items.
fn clean_gemini_schema(schema: &Value) -> Value {
    match schema {
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            let keep = [
                "type",
                "description",
                "properties",
                "required",
                "enum",
                "items",
                "nullable",
                "minimum",
                "maximum",
                "minItems",
                "maxItems",
            ];
            for (key, value) in map {
                if !keep.contains(&key.as_str()) {
                    continue;
                }
                let value = match key.as_str() {
                    "properties" => match value {
                        Value::Object(props) => Value::Object(
                            props
                                .iter()
                                .map(|(name, schema)| (name.clone(), clean_gemini_schema(schema)))
                                .collect(),
                        ),
                        other => other.clone(),
                    },
                    "items" => clean_gemini_schema(value),
                    "type" => match value {
                        Value::String(kind) => Value::String(kind.to_ascii_uppercase()),
                        other => other.clone(),
                    },
                    _ => value.clone(),
                };
                out.insert(key.clone(), value);
            }
            // Properties of `type: object` require a default type when missing.
            if !out.contains_key("type") && out.contains_key("properties") {
                out.insert("type".to_string(), Value::String("OBJECT".to_string()));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn encode_chat_request(request: &GatewayRequest, stream: bool) -> Value {
    let mut messages = Vec::new();
    if !request.system.is_empty() {
        messages.push(json!({"role": "system", "content": request.system.join("\n\n")}));
    }
    for message in &request.messages {
        match message.role {
            Role::Assistant => {
                let mut text = String::new();
                let mut tool_calls = Vec::new();
                for part in &message.parts {
                    match part {
                        Part::Text(chunk) => text.push_str(chunk),
                        Part::Thinking(_) => {}
                        Part::ToolUse { id, name, input } => tool_calls.push(json!({
                            "id": id,
                            "type": "function",
                            "function": {"name": name, "arguments": json_arguments(input)}
                        })),
                        Part::ToolResult { .. } => {}
                    }
                }
                let mut entry = json!({"role": "assistant", "content": text});
                if !tool_calls.is_empty() {
                    entry["tool_calls"] = Value::Array(tool_calls);
                }
                messages.push(entry);
            }
            Role::User => {
                for part in &message.parts {
                    match part {
                        Part::Text(text) => messages.push(json!({"role": "user", "content": text})),
                        Part::Thinking(_) => {}
                        Part::ToolUse { .. } => {}
                        Part::ToolResult {
                            tool_use_id,
                            content,
                            ..
                        } => messages.push(json!({
                            "role": "tool",
                            "tool_call_id": tool_use_id,
                            "content": content
                        })),
                    }
                }
            }
        }
    }
    let mut body = json!({"model": request.model, "messages": messages, "stream": stream});
    if let Some(max) = request.max_tokens {
        body["max_tokens"] = json!(max);
    }
    if let Some(temperature) = request.temperature {
        body["temperature"] = json!(temperature);
    }
    if !request.tools.is_empty() {
        body["tools"] = Value::Array(
            request
                .tools
                .iter()
                .map(|tool| {
                    json!({
                        "type": "function",
                        "function": {
                            "name": tool.name,
                            "description": tool.description,
                            "parameters": tool.input_schema
                        }
                    })
                })
                .collect(),
        );
    }
    body
}

// ---------------------------------------------------------------------------
// Upstream URLs
// ---------------------------------------------------------------------------

fn base_with_v1(base: &str, suffix: &str) -> String {
    let base = base.trim().trim_end_matches('/');
    if base.ends_with("/v1") || base.ends_with("/v1beta") {
        format!("{base}{suffix}")
    } else {
        format!("{base}/v1{suffix}")
    }
}

pub fn upstream_url(
    protocol: Protocol,
    base: &str,
    model: &str,
    stream: bool,
) -> Result<String, String> {
    let url = match protocol {
        Protocol::Anthropic => base_with_v1(base, "/messages"),
        Protocol::Responses => base_with_v1(base, "/responses"),
        Protocol::Chat => base_with_v1(base, "/chat/completions"),
        Protocol::Gemini => {
            let base = base.trim().trim_end_matches('/');
            let root = if base.ends_with("/v1beta") || base.ends_with("/v1") {
                base.to_string()
            } else {
                format!("{base}/v1beta")
            };
            if stream {
                format!("{root}/models/{model}:streamGenerateContent?alt=sse")
            } else {
                format!("{root}/models/{model}:generateContent")
            }
        }
    };
    reqwest::Url::parse(&url).map_err(|err| format!("bad upstream url {url}: {err}"))?;
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anthropic_request_round_trips_into_ir() {
        let body = json!({
            "model": "claude-x",
            "max_tokens": 128,
            "stream": true,
            "system": "be brief",
            "messages": [
                {"role": "user", "content": "hi"},
                {"role": "assistant", "content": [
                    {"type": "text", "text": "calling"},
                    {"type": "tool_use", "id": "toolu_1", "name": "get_weather", "input": {"city": "Paris"}}
                ]},
                {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "toolu_1", "content": "sunny"}
                ]}
            ],
            "tools": [{"name": "get_weather", "description": "w", "input_schema": {"type": "object"}}]
        });
        let request = parse_inbound(Protocol::Anthropic, &body, None, false).unwrap();
        assert_eq!(request.model, "claude-x");
        assert!(request.stream);
        assert_eq!(request.system, vec!["be brief"]);
        assert_eq!(request.messages.len(), 3);
        assert_eq!(request.tools[0].name, "get_weather");
        assert!(matches!(
            request.messages[1].parts[1],
            Part::ToolUse { ref name, .. } if name == "get_weather"
        ));
    }

    #[test]
    fn responses_and_chat_and_gemini_requests_parse() {
        let responses = json!({
            "model": "gpt-x",
            "instructions": "sys",
            "input": [
                {"role": "user", "content": [{"type": "input_text", "text": "hi"}]},
                {"type": "function_call", "call_id": "c1", "name": "f", "arguments": "{\"a\":1}"},
                {"type": "function_call_output", "call_id": "c1", "output": "ok"}
            ],
            "tools": [{"type": "function", "name": "f", "parameters": {"type": "object"}}]
        });
        let request = parse_inbound(Protocol::Responses, &responses, None, false).unwrap();
        assert_eq!(request.system, vec!["sys"]);
        assert_eq!(request.messages.len(), 3);
        assert!(matches!(request.messages[1].parts[0], Part::ToolUse { .. }));

        let chat = json!({
            "model": "chat-x",
            "messages": [
                {"role": "system", "content": "sys"},
                {"role": "user", "content": "hi"},
                {"role": "assistant", "content": null, "tool_calls": [
                    {"id": "c1", "type": "function", "function": {"name": "f", "arguments": "{\"a\":1}"}}
                ]},
                {"role": "tool", "tool_call_id": "c1", "content": "ok"}
            ]
        });
        let request = parse_inbound(Protocol::Chat, &chat, None, false).unwrap();
        assert_eq!(request.system, vec!["sys"]);
        assert_eq!(request.messages.len(), 3);

        let gemini = json!({
            "systemInstruction": {"parts": [{"text": "sys"}]},
            "contents": [
                {"role": "user", "parts": [{"text": "hi"}]},
                {"role": "model", "parts": [{"functionCall": {"name": "f", "args": {"a": 1}}}]},
                {"role": "user", "parts": [{"functionResponse": {"name": "f", "response": {"ok": true}}}]}
            ],
            "tools": [{"functionDeclarations": [{"name": "f", "description": "d", "parameters": {
                "type": "OBJECT",
                "properties": {"city": {"type": "STRING"}},
                "required": ["city"]
            }}]}]
        });
        let request = parse_inbound(Protocol::Gemini, &gemini, Some("gem-x"), false).unwrap();
        assert_eq!(request.model, "gem-x");
        assert_eq!(request.system, vec!["sys"]);
        assert_eq!(request.messages.len(), 3);
        assert!(matches!(
            request.messages[2].parts[0],
            Part::ToolResult { .. }
        ));
        assert_eq!(request.tools[0].input_schema["type"], "object");
        assert_eq!(
            request.tools[0].input_schema["properties"]["city"]["type"],
            "string"
        );
    }

    #[test]
    fn outbound_encoders_carry_text_and_tools() {
        let request = GatewayRequest {
            model: "m".into(),
            system: vec!["sys".into()],
            messages: vec![
                super::super::ir::Message {
                    role: Role::User,
                    parts: vec![Part::Text("hi".into())],
                },
                super::super::ir::Message {
                    role: Role::Assistant,
                    parts: vec![
                        Part::Text("ok".into()),
                        Part::ToolUse {
                            id: "c1".into(),
                            name: "f".into(),
                            input: json!({"a": 1}),
                        },
                    ],
                },
            ],
            tools: vec![Tool {
                name: "f".into(),
                description: "d".into(),
                input_schema: json!({"type": "object"}),
            }],
            max_tokens: Some(10),
            temperature: None,
            stream: true,
        };
        let anthropic = encode_request(Protocol::Anthropic, &request, false);
        assert_eq!(anthropic["stream"], false);
        assert_eq!(anthropic["messages"][1]["content"][1]["type"], "tool_use");
        let responses = encode_request(Protocol::Responses, &request, false);
        assert!(
            responses["input"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["type"] == "function_call"),
            "{responses}"
        );
        let gemini = encode_request(Protocol::Gemini, &request, false);
        assert_eq!(gemini["contents"][1]["role"], "model");
        assert!(
            gemini["tools"][0]["functionDeclarations"][0]
                .get("name")
                .is_some()
        );
        let chat = encode_request(Protocol::Chat, &request, false);
        assert_eq!(chat["messages"][0]["role"], "system");
        assert_eq!(
            chat["messages"][2]["tool_calls"][0]["function"]["name"],
            "f"
        );
        // Stream flag follows the caller's streaming conversion.
        let streamed = encode_request(Protocol::Anthropic, &request, true);
        assert_eq!(streamed["stream"], true);
        let streamed = encode_request(Protocol::Responses, &request, true);
        assert_eq!(streamed["stream"], true);
        let streamed = encode_request(Protocol::Chat, &request, true);
        assert_eq!(streamed["stream"], true);
        // Gemini functionResponse uses the function name, not the tool id.
        let with_result = GatewayRequest {
            messages: vec![
                super::super::ir::Message {
                    role: Role::Assistant,
                    parts: vec![Part::ToolUse {
                        id: "gemini_call_0".into(),
                        name: "get_weather".into(),
                        input: json!({"city": "Paris"}),
                    }],
                },
                super::super::ir::Message {
                    role: Role::User,
                    parts: vec![Part::ToolResult {
                        tool_use_id: "gemini_call_0".into(),
                        content: "sunny".into(),
                        is_error: false,
                    }],
                },
            ],
            ..request.clone()
        };
        let gemini = encode_request(Protocol::Gemini, &with_result, false);
        assert_eq!(
            gemini["contents"][1]["parts"][0]["functionResponse"]["name"],
            "get_weather"
        );
        let with_result_2 = GatewayRequest {
            messages: vec![
                super::super::ir::Message {
                    role: Role::Assistant,
                    parts: vec![Part::ToolUse {
                        id: "toolu_abc".into(),
                        name: "read_file".into(),
                        input: json!({"path": "a"}),
                    }],
                },
                super::super::ir::Message {
                    role: Role::User,
                    parts: vec![Part::ToolResult {
                        tool_use_id: "toolu_abc".into(),
                        content: "ok".into(),
                        is_error: false,
                    }],
                },
            ],
            ..request.clone()
        };
        let gemini = encode_request(Protocol::Gemini, &with_result_2, false);
        assert_eq!(
            gemini["contents"][1]["parts"][0]["functionResponse"]["name"],
            "read_file"
        );

        assert_eq!(
            upstream_url(Protocol::Anthropic, "https://gw/v1", "m", false).unwrap(),
            "https://gw/v1/messages"
        );
        assert_eq!(
            upstream_url(Protocol::Responses, "https://gw", "m", false).unwrap(),
            "https://gw/v1/responses"
        );
        assert_eq!(
            upstream_url(Protocol::Gemini, "https://gw/v1beta", "m", true).unwrap(),
            "https://gw/v1beta/models/m:streamGenerateContent?alt=sse"
        );
    }
}
