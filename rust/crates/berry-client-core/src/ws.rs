//! Thin WebSocket client over `tokio-tungstenite` for the protocol v1
//! `/ws/v1/client` endpoint (native targets only; the transport-free frame
//! classifier lives in [`crate::frame`] and is shared with `wasm32`).
//!
//! The socket is split into [`WsSender`] (outgoing requests / notifications)
//! and [`WsReceiver`] (incoming frames parsed into [`HubFrame`]) so a read
//! loop and command senders can run concurrently without sharing one lock.
//! [`WsClient`] is the convenience wrapper exposing both halves on one object.
//!
//! Reconnect policy is exposed as constants + [`reconnect_delay`]; the
//! library does **not** run a background reconnect loop itself (callers such
//! as `BerryClient` or the binding layer drive `connect` / backoff).

use std::time::Duration;

use berry_protocol::{
    ClientSubscribeParams, EventCursor, HubHello, RpcNotification, RpcRequest, methods,
};
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::net::TcpStream;
use tokio::time::timeout as tokio_timeout;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

use crate::error::ClientError;

pub use crate::frame::{
    HubFrame, RECONNECT_BACKOFF_FACTOR, RECONNECT_BASE_DELAY_MS, RECONNECT_MAX_DELAY_MS,
    parse_hub_frame, reconnect_delay, reconnect_delay_ms, ws_url_with_token,
};

/// Underlying WebSocket stream type (plain `ws://` or TLS `wss://`).
pub type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;
pub type WsSink = SplitSink<WsStream, Message>;
pub type WsSource = SplitStream<WsStream>;

// ---------------------------------------------------------------------------
// Sender / receiver halves
// ---------------------------------------------------------------------------

/// Outgoing half: serialises RPC requests / notifications and tracks request
/// ids (`c1`, `c2`, ...).
pub struct WsSender {
    sink: WsSink,
    next_id: u64,
}

impl WsSender {
    pub fn new(sink: WsSink) -> Self {
        Self { sink, next_id: 0 }
    }

    /// Allocate the next request id (`c1`, `c2`, ...).
    pub fn next_request_id(&mut self) -> String {
        self.next_id += 1;
        format!("c{}", self.next_id)
    }

    /// Send a pre-built JSON frame as a text message.
    pub async fn send_value(&mut self, value: &Value) -> Result<(), ClientError> {
        let text = serde_json::to_string(value)
            .map_err(|err| ClientError::Protocol(format!("failed to encode frame: {err}")))?;
        self.sink
            .send(Message::Text(text.into()))
            .await
            .map_err(|err| ClientError::Ws(err.to_string()))
    }

    /// Send a request frame `{"id": id, "method": method, "params": params}`.
    pub async fn send_request_with_id(
        &mut self,
        id: &str,
        method: &str,
        params: Value,
    ) -> Result<(), ClientError> {
        let request = RpcRequest {
            id: id.to_string(),
            method: method.to_string(),
            params: Some(params),
        };
        let value = serde_json::to_value(&request)
            .map_err(|err| ClientError::Protocol(format!("failed to encode request: {err}")))?;
        self.send_value(&value).await
    }

