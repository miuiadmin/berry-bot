//! Incremental downstream SSE encoding: canonical streaming events -> wire events.

use std::collections::{HashMap, HashSet};

use bytes::Bytes;
use serde_json::{Value, json};

use super::super::ir::{Protocol, StopReason, Usage};
use super::super::responses::{
    anthropic_stop, chat_finish, error_sse_events, gemini_finish, id_for, responses_status,
    sse_event,
};
use super::decode::{BlockKind, DeltaKind, StreamEvent};

pub(super) struct DownstreamEncoder {
    protocol: Protocol,
    model: String,
    usage: Usage,
    stop: StopReason,
    has_tool: bool,
    state: EncoderState,
}

enum EncoderState {
    Anthropic(AnthropicEncoder),
    Responses(ResponsesEncoder),
    Gemini(GeminiEncoder),
    Chat(ChatEncoder),
}

impl DownstreamEncoder {
    pub(super) fn new(protocol: Protocol, model: &str) -> Self {
        let state = match protocol {
            Protocol::Anthropic => EncoderState::Anthropic(AnthropicEncoder::new(model)),
            Protocol::Responses => EncoderState::Responses(ResponsesEncoder::new(model)),
            Protocol::Gemini => EncoderState::Gemini(GeminiEncoder::default()),
            Protocol::Chat => EncoderState::Chat(ChatEncoder::new(model)),
        };
        Self {
            protocol,
            model: model.to_string(),
            usage: Usage::default(),
            stop: StopReason::EndTurn,
            has_tool: false,
            state,
        }
    }

    pub(super) fn initial_events(&mut self) -> Vec<Bytes> {
        match &mut self.state {
            EncoderState::Anthropic(state) => state.initial(&self.model, &self.usage),
            EncoderState::Responses(state) => state.initial(&self.model),
            EncoderState::Gemini(_) | EncoderState::Chat(_) => Vec::new(),
        }
    }

    pub(super) fn push(&mut self, event: StreamEvent) -> Vec<Bytes> {
        match event {
            StreamEvent::Model(_) => Vec::new(),
            StreamEvent::Usage(usage) => {
                self.usage = usage;
                Vec::new()
            }
            StreamEvent::Stop(stop) => {
                self.stop = stop;
                Vec::new()
            }
            StreamEvent::BlockStart { slot, kind } => {
                if matches!(kind, BlockKind::Tool { .. }) {
                    self.has_tool = true;
                }
                match &mut self.state {
                    EncoderState::Anthropic(state) => state.start(slot, kind),
                    EncoderState::Responses(state) => state.start(&self.model, slot, kind),
                    EncoderState::Gemini(state) => state.start(slot, kind),
                    EncoderState::Chat(state) => state.start(&self.model, slot, kind),
                }
            }
            StreamEvent::BlockDelta { slot, delta } => match &mut self.state {
                EncoderState::Anthropic(state) => state.delta(slot, delta),
                EncoderState::Responses(state) => state.delta(slot, delta),
                EncoderState::Gemini(state) => state.delta(slot, delta, &self.model),
                EncoderState::Chat(state) => state.delta(&self.model, slot, delta),
            },
            StreamEvent::BlockStop { slot } => match &mut self.state {
                EncoderState::Anthropic(state) => state.stop(slot),
                EncoderState::Responses(state) => state.stop(slot),
                EncoderState::Gemini(state) => state.stop(slot, &self.model),
                EncoderState::Chat(_) => Vec::new(),
            },
        }
    }

    pub(super) fn finish(&mut self) -> Vec<Bytes> {
        let stop = if self.has_tool && self.stop == StopReason::EndTurn {
            StopReason::ToolUse
        } else {
            self.stop
        };
        match &mut self.state {
            EncoderState::Anthropic(state) => state.finish(stop, &self.usage),
            EncoderState::Responses(state) => state.finish(stop, &self.usage, &self.model),
            EncoderState::Gemini(state) => state.finish(stop, &self.usage, &self.model),
            EncoderState::Chat(state) => state.finish(stop, &self.usage, &self.model),
        }
    }

