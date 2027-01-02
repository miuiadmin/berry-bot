//! W1-07 Presenter exports for the browser (`wasm-bindgen`): the six pure
//! Rust presenters over the live [`crate::client::BerryClientWasm`] state plus
//! a stateful incremental `TimelinePresenterWasm` that streams
//! [`TimelinePatch`] JSON instead of whole session trees.
//!
//! Only the presenters the browser shell actually consumes are exported:
//! per-session views (`timelineModelJson` / `interactionJson` / `composerJson`
//! / `draftsOutboxJson` / `turnViewJson` on `BerryClientWasm`), the sidebar
//! view, and the streaming `TimelinePresenterWasm`. All per-session presenters
//! read the live `SessionView` directly from Rust state — no `SessionView`
//! JSON round-trip and no `Deserialize` for `SessionView`/`StateChange` in the
//! Wasm artifact (W1-02/W1-07 size budget). The native `PushDecoder` lives in
//! the native layer; DeepLink routing stays available as `pushRouteJson`.

use std::sync::Mutex;

use berry_client_kernel::presenters::api;
use berry_client_kernel::{BerryClient, TimelineRenderModel};
use wasm_bindgen::prelude::*;

use crate::client::BerryClientWasm;

fn js_err(err: impl ToString) -> JsValue {
    JsValue::from_str(&err.to_string())
}

fn encode<T: serde::Serialize>(value: &T) -> Result<String, JsValue> {
    serde_json::to_string(value).map_err(js_err)
}

/// Stateful incremental timeline presenter bound to one live session of a
/// `BerryClientWasm`. Construct it with the client and session id, then call
/// `apply(changesJson)` after each reducer step (the `state_changes` payload
/// emitted by the client listener) to receive the incremental `TimelinePatch`
/// JSON.
#[wasm_bindgen]
pub struct TimelinePresenterWasm {
    client: BerryClient,
    session_id: String,
    inner: Mutex<TimelineRenderModel>,
}

#[wasm_bindgen]
impl TimelinePresenterWasm {
    #[wasm_bindgen(constructor)]
    pub fn new(
        client: &BerryClientWasm,
        session_id: &str,
        max_rows: Option<u32>,
    ) -> Result<TimelinePresenterWasm, JsValue> {
        let client = client.inner_client();
        let view = client
            .try_session_view(session_id)
            .ok_or_else(|| JsValue::from_str(&format!("unknown session: {session_id}")))?;
        let model = TimelineRenderModel::from_view(&view, max_rows.map(|rows| rows as usize));
        Ok(TimelinePresenterWasm {
            client,
            session_id: session_id.to_string(),
            inner: Mutex::new(model),
        })
    }

    /// Apply one reducer step's `StateChange[]` JSON and return the
    /// incremental `TimelinePatch` JSON.
    pub fn apply(&self, changes_json: &str) -> Result<String, JsValue> {
        let changes = api::parse_change_events(changes_json).map_err(js_err)?;
        let view = self
            .client
            .try_session_view(&self.session_id)
            .ok_or_else(|| JsValue::from_str(&format!("unknown session: {}", self.session_id)))?;
        let mut model = self.inner.lock().map_err(js_err)?;
        let patch = model.apply_change_events(&view, &changes);
        encode(&patch)
    }

    #[wasm_bindgen(js_name = snapshotJson)]
    pub fn snapshot_json(&self) -> Result<String, JsValue> {
        let model = self.inner.lock().map_err(js_err)?;
        model.snapshot_json().map_err(js_err)
    }

    #[wasm_bindgen(js_name = rowsJson)]
    pub fn rows_json(&self) -> Result<String, JsValue> {
        let model = self.inner.lock().map_err(js_err)?;
        encode(&model.rows)
    }
}

/// Presenter contract version shared by Web/Android/iOS.
#[wasm_bindgen(js_name = presenterContractVersion)]
pub fn presenter_contract_version() -> u32 {
    berry_client_kernel::presenters::PRESENTER_CONTRACT_VERSION
}

/// `SidebarViewModel` JSON from `SidebarSessionRow[]` + optional `SidebarParams`.
#[wasm_bindgen(js_name = sidebarViewJson)]
pub fn sidebar_view_json(rows_json: &str, params_json: Option<String>) -> Result<String, JsValue> {
    api::sidebar_view_json(rows_json, params_json.as_deref()).map_err(js_err)
}

/// Route a DeepLink URL (optional session/request fallbacks).
#[wasm_bindgen(js_name = pushRouteJson)]
pub fn push_route_json(
    url: &str,
    session_id: Option<String>,
    request_id: Option<String>,
) -> Result<String, JsValue> {
    api::push_route_json(url, session_id.as_deref(), request_id.as_deref()).map_err(js_err)
}
