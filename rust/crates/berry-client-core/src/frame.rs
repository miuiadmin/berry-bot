//! Transport-free wire-frame helpers shared by native and `wasm32` builds.
//!
//! Everything here is pure (`serde_json` + `berry_protocol` types only): the
//! incoming hub frame classifier [`HubFrame`] / [`parse_hub_frame`], the
//! reconnect backoff policy and the URL helpers. The network machinery lives
//! in [`crate::ws`] / [`crate::rest`] and is compiled on native targets only;
//! the `wasm32` bindings (`berry-client-wasm`) feed raw frame JSON from the
//! browser WebSocket into [`parse_hub_frame`] and apply it to the pure state
//! machine.

use std::time::Duration;

use berry_protocol::{
    EventCursor, HubBotsChanged, HubEventNotification, HubSessionsChanged, HubSnapshotRequired,
    HubWelcome, RpcError, methods,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

// ---------------------------------------------------------------------------
// Incoming frame classification
// ---------------------------------------------------------------------------

/// A parsed incoming hub frame (one JSON text frame).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum HubFrame {
    /// `hub.welcome` notification or the `client.hello` RPC result.
    Welcome(HubWelcome),
    /// `hub.subscribed` notification or the `client.subscribe` RPC result.
    Subscribed {
        session_id: String,
        cursor: Option<EventCursor>,
    },
    /// `hub.event` notification carrying one `BerryEvent`.
    Event(Box<HubEventNotification>),
    /// `hub.subscribed` acknowledgement of a `scope: "namespace"` subscription.
    ScopeSubscribed { namespace: Option<String> },
    /// `hub.sessions.changed` notice: rows of the subscribed list scope moved.
    SessionsChanged(HubSessionsChanged),
    /// `hub.bots.changed` notice: bots of the subscribed list scope moved.
    BotsChanged(HubBotsChanged),
    /// `hub.machines.changed` notice (`WB-P10`): runner online/offline/upgrade moved.
    MachinesChanged(Vec<Value>),
    /// `hub.snapshot-required` notification.
    SnapshotRequired(HubSnapshotRequired),
    /// `hub.event-gap` notification (raw payload preserved).
    EventGap {
        session_id: Option<String>,
        payload: Value,
    },
    /// `hub.pong` notification.
    Pong,
    /// `hub.error` notification or an RPC error response.
    Error(RpcError),
    /// A generic id-correlated RPC success response.
    Response { id: String, result: Value },
    /// Anything else (unknown method, non-RPC JSON, ...).
    Other(Value),
}

/// Deserialize `T` from a [`serde_json::Value`] through `serde_json::from_str`
/// instead of `serde_json::from_value` so `wasm32` only monomorphizes ONE
/// `serde_json` deserializer (`StrRead`) instead of duplicating ~500 KB of
/// `serde_json::value::de` codegen for every protocol type (`2.1-W1-03`).
pub(crate) fn from_json_value<T: serde::de::DeserializeOwned>(
    value: &Value,
) -> Result<T, serde_json::Error> {
    let text = serde_json::to_string(value)?;
    serde_json::from_str(&text)
}

/// Serialize `T` into a [`serde_json::Value`] through `serde_json::to_string`
/// instead of `serde_json::to_value` so `wasm32` avoids instantiating a second
/// `serde_json::value::ser::Serializer` monomorphization (`2.1-W1-03`).
pub(crate) fn to_json_value<T: serde::Serialize>(value: &T) -> Result<Value, serde_json::Error> {
    let text = serde_json::to_string(value)?;
    serde_json::from_str(&text)
}

fn parse_rpc_error(value: &Value) -> RpcError {
    match from_json_value::<RpcError>(value) {
        Ok(err) => err,
        Err(_) => {
            let code = value
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or("unknown_error")
                .to_string();
            let message = value
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| value.to_string());
            RpcError::new(code, message)
        }
    }
}

fn parse_subscribed(params: &Value) -> Option<HubFrame> {
    let session_id = params.get("sessionId")?.as_str()?.to_string();
    let cursor = match params.get("cursor") {
        Some(Value::Null) | None => None,
        Some(value) => from_json_value::<EventCursor>(value).ok(),
    };
    Some(HubFrame::Subscribed { session_id, cursor })
}