    pub(super) fn error(&self, message: &str) -> Vec<Bytes> {
        error_sse_events(self.protocol, message)
    }
}

struct AnthropicEncoder {
    msg_id: String,
    next_index: usize,
    slots: HashMap<usize, usize>,
    open: HashSet<usize>,
}

impl AnthropicEncoder {
    fn new(model: &str) -> Self {
        Self {
            msg_id: id_for("msg", model),
            next_index: 0,
            slots: HashMap::new(),
            open: HashSet::new(),
        }
    }

    fn initial(&mut self, model: &str, usage: &Usage) -> Vec<Bytes> {
        vec![sse_event(
            Some("message_start"),
            &json!({
                "type": "message_start",
                "message": {
                    "id": self.msg_id,
                    "type": "message",
                    "role": "assistant",
                    "model": model,
                    "content": [],
                    "stop_reason": null,
                    "stop_sequence": null,
                    "usage": {
                        "input_tokens": usage.input_tokens,
                        "output_tokens": 0,
                        "cache_read_input_tokens": usage.cache_read_tokens,
                        "cache_creation_input_tokens": usage.cache_write_tokens
                    }
                }
            }),
        )]
    }

    fn start(&mut self, slot: usize, kind: BlockKind) -> Vec<Bytes> {
        let index = self.next_index;
        self.next_index += 1;
        self.slots.insert(slot, index);
        self.open.insert(slot);
        let content_block = match kind {
            BlockKind::Text => json!({"type": "text", "text": ""}),
            BlockKind::Thinking => json!({"type": "thinking", "thinking": "", "signature": ""}),
            BlockKind::Tool { id, name } => {
                json!({"type": "tool_use", "id": id, "name": name, "input": {}})
            }
        };
        vec![sse_event(
            Some("content_block_start"),
            &json!({
                "type": "content_block_start",
                "index": index,
                "content_block": content_block
            }),
        )]
    }

    fn delta(&mut self, slot: usize, delta: DeltaKind) -> Vec<Bytes> {
        let Some(&index) = self.slots.get(&slot) else {
            return Vec::new();
        };
        let payload = match delta {
            DeltaKind::Text(text) => json!({"type": "text_delta", "text": text}),
            DeltaKind::Thinking(text) => json!({"type": "thinking_delta", "thinking": text}),
            DeltaKind::Arguments(partial) => {
                json!({"type": "input_json_delta", "partial_json": partial})
            }
        };
        vec![sse_event(
            Some("content_block_delta"),
            &json!({
                "type": "content_block_delta",
                "index": index,
                "delta": payload
            }),
        )]
    }

    fn stop(&mut self, slot: usize) -> Vec<Bytes> {
        if !self.open.remove(&slot) {
            return Vec::new();
        }
        let Some(&index) = self.slots.get(&slot) else {
            return Vec::new();
        };
        vec![sse_event(
            Some("content_block_stop"),
            &json!({"type": "content_block_stop", "index": index}),
        )]
    }

    fn finish(&mut self, stop: StopReason, usage: &Usage) -> Vec<Bytes> {
        let mut events = Vec::new();
        let mut open: Vec<(usize, usize)> = self
            .open
            .drain()
            .filter_map(|slot| self.slots.get(&slot).map(|&index| (index, slot)))
            .collect();
        open.sort_unstable();
        for (index, _) in open {
            events.push(sse_event(
                Some("content_block_stop"),
                &json!({"type": "content_block_stop", "index": index}),
            ));
        }
        events.push(sse_event(
            Some("message_delta"),
            &json!({
                "type": "message_delta",
                "delta": {"stop_reason": anthropic_stop(stop), "stop_sequence": null},
                "usage": {
                    "output_tokens": usage.output_tokens,
                    "input_tokens": usage.input_tokens,
                    "cache_read_input_tokens": usage.cache_read_tokens,
                    "cache_creation_input_tokens": usage.cache_write_tokens
                }
            }),
        ));
        events.push(sse_event(
            Some("message_stop"),
            &json!({"type": "message_stop"}),
        ));
        events
    }
}

