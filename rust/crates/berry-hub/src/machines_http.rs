//! Machine registry & model-catalog HTTP endpoints (`GET /api/v1/machines`,
//! `GET /api/v1/machines/{id}`, `GET /api/v1/models`) extracted from `http.rs`
//! under Berry 2.0 monolith decomposition.

use std::collections::{HashMap, HashSet};

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::{Json, Router};
use berry_protocol::{ModelCatalogResponse, ModelInfo};
use berry_store::{MachineRow, RunnerBuildRow};
use serde::Serialize;
use serde_json::Value;

use crate::catalog::filter_models_for_agent;
use crate::error::ApiError;
use crate::http::{
    effective_namespace, fetch_session_for_caller, require_client, session_effort_from_metadata,
};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            berry_tools::routes::MACHINES,
            axum::routing::get(list_machines),
        )
        .route(
            "/api/v1/machines/{id}",
            axum::routing::get(get_machine).patch(crate::session_ops::patch_machine),
        )
        .route(
            "/api/v1/machines/{id}/recovery",
            axum::routing::get(get_machine_recovery),
        )
        .route(
            "/api/v1/machines/{id}/runner-tokens",
            axum::routing::delete(revoke_runner_tokens),
        )
        .route(
            "/api/v1/machines/{id}/runtime-tokens",
            axum::routing::delete(revoke_runner_tokens),
        )
        .route("/api/v1/models", axum::routing::get(list_models))
}

// ---------------------------------------------------------------------------
// Machines (runner registry)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MachineDto {
    id: String,
    namespace: String,
    name: Option<String>,
    runner_version: Option<String>,
    capabilities: Option<Value>,
    online_state: String,
    last_seen_at: Option<i64>,
    created_at: i64,
    updated_at: i64,
    /// The build the connected runner said it is on (`buildSha256` of its
    /// hello, resolved against `runner-builds`): what tells a fleet's state
    /// apart from the semver, which every build shares. Absent when the
    /// runner is away, named no hash, or runs a build the hub keeps no longer.
    #[serde(skip_serializing_if = "Option::is_none")]
    runner_build: Option<MachineBuildDto>,
    /// Runner host health snapshot (`capabilities.hostHealth`), or null when
    /// the runner has not reported it — never fabricated zeros (`2.2-W0-11`).
    health: Option<Value>,
    /// A/B runtime slot the connected runner announced in `runner.hello`
    /// (`a` | `b`, `P12`). Absent on legacy single-binary runners / offline.
    #[serde(skip_serializing_if = "Option::is_none")]
    slot: Option<String>,
    /// Monotonic generation of the active runtime slot (`P12`), when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    generation: Option<u64>,
    /// `active` | `candidate` | `draining` for the connected runtime, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<String>,
    /// In-flight turn-job leases held on this machine (`2.2-W1-03` ledger):
    /// absent when none — never fabricated zeros (`2.2-W0-11`).
    #[serde(skip_serializing_if = "Option::is_none")]
    lease: Option<MachineLeaseDto>,
    /// A `drain` upgrade holds the machine's new prompts for a moment so its
    /// runner can run dry (2026-12-30: the hold had no end, and a machine
    /// with one long turn took no message for an hour and a half). `true`
    /// while the hold lasts; `drainingUntil` says when it ends by itself.
    /// The prompts are queued, not lost, and go out then at the latest.
    pub(crate) draining: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) draining_until: Option<i64>,
    /// Static runner metadata (`host`, `platform`, `happyCliVersion`, ...).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) metadata: Option<Value>,
}

/// One row of `runner-builds` as a machine shows it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MachineBuildDto {
    id: String,
    platform: String,
    version: String,
    sha256: String,
}

/// In-flight turn leases on one machine: how many jobs currently hold a
/// machine slot + session lease, and the latest lease deadline (hub clock ms).
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MachineLeaseDto {
    in_flight: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    lease_expires_at: Option<i64>,
}

