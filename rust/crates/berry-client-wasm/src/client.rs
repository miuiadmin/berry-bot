//! `BerryClientWasm` — the browser handle over the shared
//! [`berry_client_core::BerryClient`].
//!
//! Unlike [`crate::core::BerryCore`] (the pure state machine the JS host used
//! to drive with its own `fetch` / `WebSocket` code), this handle owns the
//! whole client: REST (`reqwest` → browser `fetch`), WebSocket (the page's
//! `WebSocket` through `berry_client_core::ws`), reconnect + heartbeat,
//! per-session subscriptions with local cursors, the snapshot/resync path and
//! the failed-prompt outbox. It is the same `BerryClient` the native and
//! UniFFI clients run; the web shell only renders what it reports.

use std::future::Future;

use berry_client_core::rest::SessionListQuery;
use berry_client_core::{
    BerryClient, BerryClientConfig, ClientError, ClientNotification, PromptAck,
};
use berry_protocol::{
    AttachmentRef, CreateSessionRequest, EventCursor, GoalCommandRequest, PatchSessionRequest,
    PlanResponseRequest, SetSessionModeRequest,
};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;

use crate::storage::BrowserLocalStorage;

/// Turn a [`ClientError`] into a JS `Error` carrying `code` / `status` when
/// the error has them (so the shell can map it like any other bridge error).
fn to_js(err: ClientError) -> JsValue {
    let error = js_sys::Error::new(&err.to_string());
    let value: JsValue = error.into();
    if let Some(code) = err.code() {
        let _ = js_sys::Reflect::set(&value, &JsValue::from_str("code"), &JsValue::from_str(code));
    }
    if let Some(status) = err.http_status() {
        let _ = js_sys::Reflect::set(
            &value,
            &JsValue::from_str("status"),
            &JsValue::from_f64(f64::from(status)),
        );
    }
    value
}

fn encode<T: Serialize>(value: &T) -> Result<JsValue, JsValue> {
    serde_json::to_string(value)
        .map(|text| JsValue::from_str(&text))
        .map_err(|err| JsValue::from_str(&format!("cannot encode response: {err}")))
}

fn parse_required<T: DeserializeOwned>(raw: &str, what: &str) -> Result<T, JsValue> {
    serde_json::from_str(raw).map_err(|err| JsValue::from_str(&format!("invalid {what}: {err}")))
}

fn parse_optional<T: DeserializeOwned>(
    raw: Option<String>,
    what: &str,
) -> Result<Option<T>, JsValue> {
    match raw {
        None => Ok(None),
        Some(text) if text.trim().is_empty() || text.trim() == "null" => Ok(None),
        Some(text) => serde_json::from_str(&text)
            .map(Some)
            .map_err(|err| JsValue::from_str(&format!("invalid {what}: {err}"))),
    }
}

/// Run `future` and resolve the JS promise it returns.
fn promise<F>(future: F) -> js_sys::Promise
where
    F: Future<Output = Result<JsValue, JsValue>> + 'static,
{
    future_to_promise(future)
}

/// A promise whose command answers nothing (`()`).
fn unit<F, E>(future: F) -> js_sys::Promise
where
    F: Future<Output = Result<(), E>> + 'static,
    E: Into<ClientError>,
{
    future_to_promise(async move {
        future
            .await
            .map(|()| JsValue::UNDEFINED)
            .map_err(|err| to_js(err.into()))
    })
}

fn notification_kind(notification: &ClientNotification) -> &'static str {
    match notification {
        ClientNotification::StateChanges { .. } => "state_changes",
        ClientNotification::HubFrame { .. } => "hub_frame",
        ClientNotification::Connected { .. } => "connected",
        ClientNotification::Disconnected { .. } => "disconnected",
        ClientNotification::Error { .. } => "error",
        ClientNotification::Event { .. } => "event",
        ClientNotification::SessionsChanged { .. } => "sessions_changed",
        ClientNotification::BotsChanged { .. } => "bots_changed",
        ClientNotification::ScopeSubscribed { .. } => "scope_subscribed",
    }
}