struct ResponsesEncoder {
    resp_id: String,
    seq: u64,
    next_output_index: usize,
    slots: HashMap<usize, ResponsesEncoderSlot>,
    finals: Vec<(usize, ResponsesFinalItem)>,
}

struct ResponsesEncoderSlot {
    output_index: usize,
    kind: BlockKind,
    item_id: String,
    buffer: String,
}

enum ResponsesFinalItem {
    Message {
        id: String,
        text: String,
    },
    Reasoning {
        id: String,
        text: String,
    },
    FunctionCall {
        id: String,
        call_id: String,
        name: String,
        arguments: String,
    },
}

impl ResponsesEncoder {
    fn new(model: &str) -> Self {
        Self {
            resp_id: id_for("resp", model),
            seq: 0,
            next_output_index: 0,
            slots: HashMap::new(),
            finals: Vec::new(),
        }
    }

    fn next_seq(&mut self) -> u64 {
        let value = self.seq;
        self.seq += 1;
        value
    }

    fn initial(&mut self, model: &str) -> Vec<Bytes> {
        let mut events = Vec::new();
        events.push(sse_event(
            Some("response.created"),
            &json!({
                "type": "response.created",
                "sequence_number": self.next_seq(),
                "response": {
                    "id": self.resp_id, "object": "response", "status": "in_progress",
                    "model": model, "output": []
                }
            }),
        ));
        events.push(sse_event(
            Some("response.in_progress"),
            &json!({
                "type": "response.in_progress",
                "sequence_number": self.next_seq(),
                "response": {
                    "id": self.resp_id, "object": "response", "status": "in_progress",
                    "model": model, "output": []
                }
            }),
        ));
        events
    }

    fn start(&mut self, model: &str, slot: usize, kind: BlockKind) -> Vec<Bytes> {
        let output_index = self.next_output_index;
        self.next_output_index += 1;
        let item_id = match &kind {
            BlockKind::Text => id_for("msg", model),
            BlockKind::Thinking => id_for("rs", model),
            BlockKind::Tool { id, .. } => format!("fc_{id}"),
        };
        let item = match &kind {
            BlockKind::Text => json!({
                "id": item_id, "type": "message", "status": "in_progress",
                "role": "assistant", "content": []
            }),
            BlockKind::Thinking => json!({
                "id": item_id, "type": "reasoning", "summary": []
            }),
            BlockKind::Tool { id, name } => json!({
                "id": item_id, "type": "function_call", "call_id": id,
                "name": name, "arguments": "", "status": "in_progress"
            }),
        };
        let mut events = vec![sse_event(
            Some("response.output_item.added"),
            &json!({
                "type": "response.output_item.added",
                "sequence_number": self.next_seq(),
                "output_index": output_index,
                "item": item
            }),
        )];
        if matches!(kind, BlockKind::Text) {
            events.push(sse_event(
                Some("response.content_part.added"),
                &json!({
                    "type": "response.content_part.added",
                    "sequence_number": self.next_seq(),
                    "item_id": item_id,
                    "output_index": output_index,
                    "content_index": 0,
                    "part": {"type": "output_text", "text": "", "annotations": []}
                }),
            ));
        }
        self.slots.insert(
            slot,
            ResponsesEncoderSlot {
                output_index,
                kind,
                item_id,
                buffer: String::new(),
            },
        );
        events
    }

