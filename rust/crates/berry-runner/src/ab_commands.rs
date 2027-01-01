//! Runner-side handling of A/B control frames (`P12`): `hub.drain` and
//! `hub.cutover`. Kept out of `ws_commands.rs` to stay within its monolith cap.

use std::sync::Arc;

use berry_protocol::{HubCutoverParams, HubCutoverResponse, HubDrainParams, RpcError};
use serde_json::{Value, json};

use crate::ws::Shared;

/// `hub.drain` (hub -> retiring runner notification).
pub(crate) async fn handle_drain(params: Option<Value>, shared: &Arc<Shared>) {
    let _params: HubDrainParams =
        serde_json::from_value(params.unwrap_or(Value::Null)).unwrap_or_default();
    tracing::info!(
        slot = ?crate::ab::current_slot().map(|slot| slot.as_str()),
        generation = ?crate::ab::current_generation(),
        "hub.drain received: finishing in-flight turns then exiting this generation"
    );
    crate::ab::set_role(crate::ab::Role::Draining);
    shared.begin_drain();
}

/// `hub.resume` (hub -> generation returned to active after a failed cutover).
pub(crate) async fn handle_resume(shared: &Arc<Shared>) {
    crate::ab::set_role(crate::ab::Role::Active);
    shared.resume_active();
}

/// `hub.cutover` (hub -> candidate runner request): switch local `current`
/// slot, notify the shim and start the health confirmation window.
pub(crate) async fn handle_cutover(
    id: Option<String>,
    params: Option<Value>,
    shared: &Arc<Shared>,
) {
    let id = id.unwrap_or_default();
    let params = match serde_json::from_value::<HubCutoverParams>(params.unwrap_or(Value::Null)) {
        Ok(params) => params,
        Err(err) => {
            let reply = json!({
                "id": id,
                "error": RpcError::new("invalid_params", err.to_string())
            });
            if let Ok(text) = serde_json::to_string(&reply) {
                let _ = shared.outbox.send_raw(text).await;
            }
            return;
        }
    };
    let result = (|| -> Result<HubCutoverResponse, RpcError> {
        let slot = crate::ab::Slot::parse(&params.slot).ok_or_else(|| {
            RpcError::new("invalid_params", format!("unknown slot `{}`", params.slot))
        })?;
        let store = crate::ab::SlotStore::from_env()
            .map_err(|err| RpcError::new("upgrade_slot_failed", err))?;
        let state = store
            .record_cutover(slot, params.generation)
            .map_err(|err| RpcError::new("upgrade_cutover_failed", err))?;
        crate::ab::set_role(crate::ab::Role::Active);
        let _ = crate::ab::shim_notify(json!({
            "cmd": "promoted",
            "slot": slot.as_str(),
            "generation": params.generation,
        }));
        crate::ab::spawn_confirmation(slot, params.generation);
        Ok(HubCutoverResponse {
            ok: true,
            active_slot: state.active_slot.as_str().to_string(),
            active_generation: state.active_generation,
        })
    })();
    let reply = match result {
        Ok(response) => json!({"id": id, "result": response}),
        Err(err) => json!({"id": id, "error": err}),
    };
    if let Ok(text) = serde_json::to_string(&reply) {
        let _ = shared.outbox.send_raw(text).await;
    }
}
