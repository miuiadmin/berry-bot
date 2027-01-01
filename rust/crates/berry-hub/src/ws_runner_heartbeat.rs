//! `runner.heartbeat`: liveness plus the periodic host-health snapshot.

use berry_protocol::RunnerHello;
use berry_store::NewMachine;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::state::AppState;
use crate::ws_util::{rpc_error, rpc_result, send_value};

/// Merge capabilities reported by a heartbeat into the machine's stored ones.
/// A heartbeat only sends what changed (today: `hostHealth`), so existing
/// keys (agents, workspaceRoots, buildSha256, ...) must survive.
fn merge_machine_capabilities(existing: Option<Value>, incoming: Option<Value>) -> Option<Value> {
    match (existing, incoming) {
        (Some(Value::Object(mut base)), Some(Value::Object(update))) => {
            for (key, value) in update {
                base.insert(key, value);
            }
            Some(Value::Object(base))
        }
        (_, Some(incoming)) => Some(incoming),
        (existing, None) => existing,
    }
}

pub(crate) async fn handle_heartbeat(
    state: &AppState,
    machine_id: &mut Option<String>,
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    params: Value,
) -> bool {
    let hb: Option<RunnerHello> = serde_json::from_value(params).ok();
    let mid = machine_id
        .clone()
        .or_else(|| hb.as_ref().map(|h| h.machine_id.clone()));
    let Some(mid) = mid else {
        return match id {
            Some(id) => {
                send_value(
                    out_tx,
                    &rpc_error(
                        &id,
                        "not_registered",
                        "runner.hello required before heartbeat",
                    ),
                )
                .await
            }
            None => true,
        };
    };

    let existing = state.store.get_machine(&mid).await.ok().flatten();
    let namespace = hb
        .as_ref()
        .and_then(|h| h.namespace.clone())
        .or_else(|| existing.as_ref().map(|m| m.namespace.clone()))
        .unwrap_or_else(|| "default".to_string());
    let incoming_capabilities = hb
        .as_ref()
        .and_then(|h| h.capabilities.as_ref())
        .and_then(|capabilities| serde_json::to_value(capabilities).ok());
    let capabilities_updated = incoming_capabilities.is_some();
    let capabilities = merge_machine_capabilities(
        existing.as_ref().and_then(|m| m.capabilities.clone()),
        incoming_capabilities,
    );
    let new_machine = NewMachine {
        id: mid.clone(),
        namespace: Some(namespace.clone()),
        name: existing.as_ref().and_then(|m| m.name.clone()),
        runner_version: hb
            .as_ref()
            .and_then(|h| h.runner_version.clone())
            .or_else(|| existing.as_ref().and_then(|m| m.runner_version.clone())),
        capabilities,
        online: true,
    };
    if let Err(err) = state.store.upsert_machine(new_machine).await {
        tracing::warn!(error = %err, machine_id = %mid, "failed to upsert machine on heartbeat");
    }
    if capabilities_updated {
        // A heartbeat that carries capabilities (hostHealth) changed what the
        // machine list shows: tell watchers to re-read the machines query.
        crate::list_changes::notify_machine_changed(
            state,
            &namespace,
            &mid,
            "online",
            "machine.health",
        )
        .await;
    }
    // A heartbeat may repeat the capabilities: keep what the routing handle
    // believes the runner can run in step with them.
    if let Some(agents) =
        crate::availability::advertised_agents(hb.as_ref().and_then(|h| h.capabilities.as_ref()))
    {
        let mut guard = state.runners.write().await;
        if let Some(handle) = guard.get_mut(&mid) {
            handle.agents = Some(agents);
        }
    }

    match id {
        Some(id) => send_value(out_tx, &rpc_result(&id, json!({"ok": true}))).await,
        None => true,
    }
}

#[cfg(test)]
mod heartbeat_capability_tests {
    use super::merge_machine_capabilities;
    use serde_json::json;

    #[test]
    fn heartbeat_host_health_merges_into_existing_capabilities() {
        let existing = json!({
            "workspaceRoots": ["/work"],
            "buildSha256": "abc",
            "hostHealth": { "capturedAt": 1 }
        });
        let incoming = json!({ "hostHealth": { "capturedAt": 2, "cpuPercent": 12.5 } });
        let merged = merge_machine_capabilities(Some(existing), Some(incoming)).unwrap();
        assert_eq!(merged["workspaceRoots"], json!(["/work"]));
        assert_eq!(merged["buildSha256"], json!("abc"));
        assert_eq!(merged["hostHealth"]["capturedAt"], json!(2));
        assert_eq!(merged["hostHealth"]["cpuPercent"], json!(12.5));
        assert_eq!(
            merge_machine_capabilities(Some(json!({"a": 1})), None).unwrap(),
            json!({"a": 1})
        );
        assert_eq!(
            merge_machine_capabilities(None, Some(json!({"a": 1}))).unwrap(),
            json!({"a": 1})
        );
    }
}