    fn delta(&mut self, slot: usize, delta: DeltaKind) -> Vec<Bytes> {
        let Some(state) = self.slots.get_mut(&slot) else {
            return Vec::new();
        };
        let output_index = state.output_index;
        let item_id = state.item_id.clone();
        let kind = state.kind.clone();
        let text = match delta {
            DeltaKind::Text(text) | DeltaKind::Thinking(text) | DeltaKind::Arguments(text) => text,
        };
        state.buffer.push_str(&text);
        let name = match &kind {
            BlockKind::Text => Some("response.output_text.delta"),
            BlockKind::Thinking => Some("response.reasoning_summary_text.delta"),
            BlockKind::Tool { .. } => Some("response.function_call_arguments.delta"),
        };
        let seq = self.next_seq();
        let event = match kind {
            BlockKind::Text => json!({
                "type": "response.output_text.delta",
                "sequence_number": seq,
                "item_id": item_id,
                "output_index": output_index,
                "content_index": 0,
                "delta": text
            }),
            BlockKind::Thinking => json!({
                "type": "response.reasoning_summary_text.delta",
                "sequence_number": seq,
                "item_id": item_id,
                "output_index": output_index,
                "summary_index": 0,
                "delta": text
            }),
            BlockKind::Tool { .. } => json!({
                "type": "response.function_call_arguments.delta",
                "sequence_number": seq,
                "item_id": item_id,
                "output_index": output_index,
                "delta": text
            }),
        };
        vec![sse_event(name, &event)]
    }

    fn stop(&mut self, slot: usize) -> Vec<Bytes> {
        let Some(state) = self.slots.remove(&slot) else {
            return Vec::new();
        };
        let output_index = state.output_index;
        let item_id = state.item_id.clone();
        let buffer = state.buffer.clone();
        let mut events = Vec::new();
        let final_item = match state.kind {
            BlockKind::Text => {
                let seq = self.next_seq();
                events.push(sse_event(
                    Some("response.output_text.done"),
                    &json!({
                        "type": "response.output_text.done",
                        "sequence_number": seq,
                        "item_id": item_id,
                        "output_index": output_index,
                        "content_index": 0,
                        "text": buffer
                    }),
                ));
                let seq = self.next_seq();
                events.push(sse_event(
                    Some("response.content_part.done"),
                    &json!({
                        "type": "response.content_part.done",
                        "sequence_number": seq,
                        "item_id": item_id,
                        "output_index": output_index,
                        "content_index": 0,
                        "part": {"type": "output_text", "text": buffer, "annotations": []}
                    }),
                ));
                let seq = self.next_seq();
                events.push(sse_event(
                    Some("response.output_item.done"),
                    &json!({
                        "type": "response.output_item.done",
                        "sequence_number": seq,
                        "output_index": output_index,
                        "item": {
                            "id": item_id, "type": "message", "status": "completed",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": buffer, "annotations": []}]
                        }
                    }),
                ));
                ResponsesFinalItem::Message {
                    id: item_id,
                    text: buffer,
                }
            }
            BlockKind::Thinking => {
                let seq = self.next_seq();
                events.push(sse_event(
                    Some("response.output_item.done"),
                    &json!({
                        "type": "response.output_item.done",
                        "sequence_number": seq,
                        "output_index": output_index,
                        "item": {
                            "id": item_id, "type": "reasoning",
                            "summary": [{"type": "summary_text", "text": buffer}]
                        }
                    }),
                ));
                ResponsesFinalItem::Reasoning {
                    id: item_id,
                    text: buffer,
                }
            }
            BlockKind::Tool { id, name } => {
                let seq = self.next_seq();
                events.push(sse_event(
                    Some("response.function_call_arguments.done"),
                    &json!({
                        "type": "response.function_call_arguments.done",
                        "sequence_number": seq,
                        "item_id": item_id,
                        "output_index": output_index,
                        "arguments": buffer
                    }),
                ));
                let seq = self.next_seq();
                events.push(sse_event(
                    Some("response.output_item.done"),
                    &json!({
                        "type": "response.output_item.done",
                        "sequence_number": seq,
                        "output_index": output_index,
                        "item": {
                            "id": item_id, "type": "function_call", "call_id": id,
                            "name": name, "arguments": buffer, "status": "completed"
                        }
                    }),
                ));
                ResponsesFinalItem::FunctionCall {
                    id: item_id,
                    call_id: id,
                    name,
                    arguments: buffer,
                }
            }
        };
        self.finals.push((output_index, final_item));
        events
    }

