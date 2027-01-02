//! WebSocket client for the browser (`wasm32`): the same halves and methods
//! as the native [`crate::ws`] module — [`WsSender`] / [`WsReceiver`] /
//! [`WsClient`] / [`connect_split`] — over the page's own `WebSocket`, so the
//! shared [`crate::client::BerryClient`] (reconnect, heartbeat, subscribe,
//! cursor) runs unchanged in the page.
//!
//! Callbacks are wasm-bindgen closures: the incoming frame stream is a tokio
//! mpsc channel fed by `onmessage` / `onclose` / `onerror`, and `connect_split`
//! waits for `onopen` (or the failure) before returning, like the native
//! handshake.

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

use berry_protocol::{
    ClientSubscribeParams, EventCursor, HubHello, RpcNotification, RpcRequest, methods,
};
use serde_json::Value;
use wasm_bindgen::closure::Closure;
use wasm_bindgen::{JsCast, JsValue};
use web_sys::{CloseEvent, Event, MessageEvent, WebSocket};

use crate::error::ClientError;

pub use crate::frame::{
    HubFrame, RECONNECT_BACKOFF_FACTOR, RECONNECT_BASE_DELAY_MS, RECONNECT_MAX_DELAY_MS,
    parse_hub_frame, reconnect_delay, reconnect_delay_ms,
};

enum Incoming {
    Text(String),
    Closed,
    Error(String),
}

/// Keeps the page callbacks alive while either half is; dropping all handles
/// detaches the socket's event handlers.
struct Callbacks {
    _onmessage: Closure<dyn FnMut(MessageEvent)>,
    _onerror: Closure<dyn FnMut(Event)>,
    _onclose: Closure<dyn FnMut(CloseEvent)>,
}

/// Outgoing half: serialises RPC requests / notifications and tracks request
/// ids (`c1`, `c2`, ...), like the native `WsSender`.
pub struct WsSender {
    ws: Rc<WebSocket>,
    next_id: u64,
    _callbacks: Rc<RefCell<Callbacks>>,
}

impl WsSender {
    fn send_text(&self, text: &str) -> Result<(), ClientError> {
        self.ws
            .send_with_str(text)
            .map_err(|err| ClientError::Ws(js_error_text(&err)))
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
        self.send_text(&text)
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
        let value = crate::frame::to_json_value(&request).map_err(|err| {
            ClientError::Protocol(format!("failed to encode request frame: {err}"))
        })?;
        self.send_value(&value).await
    }

    /// Send a request frame with a freshly allocated id; returns the id.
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
        let value = crate::frame::to_json_value(&notification).map_err(|err| {
            ClientError::Protocol(format!("failed to encode notification: {err}"))
        })?;
        self.send_value(&value).await
    }

    /// Close the socket.
    pub async fn close(&mut self) -> Result<(), ClientError> {
        self.ws
            .close()
            .map_err(|err| ClientError::Ws(js_error_text(&err)))
    }
}

/// Incoming half: reads WS messages and classifies text frames.
pub struct WsReceiver {
    rx: tokio::sync::mpsc::UnboundedReceiver<Incoming>,
    _callbacks: Rc<RefCell<Callbacks>>,
}

impl WsReceiver {
    /// Wait for the next hub frame. Skips non-text frames. Returns `Ok(None)`
    /// when the connection is closed cleanly.
    pub async fn recv_frame(&mut self) -> Result<Option<HubFrame>, ClientError> {
        loop {
            match self.rx.recv().await {
                None | Some(Incoming::Closed) => return Ok(None),
                Some(Incoming::Error(message)) => return Err(ClientError::Ws(message)),
                Some(Incoming::Text(text)) => {
                    let value = serde_json::from_str::<Value>(&text).map_err(|err| {
                        ClientError::Protocol(format!("invalid JSON frame: {err}"))
                    })?;
                    return Ok(Some(parse_hub_frame(&value)));
                }
            }
        }
    }

