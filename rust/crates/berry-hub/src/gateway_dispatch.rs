//! Dispatching each Agent Runtime's bound model channels to its embedded
//! gateway (`2.2-W1-08` / P10).
//!
//! The hub keeps every channel's key sealed. Each runtime gets — over its
//! runner connection (`hub.gateway.configure`) — exactly the routes of the
//! channels bound to it, key included, so the upstream connection is always
//! made by that runtime's own loopback gateway (`127.0.0.1:18790`). The hub
//! itself never connects to an upstream model gateway.

use std::time::Duration;

use berry_protocol::{
    GatewayConfigureParams, GatewayConfigureResponse, GatewayRouteConfig, ModelCatalogSource,
    RELAY_AGENTS, methods,
};

use crate::model_catalog::Snapshot;
use crate::state::{AppState, RunnerHandle};

/// How long a runtime has to apply its gateway routes.
pub const CONFIGURE_TIMEOUT: Duration = Duration::from_secs(15);

/// The upstream protocol a channel speaks: its first configured facet's
/// protocol (`dsh` route protocol, else Codex protocol, else Anthropic).
pub fn upstream_protocol(source: &ModelCatalogSource) -> String {
    if source.dsh.is_some() {
        source.dsh_protocol().to_string()
    } else if source.codex.is_some() {
        source.codex_protocol().to_string()
    } else {
        "anthropic-messages".to_string()
    }
}

/// The runtime that serves `source`: its explicit binding, else (for sources
/// from builds before the binding existed) its relay pin, loopback machine,
/// or the machine whose agent setup holds it. `None` means no runtime can be
/// dispatched this channel until the owner binds one.
pub fn effective_serving_runtime(snap: &Snapshot, source: &ModelCatalogSource) -> Option<String> {
    for candidate in [
        source.serving_runtime_id.as_deref(),
        source.relay_machine_id.as_deref(),
        source.machine_id.as_deref(),
    ] {
        if let Some(id) = candidate.map(str::trim).filter(|id| !id.is_empty()) {
            return Some(id.to_string());
        }
    }
    snap.machines.iter().find_map(|machine| {
        RELAY_AGENTS
            .iter()
            .any(|agent| {
                machine
                    .record
                    .held_here(agent)
                    .iter()
                    .any(|source_id| source_id == &source.id)
            })
            .then(|| machine.machine_id.clone())
    })
}

/// The routes `runtime_id`'s embedded gateway should serve at `snapshot`.
pub fn routes_for_runtime(
    state: &AppState,
    snapshot: &Snapshot,
    runtime_id: &str,
) -> Vec<GatewayRouteConfig> {
    routes_with_key_provider(snapshot, runtime_id, &|source_id| {
        state.model_catalog.open_key(snapshot, source_id)
    })
}