    fn finish(&mut self, stop: StopReason, usage: &Usage, model: &str) -> Vec<Bytes> {
        let mut events = Vec::new();
        let mut slot_ids: Vec<(usize, usize)> = self
            .slots
            .iter()
            .map(|(slot, state)| (state.output_index, *slot))
            .collect();
        slot_ids.sort_unstable();
        for (_, slot) in slot_ids {
            events.extend(self.stop(slot));
        }
        self.finals.sort_by_key(|(index, _)| *index);
        let mut output = Vec::new();
        for (_, item) in std::mem::take(&mut self.finals) {
            match item {
                ResponsesFinalItem::Message { id, text } => output.push(json!({
                    "id": id, "type": "message", "status": "completed",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": text, "annotations": []}]
                })),
                ResponsesFinalItem::Reasoning { id, text } => output.push(json!({
                    "id": id, "type": "reasoning",
                    "summary": [{"type": "summary_text", "text": text}]
                })),
                ResponsesFinalItem::FunctionCall {
                    id,
                    call_id,
                    name,
                    arguments,
                } => output.push(json!({
                    "id": id, "type": "function_call", "call_id": call_id,
                    "name": name, "arguments": arguments, "status": "completed"
                })),
            }
        }
        let (status, incomplete) = responses_status(stop);
        let mut body = json!({
            "id": self.resp_id,
            "object": "response",
            "created_at": 0,
            "status": status,
            "model": model,
            "output": output,
            "usage": {
                "input_tokens": usage.input_tokens + usage.cache_read_tokens,
                "output_tokens": usage.output_tokens,
                "total_tokens": usage.input_tokens + usage.cache_read_tokens + usage.output_tokens,
                "input_tokens_details": {"cached_tokens": usage.cache_read_tokens},
                "output_tokens_details": {"reasoning_tokens": usage.reasoning_tokens}
            }
        });
        if let Some(reason) = incomplete {
            body["incomplete_details"] = json!({"reason": reason});
        }
        let seq = self.next_seq();
        events.push(sse_event(
            Some("response.completed"),
            &json!({
                "type": "response.completed",
                "sequence_number": seq,
                "response": body
            }),
        ));
        events
    }
}

#[derive(Default)]
struct GeminiEncoder {
    tools: HashMap<usize, (String, String)>,
}

impl GeminiEncoder {
    fn start(&mut self, slot: usize, kind: BlockKind) -> Vec<Bytes> {
        if let BlockKind::Tool { name, .. } = kind {
            self.tools.insert(slot, (name, String::new()));
        }
        Vec::new()
    }

    fn delta(&mut self, slot: usize, delta: DeltaKind, model: &str) -> Vec<Bytes> {
        match delta {
            DeltaKind::Text(text) => vec![gemini_chunk(json!([{"text": text}]), model)],
            DeltaKind::Thinking(text) => {
                vec![gemini_chunk(
                    json!([{"text": text, "thought": true}]),
                    model,
                )]
            }
            DeltaKind::Arguments(text) => {
                if let Some((_, args)) = self.tools.get_mut(&slot) {
                    args.push_str(&text);
                }
                Vec::new()
            }
        }
    }

    fn stop(&mut self, slot: usize, model: &str) -> Vec<Bytes> {
        let Some((name, args)) = self.tools.remove(&slot) else {
            return Vec::new();
        };
        let parsed: Value = serde_json::from_str(&args).unwrap_or_else(|_| json!({}));
        vec![gemini_chunk(
            json!([{"functionCall": {"name": name, "args": parsed}}]),
            model,
        )]
    }