/// Summarize the machine's in-flight jobs; `None` when there are none.
pub(crate) fn lease_dto(jobs: &[berry_protocol::admission::TurnJob]) -> Option<MachineLeaseDto> {
    if jobs.is_empty() {
        return None;
    }
    Some(MachineLeaseDto {
        in_flight: jobs.len() as u32,
        lease_expires_at: jobs
            .iter()
            .filter_map(|job| job.state.lease_expires_at_ms())
            .max(),
    })
}

fn host_health_from_capabilities(capabilities: &Option<Value>) -> Option<Value> {
    capabilities
        .as_ref()
        .and_then(|caps| caps.get("hostHealth"))
        .filter(|health| health.is_object())
        .cloned()
}

impl From<RunnerBuildRow> for MachineBuildDto {
    fn from(row: RunnerBuildRow) -> Self {
        Self {
            id: row.id,
            platform: row.platform,
            version: row.version,
            sha256: row.sha256,
        }
    }
}

impl From<MachineRow> for MachineDto {
    fn from(row: MachineRow) -> Self {
        let health = host_health_from_capabilities(&row.capabilities);
        Self {
            id: row.id,
            namespace: row.namespace,
            name: row.name,
            runner_version: row.runner_version,
            capabilities: row.capabilities,
            online_state: row.online_state,
            last_seen_at: row.last_seen_at,
            created_at: row.created_at,
            updated_at: row.updated_at,
            runner_build: None,
            health,
            slot: None,
            generation: None,
            role: None,
            lease: None,
            draining: false,
            draining_until: None,
            metadata: row.metadata,
        }
    }
}

/// Say beside each machine what its connected runner said it runs, and
/// whether a `drain` upgrade is holding its prompts, plus the live A/B
/// runtime slot (`P12`) the active connection announced.
async fn with_runner_builds(state: &AppState, machines: Vec<MachineDto>) -> Vec<MachineDto> {
    struct RuntimeSlot {
        slot: Option<String>,
        generation: Option<u64>,
        role: Option<String>,
    }
    let builds = crate::runner_builds::builds_of_connected(state).await;
    let runtime: HashMap<String, RuntimeSlot> = {
        let runners = state.runners.read().await;
        let active_generations = state.active_generations.read().await;
        runners
            .iter()
            .map(|(id, handle)| {
                (
                    id.clone(),
                    RuntimeSlot {
                        slot: handle.slot.clone(),
                        generation: handle
                            .generation
                            .or_else(|| active_generations.get(id).copied()),
                        role: Some(handle.role.clone()).filter(|role| !role.is_empty()),
                    },
                )
            })
            .collect()
    };
    let mut enriched = Vec::with_capacity(machines.len());
    for mut machine in machines {
        machine.runner_build = builds.get(&machine.id).cloned().map(MachineBuildDto::from);
        machine.draining_until = state.machine_drain_deadline(&machine.id);
        machine.draining = machine.draining_until.is_some();
        if let Some(runtime) = runtime.get(&machine.id) {
            machine.slot = runtime.slot.clone();
            machine.generation = runtime.generation;
            machine.role = runtime.role.clone();
        }
        machine.lease = state
            .store
            .list_in_flight_turn_jobs_for_machine(&machine.id)
            .await
            .ok()
            .and_then(|jobs| lease_dto(&jobs));
        enriched.push(machine);
    }
    enriched
}

#[derive(Debug, Serialize)]
struct MachineListResponse {
    machines: Vec<MachineDto>,
}

#[derive(Debug, Serialize)]
pub(crate) struct MachineResponse {
    pub(crate) machine: MachineDto,
}