    /// Send a request frame with a freshly allocated id; returns that id.
    pub async fn send_request(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<String, ClientError> {
        let id = self.next_request_id();
        self.send_request_with_id(&id, method, params).await?;
        Ok(id)
    }

    /// Send a notification frame `{"method": method, "params": params}` (no id).
    pub async fn send_notification(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<(), ClientError> {
        let notification = RpcNotification {
            method: method.to_string(),
            params: Some(params),
        };
        let value = serde_json::to_value(&notification).map_err(|err| {
            ClientError::Protocol(format!("failed to encode notification: {err}"))
        })?;
        self.send_value(&value).await
    }

    /// Send a Close frame.
    pub async fn close(&mut self) -> Result<(), ClientError> {
        self.sink
            .close()
            .await
            .map_err(|err| ClientError::Ws(err.to_string()))
    }
}

/// Incoming half: reads WS messages and classifies text frames.
pub struct WsReceiver {
    stream: WsSource,
}

impl WsReceiver {
    pub fn new(stream: WsSource) -> Self {
        Self { stream }
    }

    /// Wait for the next hub frame. Skips binary/ping/pong frames. Returns
    /// `Ok(None)` when the connection is closed cleanly.
    pub async fn recv_frame(&mut self) -> Result<Option<HubFrame>, ClientError> {
        loop {
            match self.stream.next().await {
                None => return Ok(None),
                Some(Err(err)) => return Err(ClientError::Ws(err.to_string())),
                Some(Ok(message)) => match message {
                    Message::Text(text) => {
                        let value =
                            serde_json::from_str::<Value>(text.as_str()).map_err(|err| {
                                ClientError::Protocol(format!("invalid JSON frame: {err}"))
                            })?;
                        return Ok(Some(parse_hub_frame(&value)));
                    }
                    Message::Binary(_) | Message::Frame(_) => continue,
                    Message::Ping(_) | Message::Pong(_) => continue,
                    Message::Close(_) => return Ok(None),
                },
            }
        }
    }

    /// Like [`WsReceiver::recv_frame`] but bounded by `timeout`. Returns
    /// `Ok(None)` on timeout, and an error when the connection closed/errored.
    pub async fn next_frame(&mut self, timeout: Duration) -> Result<Option<HubFrame>, ClientError> {
        match tokio_timeout(timeout, self.recv_frame()).await {
            Err(_elapsed) => Ok(None),
            Ok(Ok(Some(frame))) => Ok(Some(frame)),
            Ok(Ok(None)) => Err(ClientError::Ws("websocket closed".to_string())),
            Ok(Err(err)) => Err(err),
        }
    }
}

/// Split an already-connected stream into sender/receiver halves.
pub fn split_stream(stream: WsStream) -> (WsSender, WsReceiver) {
    let (sink, source) = stream.split();
    (WsSender::new(sink), WsReceiver::new(source))
}

/// Connect to a `ws://` or `wss://` URL (token may be embedded in the query
/// string, e.g. `ws://host/ws/v1/client?token=...`) and split the socket into
/// a [`WsSender`] and a [`WsReceiver`].
pub async fn connect_split(url: &str) -> Result<(WsSender, WsReceiver), ClientError> {
    connect_split_with_token(url, None).await
}

/// Connect with the client token in `Authorization: Bearer` rather than the
/// URL query (`2.2-W0-02`). A ticket already present on the URL works too.
pub async fn connect_split_with_token(
    url: &str,
    token: Option<&str>,
) -> Result<(WsSender, WsReceiver), ClientError> {
    let mut request = url
        .into_client_request()
        .map_err(|err| ClientError::Ws(err.to_string()))?;
    if let Some(token) = token.filter(|token| !token.is_empty()) {
        let value =
            tokio_tungstenite::tungstenite::http::HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|err| ClientError::Ws(err.to_string()))?;
        request.headers_mut().insert(
            tokio_tungstenite::tungstenite::http::header::AUTHORIZATION,
            value,
        );
    }
    let (stream, _response) =
        crate::runtime::timeout(crate::frame::WS_CONNECT_TIMEOUT, connect_async(request))
            .await
            .map_err(|()| ClientError::Ws("websocket connect timed out".to_string()))?
            .map_err(|err| ClientError::Ws(err.to_string()))?;
    Ok(split_stream(stream))
}

// ---------------------------------------------------------------------------
// Unified client
// ---------------------------------------------------------------------------

/// Unified WebSocket client for `/ws/v1/client` (both halves on one struct).
///
/// Typical flow: [`WsClient::connect`] → [`WsClient::hello`] →
/// [`WsClient::subscribe`] → loop on [`WsClient::next_frame`] / handle
/// [`HubFrame`]. For a concurrent read loop use [`WsClient::split`].
pub struct WsClient {
    sender: WsSender,
    receiver: WsReceiver,
}

impl WsClient {
    /// Connect to `ws_url_with_token` (e.g. `wss://host/ws/v1/client?token=`).
    pub async fn connect(ws_url_with_token: &str) -> Result<Self, ClientError> {
        let (sender, receiver) = connect_split(ws_url_with_token).await?;
        Ok(Self { sender, receiver })
    }

