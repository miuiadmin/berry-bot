//! Pure JSON entry points shared by the Wasm and UniFFI bindings.
//!
//! Each function takes wire-shaped JSON (the same camelCase shapes the core
//! already uses), parses the strongly-typed protocol / view-model structs and
//! returns the presenter JSON. Invalid input returns an `Err(String)` and
//! never panics.

use berry_protocol::flavors::AgentCapabilities;
use berry_protocol::{DraftDto, ModelInfo};
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::client::OutboxEntry;
use crate::state::StateChange;
use crate::view::SessionView;

use super::{
    ComposerCapabilityModel, DraftsOutboxPresenter, InteractionPresenter, PushDecoder,
    SidebarParams, SidebarSessionRow, SidebarViewModel, TimelinePatch, TimelineRenderModel,
    TurnView, route_deep_link,
};

fn parse_json<T: DeserializeOwned>(raw: &str, what: &str) -> Result<T, String> {
    serde_json::from_str(raw).map_err(|err| format!("invalid {what} JSON: {err}"))
}

fn parse_optional_json<T: DeserializeOwned>(
    raw: Option<&str>,
    what: &str,
) -> Result<Vec<T>, String> {
    match raw.map(str::trim) {
        None | Some("") | Some("null") => Ok(Vec::new()),
        Some(text) => parse_json(text, what),
    }
}

fn encode<T: Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|err| err.to_string())
}

/// Full timeline model JSON (`TimelineRenderModel`) for a `SessionView`.
pub fn timeline_model_json(
    session_view_json: &str,
    max_rows: Option<usize>,
) -> Result<String, String> {
    let view: SessionView = parse_json(session_view_json, "SessionView")?;
    let model = TimelineRenderModel::from_view(&view, max_rows);
    encode(&model)
}

/// Decode a `StateChange[]` JSON array.
pub fn parse_changes(changes_json: &str) -> Result<Vec<StateChange>, String> {
    parse_json(changes_json, "StateChange[]")
}

/// Apply one reducer step (`SessionView` after the event + its `StateChange[]`)
/// to an existing model and return the incremental patch.
pub fn timeline_patch_step(
    model: &mut TimelineRenderModel,
    session_view_json: &str,
    changes_json: &str,
) -> Result<TimelinePatch, String> {
    let view: SessionView = parse_json(session_view_json, "SessionView")?;
    let changes = parse_changes(changes_json)?;
    Ok(model.apply_changes(&view, &changes))
}

/// Sidebar view model JSON from `SidebarSessionRow[]` + `SidebarParams`.
pub fn sidebar_view_json(rows_json: &str, params_json: Option<&str>) -> Result<String, String> {
    let rows: Vec<SidebarSessionRow> = parse_json(rows_json, "SidebarSessionRow[]")?;
    let params: SidebarParams = match params_json.map(str::trim) {
        None | Some("") | Some("null") => SidebarParams::default(),
        Some(text) => parse_json(text, "SidebarParams")?,
    };
    encode(&SidebarViewModel::build(&rows, &params))
}

/// Composer capability model JSON from a `SessionView`, optional `ModelInfo[]`
/// and optional `AgentCapabilities`.
pub fn composer_view_json(
    session_view_json: &str,
    models_json: Option<&str>,
    capabilities_json: Option<&str>,
) -> Result<String, String> {
    let view: SessionView = parse_json(session_view_json, "SessionView")?;
    let models: Vec<ModelInfo> = parse_optional_json(models_json, "ModelInfo[]")?;
    let capabilities: Option<AgentCapabilities> = match capabilities_json.map(str::trim) {
        None | Some("") | Some("null") => None,
        Some(text) => Some(parse_json(text, "AgentCapabilities")?),
    };
    let model = ComposerCapabilityModel::from_view(&view, &models, capabilities.as_ref());
    encode(&model)
}

/// Interaction cards JSON from a `SessionView`.
pub fn interaction_view_json(session_view_json: &str) -> Result<String, String> {
    let view: SessionView = parse_json(session_view_json, "SessionView")?;
    encode(&InteractionPresenter::from_view(&view))
}

/// Drafts + outbox + turn/wait JSON from a `SessionView`, `DraftDto[]` and
/// `OutboxEntry[]`.
pub fn drafts_outbox_json(
    session_view_json: &str,
    drafts_json: Option<&str>,
    outbox_json: Option<&str>,
    now: Option<i64>,
) -> Result<String, String> {
    let view: SessionView = parse_json(session_view_json, "SessionView")?;
    let drafts: Vec<DraftDto> = parse_optional_json(drafts_json, "DraftDto[]")?;
    let outbox: Vec<OutboxEntry> = parse_optional_json(outbox_json, "OutboxEntry[]")?;
    let presenter = DraftsOutboxPresenter::from_view(&view, &drafts, &outbox, now);
    encode(&presenter)
}

/// Turn / queue / wait view JSON from a `SessionView` and optional clock.
pub fn turn_view_json(session_view_json: &str, now: Option<i64>) -> Result<String, String> {
    let view: SessionView = parse_json(session_view_json, "SessionView")?;
    encode(&TurnView::from_view(&view, now))
}

/// Decode a `berry-push-v1` envelope (Base64 key + Base64 envelope) and
/// resolve its DeepLink route: `{payload, route}`.
pub fn push_decode_json(key_base64: &str, envelope_base64: &str) -> Result<String, String> {
    let decoder = PushDecoder::from_base64(key_base64).map_err(|err| err.to_string())?;
    let decoded = decoder
        .decode(envelope_base64)
        .map_err(|err| err.to_string())?;
    encode(&decoded)
}

/// Route a DeepLink URL (with optional session/request fallbacks).
pub fn push_route_json(
    url: &str,
    session_id: Option<&str>,
    request_id: Option<&str>,
) -> Result<String, String> {
    encode(&route_deep_link(url, session_id, request_id))
}
