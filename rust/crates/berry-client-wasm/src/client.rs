//! `BerryClientWasm` — the browser handle over the shared
//! [`berry_client_kernel::BerryClient`].
//!
//! Unlike [`crate::core::BerryCore`] (the pure state machine the JS host used
//! to drive with its own `fetch` / `WebSocket` code), this handle owns the
//! whole client: REST (`reqwest` → browser `fetch`), WebSocket (the page's
//! `WebSocket` through `berry_client_kernel::ws`), reconnect + heartbeat,
//! per-session subscriptions with local cursors, the snapshot/resync path and
//! the failed-prompt outbox. It is the same `BerryClient` the native and
//! UniFFI clients run; the web shell only renders what it reports.

use std::future::Future;

use berry_client_kernel::rest::SessionListQuery;
use berry_client_kernel::{
    BerryClient, BerryClientConfig, ClientError, ClientNotification, ComposerCapabilityModel,
    DraftsOutboxPresenter, OutboxEntry, PromptAck,
};
use berry_protocol::flavors::AgentCapabilities;
use berry_protocol::{AttachmentRef, DraftDto, EventCursor, ModelInfo};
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

fn parse_json_list<T: DeserializeOwned>(raw: Option<&str>, what: &str) -> Result<Vec<T>, JsValue> {
    match raw.map(str::trim) {
        None | Some("") | Some("null") => Ok(Vec::new()),
        Some(text) => serde_json::from_str(text)
            .map_err(|err| JsValue::from_str(&format!("invalid {what}: {err}"))),
    }
}

fn parse_json_optional<T: DeserializeOwned>(
    raw: Option<&str>,
    what: &str,
) -> Result<Option<T>, JsValue> {
    match raw.map(str::trim) {
        None | Some("") | Some("null") => Ok(None),
        Some(text) => serde_json::from_str(text)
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
        ClientNotification::MachinesChanged { .. } => "machines_changed",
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
    /// Shared handle to the underlying client (used by the stateful
    /// `TimelinePresenterWasm` without exposing it to JS).
    pub(crate) fn inner_client(&self) -> BerryClient {
        self.client.clone()
    }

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

    // -- W1-07 presenters ---------------------------------------------------

    /// Full `TimelineRenderModel` JSON for one session (initial timeline
    /// snapshot; live streaming updates come from `TimelinePresenterWasm`).
    #[wasm_bindgen(js_name = timelineModelJson)]
    pub fn timeline_model_json(
        &self,
        session_id: &str,
        max_rows: Option<u32>,
    ) -> Result<Option<String>, JsValue> {
        let Some(view) = self.client.try_session_view(session_id) else {
            return Ok(None);
        };
        let model = berry_client_kernel::TimelineRenderModel::from_view(
            &view,
            max_rows.map(|rows| rows as usize),
        );
        Ok(Some(
            model
                .snapshot_json()
                .map_err(|err| JsValue::from_str(&err))?,
        ))
    }

    /// `InteractionPresenter` JSON for one session.
    #[wasm_bindgen(js_name = interactionJson)]
    pub fn interaction_json(&self, session_id: &str) -> Result<Option<String>, JsValue> {
        let Some(view) = self.client.try_session_view(session_id) else {
            return Ok(None);
        };
        serde_json::to_string(&berry_client_kernel::InteractionPresenter::from_view(&view))
            .map(Some)
            .map_err(|err| JsValue::from_str(&format!("cannot encode interaction: {err}")))
    }

    /// `ComposerCapabilityModel` JSON for one session.
    #[wasm_bindgen(js_name = composerJson)]
    pub fn composer_json(
        &self,
        session_id: &str,
        models_json: Option<String>,
        capabilities_json: Option<String>,
    ) -> Result<Option<String>, JsValue> {
        let Some(view) = self.client.try_session_view(session_id) else {
            return Ok(None);
        };
        let models: Vec<ModelInfo> = parse_json_list(models_json.as_deref(), "ModelInfo[]")?;
        let capabilities: Option<AgentCapabilities> =
            parse_json_optional(capabilities_json.as_deref(), "AgentCapabilities")?;
        let model = ComposerCapabilityModel::from_view(&view, &models, capabilities.as_ref());
        serde_json::to_string(&model)
            .map(Some)
            .map_err(|err| JsValue::from_str(&format!("cannot encode composer: {err}")))
    }

    /// `TurnView` / `PromptWaitView` JSON for one session.
    #[wasm_bindgen(js_name = turnViewJson)]
    pub fn turn_view_json(
        &self,
        session_id: &str,
        now: Option<f64>,
    ) -> Result<Option<String>, JsValue> {
        let Some(view) = self.client.try_session_view(session_id) else {
            return Ok(None);
        };
        serde_json::to_string(&berry_client_kernel::TurnView::from_view(
            &view,
            now.map(|value| value as i64),
        ))
        .map(Some)
        .map_err(|err| JsValue::from_str(&format!("cannot encode turn view: {err}")))
    }

    /// `DraftsOutboxPresenter` JSON for one session.
    #[wasm_bindgen(js_name = draftsOutboxJson)]
    pub fn drafts_outbox_json(
        &self,
        session_id: &str,
        drafts_json: Option<String>,
        outbox_json: Option<String>,
        now: Option<f64>,
    ) -> Result<Option<String>, JsValue> {
        let Some(view) = self.client.try_session_view(session_id) else {
            return Ok(None);
        };
        let drafts: Vec<DraftDto> = parse_json_list(drafts_json.as_deref(), "DraftDto[]")?;
        let outbox: Vec<OutboxEntry> = parse_json_list(outbox_json.as_deref(), "OutboxEntry[]")?;
        let presenter =
            DraftsOutboxPresenter::from_view(&view, &drafts, &outbox, now.map(|v| v as i64));
        serde_json::to_string(&presenter)
            .map(Some)
            .map_err(|err| JsValue::from_str(&format!("cannot encode drafts/outbox: {err}")))
    }

    /// Query sessions with filter/cursor options (`SessionListQuery` JSON).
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

    /// The failed-prompt outbox as JSON (`OutboxEntry[]`, `WB-P7`).
    #[wasm_bindgen(js_name = outboxJson)]
    pub fn outbox_json(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.client.outbox())
            .map_err(|err| JsValue::from_str(&format!("cannot encode outbox: {err}")))
    }

    /// Retry all pending entries in the failed-prompt outbox (`OutboxRetryReport` JSON).
    #[wasm_bindgen(js_name = retryOutbox)]
    pub fn retry_outbox(&self) -> js_sys::Promise {
        let client = self.client.clone();
        promise(async move {
            let report = client.retry_outbox().await;
            encode(&report)
        })
    }

    /// Fetch the lightweight `< 50 KB` session snapshot (`?light=1`, `WB-P8`)
    /// and return `SnapshotSyncOutcome` JSON.
    #[wasm_bindgen(js_name = syncFromSnapshotLightOutcome)]
    pub fn sync_from_snapshot_light_outcome(&self, session_id: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        promise(async move {
            let outcome = client
                .sync_from_snapshot_light(&session_id)
                .await
                .map_err(to_js)?;
            encode(&outcome)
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

    /// Wave 2/5 light snapshot (`?light=1`, < 50 KB state header).
    #[wasm_bindgen(js_name = syncFromSnapshotLight)]
    pub fn sync_from_snapshot_light(&self, session_id: &str) -> js_sys::Promise {
        let client = self.client.clone();
        let session_id = session_id.to_string();
        promise(async move {
            let outcome = client
                .sync_from_snapshot_light(&session_id)
                .await
                .map_err(to_js)?;
            encode(&outcome)
        })
    }
}