/// The notification's payload as JSON text: for `state_changes` the
/// `StateChange[]` array (same shape the old `BerryCoreWasm` listener sent),
/// otherwise the notification object itself.
fn notification_payload(notification: &ClientNotification) -> String {
    match notification {
        ClientNotification::StateChanges { changes } => {
            serde_json::to_string(changes).unwrap_or_else(|_| "[]".to_string())
        }
        other => serde_json::to_string(other).unwrap_or_else(|_| "null".to_string()),
    }
}

/// Web handle over the shared client core (transport, reconnect, subscriptions,
/// outbox and state in one object).
#[wasm_bindgen]
pub struct BerryClientWasm {
    client: BerryClient,
}

#[wasm_bindgen]
impl BerryClientWasm {
    /// Create a client from a `BerryClientConfig` JSON object
    /// (`{httpUrl, wsUrl, clientToken?, clientVersion?, reconnectBaseDelayMs?,
    /// wsPingIntervalMs?}`). No persistent storage.
    #[wasm_bindgen(constructor)]
    pub fn new(config_json: &str) -> Result<BerryClientWasm, JsValue> {
        let config: BerryClientConfig = parse_required(config_json, "BerryClientConfig")?;
        Ok(BerryClientWasm {
            client: BerryClient::new(config),
        })
    }

    /// Create a client backed by the page's `localStorage` under `prefix`
    /// (whole state, outbox and per-session state survive a reload).
    #[wasm_bindgen(js_name = withLocalStorage)]
    pub fn with_local_storage(config_json: &str, prefix: &str) -> Result<BerryClientWasm, JsValue> {
        let config: BerryClientConfig = parse_required(config_json, "BerryClientConfig")?;
        let storage = BrowserLocalStorage::new(prefix).map_err(to_js)?;
        Ok(BerryClientWasm {
            client: BerryClient::with_storage(config, std::sync::Arc::new(storage)),
        })
    }

    /// Register the notification listener: `callback(kind, payloadJson)`.
    /// Kinds: `state_changes` (payload = `StateChange[]`), `hub_frame`,
    /// `connected`, `disconnected`, `error` (payload = the notification JSON).
    #[wasm_bindgen(js_name = setListener)]
    pub fn set_listener(&mut self, callback: js_sys::Function) {
        self.client.set_listener(move |notification| {
            let kind = notification_kind(&notification);
            let payload = notification_payload(&notification);
            let _ = callback.call2(
                &JsValue::NULL,
                &JsValue::from_str(kind),
                &JsValue::from_str(&payload),
            );
        });
    }

    #[wasm_bindgen(js_name = clearListener)]
    pub fn clear_listener(&mut self) {
        self.client.clear_listener();
    }

    // -- connection ---------------------------------------------------------

    /// Connect the WebSocket and keep it alive (reconnect + heartbeat +
    /// automatic re-subscribe of every subscribed session).
    #[wasm_bindgen(js_name = connectWsWithReconnect)]
    pub fn connect_ws_with_reconnect(&self) -> js_sys::Promise {
        let client = self.client.clone();
        unit(async move { client.connect_ws_with_reconnect().await })
    }

    /// Connect the WebSocket once (no automatic reconnect).
    #[wasm_bindgen(js_name = connectWs)]
    pub fn connect_ws(&self) -> js_sys::Promise {
        let client = self.client.clone();
        unit(async move { client.connect_ws().await })
    }

    /// Like [`connectWsWithReconnect`](#method.connect_ws_with_reconnect) but a
    /// failed first attempt does not reject: the supervisor keeps retrying with
    /// backoff and progress arrives as `disconnected` / `connected` notifications.
    #[wasm_bindgen(js_name = connectWsPersistent)]
    pub fn connect_ws_persistent(&self) -> js_sys::Promise {
        let client = self.client.clone();
        unit(async move { client.connect_ws_persistent().await })
    }

