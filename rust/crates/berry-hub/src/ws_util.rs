//! Small helpers for WS JSON frames.

use axum::extract::ws::WebSocketUpgrade;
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
