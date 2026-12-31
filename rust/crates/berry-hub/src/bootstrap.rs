//! G-10 auxiliary routes: `GET /api/v1/bootstrap`, `GET /api/v1/features`,
//! `GET/PUT /api/v1/hub/settings` and `GET /api/v1/hub/audit`.
//!
//! Settings are whitelisted key/value pairs persisted in `hub_settings` (see
//! migration 0009). No secrets are ever stored or returned: the whitelist is
//! `siteName`, `registrationEnabled`, `defaultModel`, `telemetryEnabled`,
//! `featureFlags`. Admin mutations are recorded in `hub_audit`.

use std::collections::BTreeMap;

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use berry_protocol::{
    API_VERSION, BootstrapResponse, FeatureFlagDto, FeaturesResponse, HubAuditDto,
    HubAuditResponse, HubSettingsDto, HubSettingsResponse, PROTOCOL_VERSION, PeerSpawnDefaults,
    PublicHubSettingsDto,
};
use serde_json::{Value, json};

use crate::auth::{Caller, require_admin};
use crate::error::ApiError;
use crate::http::{parse_json, require_client};
use crate::state::AppState;

/// Default value of `registrationEnabled` when unset in `hub_settings`.
pub const DEFAULT_REGISTRATION_ENABLED: bool = true;
/// Default value of `telemetryEnabled` when unset in `hub_settings`.
pub const DEFAULT_TELEMETRY_ENABLED: bool = true;
/// Whitelisted hub setting keys accepted by `PUT /api/v1/hub/settings`.
pub const SETTING_KEYS: &[&str] = &[
    "siteName",
    "registrationEnabled",
    "defaultModel",
    "telemetryEnabled",
    "featureFlags",
    "peerSpawnDefaults",
    // Berry 2.1 (`HB-P2`): persisted hub boolean switches.
    "sessionSummaryContract",
    "sessionSummaryInChat",
    "autoTitlePerTurn",
    "disablePeerTools",
    "peerToolsBotsOnly",
    "autoBridgeTransientModelErrors",
    "translateInputByDefault",
    "agentQuotaAutoRefresh",
    "agentAutoUpgrade",
];

/// Boolean hub switches mirrored into `HubSettingsDto.feature_flags` on read
/// so clients receive persisted values without a wire schema break.
const PERSISTED_BOOL_SWITCHES: &[&str] = &[
    "sessionSummaryContract",
    "sessionSummaryInChat",
    "autoTitlePerTurn",
    "disablePeerTools",
    "peerToolsBotsOnly",
    "autoBridgeTransientModelErrors",
    "translateInputByDefault",
    "agentQuotaAutoRefresh",
    "agentAutoUpgrade",
];
/// Max characters of `peerSpawnDefaults.agent` / `.permissionMode`.
pub const MAX_PEER_SPAWN_NAME_CHARS: usize = 64;
/// Max entries inside `peerSpawnDefaults.models` (one per agent flavor).
pub const MAX_PEER_SPAWN_MODELS: usize = 32;
/// Max characters of a model named in `peerSpawnDefaults.models`.
pub const MAX_PEER_SPAWN_MODEL_CHARS: usize = 191;
/// Max length of `siteName` (characters).
pub const MAX_SITE_NAME_CHARS: usize = 64;
/// Max length of `defaultModel` (characters).
pub const MAX_DEFAULT_MODEL_CHARS: usize = 191;
/// Max key length inside `featureFlags`.
pub const MAX_FEATURE_FLAG_KEY_CHARS: usize = 40;
/// Max entries inside `featureFlags`.
pub const MAX_FEATURE_FLAGS: usize = 32;
/// Max audit rows returned by one `GET /api/v1/hub/audit` page.
pub const MAX_AUDIT_LIMIT: i64 = 500;

/// Load the effective hub settings (defaults filled in when no row exists).
pub async fn load_hub_settings(state: &AppState) -> Result<HubSettingsDto, ApiError> {
    let rows = state
        .store
        .list_hub_settings()
        .await
        .map_err(ApiError::from_store)?;
    let mut dto = HubSettingsDto {
        site_name: None,
        registration_enabled: DEFAULT_REGISTRATION_ENABLED,
        default_model: None,
        telemetry_enabled: DEFAULT_TELEMETRY_ENABLED,
        feature_flags: BTreeMap::new(),
        peer_spawn_defaults: None,
    };
    for row in rows {
        match row.key.as_str() {
            "siteName" => dto.site_name = row.value.as_str().map(str::to_string),
            "registrationEnabled" => {
                if let Some(v) = row.value.as_bool() {
                    dto.registration_enabled = v;
                }
            }
            "defaultModel" => dto.default_model = row.value.as_str().map(str::to_string),
            "telemetryEnabled" => {
                if let Some(v) = row.value.as_bool() {
                    dto.telemetry_enabled = v;
                }
            }
            "featureFlags" => {
                if let Some(obj) = row.value.as_object() {
                    for (k, v) in obj {
                        if let Some(b) = v.as_bool() {
                            dto.feature_flags.insert(k.clone(), b);
                        }
                    }
                }
            }
            "peerSpawnDefaults" => {
                dto.peer_spawn_defaults = read_peer_spawn_defaults(&row.value);
            }
            key if PERSISTED_BOOL_SWITCHES.contains(&key) => {
                if let Some(b) = row.value.as_bool() {
                    dto.feature_flags.insert(key.to_string(), b);
                }
            }
            _ => {}
        }
    }
    Ok(dto)
}