/// `GET /api/v1/machines[?namespace=]` -> `{"machines": [MachineDto...]}`.
/// Each machine: `id, namespace, name, runnerVersion, capabilities,
/// onlineState, lastSeenAt, createdAt, updatedAt, runnerBuild?, draining,
/// drainingUntil?` (camelCase; `runnerBuild` is `{id, platform, version,
/// sha256}` of the build the connected runner said it is on; `draining` is
/// `true` while a `drain` upgrade holds the machine's prompts, until
/// `drainingUntil`). Users only see
/// machines in their own namespace; admins see all (or filter by `namespace`).
async fn list_machines(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<MachineListResponse>, ApiError> {
    let caller = crate::http::require_bot_or_human(&state, &headers).await?;
    let requested = query
        .get("namespace")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let namespace = effective_namespace(&caller, requested);
    let rows = state
        .store
        .list_machines(namespace.as_deref())
        .await
        .map_err(ApiError::from_store)?;
    let machines = rows.into_iter().map(MachineDto::from).collect();
    Ok(Json(MachineListResponse {
        machines: with_runner_builds(&state, machines).await,
    }))
}

/// `GET /api/v1/machines/{id}` -> `{"machine": MachineDto}` (404
/// `machine_not_found` when unknown or in another namespace).
async fn get_machine(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<MachineResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let row = state
        .store
        .get_machine(&id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|machine| caller.can_access_machine(machine))
        .ok_or_else(|| {
            ApiError::not_found("machine_not_found", format!("machine {id} not found"))
        })?;
    let machines = with_runner_builds(&state, vec![MachineDto::from(row)]).await;
    Ok(Json(MachineResponse {
        machine: machines
            .into_iter()
            .next()
            .expect("one machine in, one machine out"),
    }))
}

// ---------------------------------------------------------------------------
// Model catalog
// ---------------------------------------------------------------------------

/// `GET /api/v1/models[?agent=]` -> 200 `ModelCatalogResponse{models, source,
/// updatedAt}`.
///
/// Client auth (Admin or User). Without `agent` returns every model in catalog
/// order; with `agent` returns generic models (`agents: null`) plus models
/// listing that agent, also in catalog order. An agent listed by no model
/// yields an empty `models` list (200), never 404.
async fn list_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<ModelCatalogResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let agent = query
        .get("agent")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let snap = state.model_catalog.snapshot().await;
    // The catalog answers for the agents it serves (with `machine`, each
    // model says whether that machine can use it; with `session`, the
    // session's machine is taken). Any other agent — and a catalog that is
    // off or has no gateway for the agent — lists the static catalog.
    let serves = !snap.disabled
        && agent.is_some_and(|agent| berry_protocol::RELAY_AGENTS.contains(&agent))
        && snap
            .sources
            .iter()
            .any(|entry| agent.is_some_and(|agent| entry.source.serves(agent)));
    if !serves {
        let models = filter_models_for_agent(&state.model_catalog_models, agent);
        return Ok(Json(ModelCatalogResponse {
            models,
            source: state.model_catalog_source.clone(),
            updated_at: state.model_catalog_updated_at,
            current_effort_id: None,
        }));
    }
    let agent = agent.unwrap_or_default();
    let scope = query
        .get("session")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut machine = query
        .get("machine")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut current: Option<(String, Option<String>)> = None;
    let mut session_effort: Option<String> = None;
    if let Some(id) = scope {
        let session = fetch_session_for_caller(&state, &caller, &id).await?;
        session_effort = session
            .reasoning_effort
            .clone()
            .or_else(|| session_effort_from_metadata(session.metadata.as_ref()));
        machine = session
            .machine_id
            .clone()
            .filter(|m| !m.trim().is_empty())
            .or(machine);
        current = session.model.clone().map(|model| {
            (
                model,
                session
                    .metadata
                    .as_ref()
                    .and_then(|metadata| metadata.get("modelSourceId"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
            )
        });
    }
    let rows = match (&machine, agent) {
        (Some(machine_id), "claude") => crate::model_catalog::plan::claude_picker_rows(
            &snap,
            machine_id,
            current
                .as_ref()
                .map(|(model, source)| (source.clone().unwrap_or_default(), model.clone()))
                .as_ref()
                .map(|(source, model)| (source.as_str(), model.as_str())),
        ),
        (Some(machine_id), "codex") => crate::model_catalog::codex_plan::codex_picker_rows(
            &snap,
            Some(machine_id),
            current.as_ref().map(|(model, _)| model.as_str()),
        ),
        (Some(machine_id), _) => crate::model_catalog::plan::dsh_picker_rows(
            &snap,
            machine_id,
            current
                .as_ref()
                .map(|(model, source)| (model.as_str(), source.as_deref())),
        ),
        // No machine asked: every ticked model of every gateway, with no
        // availability to state.
        (None, _) => crate::model_catalog::plan::picker_rows_without_machine(&snap, agent),
    };
    let mut rows = crate::model_catalog::plan::first_of_each_value(rows);
    // A source pinned to a machine only works while that machine's runner is
    // connected and says it relays model calls; say so in the picker instead
    // of offering a model whose calls will fail.
    let relay_capable: HashSet<String> = {
        let runners = state.runners.read().await;
        runners
            .iter()
            .filter(|(_, handle)| handle.relays)
            .map(|(machine_id, _)| machine_id.clone())
            .collect()
    };
    for row in &mut rows {
        let Some(source_id) = row.source_id.as_deref() else {
            continue;
        };
        let Some(entry) = snap.source_of(source_id, agent) else {
            continue;
        };
        if let Some(pinned) = entry
            .source
            .relay_machine_id
            .as_deref()
            .map(str::trim)
            .filter(|machine| !machine.is_empty())
            && !relay_capable.contains(pinned)
        {
            row.available = false;
            row.unavailable_reason = Some("pinned-machine-offline");
        }
    }
    let models = rows
        .into_iter()
        .map(|row| {
            let source = row
                .source_id
                .as_deref()
                .and_then(|source_id| snap.source_of(source_id, agent));
            let source_runtime = source.and_then(|entry| {
                let runtime_id =
                    crate::gateway_dispatch::effective_serving_runtime(&snap, &entry.source)?;
                Some(
                    snap.machines
                        .iter()
                        .find(|machine| machine.machine_id == runtime_id)
                        .map(|machine| machine.record.name.clone())
                        .filter(|name| !name.trim().is_empty())
                        .unwrap_or(runtime_id),
                )
            });
            let source_protocol =
                source.map(|entry| crate::gateway_dispatch::upstream_protocol(&entry.source));
            ModelInfo {
                id: row.value,
                name: Some(row.name),
                provider: row.source_id.clone(),
                group: Some(agent.to_string()),
                description: None,
                context_window: None,
                max_output_tokens: None,
                reasoning_effort_options: row.efforts,
                default_reasoning_effort: None,
                supports_vision: None,
                agents: Some(vec![agent.to_string()]),
                tags: Vec::new(),
                deprecated: None,
                source_id: row.source_id,
                source_name: row.source_name,
                source_runtime,
                source_protocol,
                available: machine.is_some().then_some(row.available),
                unavailable_reason: row.unavailable_reason.map(str::to_string),
                is_current: current.is_some().then_some(row.is_current),
            }
        })
        .collect();
    Ok(Json(ModelCatalogResponse {
        models,
        source: "catalog".to_string(),
        updated_at: Some(snap.updated_at),
        current_effort_id: session_effort,
    }))
}
/// `GET /api/v1/machines/{id}/recovery` (`HB-M1`): recent runner resume /
/// recovery ledger entries recorded for `id`.
async fn get_machine_recovery(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let Some(machine) = state
        .store
        .get_machine(&id)
        .await
        .map_err(ApiError::from_store)?
    else {
        return Err(ApiError::not_found(
            "machine_not_found",
            "machine not found",
        ));
    };
    if let Some(ns) = caller.namespace()
        && machine.namespace != ns
    {
        return Err(ApiError::not_found(
            "machine_not_found",
            "machine not found",
        ));
    }
    let rows = state
        .store
        .list_machine_resumes(&id, 50)
        .await
        .map_err(ApiError::from_store)?;
    let items: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            serde_json::json!({
                "id": row.resume_id,
                "machineId": row.machine_id,
                "sessionId": row.session_id,
                "messageId": row.message_id,
                "targetSha256": row.target_sha256,
                "createdAt": row.created_at,
            })
        })
        .collect();
    Ok(Json(serde_json::json!({ "items": items })))
}

