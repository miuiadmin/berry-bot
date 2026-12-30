//! Canonical internal form for the embedded model gateway (Track 3-B).
//!
//! Small and protocol-neutral: text, thinking, tool calls/results, usage and
//! stop reasons. Every wire protocol in `requests.rs` / `responses.rs` reads
//! or writes this one shape, so adding a protocol never touches the others.

use serde_json::{Value, json};

/// The four wire protocols the gateway speaks, inbound and outbound.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Protocol {
    Anthropic,
    Responses,
    Gemini,
    Chat,
}

impl Protocol {
    pub fn parse(name: &str) -> Option<Self> {
        match name.trim().to_ascii_lowercase().as_str() {
            "anthropic-messages" | "anthropic" => Some(Self::Anthropic),
            "openai-responses" | "responses" => Some(Self::Responses),
            "google-generative-ai" | "gemini" | "google" => Some(Self::Gemini),
            "openai-completions" | "openai-chat" | "chat" | "chat-completions" => Some(Self::Chat),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    User,
    Assistant,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Part {
    Text(String),
    Thinking(String),
    ToolUse {
        id: String,
        name: String,
        input: Value,
    },
    ToolResult {
        tool_use_id: String,
        content: String,
        is_error: bool,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Message {
    pub role: Role,
    pub parts: Vec<Part>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Tool {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

#[derive(Debug, Clone, Default)]
pub struct GatewayRequest {
    pub model: String,
    pub system: Vec<String>,
    pub messages: Vec<Message>,
    pub tools: Vec<Tool>,
    pub max_tokens: Option<u32>,
    pub temperature: Option<f64>,
    pub stream: bool,
}

impl GatewayRequest {
    /// Append a text chunk to the last message, merging with the previous
    /// part when it is text — keeps adjacent user/assistant messages merged.
    pub fn push_message(&mut self, role: Role, parts: Vec<Part>) {
        if parts.is_empty() {
            return;
        }
        if let Some(last) = self.messages.last_mut()
            && last.role == role
        {
            // Tool results and tool calls stay in separate blocks; plain text
            // in one message merges.
            if parts.iter().all(|p| matches!(p, Part::Text(_)))
                && let Some(Part::Text(existing)) = last.parts.last_mut()
            {
                if let Part::Text(text) = &parts[0] {
                    existing.push_str(text);
                }
                for part in parts.into_iter().skip(1) {
                    last.parts.push(part);
                }
                return;
            }
            last.parts.extend(parts);
            return;
        }
        self.messages.push(Message { role, parts });
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum StopReason {
    #[default]
    EndTurn,
    MaxTokens,
    ToolUse,
    StopSequence,
    Other,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Usage {
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub reasoning_tokens: i64,
}

#[derive(Debug, Clone, Default)]
pub struct GatewayResponse {
    pub content: Vec<Part>,
    pub stop_reason: StopReason,
    pub usage: Usage,
    pub model: String,
}

impl GatewayResponse {
    pub fn text(&self) -> String {
        self.content
            .iter()
            .filter_map(|part| match part {
                Part::Text(text) => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("")
    }

    pub fn has_tool_use(&self) -> bool {
        self.content
            .iter()
            .any(|part| matches!(part, Part::ToolUse { .. }))
    }

    pub fn effective_stop(&self) -> StopReason {
        if self.has_tool_use() && self.stop_reason == StopReason::EndTurn {
            StopReason::ToolUse
        } else {
            self.stop_reason
        }
    }
}

// ---------------------------------------------------------------------------
// JSON reading helpers shared by the protocol codecs
// ---------------------------------------------------------------------------

pub fn str_at<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

pub fn i64_at(value: &Value, key: &str) -> Option<i64> {
    value.get(key).and_then(Value::as_i64)
}

pub fn f64_at(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(Value::as_f64)
}

pub fn text_of_content(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| match part {
                Value::String(text) => Some(text.clone()),
                Value::Object(_) => part
                    .get("text")
                    .and_then(Value::as_str)
                    .or_else(|| part.get("content").and_then(Value::as_str))
                    .map(str::to_string),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join(""),
        Value::Object(_) => value
            .get("text")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_default(),
        _ => String::new(),
    }
}

/// One `error` message for any of the four wire protocols.
pub fn error_envelope(protocol: Protocol, kind: &str, message: &str, code: Option<&str>) -> Value {
    match protocol {
        Protocol::Anthropic => json!({
            "type": "error",
            "error": {
                "type": kind,
                "message": message,
                "reasonCode": code.unwrap_or(kind),
            }
        }),
        Protocol::Responses | Protocol::Chat => json!({
            "error": {
                "message": message,
                "type": kind,
                "code": code.unwrap_or(kind),
            }
        }),
        Protocol::Gemini => json!({
            "error": {
                "code": 400,
                "message": message,
                "status": kind,
            }
        }),
    }
}

/// A rough token estimate for `/v1/messages/count_tokens` (characters / 4).
pub fn estimate_tokens(value: &Value) -> i64 {
    let text = serde_json::to_string(value).unwrap_or_default();
    ((text.chars().count() as i64) / 4).max(1)
}