/// Effective `registrationEnabled` setting (default `true`). Used by the
/// anonymous registration path once users exist; the first-user bootstrap
/// rule always takes precedence.
pub async fn registration_enabled(state: &AppState) -> bool {
    match state.store.get_hub_setting("registrationEnabled").await {
        Ok(Some(row)) => row.value.as_bool().unwrap_or(DEFAULT_REGISTRATION_ENABLED),
        Ok(None) => DEFAULT_REGISTRATION_ENABLED,
        Err(err) => {
            tracing::warn!(error = %err, "failed to read registrationEnabled setting; using default");
            DEFAULT_REGISTRATION_ENABLED
        }
    }
}

fn public_subset(settings: &HubSettingsDto) -> PublicHubSettingsDto {
    PublicHubSettingsDto {
        site_name: settings.site_name.clone(),
        registration_enabled: settings.registration_enabled,
        default_model: settings.default_model.clone(),
        telemetry_enabled: settings.telemetry_enabled,
    }
}

fn restricted_view(settings: &HubSettingsDto) -> HubSettingsDto {
    HubSettingsDto {
        site_name: settings.site_name.clone(),
        registration_enabled: settings.registration_enabled,
        default_model: settings.default_model.clone(),
        telemetry_enabled: settings.telemetry_enabled,
        feature_flags: BTreeMap::new(),
        peer_spawn_defaults: None,
    }
}

/// Build the static/dynamic capability list for `features` and `bootstrap`.
pub fn build_features(state: &AppState, settings: &HubSettingsDto) -> Vec<FeatureFlagDto> {
    let flag = |name: &str, enabled: bool| FeatureFlagDto {
        name: name.to_string(),
        enabled,
    };
    vec![
        flag("auth", true),
        flag("registration", true),
        flag("files", true),
        flag("terminal", true),
        flag("permissions", true),
        flag("questions", true),
        flag("goal", true),
        flag("plan", true),
        flag("workflow", true),
        flag("queue", true),
        flag("notifications", state.notifier.is_some()),
        flag("bind", true),
        flag("directory", !state.config.directory_roots.is_empty()),
        flag("activity", true),
        flag("telemetry", settings.telemetry_enabled),
        flag("git", false),
        flag("codexDesktop", false),
        flag("voice", false),
        flag("githubProxy", false),
    ]
}

/// The capability subset the Rust hub serves (`2.1-W1-06` / `PR-P2`).
/// Advertise only what is actually served: the single-cursor timeline read
/// (`/snapshot` + `/timeline`) now; the flavor directory endpoints are not
/// implemented yet, so `agentDirectory` stays unset rather than promising
/// routes that do not exist.
fn client_capabilities() -> berry_protocol::ClientCapabilities {
    berry_protocol::ClientCapabilities {
        timeline_read: Some(1),
        ..Default::default()
    }
}

/// `GET /api/v1/bootstrap` — unauthenticated cold-start discovery. Never
/// returns secrets (tokens / DSNs); `loginMethods` only names mechanisms.
pub async fn bootstrap(State(state): State<AppState>) -> Result<Json<serde_json::Value>, ApiError> {
    let user_count = state
        .store
        .count_users()
        .await
        .map_err(ApiError::from_store)?;
    let settings = load_hub_settings(&state).await?;
    let mut login_methods = vec!["password".to_string()];
    if state.config.client_token.is_some() {
        login_methods.push("adminToken".to_string());
    }
    let dto = BootstrapResponse {
        hub_version: state.config.hub_version.clone(),
        protocol_version: PROTOCOL_VERSION,
        api_version: API_VERSION,
        needs_bootstrap: user_count == 0,
        login_methods,
        features: build_features(&state, &settings),
        settings: public_subset(&settings),
        client_capabilities: Some(client_capabilities()),
    };
    let mut body = serde_json::to_value(dto).unwrap_or_else(|_| serde_json::json!({}));
    if let Some(obj) = body.as_object_mut() {
        obj.insert(
            "serverTime".to_string(),
            serde_json::json!(crate::state::now_ms()),
        );
    }
    Ok(Json(body))
}

