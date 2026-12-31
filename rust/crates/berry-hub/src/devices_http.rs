//! Device push-notification registration HTTP endpoints (extracted from
//! `http.rs` under Berry 2.0 monolith decomposition).

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::{Json, Router};
use berry_protocol::{DeviceDto, DeviceListResponse, RegisterDeviceRequest};
use berry_store::{DeviceRegistration, DeviceRow};
use serde::Serialize;

use crate::auth::refuse_tool_tokens;
use crate::error::ApiError;
use crate::http::{parse_json, require_client};
use crate::state::AppState;

const DEVICE_PLATFORM_MAX_CHARS: usize = 32;
const DEVICE_PUSH_TOKEN_MAX_CHARS: usize = 512;
const DEVICE_ID_MAX_CHARS: usize = 128;
const DEVICE_NAMESPACE_MAX_CHARS: usize = 64;

#[derive(Debug, Serialize)]
struct DeviceResponse {
    device: DeviceDto,
}

fn invalid_device(message: impl Into<String>) -> ApiError {
    ApiError::bad_request("invalid_device", message)
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/devices",
            axum::routing::post(register_device).get(list_devices),
        )
        .route("/api/v1/devices/{id}", axum::routing::delete(delete_device))
}

async fn register_device(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<RegisterDeviceRequest>, JsonRejection>,
) -> Result<Json<DeviceResponse>, ApiError> {
    let caller = refuse_tool_tokens(require_client(&state, &headers).await?)?;
    let req = parse_json(body)?;
    let platform = req.platform.trim();
    if platform.is_empty() || platform.chars().count() > DEVICE_PLATFORM_MAX_CHARS {
        return Err(invalid_device(format!(
            "platform must be 1-{DEVICE_PLATFORM_MAX_CHARS} characters"
        )));
    }
    let push_token = req.push_token.trim();
    if push_token.is_empty() || push_token.chars().count() > DEVICE_PUSH_TOKEN_MAX_CHARS {
        return Err(invalid_device(format!(
            "pushToken must be 1-{DEVICE_PUSH_TOKEN_MAX_CHARS} characters"
        )));
    }
    let device_id = req
        .device_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(device_id) = device_id
        && device_id.chars().count() > DEVICE_ID_MAX_CHARS
    {
        return Err(invalid_device(format!(
            "deviceId must be at most {DEVICE_ID_MAX_CHARS} characters"
        )));
    }
    // Native E2E push key (`berry-push-v1`): base64 of exactly 32 bytes.
    let push_key = req
        .push_key
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty());
    if let Some(key) = push_key
        && crate::native_push::parse_push_key(key).is_err()
    {
        return Err(invalid_device(
            "pushKey must be standard base64 of exactly 32 bytes",
        ));
    }
    // Namespace: users are pinned to their own namespace; admins may choose
    // one (default `default`).
    let requested_namespace = req
        .namespace
        .as_deref()
        .map(str::trim)
        .filter(|ns| !ns.is_empty());
    let namespace = match caller.namespace() {
        Some(own) => {
            if let Some(requested) = requested_namespace
                && requested != own
            {
                return Err(ApiError::forbidden(
                    "namespace_forbidden",
                    format!("cannot register a device in namespace {requested}"),
                ));
            }
            own.to_string()
        }
        None => requested_namespace.unwrap_or("default").to_string(),
    };
    if namespace.chars().count() > DEVICE_NAMESPACE_MAX_CHARS {
        return Err(invalid_device(format!(
            "namespace must be at most {DEVICE_NAMESPACE_MAX_CHARS} characters"
        )));
    }
    let row = state
        .store
        .register_device(DeviceRegistration {
            user_id: caller.user_id(),
            namespace: Some(&namespace),
            platform,
            push_token,
            device_id,
            push_key,
        })
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(DeviceResponse {
        device: row.to_dto(),
    }))
}

async fn list_devices(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<DeviceListResponse>, ApiError> {
    let caller = refuse_tool_tokens(require_client(&state, &headers).await?)?;
    let rows = state
        .store
        .list_devices(caller.user_id())
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(DeviceListResponse {
        devices: rows.iter().map(DeviceRow::to_dto).collect(),
    }))
}

async fn delete_device(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let caller = refuse_tool_tokens(require_client(&state, &headers).await?)?;
    let deleted = state
        .store
        .delete_device(&id, caller.user_id())
        .await
        .map_err(ApiError::from_store)?;
    if !deleted {
        return Err(ApiError::not_found(
            "device_not_found",
            format!("device {id} not found"),
        ));
    }
    Ok(StatusCode::NO_CONTENT)
}