    /// Like [`WsReceiver::recv_frame`] but bounded by `timeout`. Returns
    /// `Ok(None)` on timeout, and an error when the connection closed/errored.
    pub async fn next_frame(&mut self, timeout: Duration) -> Result<Option<HubFrame>, ClientError> {
        match crate::runtime::timeout(timeout, self.recv_frame()).await {
            Err(()) => Ok(None),
            Ok(Ok(Some(frame))) => Ok(Some(frame)),
            Ok(Ok(None)) => Err(ClientError::Ws("websocket closed".to_string())),
            Ok(Err(err)) => Err(err),
        }
    }
}

/// Connect to a `ws://` or `wss://` URL (token may be embedded in the query
/// string) and split the socket into a [`WsSender`] and a [`WsReceiver`].
pub async fn connect_split(url: &str) -> Result<(WsSender, WsReceiver), ClientError> {
    connect_split_with_token(url, None).await
}

/// Browser sockets cannot set Authorization headers; callers mint a 30s
/// stream ticket into the URL (2.2-W0-02). The token argument is unused and
/// kept only for signature parity with the native client.
pub async fn connect_split_with_token(
    url: &str,
    _token: Option<&str>,
) -> Result<(WsSender, WsReceiver), ClientError> {
    let ws = WebSocket::new(url).map_err(|err| ClientError::Ws(js_error_text(&err)))?;
    ws.set_binary_type(web_sys::BinaryType::Arraybuffer);

    let (open_tx, open_rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let open_tx = Rc::new(RefCell::new(Some(open_tx)));
    {
        let tx = open_tx.clone();
        let onopen = Closure::once_into_js(move |_event: Event| {
            if let Some(tx) = tx.borrow_mut().take() {
                let _ = tx.send(Ok(()));
            }
        });
        ws.set_onopen(Some(onopen.unchecked_ref()));
    }
    {
        let tx = open_tx.clone();
        let onerror_before_open = Closure::once_into_js(move |_event: Event| {
            if let Some(tx) = tx.borrow_mut().take() {
                let _ = tx.send(Err("websocket connection failed".to_string()));
            }
        });
        ws.set_onerror(Some(onerror_before_open.unchecked_ref()));
    }

    // The handshake must finish (or fail) before the caller holds a socket.
    // A browser socket can sit in CONNECTING for a long time; bound it.
    let opened = match crate::runtime::timeout(crate::frame::WS_CONNECT_TIMEOUT, open_rx).await {
        Ok(opened) => {
            opened.map_err(|_| ClientError::Ws("websocket closed during handshake".to_string()))?
        }
        Err(()) => {
            let _ = ws.close();
            return Err(ClientError::Ws("websocket connect timed out".to_string()));
        }
    };
    if let Err(message) = opened {
        let _ = ws.close();
        return Err(ClientError::Ws(message));
    }

    // Post-open callbacks feed the frame channel; the socket's errors after
    // open end the stream the same way a native read error does.
    let (in_tx, in_rx) = tokio::sync::mpsc::unbounded_channel::<Incoming>();
    let onmessage = {
        let tx = in_tx.clone();
        Closure::wrap(Box::new(move |event: MessageEvent| {
            if let Some(text) = event.data().as_string() {
                let _ = tx.send(Incoming::Text(text));
            }
        }) as Box<dyn FnMut(MessageEvent)>)
    };
    let onerror = {
        let tx = in_tx.clone();
        Closure::wrap(Box::new(move |event: Event| {
            let message = event
                .dyn_ref::<web_sys::ErrorEvent>()
                .map(|err| err.message())
                .filter(|m| !m.is_empty())
                .unwrap_or_else(|| "websocket error".to_string());
            let _ = tx.send(Incoming::Error(message));
        }) as Box<dyn FnMut(Event)>)
    };
    let onclose = {
        let tx = in_tx;
        Closure::wrap(Box::new(move |_event: CloseEvent| {
            let _ = tx.send(Incoming::Closed);
        }) as Box<dyn FnMut(CloseEvent)>)
    };
    ws.set_onmessage(Some(onmessage.as_ref().unchecked_ref()));
    ws.set_onerror(Some(onerror.as_ref().unchecked_ref()));
    ws.set_onclose(Some(onclose.as_ref().unchecked_ref()));

    let callbacks = Rc::new(RefCell::new(Callbacks {
        _onmessage: onmessage,
        _onerror: onerror,
        _onclose: onclose,
    }));
    let ws = Rc::new(ws);
    let sender = WsSender {
        ws: ws.clone(),
        next_id: 0,
        _callbacks: callbacks.clone(),
    };
    let receiver = WsReceiver {
        rx: in_rx,
        _callbacks: callbacks,
    };
    Ok((sender, receiver))
}

// ---------------------------------------------------------------------------
// Unified client
// ---------------------------------------------------------------------------

/// Unified WebSocket client for `/ws/v1/client` (both halves on one struct).
pub struct WsClient {
    sender: WsSender,
    receiver: WsReceiver,
}

impl WsClient {
    /// Connect to a prepared WS URL (e.g. `wss://host/ws/v1/client?ticket=`).
    pub async fn connect(ws_url: &str) -> Result<Self, ClientError> {
        let (sender, receiver) = connect_split(ws_url).await?;
        Ok(Self { sender, receiver })
    }

    /// Connect to a base WS URL; browsers cannot set headers, so the URL must
    /// already carry a 30s stream ticket (the token argument is unused).
    pub async fn connect_with_token(
        ws_url: &str,
        token: Option<&str>,
    ) -> Result<Self, ClientError> {
        let (sender, receiver) = connect_split_with_token(ws_url, token).await?;
        Ok(Self { sender, receiver })
    }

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

    pub async fn send_value(&mut self, value: &Value) -> Result<(), ClientError> {
        self.sender.send_value(value).await
    }

    pub async fn send_request_with_id(
        &mut self,
        id: &str,
        method: &str,
        params: Value,
    ) -> Result<(), ClientError> {
        self.sender.send_request_with_id(id, method, params).await
    }

    pub async fn send_request(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<String, ClientError> {
        self.sender.send_request(method, params).await
    }

    pub async fn send_notification(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<(), ClientError> {
        self.sender.send_notification(method, params).await
    }

    pub async fn hello(&mut self, hello: &HubHello) -> Result<String, ClientError> {
        let params = crate::frame::to_json_value(&hello)
            .map_err(|err| ClientError::Protocol(format!("failed to encode hello: {err}")))?;
        self.send_request(methods::CLIENT_HELLO, params).await
    }

    pub async fn subscribe(
        &mut self,
        session_id: &str,
        after: Option<EventCursor>,
    ) -> Result<String, ClientError> {
        let params = crate::frame::to_json_value(&ClientSubscribeParams {
            session_id: session_id.to_string(),
            after,
        })
        .map_err(|err| ClientError::Protocol(format!("failed to encode subscribe: {err}")))?;
        self.send_request(methods::CLIENT_SUBSCRIBE, params).await
    }

    pub async fn unsubscribe(&mut self, session_id: &str) -> Result<String, ClientError> {
        self.send_request(
            methods::CLIENT_UNSUBSCRIBE,
            serde_json::json!({ "sessionId": session_id }),
        )
        .await
    }

    pub async fn ping(&mut self) -> Result<String, ClientError> {
        self.send_request(methods::CLIENT_PING, serde_json::json!({}))
            .await
    }

    pub async fn next_frame(&mut self, timeout: Duration) -> Result<Option<HubFrame>, ClientError> {
        self.receiver.next_frame(timeout).await
    }

    pub async fn recv_frame(&mut self) -> Result<Option<HubFrame>, ClientError> {
        self.receiver.recv_frame().await
    }

    pub async fn close(&mut self) -> Result<(), ClientError> {
        self.sender.close().await
    }
}

/// Text of a `JsValue` error (a `DOMException`/`Error` has `message`; a bare
/// string is itself).
fn js_error_text(value: &JsValue) -> String {
    if let Some(text) = value.as_string() {
        return text;
    }
    js_sys::Reflect::get(value, &JsValue::from_str("message"))
        .ok()
        .and_then(|message| message.as_string())
        .filter(|message| !message.is_empty())
        .unwrap_or_else(|| format!("{value:?}"))
}