    fn finish(&mut self, stop: StopReason, usage: &Usage, model: &str) -> Vec<Bytes> {
        let mut frame = json!({
            "candidates": [{
                "content": {"role": "model", "parts": []},
                "finishReason": gemini_finish(stop),
                "index": 0
            }],
            "usageMetadata": {
                "promptTokenCount": usage.input_tokens + usage.cache_read_tokens,
                "candidatesTokenCount": (usage.output_tokens - usage.reasoning_tokens).max(0),
                "cachedContentTokenCount": usage.cache_read_tokens,
                "totalTokenCount": usage.input_tokens + usage.cache_read_tokens + usage.output_tokens
            },
            "modelVersion": model
        });
        if usage.reasoning_tokens > 0 {
            frame["usageMetadata"]["thoughtsTokenCount"] = json!(usage.reasoning_tokens);
        }
        vec![sse_event(None, &frame)]
    }
}

fn gemini_chunk(parts: Value, model: &str) -> Bytes {
    sse_event(
        None,
        &json!({
            "candidates": [{
                "content": {"role": "model", "parts": parts},
                "index": 0
            }],
            "modelVersion": model
        }),
    )
}

struct ChatEncoder {
    id: String,
    sent_role: bool,
    next_tool_index: usize,
    tool_indices: HashMap<usize, usize>,
}

impl ChatEncoder {
    fn new(model: &str) -> Self {
        Self {
            id: id_for("chatcmpl", model),
            sent_role: false,
            next_tool_index: 0,
            tool_indices: HashMap::new(),
        }
    }

    fn chunk(
        &mut self,
        model: &str,
        mut delta: Value,
        finish_reason: Option<&str>,
        usage: Option<Value>,
    ) -> Bytes {
        if !self.sent_role {
            delta["role"] = json!("assistant");
            self.sent_role = true;
        }
        let mut body = json!({
            "id": self.id,
            "object": "chat.completion.chunk",
            "created": 0,
            "model": model,
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}]
        });
        if let Some(usage) = usage {
            body["usage"] = usage;
        }
        sse_event(None, &body)
    }

    fn start(&mut self, model: &str, slot: usize, kind: BlockKind) -> Vec<Bytes> {
        if let BlockKind::Tool { id, name } = kind {
            let index = self.next_tool_index;
            self.next_tool_index += 1;
            self.tool_indices.insert(slot, index);
            let delta = json!({
                "tool_calls": [{
                    "index": index,
                    "id": id,
                    "type": "function",
                    "function": {"name": name, "arguments": ""}
                }]
            });
            return vec![self.chunk(model, delta, None, None)];
        }
        Vec::new()
    }

    fn delta(&mut self, model: &str, slot: usize, delta: DeltaKind) -> Vec<Bytes> {
        match delta {
            DeltaKind::Text(text) => {
                vec![self.chunk(model, json!({"content": text}), None, None)]
            }
            DeltaKind::Thinking(text) => {
                vec![self.chunk(model, json!({"reasoning_content": text}), None, None)]
            }
            DeltaKind::Arguments(text) => {
                let Some(&index) = self.tool_indices.get(&slot) else {
                    return Vec::new();
                };
                vec![self.chunk(
                    model,
                    json!({"tool_calls": [{"index": index, "function": {"arguments": text}}]}),
                    None,
                    None,
                )]
            }
        }
    }

    fn finish(&mut self, stop: StopReason, usage: &Usage, model: &str) -> Vec<Bytes> {
        let usage = json!({
            "prompt_tokens": usage.input_tokens + usage.cache_read_tokens,
            "completion_tokens": usage.output_tokens,
            "total_tokens": usage.input_tokens + usage.cache_read_tokens + usage.output_tokens
        });
        let final_chunk = self.chunk(model, json!({}), Some(chat_finish(stop)), Some(usage));
        vec![final_chunk, Bytes::from_static(b"data: [DONE]\n\n")]
    }
}
