//! W1-07 presenters + strongly-typed incremental `TimelinePatch` for UniFFI.
//!
//! Kept in its own module so `src/lib.rs` stays under the A3 1,500-line
//! production ratchet; re-exported from the crate root.

use std::sync::Arc;

use berry_client_kernel::presenters::TimelinePatchOp;

use crate::{ClientFfiError, parse_json, semantic_error};

// ---------------------------------------------------------------------------
// W1-07 presenters + strongly-typed incremental TimelinePatch
// ---------------------------------------------------------------------------

/// Presenter contract version shared by Web/Android/iOS.
#[uniffi::export]
pub fn presenter_contract_version() -> u32 {
    berry_client_kernel::presenters::PRESENTER_CONTRACT_VERSION
}

/// Full `TimelineRenderModel` JSON for a `SessionView` JSON.
#[uniffi::export]
pub fn presenter_timeline_model_json(
    session_view_json: String,
    max_rows: Option<u32>,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::presenters::api::timeline_model_json(
        &session_view_json,
        max_rows.map(|rows| rows as usize),
    )
    .map_err(semantic_error)
}

/// `SidebarViewModel` JSON from `SidebarSessionRow[]` + optional `SidebarParams`.
#[uniffi::export]
pub fn presenter_sidebar_json(
    rows_json: String,
    params_json: Option<String>,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::presenters::api::sidebar_view_json(&rows_json, params_json.as_deref())
        .map_err(semantic_error)
}

/// `ComposerCapabilityModel` JSON from a `SessionView` + optional models /
/// capabilities.
#[uniffi::export]
pub fn presenter_composer_json(
    session_view_json: String,
    models_json: Option<String>,
    capabilities_json: Option<String>,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::presenters::api::composer_view_json(
        &session_view_json,
        models_json.as_deref(),
        capabilities_json.as_deref(),
    )
    .map_err(semantic_error)
}

/// `InteractionPresenter` JSON from a `SessionView`.
#[uniffi::export]
pub fn presenter_interaction_json(session_view_json: String) -> Result<String, ClientFfiError> {
    berry_client_kernel::presenters::api::interaction_view_json(&session_view_json)
        .map_err(semantic_error)
}

/// `DraftsOutboxPresenter` JSON from a `SessionView` + optional drafts/outbox.
#[uniffi::export]
pub fn presenter_drafts_outbox_json(
    session_view_json: String,
    drafts_json: Option<String>,
    outbox_json: Option<String>,
    now: Option<i64>,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::presenters::api::drafts_outbox_json(
        &session_view_json,
        drafts_json.as_deref(),
        outbox_json.as_deref(),
        now,
    )
    .map_err(semantic_error)
}

/// `TurnView` / `PromptWaitView` JSON from a `SessionView`.
#[uniffi::export]
pub fn presenter_turn_view_json(
    session_view_json: String,
    now: Option<i64>,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::presenters::api::turn_view_json(&session_view_json, now)
        .map_err(semantic_error)
}

/// Decode one `berry-push-v1` envelope: `{payload, route}` JSON.
#[uniffi::export]
pub fn presenter_push_decode_json(
    key_base64: String,
    envelope_base64: String,
) -> Result<String, ClientFfiError> {
    berry_client_native::push_decode_json(&key_base64, &envelope_base64).map_err(semantic_error)
}

/// Route a DeepLink URL (optional session/request fallbacks).
#[uniffi::export]
pub fn presenter_push_route_json(
    url: String,
    session_id: Option<String>,
    request_id: Option<String>,
) -> Result<String, ClientFfiError> {
    berry_client_kernel::presenters::api::push_route_json(
        &url,
        session_id.as_deref(),
        request_id.as_deref(),
    )
    .map_err(semantic_error)
}

/// Strongly-typed incremental `TimelinePatch` crossing UniFFI (one streaming
/// delta or one changed card — never the whole tree).
#[derive(Debug, Clone, uniffi::Record)]
pub struct TimelinePatchFfi {
    pub session_id: String,
    pub epoch: i64,
    pub head_seq: i64,
    pub resync: bool,
    pub ops: Vec<TimelinePatchOpFfi>,
}

/// One strongly-typed incremental timeline operation crossing UniFFI.
#[derive(Debug, Clone, uniffi::Enum)]
pub enum TimelinePatchOpFfi {
    AppendText {
        row_key: String,
        delta: String,
        offset: u64,
        revision: u64,
        row_hash: String,
    },
    UpsertItem {
        row_key: String,
        row_hash: String,
        item_json: String,
    },
    RemoveItem {
        row_key: String,
    },
    ToolInline {
        row_key: String,
        call_id: String,
        row_hash: String,
        item_json: String,
    },
    Streaming {
        row_key: String,
        stream_id: Option<String>,
        row_hash: String,
        item_json: String,
    },
    Usage {
        usage_json: Option<String>,
        rate_limit_json: Option<String>,
        round_summary_json: Option<String>,
    },
    Status {
        status_json: String,
    },
    Reset {
        epoch: i64,
        reason: Option<String>,
    },
}

