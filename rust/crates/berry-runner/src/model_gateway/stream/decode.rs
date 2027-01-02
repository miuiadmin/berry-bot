//! Incremental upstream stream decoding: frames -> canonical streaming events.

use std::collections::{HashMap, HashSet};

use serde_json::{Value, json};

use super::super::ir::{GatewayResponse, Part, Protocol, StopReason, Usage, i64_at, str_at};
use super::super::responses::{gemini_usage, parse_upstream_response};
use super::frame::StreamFrame;

#[derive(Debug, Clone, PartialEq)]
pub(super) enum BlockKind {
    Text,
    Thinking,
    Tool { id: String, name: String },
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum DeltaKind {
    Text(String),
    Thinking(String),
    Arguments(String),
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum StreamEvent {
    Model(String),
    BlockStart { slot: usize, kind: BlockKind },
    BlockDelta { slot: usize, delta: DeltaKind },
    BlockStop { slot: usize },
    Usage(Usage),
    Stop(StopReason),
}

pub(super) fn events_from_response(response: GatewayResponse) -> Vec<StreamEvent> {
    let mut events = Vec::new();
    if !response.model.is_empty() {
        events.push(StreamEvent::Model(response.model.clone()));
    }
    let mut slot = 0usize;
    for part in response.content {
        match part {
            Part::Text(text) if !text.is_empty() => {
                events.push(StreamEvent::BlockStart {
                    slot,
                    kind: BlockKind::Text,
                });
                events.push(StreamEvent::BlockDelta {
                    slot,
                    delta: DeltaKind::Text(text),
                });
                events.push(StreamEvent::BlockStop { slot });
                slot += 1;
            }
            Part::Thinking(text) if !text.is_empty() => {
                events.push(StreamEvent::BlockStart {
                    slot,
                    kind: BlockKind::Thinking,
                });
                events.push(StreamEvent::BlockDelta {
                    slot,
                    delta: DeltaKind::Thinking(text),
                });
                events.push(StreamEvent::BlockStop { slot });
                slot += 1;
            }
            Part::ToolUse { id, name, input } => {
                events.push(StreamEvent::BlockStart {
                    slot,
                    kind: BlockKind::Tool { id, name },
                });
                events.push(StreamEvent::BlockDelta {
                    slot,
                    delta: DeltaKind::Arguments(
                        serde_json::to_string(&input).unwrap_or_else(|_| "{}".into()),
                    ),
                });
                events.push(StreamEvent::BlockStop { slot });
                slot += 1;
            }
            _ => {}
        }
    }
    events.push(StreamEvent::Usage(response.usage));
    events.push(StreamEvent::Stop(response.stop_reason));
    events
}

#[cfg(test)]
fn aggregate_events(events: Vec<StreamEvent>) -> GatewayResponse {
    let mut response = GatewayResponse::default();
    let mut order: Vec<usize> = Vec::new();
    let mut blocks: HashMap<usize, (BlockKind, String)> = HashMap::new();
    for event in events {
        match event {
            StreamEvent::Model(model) => response.model = model,
            StreamEvent::BlockStart { slot, kind } => {
                order.push(slot);
                blocks.insert(slot, (kind, String::new()));
            }
            StreamEvent::BlockDelta { slot, delta } => {
                if let Some((_, buffer)) = blocks.get_mut(&slot) {
                    match delta {
                        DeltaKind::Text(text)
                        | DeltaKind::Thinking(text)
                        | DeltaKind::Arguments(text) => buffer.push_str(&text),
                    }
                }
            }
            StreamEvent::BlockStop { .. } => {}
            StreamEvent::Usage(usage) => response.usage = usage,
            StreamEvent::Stop(stop) => response.stop_reason = stop,
        }
    }
    for slot in order {
        let Some((kind, buffer)) = blocks.remove(&slot) else {
            continue;
        };
        match kind {
            BlockKind::Text if !buffer.is_empty() => response.content.push(Part::Text(buffer)),
            BlockKind::Thinking if !buffer.is_empty() => {
                response.content.push(Part::Thinking(buffer));
            }
            BlockKind::Tool { id, name } => {
                let input = serde_json::from_str::<Value>(&buffer).unwrap_or_else(|_| json!({}));
                response.content.push(Part::ToolUse { id, name, input });
            }
            _ => {}
        }
    }
    response
}

pub(super) struct StreamDecoder {
    protocol: Protocol,
    state: DecoderState,
    saw_frame: bool,
    whole_final: Option<(Usage, StopReason)>,
}

enum DecoderState {
    Anthropic(AnthropicStream),
    Responses(ResponsesStream),
    Gemini(GeminiStream),
    Chat(ChatStream),
}

impl StreamDecoder {
    pub(super) fn new(protocol: Protocol) -> Self {
        let state = match protocol {
            Protocol::Anthropic => DecoderState::Anthropic(AnthropicStream::default()),
            Protocol::Responses => DecoderState::Responses(ResponsesStream::default()),
            Protocol::Gemini => DecoderState::Gemini(GeminiStream::default()),
            Protocol::Chat => DecoderState::Chat(ChatStream::default()),
        };
        Self {
            protocol,
            state,
            saw_frame: false,
            whole_final: None,
        }
    }

    pub(super) fn push_frame(&mut self, frame: StreamFrame) -> Result<Vec<StreamEvent>, String> {
        let trimmed = frame.data.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
            return Ok(Vec::new());
        }
        if frame.whole_json {
            self.saw_frame = true;
            let value: Value = serde_json::from_str(trimmed)
                .map_err(|err| format!("upstream answer is not JSON: {err}"))?;
            return self.push_whole_value(value);
        }
        let value: Value = serde_json::from_str(trimmed)
            .map_err(|err| format!("upstream stream frame is not JSON: {err}"))?;
        self.saw_frame = true;
        self.push_value(frame.event.as_deref(), &value)
    }

    fn push_whole_value(&mut self, value: Value) -> Result<Vec<StreamEvent>, String> {
        if let Value::Array(items) = value {
            let mut events = Vec::new();
            for item in items {
                events.extend(self.push_value(None, &item)?);
            }
            return Ok(events);
        }
        let response = parse_upstream_response(self.protocol, &value)?;
        self.whole_final = Some((response.usage, response.stop_reason));
        Ok(events_from_response(response))
    }

    fn push_value(
        &mut self,
        event: Option<&str>,
        value: &Value,
    ) -> Result<Vec<StreamEvent>, String> {
        match self.protocol {
            Protocol::Anthropic => {
                if event == Some("error") || str_at(value, "type") == Some("error") {
                    return Err(stream_error_message(value));
                }
                match &mut self.state {
                    DecoderState::Anthropic(state) => state.frame(value),
                    _ => unreachable!(),
                }
            }
            Protocol::Responses => {
                if event == Some("error") || str_at(value, "type") == Some("error") {
                    return Err(stream_error_message(value));
                }
                match &mut self.state {
                    DecoderState::Responses(state) => state.frame(value),
                    _ => unreachable!(),
                }
            }
            Protocol::Gemini => {
                if let Some(message) = stream_error_message_opt(value) {
                    return Err(message);
                }
                match &mut self.state {
                    DecoderState::Gemini(state) => state.frame(value),
                    _ => unreachable!(),
                }
            }
            Protocol::Chat => {
                if let Some(message) = stream_error_message_opt(value) {
                    return Err(message);
                }
                match &mut self.state {
                    DecoderState::Chat(state) => state.frame(value),
                    _ => unreachable!(),
                }
            }
        }
    }

    pub(super) fn finish(&mut self) -> Result<Vec<StreamEvent>, String> {
        if !self.saw_frame {
            return Err("the upstream stream carried no events".to_string());
        }
        if let Some((usage, stop)) = self.whole_final.take() {
            return Ok(vec![StreamEvent::Usage(usage), StreamEvent::Stop(stop)]);
        }
        match &mut self.state {
            DecoderState::Anthropic(state) => Ok(state.finish()),
            DecoderState::Responses(state) => Ok(state.finish()),
            DecoderState::Gemini(state) => Ok(state.finish()),
            DecoderState::Chat(state) => Ok(state.finish()),
        }
    }
}

fn stream_error_message(value: &Value) -> String {
    stream_error_message_opt(value).unwrap_or_else(|| "upstream error".to_string())
}

fn stream_error_message_opt(value: &Value) -> Option<String> {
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

#[derive(Default)]
struct AnthropicStream {
    next_slot: usize,
    block_slots: HashMap<u64, usize>,
    usage: Usage,
    stop: StopReason,
}

impl AnthropicStream {
    fn merge_usage(&mut self, usage: &Value) {
        self.usage.input_tokens = i64_at(usage, "input_tokens").unwrap_or(self.usage.input_tokens);
        self.usage.output_tokens =
            i64_at(usage, "output_tokens").unwrap_or(self.usage.output_tokens);
        self.usage.cache_read_tokens =
            i64_at(usage, "cache_read_input_tokens").unwrap_or(self.usage.cache_read_tokens);
        self.usage.cache_write_tokens =
            i64_at(usage, "cache_creation_input_tokens").unwrap_or(self.usage.cache_write_tokens);
    }

    fn frame(&mut self, value: &Value) -> Result<Vec<StreamEvent>, String> {
        let mut events = Vec::new();
        let Some(kind) = str_at(value, "type") else {
            return Ok(events);
        };
        match kind {
            "message" => {
                let parsed = parse_upstream_response(Protocol::Anthropic, value)?;
                return Ok(events_from_response(parsed));
            }
            "message_start" => {
                if let Some(message) = value.get("message") {
                    if let Some(model) = str_at(message, "model") {
                        events.push(StreamEvent::Model(model.to_string()));
                    }
                    if let Some(usage) = message.get("usage") {
                        self.merge_usage(usage);
                        events.push(StreamEvent::Usage(self.usage));
                    }
                }
            }
            "content_block_start" => {
                let index = value.get("index").and_then(Value::as_u64).unwrap_or(0);
                let Some(block) = value.get("content_block") else {
                    return Ok(events);
                };
                match str_at(block, "type") {
                    Some("text") => {
                        let slot = self.next_slot;
                        self.next_slot += 1;
                        self.block_slots.insert(index, slot);
                        events.push(StreamEvent::BlockStart {
                            slot,
                            kind: BlockKind::Text,
                        });
                        let text = str_at(block, "text").unwrap_or("");
                        if !text.is_empty() {
                            events.push(StreamEvent::BlockDelta {
                                slot,
                                delta: DeltaKind::Text(text.to_string()),
                            });
                        }
                    }
                    Some("thinking") => {
                        let slot = self.next_slot;
                        self.next_slot += 1;
                        self.block_slots.insert(index, slot);
                        events.push(StreamEvent::BlockStart {
                            slot,
                            kind: BlockKind::Thinking,
                        });
                        let text = str_at(block, "thinking").unwrap_or("");
                        if !text.is_empty() {
                            events.push(StreamEvent::BlockDelta {
                                slot,
                                delta: DeltaKind::Thinking(text.to_string()),
                            });
                        }
                    }
                    Some("tool_use") | Some("server_tool_use") | Some("mcp_tool_use") => {
                        let slot = self.next_slot;
                        self.next_slot += 1;
                        self.block_slots.insert(index, slot);
                        events.push(StreamEvent::BlockStart {
                            slot,
                            kind: BlockKind::Tool {
                                id: str_at(block, "id").unwrap_or("call_1").to_string(),
                                name: str_at(block, "name").unwrap_or("tool").to_string(),
                            },
                        });
                        if let Some(input) = block.get("input")
                            && input.as_object().is_some_and(|object| !object.is_empty())
                        {
                            events.push(StreamEvent::BlockDelta {
                                slot,
                                delta: DeltaKind::Arguments(
                                    serde_json::to_string(input)
                                        .unwrap_or_else(|_| "{}".to_string()),
                                ),
                            });
                        }
                    }
                    _ => {}
                }
            }
            "content_block_delta" => {
                let index = value.get("index").and_then(Value::as_u64).unwrap_or(0);
                if let Some(&slot) = self.block_slots.get(&index)
                    && let Some(delta) = value.get("delta")
                {
                    match str_at(delta, "type") {
                        Some("text_delta") => {
                            if let Some(text) = str_at(delta, "text") {
                                events.push(StreamEvent::BlockDelta {
                                    slot,
                                    delta: DeltaKind::Text(text.to_string()),
                                });
                            }
                        }
                        Some("thinking_delta") => {
                            if let Some(text) = str_at(delta, "thinking") {
                                events.push(StreamEvent::BlockDelta {
                                    slot,
                                    delta: DeltaKind::Thinking(text.to_string()),
                                });
                            }
                        }
                        Some("input_json_delta") => {
                            if let Some(partial) = str_at(delta, "partial_json") {
                                events.push(StreamEvent::BlockDelta {
                                    slot,
                                    delta: DeltaKind::Arguments(partial.to_string()),
                                });
                            }
                        }
                        _ => {}
                    }
                }
            }
            "content_block_stop" => {
                let index = value.get("index").and_then(Value::as_u64).unwrap_or(0);
                if let Some(slot) = self.block_slots.remove(&index) {
                    events.push(StreamEvent::BlockStop { slot });
                }
            }
            "message_delta" => {
                if let Some(reason) = value.pointer("/delta/stop_reason").and_then(Value::as_str) {
                    self.stop = anthropic_stream_stop(Some(reason));
                    events.push(StreamEvent::Stop(self.stop));
                }
                if let Some(usage) = value.get("usage") {
                    self.merge_usage(usage);
                    events.push(StreamEvent::Usage(self.usage));
                }
            }
            _ => {}
        }
        Ok(events)
    }

    fn finish(&mut self) -> Vec<StreamEvent> {
        let mut events = Vec::new();
        let mut open: Vec<(u64, usize)> = self.block_slots.drain().collect();
        open.sort_by_key(|(index, _)| *index);
        for (_, slot) in open {
            events.push(StreamEvent::BlockStop { slot });
        }
        events.push(StreamEvent::Usage(self.usage));
        events.push(StreamEvent::Stop(self.stop));
        events
    }
}

#[derive(Default)]
struct ResponsesStream {
    next_slot: usize,
    outputs: HashMap<u64, ResponsesOutput>,
    usage: Usage,
    stop: StopReason,
    emitted_text: bool,
    emitted_thinking: bool,
    emitted_tools: HashSet<String>,
}

struct ResponsesOutput {
    slot: usize,
    text_emitted: bool,
    args_emitted: bool,
    open: bool,
}

impl ResponsesStream {
    fn ensure_slot(
        &mut self,
        output_index: u64,
        kind: BlockKind,
        events: &mut Vec<StreamEvent>,
    ) -> usize {
        if let Some(existing) = self.outputs.get(&output_index) {
            return existing.slot;
        }
        let slot = self.next_slot;
        self.next_slot += 1;
        match &kind {
            BlockKind::Text => self.emitted_text = true,
            BlockKind::Thinking => self.emitted_thinking = true,
            BlockKind::Tool { id, .. } => {
                self.emitted_tools.insert(id.clone());
            }
        }
        self.outputs.insert(
            output_index,
            ResponsesOutput {
                slot,
                text_emitted: false,
                args_emitted: false,
                open: true,
            },
        );
        events.push(StreamEvent::BlockStart { slot, kind });
        slot
    }

    fn emit_complete_block(
        &mut self,
        kind: BlockKind,
        content: &str,
        events: &mut Vec<StreamEvent>,
    ) {
        let slot = self.next_slot;
        self.next_slot += 1;
        let delta = match &kind {
            BlockKind::Text => {
                self.emitted_text = true;
                DeltaKind::Text(content.to_string())
            }
            BlockKind::Thinking => {
                self.emitted_thinking = true;
                DeltaKind::Thinking(content.to_string())
            }
            BlockKind::Tool { id, .. } => {
                self.emitted_tools.insert(id.clone());
                DeltaKind::Arguments(content.to_string())
            }
        };
        events.push(StreamEvent::BlockStart { slot, kind });
        events.push(StreamEvent::BlockDelta { slot, delta });
        events.push(StreamEvent::BlockStop { slot });
    }

    fn function_kind(&self, output_index: u64, value: &Value) -> BlockKind {
        let id = value
            .pointer("/item/call_id")
            .and_then(Value::as_str)
            .or_else(|| value.pointer("/item/id").and_then(Value::as_str))
            .or_else(|| value.get("call_id").and_then(Value::as_str))
            .or_else(|| value.get("item_id").and_then(Value::as_str))
            .map(str::to_string)
            .unwrap_or_else(|| format!("call_{output_index}"));
        let name = value
            .pointer("/item/name")
            .and_then(Value::as_str)
            .or_else(|| value.get("name").and_then(Value::as_str))
            .unwrap_or("tool")
            .to_string();
        BlockKind::Tool { id, name }
    }

    fn close_output(&mut self, output_index: u64, events: &mut Vec<StreamEvent>) {
        if let Some(mut output) = self.outputs.remove(&output_index)
            && output.open
        {
            output.open = false;
            events.push(StreamEvent::BlockStop { slot: output.slot });
        }
    }

    fn push_text_delta(&mut self, output_index: u64, delta: &str, events: &mut Vec<StreamEvent>) {
        if delta.is_empty() {
            return;
        }
        let slot = if let Some(output) = self.outputs.get(&output_index) {
            output.slot
        } else {
            self.ensure_slot(output_index, BlockKind::Text, events)
        };
        if let Some(output) = self.outputs.get_mut(&output_index) {
            output.text_emitted = true;
        }
        self.emitted_text = true;
        events.push(StreamEvent::BlockDelta {
            slot,
            delta: DeltaKind::Text(delta.to_string()),
        });
    }

    fn push_thinking_delta(
        &mut self,
        output_index: u64,
        delta: &str,
        events: &mut Vec<StreamEvent>,
    ) {
        if delta.is_empty() {
            return;
        }
        let slot = if let Some(output) = self.outputs.get(&output_index) {
            output.slot
        } else {
            self.ensure_slot(output_index, BlockKind::Thinking, events)
        };
        if let Some(output) = self.outputs.get_mut(&output_index) {
            output.text_emitted = true;
        }
        self.emitted_thinking = true;
        events.push(StreamEvent::BlockDelta {
            slot,
            delta: DeltaKind::Thinking(delta.to_string()),
        });
    }

    fn frame(&mut self, value: &Value) -> Result<Vec<StreamEvent>, String> {
        let mut events = Vec::new();
        let Some(kind) = str_at(value, "type") else {
            return Ok(events);
        };
        match kind {
            "response.created" | "response.in_progress" => {
                if let Some(model) = value.pointer("/response/model").and_then(Value::as_str) {
                    events.push(StreamEvent::Model(model.to_string()));
                }
            }
            "response.output_item.added" => {
                let output_index = value
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let item = value.get("item").cloned().unwrap_or(Value::Null);
                if str_at(&item, "type") == Some("function_call") {
                    let kind = self.function_kind(output_index, value);
                    self.ensure_slot(output_index, kind, &mut events);
                    if let Some(arguments) = str_at(&item, "arguments")
                        && !arguments.is_empty()
                        && let Some(output) = self.outputs.get_mut(&output_index)
                        && !output.args_emitted
                    {
                        output.args_emitted = true;
                        events.push(StreamEvent::BlockDelta {
                            slot: output.slot,
                            delta: DeltaKind::Arguments(arguments.to_string()),
                        });
                    }
                }
            }
            "response.content_part.added" => {
                let output_index = value
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                if let Some(text) = value.pointer("/part/text").and_then(Value::as_str)
                    && !text.is_empty()
                {
                    self.push_text_delta(output_index, text, &mut events);
                }
            }
            "response.output_text.delta" => {
                let output_index = value
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                if let Some(delta) = str_at(value, "delta") {
                    self.push_text_delta(output_index, delta, &mut events);
                }
            }
            "response.output_text.done" => {
                let output_index = value
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let already = self
                    .outputs
                    .get(&output_index)
                    .is_some_and(|output| output.text_emitted);
                if !already
                    && let Some(text) = str_at(value, "text")
                    && !text.is_empty()
                {
                    self.push_text_delta(output_index, text, &mut events);
                }
            }
            "response.reasoning_summary_text.delta" => {
                let output_index = value
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                if let Some(delta) = str_at(value, "delta") {
                    self.push_thinking_delta(output_index, delta, &mut events);
                }
            }
            "response.reasoning_summary_text.done" => {
                let output_index = value
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let already = self
                    .outputs
                    .get(&output_index)
                    .is_some_and(|output| output.text_emitted);
                if !already
                    && let Some(text) = str_at(value, "text")
                    && !text.is_empty()
                {
                    self.push_thinking_delta(output_index, text, &mut events);
                }
            }
            "response.function_call_arguments.delta" => {
                let output_index = value
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                if let Some(delta) = str_at(value, "delta")
                    && !delta.is_empty()
                {
                    let slot = if let Some(output) = self.outputs.get(&output_index) {
                        output.slot
                    } else {
                        let kind = self.function_kind(output_index, value);
                        self.ensure_slot(output_index, kind, &mut events)
                    };
                    if let Some(output) = self.outputs.get_mut(&output_index) {
                        output.args_emitted = true;
                    }
                    events.push(StreamEvent::BlockDelta {
                        slot,
                        delta: DeltaKind::Arguments(delta.to_string()),
                    });
                }
            }
            "response.function_call_arguments.done" => {
                let output_index = value
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let already = self
                    .outputs
                    .get(&output_index)
                    .is_some_and(|output| output.args_emitted);
                if !already
                    && let Some(arguments) = str_at(value, "arguments")
                    && !arguments.is_empty()
                {
                    let slot = if let Some(output) = self.outputs.get(&output_index) {
                        output.slot
                    } else {
                        let kind = self.function_kind(output_index, value);
                        self.ensure_slot(output_index, kind, &mut events)
                    };
                    if let Some(output) = self.outputs.get_mut(&output_index) {
                        output.args_emitted = true;
                    }
                    events.push(StreamEvent::BlockDelta {
                        slot,
                        delta: DeltaKind::Arguments(arguments.to_string()),
                    });
                }
            }
            "response.output_item.done" => {
                let output_index = value
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let item = value.get("item").cloned().unwrap_or(Value::Null);
                match str_at(&item, "type") {
                    Some("function_call") => {
                        if !self.outputs.contains_key(&output_index) {
                            let kind = self.function_kind(output_index, value);
                            self.ensure_slot(output_index, kind, &mut events);
                        }
                        let already = self
                            .outputs
                            .get(&output_index)
                            .is_some_and(|output| output.args_emitted);
                        let arguments = str_at(&item, "arguments").unwrap_or("");
                        if !already
                            && !arguments.is_empty()
                            && let Some(output) = self.outputs.get_mut(&output_index)
                        {
                            output.args_emitted = true;
                            events.push(StreamEvent::BlockDelta {
                                slot: output.slot,
                                delta: DeltaKind::Arguments(arguments.to_string()),
                            });
                        }
                        self.close_output(output_index, &mut events);
                    }
                    Some("reasoning") => {
                        if !self.outputs.contains_key(&output_index) {
                            let text = item
                                .get("summary")
                                .and_then(Value::as_array)
                                .map(|parts| {
                                    parts
                                        .iter()
                                        .filter_map(|part| str_at(part, "text"))
                                        .collect::<Vec<_>>()
                                        .join("")
                                })
                                .unwrap_or_default();
                            if !text.is_empty() {
                                self.push_thinking_delta(output_index, &text, &mut events);
                            }
                        }
                        self.close_output(output_index, &mut events);
                    }
                    Some("message") => {
                        if !self.outputs.contains_key(&output_index) {
                            let text = item
                                .get("content")
                                .and_then(Value::as_array)
                                .map(|parts| {
                                    parts
                                        .iter()
                                        .filter_map(|part| str_at(part, "text"))
                                        .collect::<Vec<_>>()
                                        .join("")
                                })
                                .unwrap_or_default();
                            if !text.is_empty() {
                                self.push_text_delta(output_index, &text, &mut events);
                            }
                        }
                        self.close_output(output_index, &mut events);
                    }
                    _ => self.close_output(output_index, &mut events),
                }
            }
            "response.completed" | "response.incomplete" | "response.failed" => {
                let Some(response) = value.get("response") else {
                    return Ok(events);
                };
                if let Some(message) = stream_error_message_opt(response) {
                    return Err(message);
                }
                let parsed = parse_upstream_response(Protocol::Responses, response)?;
                self.usage = parsed.usage;
                self.stop = parsed.stop_reason;
                let mut missing_text = String::new();
                let mut missing_thinking = String::new();
                let mut missing_tools: Vec<(String, String, String)> = Vec::new();
                for part in &parsed.content {
                    match part {
                        Part::Text(text) => missing_text.push_str(text),
                        Part::Thinking(text) => missing_thinking.push_str(text),
                        Part::ToolUse { id, name, input } if !self.emitted_tools.contains(id) => {
                            missing_tools.push((
                                id.clone(),
                                name.clone(),
                                serde_json::to_string(input).unwrap_or_else(|_| "{}".to_string()),
                            ));
                        }
                        _ => {}
                    }
                }
                if !self.emitted_text && !missing_text.is_empty() {
                    self.emit_complete_block(BlockKind::Text, &missing_text, &mut events);
                }
                if !self.emitted_thinking && !missing_thinking.is_empty() {
                    self.emit_complete_block(BlockKind::Thinking, &missing_thinking, &mut events);
                }
                for (id, name, arguments) in missing_tools {
                    self.emit_complete_block(BlockKind::Tool { id, name }, &arguments, &mut events);
                }
                events.push(StreamEvent::Usage(parsed.usage));
                events.push(StreamEvent::Stop(parsed.stop_reason));
            }
            _ => {}
        }
        Ok(events)
    }

    fn finish(&mut self) -> Vec<StreamEvent> {
        let mut events = Vec::new();
        let mut keys: Vec<u64> = self.outputs.keys().copied().collect();
        keys.sort_unstable();
        for key in keys {
            self.close_output(key, &mut events);
        }
        if self.stop == StopReason::EndTurn && !self.emitted_tools.is_empty() {
            self.stop = StopReason::ToolUse;
        }
        events.push(StreamEvent::Usage(self.usage));
        events.push(StreamEvent::Stop(self.stop));
        events
    }
}

#[derive(Default)]
struct GeminiStream {
    next_slot: usize,
    next_tool: usize,
    open_text: Option<(usize, bool)>,
    stop: StopReason,
    finish_reason: Option<String>,
    usage: Usage,
    saw_tool: bool,
}

impl GeminiStream {
    fn close_open(&mut self, events: &mut Vec<StreamEvent>) {
        if let Some((slot, _)) = self.open_text.take() {
            events.push(StreamEvent::BlockStop { slot });
        }
    }

    fn push_text(&mut self, thought: bool, text: &str, events: &mut Vec<StreamEvent>) {
        if text.is_empty() {
            return;
        }
        let slot = match self.open_text {
            Some((slot, same)) if same == thought => slot,
            _ => {
                self.close_open(events);
                let slot = self.next_slot;
                self.next_slot += 1;
                self.open_text = Some((slot, thought));
                events.push(StreamEvent::BlockStart {
                    slot,
                    kind: if thought {
                        BlockKind::Thinking
                    } else {
                        BlockKind::Text
                    },
                });
                slot
            }
        };
        events.push(StreamEvent::BlockDelta {
            slot,
            delta: if thought {
                DeltaKind::Thinking(text.to_string())
            } else {
                DeltaKind::Text(text.to_string())
            },
        });
    }

    fn frame(&mut self, value: &Value) -> Result<Vec<StreamEvent>, String> {
        let mut events = Vec::new();
        let values: Vec<&Value> = match value {
            Value::Array(items) => items.iter().collect(),
            _ => vec![value],
        };
        for frame in values {
            if let Some(candidates) = frame.get("candidates").and_then(Value::as_array) {
                for candidate in candidates {
                    if let Some(parts) = candidate
                        .pointer("/content/parts")
                        .and_then(Value::as_array)
                    {
                        for part in parts {
                            if let Some(text) = str_at(part, "text") {
                                let thought = part
                                    .get("thought")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false);
                                self.push_text(thought, text, &mut events);
                            }
                            if let Some(call) = part.get("functionCall") {
                                self.close_open(&mut events);
                                let id = format!("gemini_call_{}", self.next_tool);
                                self.next_tool += 1;
                                let name = str_at(call, "name").unwrap_or("tool").to_string();
                                let input = call.get("args").cloned().unwrap_or_else(|| json!({}));
                                let slot = self.next_slot;
                                self.next_slot += 1;
                                events.push(StreamEvent::BlockStart {
                                    slot,
                                    kind: BlockKind::Tool { id, name },
                                });
                                events.push(StreamEvent::BlockDelta {
                                    slot,
                                    delta: DeltaKind::Arguments(
                                        serde_json::to_string(&input)
                                            .unwrap_or_else(|_| "{}".to_string()),
                                    ),
                                });
                                events.push(StreamEvent::BlockStop { slot });
                                self.saw_tool = true;
                            }
                        }
                    }
                    if let Some(reason) = str_at(candidate, "finishReason") {
                        self.finish_reason = Some(reason.to_string());
                        self.stop = gemini_stream_stop(reason, self.saw_tool);
                        events.push(StreamEvent::Stop(self.stop));
                    }
                }
            }
            if frame.get("usageMetadata").is_some() {
                self.usage = gemini_usage(frame);
                events.push(StreamEvent::Usage(self.usage));
            }
        }
        Ok(events)
    }

    fn finish(&mut self) -> Vec<StreamEvent> {
        let mut events = Vec::new();
        self.close_open(&mut events);
        if let Some(reason) = self.finish_reason.as_deref() {
            self.stop = gemini_stream_stop(reason, self.saw_tool);
        }
        events.push(StreamEvent::Usage(self.usage));
        events.push(StreamEvent::Stop(self.stop));
        events
    }
}

fn gemini_stream_stop(reason: &str, has_tool: bool) -> StopReason {
    match reason {
        "MAX_TOKENS" => StopReason::MaxTokens,
        "STOP" if has_tool => StopReason::ToolUse,
        "SAFETY" | "RECITATION" | "MALFORMED_FUNCTION_CALL" | "OTHER" => StopReason::Other,
        _ => StopReason::EndTurn,
    }
}

#[derive(Default)]
struct ChatStream {
    next_slot: usize,
    open_text: Option<usize>,
    open_thinking: Option<usize>,
    tool_slots: HashMap<i64, usize>,
    tool_order: Vec<i64>,
    usage: Usage,
    stop: StopReason,
    finish_reason: Option<String>,
}

impl ChatStream {
    fn close_text(&mut self, events: &mut Vec<StreamEvent>) {
        if let Some(slot) = self.open_text.take() {
            events.push(StreamEvent::BlockStop { slot });
        }
    }

