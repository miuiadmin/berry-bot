//! Server-Sent Events (SSE) text decoder.
//!
//! Pure parser for the planned SSE fallback channel (`GET
//! /api/v1/sessions/:id/events/stream`, see `docs/protocol-v1.md` §5.3): each
//! block is separated by a blank line and carries `event:` (`berry-event` /
//! `snapshot-required`), `data:` (JSON, one or more lines joined with `\n`),
//! optional `id:` and `retry:`. Comment lines (`:`) are ignored.
//!
//! This module is transport-free on purpose: there is **no SSE network
//! client yet** (the WS channel is the primary realtime transport). A future
//! HTTP chunked reader can feed UTF-8 chunks into [`SseDecoder::feed`] and
//! reuse [`decode_sse`] in tests, then parse `data` as `BerryEvent` or
//! `HubSnapshotRequired` according to `event`.

use serde::{Deserialize, Serialize};

/// One dispatched SSE event block.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SseEvent {
    /// `event:` field (None when absent; SSE's implicit default is `message`).
    #[serde(default)]
    pub event: Option<String>,
    /// `data:` lines joined with `\n`.
    #[serde(default)]
    pub data: String,
    /// `id:` field of this block, when present.
    #[serde(default)]
    pub id: Option<String>,
    /// `retry:` field parsed as milliseconds, when valid.
    #[serde(default)]
    pub retry: Option<u64>,
}

#[derive(Debug, Default)]
struct SseBlock {
    event: Option<String>,
    data: String,
    has_data: bool,
    id: Option<String>,
    retry: Option<u64>,
}

impl SseBlock {
    fn apply(&mut self, field: &str, value: String) {
        match field {
            "event" => {
                if value.is_empty() {
                    self.event = None;
                } else {
                    self.event = Some(value);
                }
            }
            "data" => {
                if self.has_data {
                    self.data.push('\n');
                }
                self.data.push_str(&value);
                self.has_data = true;
            }
            "id" => {
                if !value.contains('\0') {
                    self.id = Some(value);
                }
            }
            "retry" if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) => {
                self.retry = value.parse::<u64>().ok();
            }
            _ => {}
        }
    }

    fn take_event(&mut self) -> Option<SseEvent> {
        let event = self.event.take();
        let data = std::mem::take(&mut self.data);
        let has_data = std::mem::replace(&mut self.has_data, false);
        let id = self.id.take();
        let retry = self.retry.take();
        if !has_data {
            // Spec: dispatch with an empty data buffer aborts the event
            // (event type / id / retry are reset).
            return None;
        }
        Some(SseEvent {
            event,
            data,
            id,
            retry,
        })
    }
}

/// Incremental SSE decoder: feed UTF-8 text chunks in any boundary and get
/// dispatched events back. Handles `\n`, `\r\n` and `\r` line endings, even
/// when a `\r\n` pair straddles two chunks.
#[derive(Debug, Default)]
pub struct SseDecoder {
    buffer: String,
    block: SseBlock,
}

impl SseDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed one text chunk; returns all events completed by it.
    pub fn feed(&mut self, chunk: &str) -> Vec<SseEvent> {
        self.buffer.push_str(chunk);
        let mut events = Vec::new();
        while let Some(line) = self.next_line() {
            self.process_line(&line, &mut events);
        }
        events
    }

    /// Signal end-of-stream: resolves a trailing `\r` as a line terminator
    /// (there is no following `\n` to wait for), dispatches if it completed a
    /// block's blank line, and discards any remaining partial block.
    pub fn finish(&mut self) -> Vec<SseEvent> {
        let mut events = Vec::new();
        if self.buffer.ends_with('\r') {
            self.buffer.truncate(self.buffer.len() - 1);
            let line = std::mem::take(&mut self.buffer);
            self.process_line(&line, &mut events);
        }
        self.buffer.clear();
        // SSE spec: an event that was never terminated by a blank line is
        // discarded at EOF.
        self.block = SseBlock::default();
        events
    }

    fn process_line(&mut self, line: &str, events: &mut Vec<SseEvent>) {
        if line.is_empty() {
            if let Some(event) = self.block.take_event() {
                events.push(event);
            }
            return;
        }
        if line.starts_with(':') {
            // Comment / keepalive line.
            return;
        }
        let (field, value) = match line.find(':') {
            Some(idx) => {
                let raw = &line[idx + 1..];
                let value = raw.strip_prefix(' ').unwrap_or(raw);
                (&line[..idx], value)
            }
            None => (line, ""),
        };
        self.block.apply(field, value.to_string());
    }

    /// True when there is buffered text that has not yet formed a line.
    pub fn has_buffered_data(&self) -> bool {
        !self.buffer.is_empty()
    }

    fn next_line(&mut self) -> Option<String> {
        let bytes = self.buffer.as_bytes();
        for (i, byte) in bytes.iter().enumerate() {
            match byte {
                b'\n' => {
                    let line = self.buffer[..i].to_string();
                    self.buffer.drain(..=i);
                    return Some(line);
                }
                b'\r' => {
                    if i + 1 < bytes.len() {
                        let consumed = if bytes[i + 1] == b'\n' { i + 2 } else { i + 1 };
                        let line = self.buffer[..i].to_string();
                        self.buffer.drain(..consumed);
                        return Some(line);
                    }
                    // Trailing CR: wait for more data in case CRLF straddles
                    // chunks.
                    return None;
                }
                _ => {}
            }
        }
        None
    }
}

/// Stateless convenience: decode a complete SSE text (all events must be
/// terminated by a blank line). A trailing `\r` is treated as end-of-stream.
pub fn decode_sse(input: &str) -> Vec<SseEvent> {
    let mut decoder = SseDecoder::new();
    let mut events = decoder.feed(input);
    events.extend(decoder.finish());
    events
}
