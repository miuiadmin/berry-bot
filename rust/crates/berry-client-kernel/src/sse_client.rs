//! Network SSE client for the protocol v1 fallback channel (`GET
//! /api/v1/sessions/:id/events/stream?after=epoch:seq`, see
//! `docs/protocol-v1.md` §5.3). Native targets only.
//!
//! [`SseClient::connect`] opens the HTTP `text/event-stream` response and
//! returns an [`SseStream`] that implements [`futures_util::Stream`] (and
//! offers the convenience [`SseStream::next_frame`]). Frames are parsed with
//! the pure [`crate::sse::SseDecoder`] and mapped to [`SseFrame`]:
//!
//! - `event: berry-event` + `data: <BerryEvent JSON>` → [`SseFrame::Event`]
//! - `event: snapshot-required` + `data: {"sessionId","reason"}` →
//!   [`SseFrame::SnapshotRequired`] (the hub ends the stream after this).
//!
//! When `after` is supplied it is sent both as the `after=` query parameter
//! and as the `Last-Event-ID` request header, so servers that only honour one
//! of the two still resume from the right cursor. Authentication uses
//! `Authorization: Bearer <token>`.

#![cfg(not(target_arch = "wasm32"))]

use std::collections::VecDeque;
use std::pin::Pin;
use std::task::{Context, Poll};

use berry_protocol::{BerryEvent, EventCursor, HubSnapshotRequired};
use futures_util::stream::BoxStream;
use futures_util::{Stream, StreamExt};
use reqwest::{Method, RequestBuilder};
use serde::Deserialize;

use crate::error::ClientError;
use crate::frame::encode_component;
use crate::rest::parse_http_error;
use crate::sse::{SseDecoder, SseEvent};

/// One decoded SSE stream frame.
#[derive(Debug, Clone)]
pub enum SseFrame {
    /// `event: berry-event` carrying one [`BerryEvent`].
    Event(Box<BerryEvent>),
    /// `event: snapshot-required` — the client should pull
    /// `GET /api/v1/sessions/:id/snapshot` and resume from the new cursor.
    SnapshotRequired { session_id: String, reason: String },
}

/// SSE client for the per-session event stream endpoint.
#[derive(Debug, Clone)]
pub struct SseClient {
    http: reqwest::Client,
    base_url: String,
    token: Option<String>,
}

impl SseClient {
    /// Create a client bound to `http_base_url` (e.g. `https://berry.ucyy.cn`)
    /// and a client bearer token.
    pub fn new(http_base_url: impl Into<String>, token: Option<String>) -> Self {
        Self::with_http_client(reqwest::Client::new(), http_base_url, token)
    }

    /// Use a preconfigured `reqwest::Client` (timeouts, proxies, TLS roots).
    pub fn with_http_client(
        http: reqwest::Client,
        http_base_url: impl Into<String>,
        token: Option<String>,
    ) -> Self {
        Self {
            http,
            base_url: http_base_url.into().trim_end_matches('/').to_string(),
            token,
        }
    }

    /// Open the SSE stream for `session_id`, resuming after `after` when
    /// given. Resolves once the HTTP response headers have arrived and the
    /// status is 2xx; non-2xx responses are mapped like REST errors (409
    /// `runner_unavailable` → [`ClientError::RunnerUnavailable`]).
    pub async fn connect(
        http_base_url: &str,
        token: Option<&str>,
        session_id: &str,
        after: Option<EventCursor>,
    ) -> Result<SseStream, ClientError> {
        let client = Self::new(http_base_url, token.map(str::to_string));
        client.open(session_id, after).await
    }