    fn close_thinking(&mut self, events: &mut Vec<StreamEvent>) {
        if let Some(slot) = self.open_thinking.take() {
            events.push(StreamEvent::BlockStop { slot });
        }
    }

    fn close_content_blocks(&mut self, events: &mut Vec<StreamEvent>) {
        self.close_text(events);
        self.close_thinking(events);
    }

    fn close_tool_blocks(&mut self, events: &mut Vec<StreamEvent>) {
        for index in self.tool_order.drain(..) {
            if let Some(slot) = self.tool_slots.remove(&index) {
                events.push(StreamEvent::BlockStop { slot });
            }
        }
    }

    fn reset_usage(&mut self, usage: &Value) {
        let cached = usage
            .pointer("/prompt_tokens_details/cached_tokens")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let reasoning = usage
            .pointer("/completion_tokens_details/reasoning_tokens")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let prompt = i64_at(usage, "prompt_tokens").unwrap_or(0);
        self.usage = Usage {
            input_tokens: (prompt - cached).max(0),
            output_tokens: i64_at(usage, "completion_tokens").unwrap_or(0),
            cache_read_tokens: cached,
            cache_write_tokens: 0,
            reasoning_tokens: reasoning,
        };
    }

    fn frame(&mut self, value: &Value) -> Result<Vec<StreamEvent>, String> {
        let mut events = Vec::new();
        if let Some(model) = str_at(value, "model") {
            events.push(StreamEvent::Model(model.to_string()));
        }
        if let Some(usage) = value.get("usage").filter(|u| u.is_object()) {
            self.reset_usage(usage);
            events.push(StreamEvent::Usage(self.usage));
        }
        if let Some(choice) = value.pointer("/choices/0") {
            if let Some(reason) = str_at(choice, "finish_reason") {
                self.finish_reason = Some(reason.to_string());
                self.stop = chat_stream_stop(reason, !self.tool_slots.is_empty());
                events.push(StreamEvent::Stop(self.stop));
            }
            if let Some(delta) = choice.get("delta") {
                if let Some(reasoning) = str_at(delta, "reasoning_content")
                    && !reasoning.is_empty()
                {
                    self.close_text(&mut events);
                    let slot = match self.open_thinking {
                        Some(slot) => slot,
                        None => {
                            let slot = self.next_slot;
                            self.next_slot += 1;
                            self.open_thinking = Some(slot);
                            events.push(StreamEvent::BlockStart {
                                slot,
                                kind: BlockKind::Thinking,
                            });
                            slot
                        }
                    };
                    events.push(StreamEvent::BlockDelta {
                        slot,
                        delta: DeltaKind::Thinking(reasoning.to_string()),
                    });
                }
                if let Some(content) = str_at(delta, "content")
                    && !content.is_empty()
                {
                    self.close_thinking(&mut events);
                    let slot = match self.open_text {
                        Some(slot) => slot,
                        None => {
                            let slot = self.next_slot;
                            self.next_slot += 1;
                            self.open_text = Some(slot);
                            events.push(StreamEvent::BlockStart {
                                slot,
                                kind: BlockKind::Text,
                            });
                            slot
                        }
                    };
                    events.push(StreamEvent::BlockDelta {
                        slot,
                        delta: DeltaKind::Text(content.to_string()),
                    });
                }
                if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        let index = call.get("index").and_then(Value::as_i64).unwrap_or(0);
                        let id = str_at(call, "id").unwrap_or("");
                        let name = call
                            .pointer("/function/name")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let args = call
                            .pointer("/function/arguments")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let slot = if let Some(slot) = self.tool_slots.get(&index) {
                            *slot
                        } else {
                            self.close_content_blocks(&mut events);
                            let slot = self.next_slot;
                            self.next_slot += 1;
                            self.tool_slots.insert(index, slot);
                            self.tool_order.push(index);
                            events.push(StreamEvent::BlockStart {
                                slot,
                                kind: BlockKind::Tool {
                                    id: if id.is_empty() {
                                        format!("call_{index}")
                                    } else {
                                        id.to_string()
                                    },
                                    name: if name.is_empty() {
                                        "tool".to_string()
                                    } else {
                                        name.to_string()
                                    },
                                },
                            });
                            slot
                        };
                        if !args.is_empty() {
                            events.push(StreamEvent::BlockDelta {
                                slot,
                                delta: DeltaKind::Arguments(args.to_string()),
                            });
                        }
                    }
                }
            }
        }
        Ok(events)
    }

    fn finish(&mut self) -> Vec<StreamEvent> {
        let mut events = Vec::new();
        let had_tools = !self.tool_order.is_empty();
        self.close_content_blocks(&mut events);
        self.close_tool_blocks(&mut events);
        if self.finish_reason.is_none() && had_tools {
            self.stop = StopReason::ToolUse;
        }
        events.push(StreamEvent::Usage(self.usage));
        events.push(StreamEvent::Stop(self.stop));
        events
    }
}