    #[wasm_bindgen(js_name = disconnectWs)]
    pub fn disconnect_ws(&self) -> js_sys::Promise {
        let client = self.client.clone();
        unit(async move { Ok::<(), ClientError>(client.disconnect_ws().await) })
    }

    #[wasm_bindgen(js_name = shutdown)]
    pub fn shutdown(&self) -> js_sys::Promise {
        let client = self.client.clone();
        unit(async move { Ok::<(), ClientError>(client.shutdown().await) })
    }

    // -- state / views ------------------------------------------------------

    /// Full UI snapshot JSON (`ClientSnapshot`: connection + every known
    /// session's view).
    #[wasm_bindgen(js_name = snapshotJson)]
    pub fn snapshot_json(&self) -> js_sys::Promise {
        let client = self.client.clone();
        promise(async move {
            let snapshot = client.snapshot().await;
            encode(&snapshot)
        })
    }

    /// One session's view JSON (`SessionView`), or `null` when unknown.
    #[wasm_bindgen(js_name = sessionViewJson)]
    pub fn session_view_json(&self, session_id: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        promise(async move {
            match client.session_view(&session_id).await {
                Some(view) => encode(&view),
                None => Ok(JsValue::NULL),
            }
        })
    }

    /// Synchronous best-effort view (`SessionView` JSON), for the shell's
    /// render-time reads; `null` when the session is unknown.
    #[wasm_bindgen(js_name = sessionViewJsonSync)]
    pub fn session_view_json_sync(&self, session_id: &str) -> Result<Option<String>, JsValue> {
        match self.client.try_session_view(session_id) {
            Some(view) => Ok(Some(serde_json::to_string(&view).map_err(|err| {
                JsValue::from_str(&format!("cannot encode view: {err}"))
            })?)),
            None => Ok(None),
        }
    }

    /// Synchronous best-effort full snapshot (`ClientSnapshot` JSON).
    #[wasm_bindgen(js_name = snapshotJsonSync)]
    pub fn snapshot_json_sync(&self) -> Result<Option<String>, JsValue> {
        match self.client.try_snapshot() {
            Some(snapshot) => Ok(Some(serde_json::to_string(&snapshot).map_err(|err| {
                JsValue::from_str(&format!("cannot encode snapshot: {err}"))
            })?)),
            None => Ok(None),
        }
    }

