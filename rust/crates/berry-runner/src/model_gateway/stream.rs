//! True incremental streaming for the embedded model gateway.
//!
//! Upstream bytes are consumed as they arrive (`response.bytes_stream()`),
//! split into SSE / NDJSON frames, decoded into protocol-neutral streaming
//! events and re-encoded into the caller's protocol SSE one event at a time.
//! Nothing waits for the whole upstream body, and dropping the returned
//! stream drops the upstream response so a cancelled caller cancels upstream.

mod decode;
mod encode;
mod frame;

#[cfg(test)]
mod tests;

use std::collections::VecDeque;
use std::convert::Infallible;
use std::pin::Pin;
use std::time::Duration;

use bytes::Bytes;
use futures_util::{Stream, StreamExt};

#[cfg(test)]
pub(crate) use self::decode::parse_upstream_stream;
use self::decode::{StreamDecoder, StreamEvent};
use self::encode::DownstreamEncoder;
use self::frame::{FrameSplitter, StreamFrame};
use super::ir::Protocol;
use super::responses::{keepalive_event, stream_keepalive};

/// Period of SSE keepalive pings while the upstream is silent.
pub(super) const DEFAULT_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(10);

type UpstreamBytes = Pin<Box<dyn Stream<Item = Result<Bytes, reqwest::Error>> + Send>>;

struct GatewayStreamState {
    inner: Option<UpstreamBytes>,
    splitter: FrameSplitter,
    decoder: StreamDecoder,
    encoder: DownstreamEncoder,
    queue: VecDeque<Bytes>,
    initial_keepalive: Vec<Bytes>,
    encoder_started: bool,
    started: bool,
    ended: bool,
    inbound: Protocol,
    keepalive_interval: Duration,
}

impl GatewayStreamState {
    fn push_events(&mut self, events: Vec<StreamEvent>) {
        for event in events {
            let needs_initial = !self.encoder_started
                && matches!(
                    event,
                    StreamEvent::BlockStart { .. }
                        | StreamEvent::BlockDelta { .. }
                        | StreamEvent::BlockStop { .. }
                );
            if needs_initial {
                let initial = self.encoder.initial_events();
                self.queue.extend(initial);
                self.encoder_started = true;
            }
            let bytes = self.encoder.push(event);
            self.queue.extend(bytes);
        }
    }

    fn handle_frames(&mut self, frames: Vec<StreamFrame>) -> Result<(), String> {
        for frame in frames {
            let events = self.decoder.push_frame(frame)?;
            self.push_events(events);
        }
        Ok(())
    }

    fn feed_chunk(&mut self, chunk: &[u8]) -> Result<(), String> {
        let frames = self.splitter.push(chunk)?;
        self.handle_frames(frames)
    }

    fn finish(&mut self) {
        let result = (|| -> Result<(), String> {
            let frames = self.splitter.finish()?;
            self.handle_frames(frames)?;
            let events: Vec<StreamEvent> = self.decoder.finish()?;
            self.push_events(events);
            if !self.encoder_started {
                let initial = self.encoder.initial_events();
                self.queue.extend(initial);
                self.encoder_started = true;
            }
            let final_bytes = self.encoder.finish();
            self.queue.extend(final_bytes);
            Ok(())
        })();
        if let Err(message) = result {
            let bytes = self.encoder.error(&message);
            self.queue.extend(bytes);
        }
        self.inner = None;
        self.ended = true;
    }

    fn fail(&mut self, message: &str) {
        let bytes = self.encoder.error(message);
        self.queue.extend(bytes);
        self.inner = None;
        self.ended = true;
    }
}

pub(super) fn gateway_stream(
    response: reqwest::Response,
    upstream: Protocol,
    inbound: Protocol,
    model: String,
    keepalive_interval: Duration,
) -> impl Stream<Item = Result<Bytes, Infallible>> + Send {
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let state = GatewayStreamState {
        inner: Some(Box::pin(response.bytes_stream())),
        splitter: FrameSplitter::new(content_type.as_deref()),
        decoder: StreamDecoder::new(upstream),
        encoder: DownstreamEncoder::new(inbound, &model),
        queue: VecDeque::new(),
        initial_keepalive: keepalive_event(inbound),
        encoder_started: false,
        started: false,
        ended: false,
        inbound,
        keepalive_interval,
    };
    futures_util::stream::unfold(Some(state), |state| async move {
        let mut state = state?;
        loop {
            if let Some(bytes) = state.queue.pop_front() {
                return Some((Ok(bytes), Some(state)));
            }
            if state.ended {
                return None;
            }
            if !state.started {
                state.started = true;
                for ping in state.initial_keepalive.drain(..) {
                    state.queue.push_back(ping);
                }
                continue;
            }
            let next = {
                let inner = state.inner.as_mut().expect("upstream stream is open");
                let timer = tokio::time::sleep(state.keepalive_interval);
                tokio::pin!(timer);
                tokio::select! {
                    biased;
                    item = inner.next() => Some(item),
                    () = &mut timer => None,
                }
            };
            match next {
                None => {
                    let keepalive = stream_keepalive(state.inbound);
                    state.queue.push_back(keepalive);
                }
                Some(Some(Ok(chunk))) => {
                    if let Err(message) = state.feed_chunk(&chunk) {
                        state.fail(&message);
                    }
                }
                Some(Some(Err(err))) => {
                    let message = format!("the upstream stream broke: {err}");
                    state.fail(&message);
                }
                Some(None) => state.finish(),
            }
        }
    })
}
