//! W1-07 Presenter exports for the browser (`wasm-bindgen`): the six pure
//! Rust presenters plus a stateful incremental `TimelinePresenterWasm` that
//! streams [`TimelinePatch`] JSON instead of whole session trees.

use std::sync::Mutex;

use berry_client_core::presenters::api;
use berry_client_core::{SessionView, TimelineRenderModel};
use wasm_bindgen::prelude::*;

fn js_err(err: impl ToString) -> JsValue {
    JsValue::from_str(&err.to_string())
}

fn encode<T: serde::Serialize>(value: &T) -> Result<String, JsValue> {
    serde_json::to_string(value).map_err(js_err)
}

/// Stateful incremental timeline presenter: construct from the session's
/// initial `SessionView` JSON, then call `apply(sessionViewJson, changesJson)`
/// after each reducer step.
#[wasm_bindgen]
pub struct TimelinePresenterWasm {
    inner: Mutex<TimelineRenderModel>,
}

#[wasm_bindgen]
impl TimelinePresenterWasm {
    #[wasm_bindgen(constructor)]
    pub fn new(
        session_view_json: &str,
        max_rows: Option<u32>,
    ) -> Result<TimelinePresenterWasm, JsValue> {
        let view: SessionView = serde_json::from_str(session_view_json).map_err(js_err)?;
        Ok(TimelinePresenterWasm {
            inner: Mutex::new(TimelineRenderModel::from_view(
                &view,
                max_rows.map(|rows| rows as usize),
            )),
        })
    }

    /// Apply one reducer step and return the incremental `TimelinePatch` JSON.
    pub fn apply(&self, session_view_json: &str, changes_json: &str) -> Result<String, JsValue> {
        let mut model = self.inner.lock().map_err(js_err)?;
        let patch = api::timeline_patch_step(&mut model, session_view_json, changes_json)
            .map_err(js_err)?;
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
    berry_client_core::presenters::PRESENTER_CONTRACT_VERSION
}

/// Full `TimelineRenderModel` JSON for a `SessionView` JSON.
#[wasm_bindgen(js_name = timelineModelJson)]
pub fn timeline_model_json(
    session_view_json: &str,
    max_rows: Option<u32>,
) -> Result<String, JsValue> {
    api::timeline_model_json(session_view_json, max_rows.map(|rows| rows as usize)).map_err(js_err)
}

/// `SidebarViewModel` JSON from `SidebarSessionRow[]` + optional `SidebarParams`.
#[wasm_bindgen(js_name = sidebarViewJson)]
pub fn sidebar_view_json(rows_json: &str, params_json: Option<String>) -> Result<String, JsValue> {
    api::sidebar_view_json(rows_json, params_json.as_deref()).map_err(js_err)
}

/// `ComposerCapabilityModel` JSON from a `SessionView` + optional model catalog
/// + optional agent capabilities.
#[wasm_bindgen(js_name = composerViewJson)]
pub fn composer_view_json(
    session_view_json: &str,
    models_json: Option<String>,
    capabilities_json: Option<String>,
) -> Result<String, JsValue> {
    api::composer_view_json(
        session_view_json,
        models_json.as_deref(),
        capabilities_json.as_deref(),
    )
    .map_err(js_err)
}

/// `InteractionPresenter` JSON from a `SessionView`.
#[wasm_bindgen(js_name = interactionViewJson)]
pub fn interaction_view_json(session_view_json: &str) -> Result<String, JsValue> {
    api::interaction_view_json(session_view_json).map_err(js_err)
}

/// `DraftsOutboxPresenter` JSON from a `SessionView` + optional drafts/outbox.
#[wasm_bindgen(js_name = draftsOutboxJson)]
pub fn drafts_outbox_json(
    session_view_json: &str,
    drafts_json: Option<String>,
    outbox_json: Option<String>,
    now: Option<f64>,
) -> Result<String, JsValue> {
    api::drafts_outbox_json(
        session_view_json,
        drafts_json.as_deref(),
        outbox_json.as_deref(),
        now.map(|value| value as i64),
    )
    .map_err(js_err)
}

/// `TurnView` / `PromptWaitView` JSON from a `SessionView`.
#[wasm_bindgen(js_name = turnViewJson)]
pub fn turn_view_json(session_view_json: &str, now: Option<f64>) -> Result<String, JsValue> {
    api::turn_view_json(session_view_json, now.map(|value| value as i64)).map_err(js_err)
}

/// Decode one `berry-push-v1` envelope: `{payload, route}` JSON.
#[wasm_bindgen(js_name = pushDecodeJson)]
pub fn push_decode_json(key_base64: &str, envelope_base64: &str) -> Result<String, JsValue> {
    api::push_decode_json(key_base64, envelope_base64).map_err(js_err)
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