    /// Instance variant of [`SseClient::connect`] (reuses the configured
    /// `reqwest::Client`).
    pub async fn open(
        &self,
        session_id: &str,
        after: Option<EventCursor>,
    ) -> Result<SseStream, ClientError> {
        let mut url = format!(
            "{}/api/v1/sessions/{}/events/stream",
            self.base_url,
            encode_component(session_id)
        );
        if let Some(cursor) = after {
            url.push_str("?after=");
            url.push_str(&encode_component(&cursor.to_wire()));
        }
        let mut builder: RequestBuilder = self
            .http
            .request(Method::GET, &url)
            .header(reqwest::header::ACCEPT, "text/event-stream");
        if let Some(token) = &self.token {
            builder = builder.bearer_auth(token);
        }
        if let Some(cursor) = after {
            builder = builder.header("Last-Event-ID", cursor.to_wire());
        }
        let resp = builder
            .send()
            .await
            .map_err(|err| ClientError::Transport(err.to_string()))?;
        let status = resp.status().as_u16();
        if !(200..300).contains(&status) {
            let bytes = resp
                .bytes()
                .await
                .map_err(|err| ClientError::Transport(err.to_string()))?;
            let body = String::from_utf8_lossy(&bytes);
            return Err(parse_http_error(status, &body));
        }
        let stream = resp
            .bytes_stream()
            .map(|chunk| chunk.map(|bytes| bytes.to_vec()).map_err(|e| e.to_string()))
            .boxed();
        Ok(SseStream {
            stream,
            decoder: SseDecoder::new(),
            pending_bytes: Vec::new(),
            frames: VecDeque::new(),
            ended: false,
            session_id: session_id.to_string(),
        })
    }
}

/// Live SSE event stream returned by [`SseClient::connect`].
///
/// Implements [`futures_util::Stream<Item = SseFrame>`]; also usable
/// directly via [`SseStream::next_frame`]. Malformed `berry-event` payloads
/// are logged and skipped (the stream continues); EOF ends the stream.
pub struct SseStream {
    stream: BoxStream<'static, Result<Vec<u8>, String>>,
    decoder: SseDecoder,
    /// Trailing bytes of an incomplete UTF-8 sequence carried across chunks.
    pending_bytes: Vec<u8>,
    frames: VecDeque<SseFrame>,
    ended: bool,
    session_id: String,
}

impl SseStream {
    /// Session this stream belongs to (used as a fallback `sessionId` when a
    /// `snapshot-required` payload is malformed).
    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    /// Await the next frame; `None` when the stream ends (EOF or read error).
    pub async fn next_frame(&mut self) -> Option<SseFrame> {
        self.next().await
    }

    fn feed_text(&mut self, text: &str) {
        let events = self.decoder.feed(text);
        for event in events {
            self.push_sse(event);
        }
    }

    fn push_sse(&mut self, event: SseEvent) {
        match event.event.as_deref() {
            Some("berry-event") => match serde_json::from_str::<BerryEvent>(&event.data) {
                Ok(parsed) => self.frames.push_back(SseFrame::Event(Box::new(parsed))),
                Err(err) => {
                    tracing::warn!(
                        session_id = %self.session_id,
                        error = %err,
                        "skipping malformed berry-event SSE payload"
                    );
                }
            },
            Some("snapshot-required") => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct SnapshotRequiredPayload {
                    #[serde(default)]
                    session_id: Option<String>,
                    #[serde(default)]
                    reason: Option<String>,
                }
                let (session_id, reason) =
                    match serde_json::from_str::<SnapshotRequiredPayload>(&event.data) {
                        Ok(payload) => (
                            payload
                                .session_id
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| self.session_id.clone()),
                            payload
                                .reason
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| "snapshot_required".to_string()),
                        ),
                        Err(_) => (self.session_id.clone(), "snapshot_required".to_string()),
                    };
                self.frames
                    .push_back(SseFrame::SnapshotRequired { session_id, reason });
            }
            _ => {}
        }
    }

    fn decode_bytes(&mut self, bytes: &[u8]) {
        for event in feed_utf8_chunk(&mut self.pending_bytes, bytes, &mut self.decoder) {
            self.push_sse(event);
        }
    }

    fn flush_eof(&mut self) {
        if !self.pending_bytes.is_empty() {
            let tail = std::mem::take(&mut self.pending_bytes);
            let text = String::from_utf8_lossy(&tail).into_owned();
            self.feed_text(&text);
        }
        for event in self.decoder.finish() {
            self.push_sse(event);
        }
    }
}