/// `GET /api/v1/features` — client auth (Admin or User).
pub async fn features(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<FeaturesResponse>, ApiError> {
    require_client(&state, &headers).await?;
    let settings = load_hub_settings(&state).await?;
    Ok(Json(FeaturesResponse {
        features: build_features(&state, &settings),
    }))
}

/// `GET /api/v1/hub/settings` — client auth. Admins receive the full settings
/// (`restricted: false`); users receive the public subset (`restricted:
/// true`, `featureFlags` omitted/empty, `updatedAt: null`).
pub async fn get_hub_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<HubSettingsResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let settings = load_hub_settings(&state).await?;
    if caller.is_admin() {
        let updated_at = state
            .store
            .list_hub_settings()
            .await
            .map_err(ApiError::from_store)?
            .into_iter()
            // The hub's own bookkeeping (the day's ServerChan count) is no
            // setting of the administrator's: it does not date them.
            .filter(|row| !row.key.starts_with("internal."))
            .map(|row| row.updated_at)
            .max();
        Ok(Json(HubSettingsResponse {
            settings,
            updated_at,
            restricted: false,
        }))
    } else {
        Ok(Json(HubSettingsResponse {
            settings: restricted_view(&settings),
            updated_at: None,
            restricted: true,
        }))
    }
}

fn validate_site_name(value: &Value) -> Result<Value, ApiError> {
    let Some(s) = value.as_str() else {
        return Err(invalid_setting("siteName must be a string"));
    };
    let trimmed = s.trim();
    let len = trimmed.chars().count();
    if len == 0 || len > MAX_SITE_NAME_CHARS {
        return Err(invalid_setting(format!(
            "siteName must be 1-{MAX_SITE_NAME_CHARS} characters"
        )));
    }
    Ok(Value::String(trimmed.to_string()))
}

fn validate_default_model(value: &Value) -> Result<Value, ApiError> {
    let Some(s) = value.as_str() else {
        return Err(invalid_setting("defaultModel must be a string"));
    };
    let trimmed = s.trim();
    let len = trimmed.chars().count();
    if len == 0 || len > MAX_DEFAULT_MODEL_CHARS {
        return Err(invalid_setting(format!(
            "defaultModel must be 1-{MAX_DEFAULT_MODEL_CHARS} characters"
        )));
    }
    Ok(Value::String(trimmed.to_string()))
}

fn validate_bool(key: &str, value: &Value) -> Result<Value, ApiError> {
    match value.as_bool() {
        Some(b) => Ok(Value::Bool(b)),
        None => Err(invalid_setting(format!("{key} must be a boolean"))),
    }
}

/// The default spawn settings as stored, when they are shaped as expected.
fn read_peer_spawn_defaults(value: &Value) -> Option<PeerSpawnDefaults> {
    serde_json::from_value::<PeerSpawnDefaults>(value.clone()).ok()
}

/// `peerSpawnDefaults` as put: an agent, a permission mode and a model per
/// agent, each named shortly, the map not larger than there are flavors.
fn validate_peer_spawn_defaults(value: &Value) -> Result<Value, ApiError> {
    let invalid = |what: &str| invalid_setting(format!("peerSpawnDefaults: {what}"));
    let Some(obj) = value.as_object() else {
        return Err(invalid("must be an object {agent, permissionMode, models}"));
    };
    let name = |key: &str| -> Result<String, ApiError> {
        obj.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string)
            .ok_or_else(|| invalid(&format!("{key} must be a non-empty string")))
            .and_then(|name| {
                if name.chars().count() > MAX_PEER_SPAWN_NAME_CHARS {
                    Err(invalid(&format!("{key} is too long")))
                } else {
                    Ok(name)
                }
            })
    };
    let agent = name("agent")?;
    let permission_mode = name("permissionMode")?;
    let mut models = BTreeMap::new();
    if let Some(raw) = obj.get("models") {
        let Some(raw) = raw.as_object() else {
            return Err(invalid("models must be an object of agent → model"));
        };
        if raw.len() > MAX_PEER_SPAWN_MODELS {
            return Err(invalid("names too many models"));
        }
        for (flavor, model) in raw {
            let Some(model) = model.as_str().map(str::trim).filter(|m| !m.is_empty()) else {
                // An agent whose default is cleared is left out.
                continue;
            };
            if flavor.chars().count() > MAX_PEER_SPAWN_NAME_CHARS
                || model.chars().count() > MAX_PEER_SPAWN_MODEL_CHARS
            {
                return Err(invalid("names a model or an agent too long"));
            }
            models.insert(flavor.clone(), model.to_string());
        }
    }
    serde_json::to_value(PeerSpawnDefaults {
        agent,
        permission_mode,
        models,
    })
    .map_err(|err| ApiError::internal(format!("peerSpawnDefaults could not be written: {err}")))
}