/// Classify one decoded JSON WS frame. Pure and tolerant: frames that cannot
/// be interpreted as a known notification/response become
/// [`HubFrame::Other`].
pub fn parse_hub_frame(frame: &Value) -> HubFrame {
    // RPC response: carries an `id` (and `result` or `error`).
    if let Some(id) = frame.get("id").and_then(Value::as_str) {
        if let Some(err) = frame.get("error").filter(|v| !v.is_null()) {
            return HubFrame::Error(parse_rpc_error(err));
        }
        let result = frame.get("result").cloned().unwrap_or(Value::Null);
        if let Ok(welcome) = from_json_value::<HubWelcome>(&result) {
            return HubFrame::Welcome(welcome);
        }
        if result.get("sessionId").is_some()
            && result.get("event").is_none()
            && result.get("cursor").is_some()
            && let Some(subscribed) = parse_subscribed(&result)
        {
            return subscribed;
        }
        return HubFrame::Response {
            id: id.to_string(),
            result,
        };
    }

    let Some(method) = frame.get("method").and_then(Value::as_str) else {
        return HubFrame::Other(frame.clone());
    };
    let params = frame.get("params").cloned().unwrap_or(Value::Null);
    match method {
        methods::HUB_WELCOME => match from_json_value::<HubWelcome>(&params) {
            Ok(welcome) => HubFrame::Welcome(welcome),
            Err(_) => HubFrame::Other(frame.clone()),
        },
        methods::HUB_SUBSCRIBED => {
            if params.get("scope").and_then(Value::as_str) == Some("namespace") {
                HubFrame::ScopeSubscribed {
                    namespace: params
                        .get("namespace")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                }
            } else {
                parse_subscribed(&params).unwrap_or_else(|| HubFrame::Other(frame.clone()))
            }
        }
        methods::HUB_SESSIONS_CHANGED => match from_json_value::<HubSessionsChanged>(&params) {
            Ok(notice) => HubFrame::SessionsChanged(notice),
            Err(_) => HubFrame::Other(frame.clone()),
        },
        methods::HUB_BOTS_CHANGED => match from_json_value::<HubBotsChanged>(&params) {
            Ok(notice) => HubFrame::BotsChanged(notice),
            Err(_) => HubFrame::Other(frame.clone()),
        },
        "hub.machines.changed" => {
            let machines = params
                .get("machines")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            HubFrame::MachinesChanged(machines)
        }
        methods::HUB_EVENT => match from_json_value::<HubEventNotification>(&params) {
            Ok(notification) => HubFrame::Event(Box::new(notification)),
            Err(_) => HubFrame::Other(frame.clone()),
        },
        methods::HUB_SNAPSHOT_REQUIRED => match from_json_value::<HubSnapshotRequired>(&params) {
            Ok(required) => HubFrame::SnapshotRequired(required),
            Err(_) => HubFrame::Other(frame.clone()),
        },
        methods::HUB_EVENT_GAP => {
            let session_id = params
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::to_string);
            HubFrame::EventGap {
                session_id,
                payload: params,
            }
        }
        methods::HUB_PONG => HubFrame::Pong,
        methods::HUB_ERROR => {
            // `hub.error` notifications put `{code, message}` directly in
            // params; tolerate an optional nested `error` object as well.
            let err_value = params.get("error").unwrap_or(&params);
            HubFrame::Error(parse_rpc_error(err_value))
        }
        _ => HubFrame::Other(frame.clone()),
    }
}

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

/// Percent-encode a path segment or query value (RFC 3986 unreserved kept).
pub(crate) fn encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// Append `?token=` / `&token=` to a WS URL when a token is configured and
/// the URL does not already carry one.
pub fn ws_url_with_token(ws_url: &str, token: Option<&str>) -> String {
    let Some(token) = token.filter(|t| !t.is_empty()) else {
        return ws_url.to_string();
    };
    if ws_url.contains("token=") {
        return ws_url.to_string();
    }
    let separator = if ws_url.contains('?') { '&' } else { '?' };
    format!("{ws_url}{separator}token={}", encode_component(token))
}

/// Append `?ticket=` / `&ticket=` to a WS URL using a freshly minted 30s
/// single-use stream ticket (Berry 2.1 `2.1-W0-03`, avoiding long-lived
/// `?token=` in URLs and access logs).
pub fn ws_url_with_ticket(ws_url: &str, ticket: &str) -> String {
    if ticket.is_empty() || ws_url.contains("ticket=") {
        return ws_url.to_string();
    }
    let separator = if ws_url.contains('?') { '&' } else { '?' };
    format!("{ws_url}{separator}ticket={}", encode_component(ticket))
}

// ---------------------------------------------------------------------------
// Reconnect backoff policy (exposed as constants + pure function; no loop)
// ---------------------------------------------------------------------------

/// First reconnect delay (attempt 0): 500 ms.
pub const RECONNECT_BASE_DELAY_MS: u64 = 500;
/// Reconnect backoff multiplier.
pub const RECONNECT_BACKOFF_FACTOR: u32 = 2;
/// Reconnect delay ceiling: 30 s.
/// How long one WebSocket connect may take before it is abandoned.
pub const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a connected socket may stay silent before `hub.welcome` arrives.
pub const WS_WELCOME_TIMEOUT: Duration = Duration::from_secs(10);

pub const RECONNECT_MAX_DELAY_MS: u64 = 30_000;

/// Exponential backoff delay in milliseconds for reconnect attempt `attempt`
/// (0-based): 500, 1000, 2000, 4000, ... capped at 30 000.
pub fn reconnect_delay_ms(attempt: u32) -> u64 {
    let factor = RECONNECT_BACKOFF_FACTOR.saturating_pow(attempt.min(16)) as u64;
    RECONNECT_BASE_DELAY_MS
        .saturating_mul(factor)
        .min(RECONNECT_MAX_DELAY_MS)
}

/// [`reconnect_delay_ms`] as a `Duration`.
pub fn reconnect_delay(attempt: u32) -> Duration {
    Duration::from_millis(reconnect_delay_ms(attempt))
}
