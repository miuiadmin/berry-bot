//! REST of the model catalog (E-07, H-12): the settings page's routes under
//! `/api/v1/model-catalog`, the pickers' `/api/v1/models`, the per-session
//! model pick, and reading a machine's setup through its runner
//! (`hub.collect`). The relay itself is [`crate::relay`].
//!
//! The catalog is one owner's: its routes answer the static admin token only
//! (a logged-in user's token gets 403), as the legacy hub answered only the
//! `default` namespace.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use berry_protocol::{
    AddModelCatalogModelRequest, CollectModelSetupRequest, CollectModelSetupResponse,
    CreateModelCatalogSourceRequest, ModelBudgetListResponse, ModelCatalogSourceKeyResponse,
    ModelHealthResponse, ModelUsageResponse, RELAY_AGENTS, SessionConfigCommandParams,
    SetModelCatalogSourceKeyRequest, SetSessionModelRequest, SetSessionModelResponse,
    UpdateModelCatalogModelRequest, UpdateModelCatalogSourceRequest, UpsertModelBudgetRequest,
    methods,
};
use berry_store::MachineRow;
use serde_json::{Value, json};

use crate::auth::Caller;
use crate::error::ApiError;
use crate::http::{fetch_session_for_caller, require_client};
use crate::model_catalog::{CatalogError, runner_reads_its_setup};
use crate::state::{AppState, RunnerHandle};

/// How long a runner has to answer `hub.collect` (short bound so transient
/// machine disconnects fail fast and keep the last good cached catalog).
const COLLECT_TIMEOUT: Duration = Duration::from_secs(5);
/// A machine whose setup was read less than this ago is not read again on
/// every reconnect.
const RECOLLECT_EVERY_MS: i64 = 10 * 60 * 1000;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/model-catalog",
            axum::routing::get(status).delete(disable),
        )
        .route("/api/v1/model-catalog/calls", axum::routing::get(calls))
        .route(
            "/api/v1/model-catalog/sources",
            axum::routing::post(create_source),
        )
        .route(
            "/api/v1/model-catalog/sources/{id}",
            axum::routing::patch(update_source).delete(delete_source),
        )
        .route(
            "/api/v1/model-catalog/sources/{id}/key",
            axum::routing::put(set_source_key).delete(clear_source_key),
        )
        .route(
            "/api/v1/model-catalog/sources/{id}/discover",
            axum::routing::post(discover_source),
        )
        .route(
            "/api/v1/model-catalog/models",
            axum::routing::post(add_model),
        )
        .route(
            "/api/v1/model-catalog/models/shown",
            axum::routing::post(set_models_shown),
        )
        .route(
            "/api/v1/model-catalog/models/{id}",
            axum::routing::patch(update_model).delete(delete_model),
        )
        .route(
            "/api/v1/model-catalog/collect",
            axum::routing::post(collect_all),
        )
        .route(
            "/api/v1/model-catalog/machines/{id}/collect",
            axum::routing::post(collect_machine),
        )
        .route(
            "/api/v1/model-catalog/machines/{id}/probe",
            axum::routing::post(probe_machine),
        )
        .route(
            "/api/v1/model-catalog/machines/{id}",
            axum::routing::delete(delete_machine),
        )
        .route(
            "/api/v1/model-catalog/unreadable/acknowledge",
            axum::routing::post(acknowledge),
        )
        .route(
            "/api/v1/model-catalog/usage",
            axum::routing::get(usage_report),
        )
        .route(
            "/api/v1/model-catalog/budgets",
            axum::routing::get(list_budgets).put(upsert_budget),
        )
        .route(
            "/api/v1/model-catalog/budgets/{id}",
            axum::routing::delete(delete_budget),
        )
        .route(
            "/api/v1/model-catalog/health",
            axum::routing::get(source_health),
        )
        .route(
            "/api/v1/sessions/{id}/model",
            axum::routing::post(set_session_model),
        )
}

fn catalog_error(err: CatalogError) -> ApiError {
    match err {
        CatalogError::Unavailable(message) => ApiError::new(
            axum::http::StatusCode::SERVICE_UNAVAILABLE,
            "catalog-unavailable",
            message,
        ),
        // The code the page reads is the catalog's own (`gateway-in-use`),
        // with what it shows beside.
        CatalogError::Conflict {
            code,
            message,
            details,
        } => ApiError::conflict(code, message).with_details(details),
        CatalogError::NotFound(message) => ApiError::not_found("not_found", message),
        CatalogError::BadRequest(message) => ApiError::bad_request("invalid_request", message),
        CatalogError::Db(err) => ApiError::from_store(err),
    }
}

