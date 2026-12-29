//! Small helpers for WS JSON frames.

use std::time::Duration;

use axum::extract::ws::{Message, WebSocketUpgrade};
use futures_util::{Sink, SinkExt};
use serde_json::{Value, json};

use berry_protocol::{RpcError, RpcNotification, RpcResponse, methods};

use tokio::sync::mpsc;

/// Explicit maximum size of one WebSocket frame accepted by the hub (1 MiB).
/// Overrides tungstenite's 16 MiB default (M-12).
pub const WS_MAX_FRAME_BYTES: usize = 1_048_576;
/// Explicit maximum size of one (possibly fragmented) WebSocket message
/// accepted by the hub (8 MiB). Overrides tungstenite's 64 MiB default.
pub const WS_MAX_MESSAGE_BYTES: usize = 8_388_608;

/// Apply the hub's fixed WebSocket frame/message limits to an upgrade.
pub fn with_ws_limits(ws: WebSocketUpgrade) -> WebSocketUpgrade {
    ws.max_frame_size(WS_MAX_FRAME_BYTES)
        .max_message_size(WS_MAX_MESSAGE_BYTES)
}

/// Runner connections are the hub's authenticated peers and carry inline
/// tool-result images (base64, up to a few MiB); give them larger frames.
pub const WS_RUNNER_MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;
pub const WS_RUNNER_MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;

pub fn with_runner_ws_limits(ws: WebSocketUpgrade) -> WebSocketUpgrade {
    ws.max_frame_size(WS_RUNNER_MAX_FRAME_BYTES)
        .max_message_size(WS_RUNNER_MAX_MESSAGE_BYTES)
}

/// Build a `{method, params}` notification value.
pub fn notification(method: &str, params: Value) -> Value {
    let frame = RpcNotification {
        method: method.to_string(),
        params: Some(params.clone()),
    };
    serde_json::to_value(frame).unwrap_or_else(|_| json!({"method": method, "params": params}))
}

/// Build a `{id, result}` response value.
pub fn rpc_result(id: &str, result: Value) -> Value {
    let frame = RpcResponse {
        id: id.to_string(),
        result: Some(result.clone()),
        error: None,
    };
    serde_json::to_value(frame).unwrap_or_else(|_| json!({"id": id, "result": result}))
}

/// Build a `{id, error}` response value.
pub fn rpc_error(id: &str, code: &str, message: &str) -> Value {
    let frame = RpcResponse {
        id: id.to_string(),
        result: None,
        error: Some(RpcError::new(code, message)),
    };
    serde_json::to_value(frame)
        .unwrap_or_else(|_| json!({"id": id, "error": {"code": code, "message": message}}))
}

/// Put one frame on a connection's socket, or say why not: the socket
/// failed, or the peer took no frame off it for `wait`.
pub(crate) async fn send_on_socket<S>(
    sink: &mut S,
    message: Message,
    wait: Duration,
) -> Result<(), String>
where
    S: Sink<Message> + Unpin,
    S::Error: std::fmt::Display,
{
    match tokio::time::timeout(wait, sink.send(message)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => Err(format!("the socket failed: {e}")),
        Err(_) => Err(format!(
            "the peer took no frame off the socket for {} ms",
            wait.as_millis()
        )),
    }
}

/// Close a connection's socket once its writer has left its loop: on the
/// hub's stop signal with a Close frame on the wire (the peer then sees a
/// clean close, not a dropped connection); otherwise with a close, which
/// is not waited for — the peer may be exactly what is gone.
pub(crate) async fn finish_socket<S>(sink: &mut S, stopping: bool)
where
    S: Sink<Message> + Unpin,
    S::Error: std::fmt::Display,
{
    if stopping {
        let _ =
            tokio::time::timeout(Duration::from_millis(300), sink.send(Message::Close(None))).await;
    }
    let _ = tokio::time::timeout(Duration::from_secs(1), sink.close()).await;
}

/// Serialize and enqueue one frame on a connection's outgoing channel.
/// Returns `false` when the connection writer is gone (caller should stop).
pub async fn send_value(tx: &mpsc::Sender<String>, value: &Value) -> bool {
    match serde_json::to_string(value) {
        Ok(text) => tx.send(text).await.is_ok(),
        Err(err) => {
            tracing::warn!(error = %err, "failed to serialize WS frame");
            true
        }
    }
}

/// Position `(epoch, seq)` of the event a serialized `hub.event` frame
/// carries; `None` for any other frame. Used to drop duplicates a subscriber
/// queued before its replay catch-up reached them.
pub fn hub_event_position(text: &str) -> Option<(i64, i64)> {
    let frame: Value = serde_json::from_str(text).ok()?;
    if frame.get("method")?.as_str()? != methods::HUB_EVENT {
        return None;
    }
    let event = frame.get("params")?.get("event")?;
    Some((event.get("epoch")?.as_i64()?, event.get("seq")?.as_i64()?))
}

#[cfg(test)]
mod socket_tests {
    use super::*;
    use std::pin::Pin;
    use std::task::{Context, Poll};

    /// The peer's end of a socket nobody reads from: never ready, never failing.
    struct NobodyReading;

    impl Sink<Message> for NobodyReading {
        type Error = std::convert::Infallible;

        fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            Poll::Pending
        }

        fn start_send(self: Pin<&mut Self>, _: Message) -> Result<(), Self::Error> {
            Ok(())
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            Poll::Pending
        }

        fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            Poll::Pending
        }
    }

    #[tokio::test]
    async fn a_frame_the_peer_does_not_take_ends_the_write_after_the_wait() {
        let wait = Duration::from_millis(60);
        let err = send_on_socket(&mut NobodyReading, Message::Text("a frame".into()), wait)
            .await
            .expect_err("a frame that cannot go out");
        assert_eq!(err, "the peer took no frame off the socket for 60 ms");
    }
}