fn chat_stream_stop(reason: &str, has_tool: bool) -> StopReason {
    match reason {
        "length" => StopReason::MaxTokens,
        "tool_calls" | "function_call" => StopReason::ToolUse,
        "content_filter" => StopReason::Other,
        _ if has_tool => StopReason::ToolUse,
        _ => StopReason::EndTurn,
    }
}

#[cfg(test)]
pub(crate) fn parse_upstream_stream(
    protocol: Protocol,
    bytes: &[u8],
) -> Result<GatewayResponse, String> {
    let text =
        std::str::from_utf8(bytes).map_err(|_| "upstream stream is not UTF-8".to_string())?;
    let trimmed = text.trim_start();
    if trimmed.starts_with('{')
        && let Ok(value) = serde_json::from_str::<Value>(trimmed)
    {
        return parse_upstream_response(protocol, &value);
    }
    let hint = if trimmed.starts_with('{') || trimmed.starts_with('[') {
        "application/x-ndjson"
    } else {
        "text/event-stream"
    };
    let mut splitter = super::frame::FrameSplitter::new(Some(hint));
    let mut decoder = StreamDecoder::new(protocol);
    let mut events = Vec::new();
    let mut frames = splitter.push(bytes)?;
    frames.extend(splitter.finish()?);
    for frame in frames {
        events.extend(decoder.push_frame(frame)?);
    }
    events.extend(decoder.finish()?);
    Ok(aggregate_events(events))
}