/// `DELETE /api/v1/machines/{id}/runner-tokens` (`2.2-W0-02`): revoke every
/// active per-machine runner credential of one machine and disconnect its
/// current runner connection (if any). Admin only.
async fn revoke_runner_tokens(
    State(state): State<AppState>,
    crate::extract::HumanCaller(caller): crate::extract::HumanCaller,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    crate::auth::require_admin(&caller)?;
    let revoked = state
        .store
        .revoke_machine_tokens(&id)
        .await
        .map_err(ApiError::from_store)?;
    let disconnected = match state.runners.write().await.remove(&id) {
        Some(handle) => {
            handle.shutdown.notify_one();
            true
        }
        None => false,
    };
    tracing::info!(machine_id = %id, revoked, disconnected, "revoked per-machine runner credentials");
    Ok(Json(serde_json::json!({
        "ok": true,
        "machineId": id,
        "revoked": revoked,
        "disconnected": disconnected,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(capabilities: Option<Value>) -> MachineRow {
        MachineRow {
            id: "m1".into(),
            namespace: "default".into(),
            name: Some("host".into()),
            runner_version: Some("0.2.87".into()),
            capabilities,
            online_state: "online".into(),
            last_seen_at: Some(1),
            metadata: Some(json!({"platform": "darwin", "happyCliVersion": "1.0.0"})),
            created_at: 1,
            updated_at: 1,
        }
    }

    #[test]
    fn machine_dto_projects_host_health_and_keeps_null_when_absent() {
        let with_health = serde_json::to_value(MachineDto::from(row(Some(json!({
            "hostHealth": { "capturedAt": 42, "cpuPercent": 18, "memoryPercent": 64 }
        })))))
        .unwrap();
        assert_eq!(with_health["health"]["capturedAt"], 42);
        assert_eq!(with_health["health"]["cpuPercent"], 18);

        let without =
            serde_json::to_value(MachineDto::from(row(Some(json!({"hostHealth": "bad"})))))
                .unwrap();
        assert!(without.as_object().unwrap().contains_key("health"));
        assert!(without["health"].is_null());
        assert_eq!(without["metadata"]["platform"], "darwin");
        assert!(without.get("slot").is_none());
    }

    #[test]
    fn lease_dto_counts_in_flight_jobs_and_takes_latest_lease_deadline() {
        use berry_protocol::admission::{TurnJob, TurnJobClass, TurnJobState};

        let job = |id: &str, state: TurnJobState| TurnJob {
            job_id: id.into(),
            session_id: "s1".into(),
            prompt_message_id: None,
            command_id: None,
            class: TurnJobClass::Interactive,
            turn_id: None,
            attempt: 1,
            revision: 1,
            queued_at_ms: 1,
            first_leased_at_ms: Some(1),
            state,
        };
        assert_eq!(lease_dto(&[]), None);
        let jobs = vec![
            job(
                "j1",
                TurnJobState::Leased {
                    lease_id: "l1".into(),
                    conn_id: Some(1),
                    leased_at_ms: 1,
                    lease_expires_at_ms: 91,
                },
            ),
            job(
                "j2",
                TurnJobState::Running {
                    lease_id: "l2".into(),
                    conn_id: Some(1),
                    started_at_ms: 2,
                    last_progress_at_ms: Some(3),
                    lease_expires_at_ms: 181,
                },
            ),
        ];
        let lease = lease_dto(&jobs).expect("in-flight lease summary");
        assert_eq!(lease.in_flight, 2);
        assert_eq!(lease.lease_expires_at, Some(181));
        let serialized = serde_json::to_value(&lease).unwrap();
        assert_eq!(serialized["inFlight"], 2);
        assert_eq!(serialized["leaseExpiresAt"], 181);
    }
}