    /// The failed-prompt outbox as JSON (`OutboxEntry[]`).
    #[wasm_bindgen(js_name = outboxJson)]
    pub fn outbox_json(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.client.outbox())
            .map_err(|err| JsValue::from_str(&format!("cannot encode outbox: {err}")))
    }

    /// Apply one `BerryEvent` JSON object; resolves with the `StateChange[]`.
    #[wasm_bindgen(js_name = applyEventJson)]
    pub fn apply_event_json(&self, event_json: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let event_json = event_json.to_string();
        promise(async move {
            let event = parse_required(&event_json, "BerryEvent")?;
            let changes = client.apply_event(&event).await;
            encode(&changes)
        })
    }

    // -- persistence --------------------------------------------------------

    #[wasm_bindgen(js_name = loadPersistedState)]
    pub fn load_persisted_state(&self) -> js_sys::Promise {
        let client = self.client.clone();
        promise(async move {
            let loaded = client.load_persisted_state().await.map_err(to_js)?;
            Ok(JsValue::from_bool(loaded))
        })
    }

    #[wasm_bindgen(js_name = savePersistedState)]
    pub fn save_persisted_state(&self) -> js_sys::Promise {
        let client = self.client.clone();
        unit(async move { client.save_persisted_state().await })
    }

    // -- sessions: read / lifecycle ----------------------------------------

    #[wasm_bindgen(js_name = health)]
    pub fn health(&self) -> js_sys::Promise {
        let client = self.client.clone();
        promise(async move { encode(&client.health().await.map_err(to_js)?) })
    }

    #[wasm_bindgen(js_name = listSessions)]
    pub fn list_sessions(&self, namespace: Option<String>, limit: Option<f64>) -> js_sys::Promise {
        let client = self.client.clone();
        promise(async move {
            let response = client
                .list_sessions(namespace.as_deref(), limit.map(|value| value as i64))
                .await
                .map_err(to_js)?;
            encode(&response)
        })
    }

    /// `GET /api/v1/sessions` with filters and conditional ETag read
    /// (`SessionListQuery` JSON → `SessionListPage` JSON).
    #[wasm_bindgen(js_name = listSessionsFiltered)]
    pub fn list_sessions_filtered(&self, query_json: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let query_json = query_json.to_string();
        promise(async move {
            let query: SessionListQuery = parse_required(&query_json, "SessionListQuery")?;
            let page = client.list_sessions_filtered(query).await.map_err(to_js)?;
            encode(&page)
        })
    }

    /// Subscribe to `hub.sessions.changed` / `hub.bots.changed` for the
    /// list scope (`scope: "namespace"`; `None` = caller's own / all for admins).
    #[wasm_bindgen(js_name = subscribeNamespace)]
    pub fn subscribe_namespace(&self, namespace: Option<String>) -> js_sys::Promise {
        let client = self.client.clone();
        unit(async move { client.subscribe_namespace(namespace.as_deref()).await })
    }

    /// Leave the list scope subscription.
    #[wasm_bindgen(js_name = unsubscribeNamespace)]
    pub fn unsubscribe_namespace(&self) -> js_sys::Promise {
        let client = self.client.clone();
        unit(async move { client.unsubscribe_namespace().await })
    }

    /// Tell the hub whether the page is on screen (`client.visibility`).
    #[wasm_bindgen(js_name = setVisibility)]
    pub fn set_visibility(&self, visible: bool) -> js_sys::Promise {
        let client = self.client.clone();
        unit(async move { client.set_visibility(visible).await })
    }

    #[wasm_bindgen(js_name = createSession)]
    pub fn create_session(&self, request_json: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let request_json = request_json.to_string();
        promise(async move {
            let request: CreateSessionRequest =
                parse_required(&request_json, "CreateSessionRequest")?;
            let response = client.create_session(request).await.map_err(to_js)?;
            encode(&response)
        })
    }

    #[wasm_bindgen(js_name = listMachines)]
    pub fn list_machines(&self, namespace: Option<String>) -> js_sys::Promise {
        let client = self.client.clone();
        promise(async move {
            let response = client
                .list_machines(namespace.as_deref())
                .await
                .map_err(to_js)?;
            encode(&response)
        })
    }

    #[wasm_bindgen(js_name = getSession)]
    pub fn get_session(&self, id: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let id = id.to_string();
        promise(async move { encode(&client.get_session(&id).await.map_err(to_js)?) })
    }

    #[wasm_bindgen(js_name = patchSession)]
    pub fn patch_session(&self, id: &str, patch_json: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let id = id.to_string();
        let patch_json = patch_json.to_string();
        promise(async move {
            let patch: PatchSessionRequest = parse_required(&patch_json, "PatchSessionRequest")?;
            encode(&client.patch_session(&id, patch).await.map_err(to_js)?)
        })
    }

    #[wasm_bindgen(js_name = forkSession)]
    pub fn fork_session(
        &self,
        session_id: &str,
        upto_seq: Option<f64>,
        tag: Option<String>,
        new_id: Option<String>,
    ) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        promise(async move {
            let session = client
                .fork_session(
                    &session_id,
                    upto_seq.map(|v| v as i64),
                    tag.as_deref(),
                    new_id.as_deref(),
                )
                .await
                .map_err(to_js)?;
            encode(&session)
        })
    }

    #[wasm_bindgen(js_name = rewindSession)]
    pub fn rewind_session(&self, session_id: &str, to_seq: f64) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        let to_seq = to_seq as i64;
        promise(async move {
            encode(
                &client
                    .rewind_session(&session_id, to_seq)
                    .await
                    .map_err(to_js)?,
            )
        })
    }

    #[wasm_bindgen(js_name = listEvents)]
    pub fn list_events(
        &self,
        id: &str,
        after_json: Option<String>,
        limit: Option<f64>,
    ) -> js_sys::Promise {
        let client = self.client.clone();
        let id = id.to_string();
        promise(async move {
            let after: Option<EventCursor> = parse_optional(after_json, "EventCursor")?;
            let response = client
                .list_events(&id, after, limit.map(|v| v as i64))
                .await
                .map_err(to_js)?;
            encode(&response)
        })
    }

    // -- prompts / commands -------------------------------------------------

    #[wasm_bindgen(js_name = sendPrompt)]
    pub fn send_prompt(
        &self,
        session_id: &str,
        prompt: &str,
        client_message_id: Option<String>,
    ) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        let prompt = prompt.to_string();
        promise(async move {
            let ack: PromptAck = client
                .send_prompt(&session_id, &prompt, client_message_id.as_deref())
                .await
                .map_err(to_js)?;
            encode(&ack)
        })
    }

    /// [`sendPrompt`](#method.send_prompt) with a caller-chosen `commandId`
    /// and optional attachments (`AttachmentRef[]` JSON).
    #[wasm_bindgen(js_name = sendPromptWith)]
    pub fn send_prompt_with(
        &self,
        session_id: &str,
        prompt: &str,
        client_message_id: Option<String>,
        command_id: Option<String>,
        attachments_json: Option<String>,
    ) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        let prompt = prompt.to_string();
        promise(async move {
            let attachments: Option<Vec<AttachmentRef>> =
                parse_optional(attachments_json, "attachments")?;
            let ack: PromptAck = client
                .send_prompt_with(
                    &session_id,
                    &prompt,
                    client_message_id.as_deref(),
                    command_id.as_deref(),
                    attachments,
                )
                .await
                .map_err(to_js)?;
            encode(&ack)
        })
    }

    #[wasm_bindgen(js_name = cancel)]
    pub fn cancel(&self, session_id: &str, reason: Option<String>) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        promise(async move {
            encode(
                &client
                    .cancel(&session_id, reason.as_deref())
                    .await
                    .map_err(to_js)?,
            )
        })
    }

    #[wasm_bindgen(js_name = retryPrompt)]
    pub fn retry_prompt(&self, client_message_id: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let client_message_id = client_message_id.to_string();
        promise(async move {
            encode(
                &client
                    .retry_prompt(&client_message_id)
                    .await
                    .map_err(to_js)?,
            )
        })
    }

    #[wasm_bindgen(js_name = retryOutbox)]
    pub fn retry_outbox(&self) -> js_sys::Promise {
        let client = self.client.clone();
        promise(async move { encode(&client.retry_outbox().await) })
    }

    #[wasm_bindgen(js_name = respondPermission)]
    pub fn respond_permission(
        &self,
        session_id: &str,
        request_id: &str,
        option_id: Option<String>,
        payload_json: Option<String>,
        command_id: Option<String>,
    ) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        let request_id = request_id.to_string();
        promise(async move {
            let payload: Option<Value> = parse_optional(payload_json, "permission payload")?;
            let response = client
                .respond_permission(
                    &session_id,
                    &request_id,
                    option_id.as_deref(),
                    payload,
                    command_id.as_deref(),
                )
                .await
                .map_err(to_js)?;
            encode(&response)
        })
    }

    #[wasm_bindgen(js_name = respondQuestion)]
    pub fn respond_question(
        &self,
        session_id: &str,
        request_id: &str,
        answers_json: Option<String>,
        command_id: Option<String>,
    ) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        let request_id = request_id.to_string();
        promise(async move {
            let answers: Option<Value> = parse_optional(answers_json, "question answers")?;
            let response = client
                .respond_question(&session_id, &request_id, answers, command_id.as_deref())
                .await
                .map_err(to_js)?;
            encode(&response)
        })
    }

    #[wasm_bindgen(js_name = setSessionMode)]
    pub fn set_session_mode(&self, session_id: &str, request_json: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        let request_json = request_json.to_string();
        promise(async move {
            let request: SetSessionModeRequest =
                parse_required(&request_json, "SetSessionModeRequest")?;
            encode(
                &client
                    .set_session_mode(&session_id, request)
                    .await
                    .map_err(to_js)?,
            )
        })
    }

    #[wasm_bindgen(js_name = goalCommand)]
    pub fn goal_command(&self, session_id: &str, request_json: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        let request_json = request_json.to_string();
        promise(async move {
            let request: GoalCommandRequest = parse_required(&request_json, "GoalCommandRequest")?;
            encode(
                &client
                    .goal_command(&session_id, request)
                    .await
                    .map_err(to_js)?,
            )
        })
    }

    #[wasm_bindgen(js_name = respondPlan)]
    pub fn respond_plan(&self, session_id: &str, request_json: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        let request_json = request_json.to_string();
        promise(async move {
            let request: PlanResponseRequest =
                parse_required(&request_json, "PlanResponseRequest")?;
            encode(
                &client
                    .respond_plan(&session_id, request)
                    .await
                    .map_err(to_js)?,
            )
        })
    }

    #[wasm_bindgen(js_name = getQueue)]
    pub fn get_queue(&self, session_id: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        promise(async move { encode(&client.get_queue(&session_id).await.map_err(to_js)?) })
    }

    #[wasm_bindgen(js_name = cancelQueued)]
    pub fn cancel_queued(&self, session_id: &str, client_message_id: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        let client_message_id = client_message_id.to_string();
        promise(async move {
            encode(
                &client
                    .cancel_queued(&session_id, &client_message_id)
                    .await
                    .map_err(to_js)?,
            )
        })
    }

    #[wasm_bindgen(js_name = steerQueued)]
    pub fn steer_queued(&self, session_id: &str, client_message_id: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        let client_message_id = client_message_id.to_string();
        promise(async move {
            encode(
                &client
                    .steer_queued(&session_id, &client_message_id)
                    .await
                    .map_err(to_js)?,
            )
        })
    }

    #[wasm_bindgen(js_name = search)]
    pub fn search(
        &self,
        q: &str,
        limit: Option<f64>,
        session_id: Option<String>,
    ) -> js_sys::Promise {
        let client = self.client.clone();
        let q = q.to_string();
        promise(async move {
            let response = client
                .search(&q, limit.map(|v| v as u32), session_id.as_deref())
                .await
                .map_err(to_js)?;
            encode(&response)
        })
    }

    #[wasm_bindgen(js_name = searchSessionMessages)]
    pub fn search_session_messages(
        &self,
        session_id: &str,
        q: &str,
        limit: Option<f64>,
    ) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        let q = q.to_string();
        promise(async move {
            let response = client
                .search_session_messages(&session_id, &q, limit.map(|v| v as u32))
                .await
                .map_err(to_js)?;
            encode(&response)
        })
    }

    #[wasm_bindgen(js_name = usageSummary)]
    pub fn usage_summary(
        &self,
        session_id: Option<String>,
        from_ms: Option<f64>,
        to_ms: Option<f64>,
        namespace: Option<String>,
    ) -> js_sys::Promise {
        let client = self.client.clone();
        promise(async move {
            let response = client
                .usage_summary(
                    session_id.as_deref(),
                    from_ms.map(|v| v as i64),
                    to_ms.map(|v| v as i64),
                    namespace.as_deref(),
                )
                .await
                .map_err(to_js)?;
            encode(&response)
        })
    }

    #[wasm_bindgen(js_name = listModels)]
    pub fn list_models(&self, agent: Option<String>) -> js_sys::Promise {
        let client = self.client.clone();
        promise(async move { encode(&client.list_models(agent.as_deref()).await.map_err(to_js)?) })
    }

    // -- sessions: subscription / snapshot ---------------------------------

    #[wasm_bindgen(js_name = openSession)]
    pub fn open_session(&self, session_id: &str, after_json: Option<String>) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        promise(async move {
            let after: Option<EventCursor> = parse_optional(after_json, "EventCursor")?;
            let request_id = client
                .open_session(&session_id, after)
                .await
                .map_err(to_js)?;
            Ok(JsValue::from_str(&request_id))
        })
    }

    #[wasm_bindgen(js_name = wsSubscribe)]
    pub fn ws_subscribe(&self, session_id: &str, after_json: Option<String>) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        promise(async move {
            let after: Option<EventCursor> = parse_optional(after_json, "EventCursor")?;
            let request_id = client
                .ws_subscribe(&session_id, after)
                .await
                .map_err(to_js)?;
            Ok(JsValue::from_str(&request_id))
        })
    }

    #[wasm_bindgen(js_name = wsUnsubscribe)]
    pub fn ws_unsubscribe(&self, session_id: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        promise(async move {
            let request_id = client.ws_unsubscribe(&session_id).await.map_err(to_js)?;
            Ok(JsValue::from_str(&request_id))
        })
    }

    #[wasm_bindgen(js_name = wsPing)]
    pub fn ws_ping(&self) -> js_sys::Promise {
        let client = self.client.clone();
        promise(async move {
            let request_id = client.ws_ping().await.map_err(to_js)?;
            Ok(JsValue::from_str(&request_id))
        })
    }

    #[wasm_bindgen(js_name = wsSendNotification)]
    pub fn ws_send_notification(&self, method: &str, params_json: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let method = method.to_string();
        let params_json = params_json.to_string();
        unit(async move {
            let params: Value = parse_required(&params_json, "notification params")
                .map_err(|err| ClientError::Protocol(format!("{err:?}")))?;
            client.ws_send_notification(&method, params).await
        })
    }

    /// Fetch the hub snapshot for a session (`RemoteSnapshot` JSON).
    #[wasm_bindgen(js_name = fetchSnapshot)]
    pub fn fetch_snapshot(&self, session_id: &str, limit: Option<f64>) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        promise(async move {
            let snapshot = client
                .fetch_snapshot(&session_id, limit.map(|v| v as u32))
                .await
                .map_err(to_js)?;
            encode(&snapshot)
        })
    }

    /// REST snapshot → local state (returns the number of recent events
    /// applied).
    #[wasm_bindgen(js_name = syncFromSnapshot)]
    pub fn sync_from_snapshot(&self, session_id: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        promise(async move {
            let applied = client
                .sync_from_snapshot(&session_id)
                .await
                .map_err(to_js)?;
            Ok(JsValue::from_f64(applied as f64))
        })
    }

    /// REST snapshot → local state with an explicit `limit`; resolves with
    /// the `SnapshotSyncOutcome` JSON (`{session, cursor, recentEvents, state,
    /// changes, applied}`).
    #[wasm_bindgen(js_name = syncFromSnapshotOutcome)]
    pub fn sync_from_snapshot_outcome(
        &self,
        session_id: &str,
        limit: Option<f64>,
    ) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        promise(async move {
            let outcome = client
                .sync_from_snapshot_with_limit(&session_id, limit.map(|value| value as u32))
                .await
                .map_err(to_js)?;
            encode(&outcome)
        })
    }

    /// Replay missed events from REST (returns a `ReplayReport` JSON).
    #[wasm_bindgen(js_name = replaySession)]
    pub fn replay_session(
        &self,
        session_id: &str,
        after_json: Option<String>,
        max_pages: Option<f64>,
    ) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        promise(async move {
            let after: Option<EventCursor> = parse_optional(after_json, "EventCursor")?;
            let report = client
                .replay_session(
                    &session_id,
                    after,
                    max_pages.map(|v| v as usize).unwrap_or(10),
                )
                .await
                .map_err(to_js)?;
            encode(&report)
        })
    }
}