/// [`routes_for_runtime`] with the key lookup passed in (so it can be tested
/// without a hub state).
///
/// Direct routes come first: channels this runtime serves (`servingRuntimeId`)
/// carry their upstream address and key. After them come relay routes: every
/// model of a channel served by another runtime (or a legacy source the hub
/// can fall back to), with no key, so this runtime's gateway can forward the
/// call to the hub relay with the caller's session token. This runtime's own
/// channels win a same-name tie.
pub(crate) fn routes_with_key_provider(
    snapshot: &Snapshot,
    runtime_id: &str,
    key_for: &dyn Fn(&str) -> Option<Vec<u8>>,
) -> Vec<GatewayRouteConfig> {
    if snapshot.disabled {
        return Vec::new();
    }
    let mut direct = Vec::new();
    let mut relay = Vec::new();
    for entry in &snapshot.sources {
        let source = &entry.source;
        if source.disabled {
            continue;
        }
        let base_url = source.base_url.trim();
        let serving = effective_serving_runtime(snapshot, source);
        let channel = source
            .dsh
            .as_ref()
            .and_then(|dsh| dsh.route_name.clone())
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| source.name.clone());
        let protocol = upstream_protocol(source);
        let direct_here = serving.as_deref() == Some(runtime_id);
        let api_key = if direct_here {
            if base_url.is_empty()
                || crate::model_catalog::ModelCatalog::is_embedded_gateway_url(base_url)
            {
                None
            } else {
                key_for(&source.id)
                    .and_then(|key| String::from_utf8(key).ok())
                    .filter(|key| !key.is_empty())
            }
        } else {
            None
        };
        let relay_here = !direct_here && serving.is_some() && source.has_key;
        if !direct_here && !relay_here {
            continue;
        }
        if direct_here && api_key.is_none() {
            continue;
        }
        for row in &snapshot.models {
            if row.source_id != source.id || row.missing == Some(true) {
                continue;
            }
            let model = row.model.trim();
            if model.is_empty() {
                continue;
            }
            if direct_here {
                direct.push(GatewayRouteConfig {
                    model: model.to_string(),
                    source_id: source.id.clone(),
                    channel: channel.clone(),
                    upstream_protocol: protocol.clone(),
                    base_url: Some(base_url.to_string()),
                    api_key: api_key.clone(),
                    upstream_model: None,
                    relay_via_hub: false,
                    relay_agent: None,
                });
            } else if relay_here {
                let relay_agent = row
                    .agents
                    .iter()
                    .find(|agent| source.serves(agent))
                    .cloned()
                    .or_else(|| {
                        RELAY_AGENTS
                            .iter()
                            .find(|agent| source.serves(agent))
                            .map(|agent| (*agent).to_string())
                    });
                relay.push(GatewayRouteConfig {
                    model: model.to_string(),
                    source_id: source.id.clone(),
                    channel: channel.clone(),
                    upstream_protocol: protocol.clone(),
                    base_url: None,
                    api_key: None,
                    upstream_model: None,
                    relay_via_hub: true,
                    relay_agent,
                });
            }
        }
    }
    direct.extend(relay);
    direct
}

/// Push the runtime's routes to its connected runner and await the answer.
pub async fn configure_runtime(
    state: &AppState,
    handle: &RunnerHandle,
    runtime_id: &str,
) -> Result<GatewayConfigureResponse, String> {
    let snapshot = state.model_catalog.snapshot().await;
    let params = GatewayConfigureParams {
        runtime_id: runtime_id.to_string(),
        revision: snapshot.revision,
        relay_token: state.model_catalog.gateway_relay_token(runtime_id),
        relay_base_url: state.model_catalog.relay_url_base(),
        routes: routes_for_runtime(state, &snapshot, runtime_id),
    };
    let params = serde_json::to_value(params).map_err(|err| err.to_string())?;
    let answer = crate::state::runner_request(
        state,
        handle,
        methods::HUB_GATEWAY_CONFIGURE,
        params,
        CONFIGURE_TIMEOUT,
    )
    .await
    .map_err(|err| err.message)?;
    serde_json::from_value(answer).map_err(|err| format!("bad-answer: {err}"))
}

/// Push to one runtime in the background (after its setup is collected, or
/// after the owner rebound a channel).
pub fn push_runtime_in_background(state: &AppState, runtime_id: &str) {
    let state = state.clone();
    let runtime_id = runtime_id.to_string();
    tokio::spawn(async move {
        for handle in handles_for_runtime(&state, &runtime_id).await {
            if !handle.gateway_routes {
                continue;
            }
            match configure_runtime(&state, &handle, &runtime_id).await {
                Ok(answer) => tracing::debug!(
                    runtime_id = %runtime_id,
                    conn_id = handle.conn_id,
                    role = %handle.role,
                    revision = answer.revision,
                    routes = answer.applied,
                    "gateway routes dispatched"
                ),
                Err(message) => tracing::warn!(
                    runtime_id = %runtime_id,
                    conn_id = handle.conn_id,
                    role = %handle.role,
                    error = %message,
                    "gateway routes could not be dispatched"
                ),
            }
        }
    });
}