fn validate_feature_flags(value: &Value) -> Result<Value, ApiError> {
    let Some(obj) = value.as_object() else {
        return Err(invalid_setting(
            "featureFlags must be an object of booleans",
        ));
    };
    if obj.len() > MAX_FEATURE_FLAGS {
        return Err(invalid_setting(format!(
            "featureFlags must have at most {MAX_FEATURE_FLAGS} entries"
        )));
    }
    let mut normalized = serde_json::Map::new();
    for (key, val) in obj {
        let len = key.chars().count();
        let key_ok = (1..=MAX_FEATURE_FLAG_KEY_CHARS).contains(&len)
            && key
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
        if !key_ok {
            return Err(invalid_setting(format!(
                "featureFlags key must be 1-{MAX_FEATURE_FLAG_KEY_CHARS} characters of [A-Za-z0-9_.-]"
            )));
        }
        let Some(b) = val.as_bool() else {
            return Err(invalid_setting(format!(
                "featureFlags.{key} must be a boolean"
            )));
        };
        normalized.insert(key.clone(), Value::Bool(b));
    }
    Ok(Value::Object(normalized))
}

fn invalid_setting(message: impl Into<String>) -> ApiError {
    ApiError::bad_request("invalid_setting", message)
}

/// `PUT /api/v1/hub/settings` — Admin only. Body is a JSON object whose keys
/// must all be in [`SETTING_KEYS`] (any other key → 400 `unknown_setting`);
/// at least one key is required. An empty update is 400 `invalid_request`.
/// Values are validated (`invalid_setting`). Writes the rows + an audit entry
/// in one transaction and returns the full updated settings.
pub async fn put_hub_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<Value>, JsonRejection>,
) -> Result<Json<HubSettingsResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    require_admin(&caller)?;
    let raw = parse_json(body)?;
    let Some(obj) = raw.as_object() else {
        return Err(ApiError::bad_request(
            "invalid_request",
            "body must be a JSON object of settings",
        ));
    };
    if obj.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_request",
            "at least one setting is required",
        ));
    }
    let mut entries: Vec<(String, Value)> = Vec::with_capacity(obj.len());
    for (key, value) in obj {
        if !SETTING_KEYS.contains(&key.as_str()) {
            return Err(ApiError::bad_request(
                "unknown_setting",
                format!("unknown setting: {key}"),
            ));
        }
        let normalized = match key.as_str() {
            "siteName" => validate_site_name(value)?,
            "defaultModel" => validate_default_model(value)?,
            "registrationEnabled" | "telemetryEnabled" => validate_bool(key, value)?,
            k if PERSISTED_BOOL_SWITCHES.contains(&k) => validate_bool(key, value)?,
            "featureFlags" => validate_feature_flags(value)?,
            "peerSpawnDefaults" => validate_peer_spawn_defaults(value)?,
            _ => unreachable!("SETTING_KEYS match arms"),
        };
        entries.push((key.clone(), normalized));
    }
    let target = entries
        .iter()
        .map(|(k, _)| k.as_str())
        .collect::<Vec<_>>()
        .join(",");
    let detail = json!({ "changes": Value::Object(obj.clone()) });
    state
        .store
        .put_hub_settings(
            &entries,
            actor_label(&caller),
            "hub.settings.update",
            &target,
            Some(&detail),
        )
        .await
        .map_err(ApiError::from_store)?;
    let settings = load_hub_settings(&state).await?;
    let updated_at = state
        .store
        .list_hub_settings()
        .await
        .map_err(ApiError::from_store)?
        .into_iter()
        .map(|row| row.updated_at)
        .max();
    Ok(Json(HubSettingsResponse {
        settings,
        updated_at,
        restricted: false,
    }))
}

/// `GET /api/v1/hub/audit?limit=` — Admin only, newest-first audit entries
/// (`limit` default 50, clamped 1..=500).
pub async fn list_hub_audit(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Result<Json<HubAuditResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    require_admin(&caller)?;
    let limit = query
        .get("limit")
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(50)
        .clamp(1, MAX_AUDIT_LIMIT);
    let rows = state
        .store
        .list_hub_audit(limit)
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(HubAuditResponse {
        entries: rows
            .into_iter()
            .map(|row| HubAuditDto {
                id: row.id,
                actor: row.actor,
                action: row.action,
                target: row.target,
                detail: row.detail,
                created_at: row.created_at,
            })
            .collect(),
    }))
}

/// Stable audit actor label for a caller (`admin` for the static token, the
/// user id otherwise).
pub fn actor_label(caller: &Caller) -> &str {
    caller.user_id().unwrap_or("admin")
}