fn optional_json(value: &impl serde::Serialize) -> Result<Option<String>, ClientFfiError> {
    Ok(Some(serde_json::to_string(value)?))
}

fn timeline_patch_to_ffi(
    patch: berry_client_kernel::presenters::TimelinePatch,
) -> Result<TimelinePatchFfi, ClientFfiError> {
    let mut ops = Vec::with_capacity(patch.ops.len());
    for op in patch.ops {
        let mapped = match op {
            TimelinePatchOp::AppendText {
                row_key,
                delta,
                offset,
                revision,
                row_hash,
            } => TimelinePatchOpFfi::AppendText {
                row_key,
                delta,
                offset,
                revision,
                row_hash,
            },
            TimelinePatchOp::UpsertItem { item } => TimelinePatchOpFfi::UpsertItem {
                row_key: item.row_key.clone(),
                row_hash: item.row_hash.clone(),
                item_json: serde_json::to_string(&item)?,
            },
            TimelinePatchOp::RemoveItem { row_key } => TimelinePatchOpFfi::RemoveItem { row_key },
            TimelinePatchOp::ToolInline { call_id, item } => TimelinePatchOpFfi::ToolInline {
                row_key: item.row_key.clone(),
                call_id,
                row_hash: item.row_hash.clone(),
                item_json: serde_json::to_string(&item)?,
            },
            TimelinePatchOp::Streaming { item } => TimelinePatchOpFfi::Streaming {
                row_key: item.row_key.clone(),
                stream_id: item.stream_id.clone(),
                row_hash: item.row_hash.clone(),
                item_json: serde_json::to_string(&item)?,
            },
            TimelinePatchOp::Usage {
                usage,
                rate_limit,
                round_summary,
            } => TimelinePatchOpFfi::Usage {
                usage_json: match &usage {
                    Some(value) => optional_json(value)?,
                    None => None,
                },
                rate_limit_json: match &rate_limit {
                    Some(value) => optional_json(value)?,
                    None => None,
                },
                round_summary_json: match &round_summary {
                    Some(value) => optional_json(value)?,
                    None => None,
                },
            },
            TimelinePatchOp::Status { status } => TimelinePatchOpFfi::Status {
                status_json: serde_json::to_string(&status)?,
            },
            TimelinePatchOp::Reset { epoch, reason } => TimelinePatchOpFfi::Reset { epoch, reason },
        };
        ops.push(mapped);
    }
    Ok(TimelinePatchFfi {
        session_id: patch.session_id,
        epoch: patch.epoch,
        head_seq: patch.head_seq,
        resync: patch.resync,
        ops,
    })
}

/// Stateful incremental timeline presenter for UniFFI consumers: construct
/// with the session's initial `SessionView` JSON, then call `apply` after each
/// reducer step to receive a strongly-typed [`TimelinePatchFfi`].
#[derive(uniffi::Object)]
pub struct TimelinePresenterFfi {
    inner: std::sync::Mutex<berry_client_kernel::TimelineRenderModel>,
}

#[uniffi::export]
impl TimelinePresenterFfi {
    #[uniffi::constructor]
    pub fn new(
        session_view_json: String,
        max_rows: Option<u32>,
    ) -> Result<Arc<Self>, ClientFfiError> {
        let view: berry_client_kernel::SessionView = parse_json(&session_view_json, "SessionView")?;
        Ok(Arc::new(Self {
            inner: std::sync::Mutex::new(berry_client_kernel::TimelineRenderModel::from_view(
                &view,
                max_rows.map(|rows| rows as usize),
            )),
        }))
    }

    pub fn apply(
        &self,
        session_view_json: String,
        changes_json: String,
    ) -> Result<TimelinePatchFfi, ClientFfiError> {
        let mut model = self
            .inner
            .lock()
            .map_err(|_| ClientFfiError::message("timeline presenter lock poisoned"))?;
        let patch = berry_client_kernel::presenters::api::timeline_patch_step(
            &mut model,
            &session_view_json,
            &changes_json,
        )
        .map_err(semantic_error)?;
        timeline_patch_to_ffi(patch)
    }

    pub fn snapshot_json(&self) -> Result<String, ClientFfiError> {
        let model = self
            .inner
            .lock()
            .map_err(|_| ClientFfiError::message("timeline presenter lock poisoned"))?;
        model.snapshot_json().map_err(semantic_error)
    }

    pub fn rows_json(&self) -> Result<String, ClientFfiError> {
        let model = self
            .inner
            .lock()
            .map_err(|_| ClientFfiError::message("timeline presenter lock poisoned"))?;
        Ok(serde_json::to_string(&model.rows)?)
    }
}