/// Active, candidate and draining connections of one runtime (`P12` key
/// rotation must reach a draining generation too, so revoked keys are not
/// kept alive by in-flight turns).
async fn handles_for_runtime(state: &AppState, runtime_id: &str) -> Vec<RunnerHandle> {
    let mut handles = Vec::new();
    if let Some(handle) = state.runners.read().await.get(runtime_id).cloned() {
        handles.push(handle);
    }
    if let Some(handle) = state
        .candidate_runners
        .read()
        .await
        .get(runtime_id)
        .cloned()
    {
        handles.push(handle);
    }
    if let Some(list) = state.draining_runners.read().await.get(runtime_id) {
        handles.extend(list.iter().cloned());
    }
    handles
}

/// Push fresh routes to every connected runtime that takes them (after a
/// catalog change: source created/updated/removed, key changed, models
/// added/removed).
pub fn refresh_in_background(state: &AppState) {
    let state = state.clone();
    tokio::spawn(async move {
        let mut handles: Vec<(String, RunnerHandle)> = Vec::new();
        for (id, handle) in state.runners.read().await.iter() {
            if handle.gateway_routes {
                handles.push((id.clone(), handle.clone()));
            }
        }
        for (id, handle) in state.candidate_runners.read().await.iter() {
            if handle.gateway_routes {
                handles.push((id.clone(), handle.clone()));
            }
        }
        for (id, list) in state.draining_runners.read().await.iter() {
            for handle in list {
                if handle.gateway_routes {
                    handles.push((id.clone(), handle.clone()));
                }
            }
        }
        for (runtime_id, handle) in handles {
            if let Err(message) = configure_runtime(&state, &handle, &runtime_id).await {
                tracing::warn!(
                    runtime_id = %runtime_id,
                    error = %message,
                    "gateway routes could not be dispatched"
                );
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model_catalog::{Snapshot, SourceEntry};
    use berry_protocol::{CatalogSourceClaude, ModelCatalogModel, ModelCatalogSource};

    fn source(id: &str, serving: Option<&str>, relay: Option<&str>) -> ModelCatalogSource {
        ModelCatalogSource {
            id: id.to_string(),
            name: id.to_string(),
            base_url: "https://gw.example.com".to_string(),
            machine_id: None,
            relay_machine_id: relay.map(str::to_string),
            serving_runtime_id: serving.map(str::to_string),
            former_ids: Vec::new(),
            claude_former_ids: Vec::new(),
            dsh_former_ids: Vec::new(),
            dsh_route: None,
            claude: Some(CatalogSourceClaude {
                auth_env_name: "ANTHROPIC_AUTH_TOKEN".to_string(),
                fast_model: None,
                context_1m: false,
                extra: Default::default(),
            }),
            dsh: None,
            codex: None,
            disabled: false,
            discovered_at: None,
            has_key: true,
            backup_source_id: None,
            extra: Default::default(),
        }
    }

    fn entry(source: ModelCatalogSource) -> SourceEntry {
        SourceEntry {
            source,
            sealed_key: None,
            created_at: 0,
        }
    }

    fn model(id: &str, source_id: &str, name: &str, missing: bool) -> ModelCatalogModel {
        ModelCatalogModel {
            id: id.to_string(),
            source_id: source_id.to_string(),
            model: name.to_string(),
            agents: vec!["claude".to_string()],
            shown_in_picker: true,
            missing: missing.then_some(true),
            ..Default::default()
        }
    }

    #[test]
    fn serving_runtime_prefers_explicit_then_relay_then_machine() {
        let snap = Snapshot::default();
        assert_eq!(
            effective_serving_runtime(&snap, &source("s1", Some("m-a"), Some("m-b"))),
            Some("m-a".to_string())
        );
        assert_eq!(
            effective_serving_runtime(&snap, &source("s1", None, Some("m-b"))),
            Some("m-b".to_string())
        );
        assert_eq!(
            effective_serving_runtime(&snap, &source("s1", None, None)),
            None
        );
    }

    #[test]
    fn protocols_follow_the_configured_facet() {
        let mut src = source("s1", None, None);
        assert_eq!(upstream_protocol(&src), "anthropic-messages");
        src.codex = Some(Default::default());
        assert_eq!(upstream_protocol(&src), "openai-responses");
        src.dsh = Some(berry_protocol::CatalogSourceDsh {
            protocol: Some("openai-completions".to_string()),
            ..Default::default()
        });
        assert_eq!(upstream_protocol(&src), "openai-completions");
    }

    #[test]
    fn routes_hold_only_the_runtime_channels_with_their_key() {
        let mut snap = Snapshot {
            revision: 7,
            ..Default::default()
        };
        snap.sources.push(entry(source("src_a", Some("m-a"), None)));
        snap.sources.push(entry(source("src_b", Some("m-b"), None)));
        let mut disabled = source("src_c", Some("m-a"), None);
        disabled.disabled = true;
        snap.sources.push(entry(disabled));
        snap.models.push(model("m1", "src_a", "glm-5.4", false));
        snap.models.push(model("m2", "src_a", "gone", true));
        snap.models.push(model("m3", "src_b", "gpt-5.5", false));
        snap.models.push(model("m4", "src_c", "hidden", false));
        let keys = |id: &str| match id {
            "src_a" => Some(b"sk-a".to_vec()),
            "src_b" => Some(b"sk-b".to_vec()),
            _ => None,
        };
        let routes = routes_with_key_provider(&snap, "m-a", &keys);
        assert_eq!(routes.len(), 2, "direct src_a + relay src_b: {routes:?}");
        let direct = &routes[0];
        assert_eq!(direct.model, "glm-5.4");
        assert_eq!(direct.source_id, "src_a");
        assert_eq!(direct.upstream_protocol, "anthropic-messages");
        assert_eq!(direct.base_url.as_deref(), Some("https://gw.example.com"));
        assert_eq!(direct.api_key.as_deref(), Some("sk-a"));
        assert!(!direct.relay_via_hub);
        let remote = &routes[1];
        assert_eq!(remote.source_id, "src_b");
        assert_eq!(remote.model, "gpt-5.5");
        assert!(remote.relay_via_hub);
        assert_eq!(remote.relay_agent.as_deref(), Some("claude"));
        assert!(remote.api_key.is_none());
        assert!(remote.base_url.is_none());
        let other = routes_with_key_provider(&snap, "m-b", &keys);
        assert!(other.iter().any(|route| route.source_id == "src_b"
            && !route.relay_via_hub
            && route.api_key.as_deref() == Some("sk-b")));
        assert!(other.iter().any(|route| route.source_id == "src_a"
            && route.relay_via_hub
            && route.api_key.is_none()));
        let mut off = snap.clone();
        off.disabled = true;
        assert!(routes_with_key_provider(&off, "m-a", &keys).is_empty());
        // A runtime whose own key is absent gets no direct route; relay routes
        // to other runtimes do not depend on this runtime opening the key.
        let no_keys: Vec<_> = routes_with_key_provider(&snap, "m-a", &|_| None)
            .into_iter()
            .filter(|route| route.source_id == "src_a")
            .collect();
        assert!(no_keys.is_empty());
    }

    #[test]
    fn routes_fall_back_to_the_machine_holding_a_legacy_source() {
        let mut snap = Snapshot::default();
        snap.sources.push(entry(source("src_legacy", None, None)));
        snap.models
            .push(model("m1", "src_legacy", "glm-5.4", false));
        let mut machine = berry_store::CatalogMachineRow {
            machine_id: "m-a".to_string(),
            record: Default::default(),
            updated_at: 0,
        };
        machine.record.dsh = Some(berry_protocol::MachineDsh {
            own_routes: vec![berry_protocol::MachineDshRoute {
                route_id: "super".to_string(),
                source_id: Some("src_legacy".to_string()),
                ..Default::default()
            }],
            ..Default::default()
        });
        snap.machines.push(machine);
        let routes = routes_with_key_provider(&snap, "m-a", &|_| Some(b"sk".to_vec()));
        assert_eq!(routes.len(), 1);
        assert_eq!(routes[0].source_id, "src_legacy");
    }
}