impl Stream for SseStream {
    type Item = SseFrame;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<SseFrame>> {
        loop {
            if let Some(frame) = self.frames.pop_front() {
                return Poll::Ready(Some(frame));
            }
            if self.ended {
                return Poll::Ready(None);
            }
            match self.stream.as_mut().poll_next(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Some(Ok(bytes))) => {
                    self.decode_bytes(&bytes);
                }
                Poll::Ready(Some(Err(err))) => {
                    tracing::warn!(
                        session_id = %self.session_id,
                        error = %err,
                        "SSE stream read error"
                    );
                    self.ended = true;
                    self.flush_eof();
                }
                Poll::Ready(None) => {
                    self.ended = true;
                    self.flush_eof();
                }
            }
        }
    }
}

/// Feed raw bytes into `decoder` through an incremental UTF-8 decoder.
/// Incomplete multi-byte sequences at the end of `bytes` are retained in
/// `pending` until the next chunk; invalid sequences become U+FFFD.
pub fn feed_utf8_chunk(
    pending: &mut Vec<u8>,
    bytes: &[u8],
    decoder: &mut SseDecoder,
) -> Vec<SseEvent> {
    let mut events = Vec::new();
    pending.extend_from_slice(bytes);
    loop {
        match std::str::from_utf8(pending) {
            Ok(text) => {
                let owned = text.to_string();
                pending.clear();
                events.extend(decoder.feed(&owned));
                break;
            }
            Err(err) => {
                let valid = err.valid_up_to();
                if valid > 0 {
                    let owned = match std::str::from_utf8(&pending[..valid]) {
                        Ok(text) => text.to_string(),
                        Err(_) => String::new(),
                    };
                    pending.drain(..valid);
                    events.extend(decoder.feed(&owned));
                }
                match err.error_len() {
                    Some(invalid) => {
                        // Invalid sequence: substitute U+FFFD and continue.
                        events.extend(decoder.feed("\u{FFFD}"));
                        pending.drain(..invalid);
                    }
                    // Incomplete trailing sequence: wait for more bytes.
                    None => break,
                }
            }
        }
    }
    events
}

/// True when `payload` is shaped like a valid `snapshot-required` SSE data
/// object (`{"sessionId","reason"}`); exposed for tests/diagnostics.
pub fn is_snapshot_required_payload(payload: &str) -> bool {
    serde_json::from_str::<HubSnapshotRequired>(payload).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_bytes_split_across_chunks_are_reassembled() {
        let mut decoder = SseDecoder::new();
        let mut pending = Vec::new();
        let text = "event: berry-event\ndata: {\"x\":\"你好\"}\n\n";
        let bytes = text.as_bytes();
        // Split inside the 3-byte UTF-8 sequence of the first `你`.
        let split = text.find('你').unwrap() + 1;
        let mut events = feed_utf8_chunk(&mut pending, &bytes[..split], &mut decoder);
        assert!(events.is_empty());
        assert!(!pending.is_empty(), "partial codepoint must be retained");
        events.extend(feed_utf8_chunk(&mut pending, &bytes[split..], &mut decoder));
        assert!(pending.is_empty());
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data, "{\"x\":\"你好\"}");
    }

    #[test]
    fn snapshot_required_payload_shape() {
        assert!(is_snapshot_required_payload(
            r#"{"sessionId":"s1","reason":"epoch_changed"}"#
        ));
        assert!(!is_snapshot_required_payload(r#"{"reason":"x"}"#));
    }
}