/// The catalog's routes answer the owner's token only.
async fn require_owner(state: &AppState, headers: &HeaderMap) -> Result<(), ApiError> {
    match require_client(state, headers).await? {
        Caller::Admin => Ok(()),
        Caller::User { .. } => Err(ApiError::forbidden(
            "owner_only",
            "the model catalog is the owner's to change",
        )),
    }
}

async fn machines(state: &AppState) -> Result<Vec<MachineRow>, ApiError> {
    state
        .store
        .list_machines(None)
        .await
        .map_err(ApiError::from_store)
}

/// The machines whose connected runner right now says it relays model calls
/// (`relaysModelCalls` in its hello). This is what `relayConnected` means;
/// being online alone is not enough.
async fn relay_capable(state: &AppState) -> HashSet<String> {
    let runners = state.runners.read().await;
    runners
        .iter()
        .filter(|(_, handle)| handle.relays)
        .map(|(machine_id, _)| machine_id.clone())
        .collect()
}

async fn status(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    status_response(&state).await
}

async fn calls(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    match state
        .model_catalog
        .calls(query.get("machineId").map(String::as_str))
        .await
    {
        Ok(calls) => Json(calls).into_response(),
        Err(err) => catalog_error(err).into_response(),
    }
}

/// `POST /api/v1/model-catalog/sources` (Track 3-C): create a gateway with
/// its facets, optional sealed key and optional initial picker models.
async fn create_source(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<CreateModelCatalogSourceRequest>, JsonRejection>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    let request = match crate::http::parse_json(body) {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    match state.model_catalog.create_source(request).await {
        Ok(source) => {
            tracing::info!(
                source_id = %source.id,
                name = %source.name,
                disabled = source.disabled,
                has_key = source.has_key,
                "a model gateway was created"
            );
            crate::gateway_dispatch::refresh_in_background(&state);
            status_response(&state).await
        }
        Err(err) => catalog_error(err).into_response(),
    }
}

/// `GET /api/v1/model-catalog/usage?days=N` (Track 3-D): daily usage
/// aggregates, newest first.
async fn usage_report(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    let days = query
        .get("days")
        .and_then(|value| value.trim().parse::<u32>().ok())
        .unwrap_or(7)
        .clamp(1, 90);
    match state.model_catalog.usage_report(days).await {
        Ok(report) => Json::<ModelUsageResponse>(report).into_response(),
        Err(err) => catalog_error(err).into_response(),
    }
}

async fn list_budgets(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    match state.model_catalog.list_budgets().await {
        Ok(budgets) => Json(ModelBudgetListResponse { budgets }).into_response(),
        Err(err) => catalog_error(err).into_response(),
    }
}

async fn upsert_budget(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<UpsertModelBudgetRequest>, JsonRejection>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    let request = match crate::http::parse_json(body) {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    match state.model_catalog.upsert_budget(request).await {
        Ok(_) => match state.model_catalog.list_budgets().await {
            Ok(budgets) => Json(ModelBudgetListResponse { budgets }).into_response(),
            Err(err) => catalog_error(err).into_response(),
        },
        Err(err) => catalog_error(err).into_response(),
    }
}

async fn delete_budget(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    match state.model_catalog.delete_budget(&id).await {
        Ok(deleted) => Json(json!({"ok": true, "deleted": deleted})).into_response(),
        Err(err) => catalog_error(err).into_response(),
    }
}

/// `GET /api/v1/model-catalog/health` (Track 3-D): per-source circuit breaker
/// state.
async fn source_health(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    let snap = state.model_catalog.snapshot().await;
    let ids: Vec<String> = snap
        .sources
        .iter()
        .map(|entry| entry.source.id.clone())
        .collect();
    Json(ModelHealthResponse {
        sources: state.relay_breaker.snapshot(&ids),
    })
    .into_response()
}

async fn update_source(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<UpdateModelCatalogSourceRequest>, JsonRejection>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    let request = match crate::http::parse_json(body) {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = state.model_catalog.update_source(&id, request).await {
        return catalog_error(err).into_response();
    }
    state.relay_routes.forget(&id);
    crate::gateway_dispatch::refresh_in_background(&state);
    status_response(&state).await
}

async fn delete_source(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    if let Err(err) = state.model_catalog.delete_source(&id).await {
        return catalog_error(err).into_response();
    }
    state.relay_routes.forget(&id);
    crate::gateway_dispatch::refresh_in_background(&state);
    Json(
        state
            .model_catalog
            .status(
                &machines(&state).await.unwrap_or_default(),
                &relay_capable(&state).await,
            )
            .await,
    )
    .into_response()
}

/// `PUT /api/v1/model-catalog/sources/{id}/key` `{"key"}`: hand the hub a
/// gateway's key to keep, sealed — for a gateway no machine on this hub holds
/// a key for. The key is never read back; the gateway is asked for its models
/// right after, with the key the hub gained. The owner alone may do it.
async fn set_source_key(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<SetModelCatalogSourceKeyRequest>, JsonRejection>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    let request = match crate::http::parse_json(body) {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let had_key = match state.model_catalog.set_source_key(&id, &request.key).await {
        Ok(had_key) => had_key,
        Err(err) => return catalog_error(err).into_response(),
    };
    state.relay_routes.forget(&id);
    crate::gateway_dispatch::refresh_in_background(&state);
    tracing::info!(source_id = %id, replaced = had_key, "a gateway's key was handed to the hub");
    if !had_key {
        let catalog = state.model_catalog.clone();
        let source = id.clone();
        tokio::spawn(async move {
            let _ = catalog.discover(&[source]).await;
        });
    }
    key_response(id, had_key, true).await
}

/// `DELETE /api/v1/model-catalog/sources/{id}/key`: forget the key the hub
/// held for a gateway.
async fn clear_source_key(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    let had_key = match state.model_catalog.clear_source_key(&id).await {
        Ok(had_key) => had_key,
        Err(err) => return catalog_error(err).into_response(),
    };
    state.relay_routes.forget(&id);
    crate::gateway_dispatch::refresh_in_background(&state);
    tracing::info!(source_id = %id, had_key, "the key the hub held for a gateway was forgotten");
    key_response(id, had_key, false).await
}

async fn key_response(source_id: String, had_key: bool, has_key: bool) -> Response {
    Json(ModelCatalogSourceKeyResponse {
        ok: true,
        source_id,
        had_key,
        has_key,
    })
    .into_response()
}

/// `POST /model-catalog/sources/{id}/discover`: ask the gateway for its
/// models with the hub's own key.
async fn discover_source(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    let (added, unreachable) = match state.model_catalog.discover(&[id]).await {
        Ok(found) => found,
        Err(err) => return catalog_error(err).into_response(),
    };
    let mut value = serde_json::to_value(
        state
            .model_catalog
            .status(
                &machines(&state).await.unwrap_or_default(),
                &relay_capable(&state).await,
            )
            .await,
    )
    .unwrap_or(Value::Null);
    value["discovered"] = json!({"added": added, "unreachable": unreachable});
    Json(value).into_response()
}

async fn add_model(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<AddModelCatalogModelRequest>, JsonRejection>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    let request = match crate::http::parse_json(body) {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = state
        .model_catalog
        .add_model(
            &request.source_id,
            &request.model,
            request.name.as_deref(),
            request.claude_model.as_deref(),
        )
        .await
    {
        return catalog_error(err).into_response();
    }
    crate::gateway_dispatch::refresh_in_background(&state);
    status_response(&state).await
}

async fn update_model(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<UpdateModelCatalogModelRequest>, JsonRejection>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    let request = match crate::http::parse_json(body) {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = state.model_catalog.update_model(&id, request).await {
        return catalog_error(err).into_response();
    }
    crate::gateway_dispatch::refresh_in_background(&state);
    status_response(&state).await
}

async fn set_models_shown(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<berry_protocol::SetModelsShownRequest>, JsonRejection>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    let request = match crate::http::parse_json(body) {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    if request.ids.is_empty() || request.ids.len() > 4000 {
        return ApiError::bad_request("invalid_request", "ids must name 1-4000 models")
            .into_response();
    }
    if let Err(err) = state
        .model_catalog
        .set_models_shown(&request.ids, request.shown)
        .await
    {
        return catalog_error(err).into_response();
    }
    status_response(&state).await
}

async fn delete_model(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    if let Err(err) = state.model_catalog.delete_model(&id).await {
        return catalog_error(err).into_response();
    }
    crate::gateway_dispatch::refresh_in_background(&state);
    status_response(&state).await
}

async fn status_response(state: &AppState) -> Response {
    let machines = match machines(state).await {
        Ok(machines) => machines,
        Err(err) => return err.into_response(),
    };
    Json(
        state
            .model_catalog
            .status(&machines, &relay_capable(state).await)
            .await,
    )
    .into_response()
}

async fn delete_machine(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    if let Err(err) = state.model_catalog.delete_machine(&id).await {
        return catalog_error(err).into_response();
    }
    crate::gateway_dispatch::refresh_in_background(&state);
    status_response(&state).await
}

/// The catalog was set aside as unreadable: nothing of the kind happens here
/// (the catalog lives in the store), so the acknowledgement is a no-op.
async fn acknowledge(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    status_response(&state).await
}

async fn disable(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    if let Err(err) = state.model_catalog.disable().await {
        return catalog_error(err).into_response();
    }
    crate::gateway_dispatch::refresh_in_background(&state);
    status_response(&state).await
}

/// `POST /model-catalog/collect`: read every online machine.
async fn collect_all(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    let online: Vec<(String, RunnerHandle)> = {
        let guard = state.runners.read().await;
        guard
            .iter()
            .map(|(id, handle)| (id.clone(), handle.clone()))
            .collect()
    };
    let mut read: Vec<String> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    for (machine_id, handle) in &online {
        match collect_from_runner(&state, machine_id, handle).await {
            Ok(_) => read.push(machine_id.clone()),
            Err(code) => {
                let _ = state
                    .model_catalog
                    .record_read_error(machine_id, &code)
                    .await;
                failed.push(json!({"machineId": machine_id, "code": code}));
            }
        }
    }
    let mut value = serde_json::to_value(
        state
            .model_catalog
            .status(
                &machines(&state).await.unwrap_or_default(),
                &relay_capable(&state).await,
            )
            .await,
    )
    .unwrap_or(Value::Null);
    value["collected"] = json!(read);
    value["failed"] = json!(failed);
    Json(value).into_response()
}

async fn collect_machine(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    let handle = {
        let guard = state.runners.read().await;
        guard.get(&id).cloned()
    };
    let Some(handle) = handle else {
        return ApiError::new(
            axum::http::StatusCode::SERVICE_UNAVAILABLE,
            "runner-not-connected",
            format!("the runner of machine {id} is not connected"),
        )
        .into_response();
    };
    if let Err(code) = collect_from_runner(&state, &id, &handle).await {
        let _ = state.model_catalog.record_read_error(&id, &code).await;
    }
    status_response(&state).await
}

/// `POST /model-catalog/machines/{id}/probe`: read the machine, then ask
/// every gateway what it comes to with the key that reaches it from there —
/// now, whether or not it was probed of late (that is what the page asked).
async fn probe_machine(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_owner(&state, &headers).await {
        return err.into_response();
    }
    let handle = {
        let guard = state.runners.read().await;
        guard.get(&id).cloned()
    };
    let Some(handle) = handle else {
        return ApiError::new(
            axum::http::StatusCode::SERVICE_UNAVAILABLE,
            "runner-not-connected",
            format!("the runner of machine {id} is not connected"),
        )
        .into_response();
    };
    if let Err(code) = read_setup(&state, &id, &handle).await {
        let _ = state.model_catalog.record_read_error(&id, &code).await;
    }
    let capable = capable(&state, &id).await;
    if let Err(err) = probe_state(&state, &id, capable, true).await {
        return catalog_error(err).into_response();
    }
    status_response(&state).await
}

/// Whether the machine's runner can be asked to try gateways itself.
async fn capable(state: &AppState, machine_id: &str) -> bool {
    state
        .store
        .get_machine(machine_id)
        .await
        .ok()
        .flatten()
        .is_some_and(|row| runner_reads_its_setup(row.capabilities.as_ref()))
}

/// How long a machine's runner has for its own probes.
const PROBE_TIMEOUT: Duration = Duration::from_secs(45);
/// How long a machine's probes may take in all.
const PROBE_ALL_TIMEOUT: Duration = Duration::from_secs(60);

/// Probe a machine in the background when its probes are due (called on
/// every machine that is up every ten minutes, and on the other machines
/// after one of them was read: it may have brought a gateway they have not
/// been asked about yet).
pub fn probe_if_stale(state: &AppState, machine_id: &str, capable: bool) {
    probe_later(state, machine_id, capable, false);
}

/// Probe a machine in the background now, whether or not it was probed of
/// late — after its setup was read, since what it holds may have changed.
pub fn probe_now(state: &AppState, machine_id: &str, capable: bool) {
    probe_later(state, machine_id, capable, true);
}

fn probe_later(state: &AppState, machine_id: &str, capable: bool, force: bool) {
    let state = state.clone();
    let machine_id = machine_id.to_string();
    tokio::spawn(async move {
        match tokio::time::timeout(
            PROBE_ALL_TIMEOUT,
            probe_state(&state, &machine_id, capable, force),
        )
        .await
        {
            Ok(Ok((added, _))) if added > 0 => tracing::info!(
                machine_id = %machine_id,
                added,
                "models a machine's probe found joined the catalog"
            ),
            Ok(_) => {}
            Err(_) => {
                tracing::warn!(machine_id = %machine_id, "a machine's probe did not finish in time")
            }
        }
    });
}

/// One machine's probes, with its runner when it is connected and can be
/// asked. A runner of an earlier build answers "unknown method" to
/// `hub.probe`; its gateways are then only those the hub holds a key for.
/// Unless `force`, only when its probes are due
/// ([`crate::model_catalog::ModelCatalog::probe_is_due`]).
async fn probe_state(
    state: &AppState,
    machine_id: &str,
    capable: bool,
    force: bool,
) -> Result<(usize, usize), CatalogError> {
    if !force && !state.model_catalog.probe_is_due(machine_id).await {
        return Ok((0, 0));
    }
    let handle = {
        let guard = state.runners.read().await;
        guard.get(machine_id).cloned()
    };
    let asked = capable && handle.is_some();
    let state_for_probe = state.clone();
    state
        .model_catalog
        .probe_machine(machine_id, asked, |request| async move {
            let handle = handle.expect("asked only with a runner");
            let answer = crate::state::runner_request(
                &state_for_probe,
                &handle,
                methods::HUB_PROBE,
                serde_json::to_value(request).unwrap_or(Value::Null),
                PROBE_TIMEOUT,
            )
            .await
            .map_err(|err| err.message)?;
            serde_json::from_value(answer).map_err(|err| format!("bad-answer: {err}"))
        })
        .await
}

/// Read a machine's setup through its runner and fold the answer in. The
/// gateways that gained a key are asked for their models right after, in the
/// background (the page does not wait for it). Returns the gateways whose
/// key the hub gained.
async fn read_setup(
    state: &AppState,
    machine_id: &str,
    handle: &RunnerHandle,
) -> Result<Vec<String>, String> {
    let names = state.model_catalog.key_env_names_for(machine_id).await;
    let answer: Result<Value, berry_protocol::RpcError> = crate::state::runner_request(
        state,
        handle,
        methods::HUB_COLLECT,
        serde_json::to_value(CollectModelSetupRequest {
            claude: true,
            key_env_names: names,
        })
        .unwrap_or(Value::Null),
        COLLECT_TIMEOUT,
    )
    .await;
    let answer = answer.map_err(|err| format!("runner-error: {}", err.message))?;
    let answer: CollectModelSetupResponse =
        serde_json::from_value(answer).map_err(|err| format!("bad-answer: {err}"))?;
    let name = state
        .store
        .get_machine(machine_id)
        .await
        .ok()
        .flatten()
        .and_then(|machine| machine.name)
        .filter(|name| !name.trim().is_empty())
        .or_else(|| Some(machine_id.to_string()));
    let (gained, _) = state
        .model_catalog
        .merge_collected(machine_id, name.as_deref(), &answer)
        .await
        .map_err(|err| format!("store-error: {err}"))?;
    // The collected channels may be newly bound to this runtime: hand it
    // the fresh routes + keys right away (2.2-W1-08 / P10).
    crate::gateway_dispatch::push_runtime_in_background(state, machine_id);
    crate::gateway_dispatch::refresh_in_background(state);
    if !gained.is_empty() {
        let catalog = state.model_catalog.clone();
        let gained = gained.clone();
        tokio::spawn(async move {
            match catalog.discover(&gained).await {
                Ok((added, unreachable)) if added > 0 || unreachable > 0 => {
                    tracing::info!(
                        added,
                        unreachable,
                        "gateway model lists read after a machine was collected"
                    )
                }
                Ok(_) => {}
                Err(err) => tracing::warn!(error = %err, "gateway model lists could not be read"),
            }
        });
    }
    Ok(gained)
}

/// Read a machine's setup, then — with what was read — have the gateways
/// tried: this machine's own probes at once, whether or not it was probed of
/// late (what it holds may have changed); and every other machine that is
/// up, for a gateway this machine brought that they have not been asked
/// about yet. None of that is waited for here.
pub async fn collect_from_runner(
    state: &AppState,
    machine_id: &str,
    handle: &RunnerHandle,
) -> Result<Vec<String>, String> {
    let gained = read_setup(state, machine_id, handle).await?;
    probe_now(state, machine_id, capable(state, machine_id).await);
    // This machine may have brought a gateway the others have not tried yet.
    let others: Vec<(String, bool)> = state
        .store
        .list_machines(None)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|row| row.id != machine_id && row.online_state == "online")
        .map(|row| {
            let capable = runner_reads_its_setup(row.capabilities.as_ref());
            (row.id, capable)
        })
        .collect();
    for (other, capable) in others {
        probe_if_stale(state, &other, capable);
    }
    Ok(gained)
}

/// On a runner's hello: read its setup when its runner can be asked and its
/// record is missing or stale. A runner of an earlier build answers "unknown
/// method" and is left alone.
pub fn collect_if_stale(
    state: &AppState,
    machine_id: &str,
    capabilities: Option<&berry_protocol::RunnerCapabilities>,
) {
    if !capabilities.is_some_and(|capabilities| capabilities.model_setup) {
        return;
    }
    let state = state.clone();
    let machine_id = machine_id.to_string();
    tokio::spawn(async move {
        let snap = state.model_catalog.snapshot().await;
        let stale = snap
            .machine(&machine_id)
            .is_none_or(|record| crate::state::now_ms() - record.collected_at > RECOLLECT_EVERY_MS);
        if !stale {
            return;
        }
        let handle = {
            let guard = state.runners.read().await;
            guard.get(&machine_id).cloned()
        };
        let Some(handle) = handle else { return };
        match collect_from_runner(&state, &machine_id, &handle).await {
            Ok(gained) => {
                tracing::info!(machine_id = %machine_id, gained = gained.len(), "machine setup read")
            }
            Err(code) => {
                if code.contains("offline") || code.contains("closed") || code.contains("timed out")
                {
                    tracing::debug!(machine_id = %machine_id, code = %code, "machine setup read deferred; keeping cached catalog");
                } else {
                    tracing::warn!(machine_id = %machine_id, code = %code, "machine setup could not be read");
                }
                let _ = state
                    .model_catalog
                    .record_read_error(&machine_id, &code)
                    .await;
            }
        }
    });
}

/// Every ten minutes, a machine that is up is probed anew; one away for as
/// long has its probes forgotten, so that they are fresh when it is back.
/// The hub tries the gateways themselves on the same rhythm, to know which
/// calls it makes itself and which it hands to a machine.
pub fn spawn_catalog_probes(state: AppState) {
    tokio::spawn(async move {
        loop {
            crate::relay::probe_hub_reach(&state).await;
            tokio::time::sleep(Duration::from_secs(60)).await;
            let machines: Vec<MachineRow> =
                state.store.list_machines(None).await.unwrap_or_default();
            let away: Vec<String> = machines
                .iter()
                .filter(|row| row.online_state != "online")
                .map(|row| row.id.clone())
                .collect();
            state
                .model_catalog
                .note_away(&away, crate::state::now_ms())
                .await;
            for row in machines {
                if row.online_state != "online" {
                    continue;
                }
                let capable = runner_reads_its_setup(row.capabilities.as_ref());
                probe_if_stale(&state, &row.id, capable);
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/// `POST /api/v1/sessions/{id}/model`: the model as the pickers give it (a
/// Claude Code catalog value, dsh's JSON pair, or a plain model id) or
/// `null` for "default", with an effort to apply together with it. A model
/// this machine cannot use is refused (409 `model_unavailable` with the
/// reason) — never replaced by another.
async fn set_session_model(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<SetSessionModelRequest>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let request = crate::http::parse_json(body)?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    if request.model.is_none() && request.effort.is_none() {
        return Err(ApiError::bad_request(
            "invalid_request",
            "give a model or an effort",
        ));
    }
    // The pick as the session stores it, and what it had (a dsh process
    // names the provider of the model a switch leaves when it resumes).
    let (picked, had): (Option<Option<String>>, Option<String>) = match &request.model {
        None => (None, None),
        Some(Value::Null) => (Some(None), session.model.clone()),
        Some(Value::String(text)) => {
            let text = text.trim();
            if text.is_empty() {
                return Err(ApiError::bad_request("invalid_request", "model is empty"));
            }
            // dsh knows its pair only as it writes it.
            let value = if session.agent.as_deref() == Some("dsh") {
                berry_protocol::canonical_model_value(text)
            } else {
                text.to_string()
            };
            (Some(Some(value)), session.model.clone())
        }
        Some(Value::Object(pick)) => {
            let provider = pick
                .get("provider")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|p| !p.is_empty());
            let model_id = pick
                .get("modelId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|m| !m.is_empty());
            match (provider, model_id) {
                (Some(provider), Some(model_id)) => (
                    Some(Some(berry_protocol::dsh_model_value(provider, model_id))),
                    session.model.clone(),
                ),
                _ => {
                    return Err(ApiError::bad_request(
                        "invalid_request",
                        "model needs provider and modelId",
                    ));
                }
            }
        }
        Some(_) => {
            return Err(ApiError::bad_request(
                "invalid_request",
                "model must be a string, a pair or null",
            ));
        }
    };
    if let Some(Some(effort)) = &request.effort
        && (effort.trim().is_empty() || effort.chars().count() > 64)
    {
        return Err(ApiError::bad_request(
            "invalid_request",
            "effort must be 1-64 characters",
        ));
    }

    // Idempotent effort-only set: when the level is already explicit and the
    // stored value equals the request, writing it again only duplicates the
    // runner push and command record. A client retry loop issuing the same
    // effort 206 times produced 206 session_config commands on 2026-12-31;
    // this answers with the current session without touching any of it.
    if request.model.is_none()
        && let Some(Some(effort)) = &request.effort
    {
        let current_effort = session
            .reasoning_effort
            .clone()
            .or_else(|| crate::http::session_effort_from_metadata(session.metadata.as_ref()));
        let explicit = session
            .metadata
            .as_ref()
            .and_then(|metadata| metadata.get("effortExplicit"))
            .and_then(Value::as_bool)
            == Some(true);
        if explicit && current_effort.as_deref() == Some(effort.trim()) {
            let dto =
                crate::http::decorate_session_dto_for_caller(&state, &caller, &session).await?;
            let response = SetSessionModelResponse {
                ok: true,
                model: session.model.clone(),
                source_id: session
                    .metadata
                    .as_ref()
                    .and_then(|metadata| metadata.get("modelSourceId"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                fallback: None,
            };
            let mut value =
                serde_json::to_value(&response).map_err(|_| ApiError::internal("serialization"))?;
            value["session"] =
                serde_json::to_value(&dto).map_err(|_| ApiError::internal("serialization"))?;
            return Ok(Json(value));
        }
    }

    // The catalog answers for the agents it serves; anything else keeps what
    // the machine has.
    let previous_source_id = session
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.get("modelSourceId"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let mut source_id: Option<String> = None;
    let mut fallback = None;
    if let Some(picked) = &picked
        && let Some(agent) = session.agent.as_deref()
        && RELAY_AGENTS.contains(&agent)
    {
        let (_, plan) = state
            .model_catalog
            .plan_for(
                &session,
                crate::model_catalog::plan::Purpose::Switch,
                picked.as_deref(),
                had.as_deref(),
            )
            .await;
        if let Some((model, reason)) = plan.unavailable {
            let mut err = ApiError::conflict(
                "model_unavailable",
                format!("this machine cannot use the model {model} ({reason})"),
            );
            err.details = Some(json!({"reasonCode": reason, "model": model}));
            return Err(err);
        }
        source_id = plan.source_id;
        fallback = plan.fallback;
    }

    let now = crate::state::now_ms();
    if let Some(picked) = &picked {
        sqlx::query("UPDATE sessions SET model = ?, updated_at = ? WHERE id = ?")
            .bind(picked.as_deref())
            .bind(now)
            .bind(&id)
            .execute(state.store.pool())
            .await
            .map_err(ApiError::from_db)?;
    }
    // Patch only the keys this call owns: the metadata column is shared with
    // runner-stamped native ids and other callers (pin, translate), and a
    // whole-blob replace could erase any of them. JSON null removes a key.
    let mut patch = serde_json::Map::new();
    if picked.is_some() {
        match &source_id {
            Some(source) => {
                patch.insert("modelSourceId".into(), json!(source));
            }
            None => {
                patch.insert("modelSourceId".into(), Value::Null);
            }
        }
    }
    match &request.effort {
        Some(Some(effort)) => {
            // Old Web flavors read the effort from different metadata fields
            // (`modelReasoningEffort` for dsh/codex/opencode, `effort` for
            // Claude and the other effort-capable agents); both carry the same
            // chosen level. `effortExplicit` remembers that the reader chose a
            // level — even Default — so the composer's auto-default does not
            // overwrite it on the next mount.
            let value = json!(effort.trim());
            patch.insert("modelReasoningEffort".into(), value.clone());
            patch.insert("effort".into(), value);
            patch.insert("effortExplicit".into(), json!(true));
        }
        Some(None) => {
            patch.insert("modelReasoningEffort".into(), Value::Null);
            patch.insert("effort".into(), Value::Null);
            patch.insert("effortExplicit".into(), json!(true));
        }
        None => {}
    }
    if !patch.is_empty() {
        state
            .store
            .patch_session_metadata(&id, &Value::Object(patch))
            .await
            .map_err(ApiError::from_store)?;
    }
    let row = fetch_session_for_caller(&state, &caller, &id).await?;
    // Record the user-visible model transition in the event log (W5-6):
    // manual switches are toasts/status, not transcript rows, but they must
    // still be reconstructible and drive the from→to state.
    if request.model.is_some()
        && (had.as_deref() != row.model.as_deref()
            || previous_source_id.as_deref() != source_id.as_deref())
    {
        let transition = crate::session_events::user_model_transition(
            &id,
            had.as_deref(),
            row.model.as_deref(),
            previous_source_id.as_deref(),
            source_id.as_deref(),
            &state.gen_id("model"),
            "applied",
        );
        if let Err(err) =
            crate::session_events::emit_model_transition(&state, &id, transition).await
        {
            tracing::warn!(error = ?err, session_id = %id, "failed to append model switch event");
        }
        crate::list_changes::note(&state, &row.namespace, &row.id, "session").await;
    }
    // Tell an online runner about the change now, so its session_config state
    // matches the hub between turns instead of only on the next PromptSession
    // (spawn-per-turn adapters apply it to the next turn either way). Offline
    // runners learn it with the next prompt. Best effort: a send failure never
    // fails the model change that is already persisted.
    if (picked.is_some() || request.effort.is_some())
        && let Ok((_, handle)) = crate::http::runner_for_session(&state, &row).await
    {
        let command_id = state.gen_id("cmd");
        let params = SessionConfigCommandParams {
            command_id: command_id.clone(),
            session_id: id.clone(),
            permission_mode: None,
            interaction_mode: None,
            model: row
                .model
                .clone()
                .map(|m| m.trim().to_string())
                .filter(|m| !m.is_empty()),
            reasoning_effort: row
                .reasoning_effort
                .clone()
                .or_else(|| crate::http::session_effort_from_metadata(row.metadata.as_ref())),
        };
        if let Ok(value) = serde_json::to_value(&params) {
            let frame = crate::ws_util::notification(methods::HUB_COMMAND_SESSION_CONFIG, value);
            match crate::http::send_command_frame(&handle.tx, &frame).await {
                Ok(()) => {
                    crate::http::record_command(&state, &command_id, &id, "session_model").await
                }
                Err(err) => tracing::warn!(
                    error = ?err,
                    session_id = %id,
                    "failed to push model/effort change to runner"
                ),
            }
        }
    }
    let dto = crate::http::decorate_session_dto_for_caller(&state, &caller, &row).await?;
    let response = SetSessionModelResponse {
        ok: true,
        model: row.model.clone(),
        source_id: row
            .metadata
            .as_ref()
            .and_then(|metadata| metadata.get("modelSourceId"))
            .and_then(Value::as_str)
            .map(str::to_string),
        fallback: fallback.map(|(from, to, reason)| berry_protocol::FallbackView {
            from,
            to,
            reason_code: reason.unwrap_or("unavailable").to_string(),
        }),
    };
    let mut value =
        serde_json::to_value(&response).map_err(|_| ApiError::internal("serialization"))?;
    value["session"] =
        serde_json::to_value(&dto).map_err(|_| ApiError::internal("serialization"))?;
    Ok(Json(value))
}