    /// Connect to a base WS URL + separate token (appended as `?token=`).
    pub async fn connect_with_token(
        ws_url: &str,
        token: Option<&str>,
    ) -> Result<Self, ClientError> {
        let (sender, receiver) = connect_split_with_token(ws_url, token).await?;
        Ok(Self { sender, receiver })
    }

    /// Split into the sender and receiver halves.
    pub fn split(self) -> (WsSender, WsReceiver) {
        (self.sender, self.receiver)
    }

    pub fn sender_mut(&mut self) -> &mut WsSender {
        &mut self.sender
    }

    pub fn receiver_mut(&mut self) -> &mut WsReceiver {
        &mut self.receiver
    }

    pub fn next_request_id(&mut self) -> String {
        self.sender.next_request_id()
    }

    /// Send a raw JSON frame.
    pub async fn send_value(&mut self, value: &Value) -> Result<(), ClientError> {
        self.sender.send_value(value).await
    }

    /// Send a request frame with an explicit id.
    pub async fn send_request_with_id(
        &mut self,
        id: &str,
        method: &str,
        params: Value,
    ) -> Result<(), ClientError> {
        self.sender.send_request_with_id(id, method, params).await
    }

    /// Send a request frame with a freshly allocated id; returns the id.
    pub async fn send_request(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<String, ClientError> {
        self.sender.send_request(method, params).await
    }

    /// Send a notification frame (no id).
    pub async fn send_notification(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<(), ClientError> {
        self.sender.send_notification(method, params).await
    }

    /// Send `client.hello` as a request; returns the request id. The hub
    /// answers with `hub.welcome` (or an RPC result carrying `HubWelcome`),
    /// which [`parse_hub_frame`] surfaces as [`HubFrame::Welcome`].
    pub async fn hello(&mut self, hello: &HubHello) -> Result<String, ClientError> {
        let params = serde_json::to_value(hello)
            .map_err(|err| ClientError::Protocol(format!("failed to encode hello: {err}")))?;
        self.send_request(methods::CLIENT_HELLO, params).await
    }

    /// Send `client.subscribe` (`{sessionId, after?}`); returns the request id.
    pub async fn subscribe(
        &mut self,
        session_id: &str,
        after: Option<EventCursor>,
    ) -> Result<String, ClientError> {
        let params = serde_json::to_value(ClientSubscribeParams {
            session_id: session_id.to_string(),
            after,
        })
        .map_err(|err| ClientError::Protocol(format!("failed to encode subscribe: {err}")))?;
        self.send_request(methods::CLIENT_SUBSCRIBE, params).await
    }

    /// Send `client.unsubscribe` (`{sessionId}`); returns the request id.
    pub async fn unsubscribe(&mut self, session_id: &str) -> Result<String, ClientError> {
        self.send_request(
            methods::CLIENT_UNSUBSCRIBE,
            serde_json::json!({ "sessionId": session_id }),
        )
        .await
    }

    /// Send `client.ping`; returns the request id. The hub replies with
    /// `hub.pong` and an RPC result `{"ok": true}`.
    pub async fn ping(&mut self) -> Result<String, ClientError> {
        self.send_request(methods::CLIENT_PING, serde_json::json!({}))
            .await
    }

    /// Read the next frame, waiting at most `timeout`. `Ok(None)` means the
    /// timeout elapsed without a frame.
    pub async fn next_frame(&mut self, timeout: Duration) -> Result<Option<HubFrame>, ClientError> {
        self.receiver.next_frame(timeout).await
    }

    /// Read the next frame indefinitely (`Ok(None)` on clean close).
    pub async fn recv_frame(&mut self) -> Result<Option<HubFrame>, ClientError> {
        self.receiver.recv_frame().await
    }

    pub async fn close(&mut self) -> Result<(), ClientError> {
        self.sender.close().await
    }
}
