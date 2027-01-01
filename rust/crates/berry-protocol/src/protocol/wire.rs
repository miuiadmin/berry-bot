use super::*;

// ---------------------------------------------------------------------------
// Auth DTOs (`/api/v1/auth/*`)
// ---------------------------------------------------------------------------

/// `POST /api/v1/auth/register` body. `namespace` defaults to `"default"`
/// when omitted.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisterRequest {
    pub username: String,
    pub password: String,
    #[serde(default)]
    pub namespace: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UserDto {
    pub id: String,
    pub username: String,
    pub namespace: String,
    pub created_at: i64,
}

/// `POST /api/v1/auth/register` 201 response (`{user}`).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisterResponse {
    pub user: UserDto,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoginRequest {
    pub username: String,
    pub password: String,
}

/// `POST /api/v1/auth/login` 200 response. `expiresAt` is epoch milliseconds.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoginResponse {
    pub access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    pub user: UserDto,
}

/// `GET /api/v1/auth/me` 200 response. Static admin tokens yield
/// `{user: null, scopes: "admin"}` (no `namespace`); user tokens yield their
/// user, `scopes: "client"` and their `namespace`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MeResponse {
    pub user: Option<UserDto>,
    pub scopes: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
}

// ---------------------------------------------------------------------------
// Device DTOs (`/api/v1/devices`)
// ---------------------------------------------------------------------------

/// `POST /api/v1/devices` body. `platform` 1-32 chars, `pushToken` 1-512
/// chars, `deviceId` optional up to 128 chars.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisterDeviceRequest {
    pub platform: String,
    pub push_token: String,
    #[serde(default)]
    pub device_id: Option<String>,
    /// Base64 of the device's 32-byte E2E push key (`berry-push-v1`). Native
    /// platforms (android / ios) register with one; the hub encrypts every
    /// native notification payload with it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push_key: Option<String>,
    /// Namespace the device belongs to. Users are pinned to their own
    /// namespace (a different value is 403 `namespace_forbidden`); admins may
    /// set it (default `default`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
}

/// One registered push device. `userId` is `null` for admin-registered rows
/// and the owning user's id for user-registered rows. `updatedAt` is epoch
/// milliseconds (`null` only for legacy rows written before migration 0004).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeviceDto {
    pub id: String,
    #[serde(default)]
    pub user_id: Option<String>,
    pub platform: String,
    pub push_token: String,
    #[serde(default)]
    pub device_id: Option<String>,
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: Option<i64>,
}

/// `GET /api/v1/devices` 200 response (`{devices: [DeviceDto]}`).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeviceListResponse {
    pub devices: Vec<DeviceDto>,
}

// ---------------------------------------------------------------------------
// Web Push (`/api/v1/push`, `client.visibility`)
// ---------------------------------------------------------------------------

/// `GET /api/v1/push/key` 200 response: the hub's VAPID public key
/// (base64url, unpadded) a browser subscribes with. 404 `push_not_configured`
/// when the hub has no VAPID key and sends no Web Push.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushKeyResponse {
    pub public_key: String,
}

/// `PUT /api/v1/push/subscriptions` body: a browser's push subscription — the
/// push service's endpoint and the keys the hub encrypts to (base64url, as
/// the browser's `PushSubscription.toJSON()` gives them).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PutPushSubscriptionRequest {
    pub endpoint: String,
    pub keys: PushSubscriptionKeys,
}

/// The encryption keys of one Web Push subscription.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushSubscriptionKeys {
    pub p256dh: String,
    pub auth: String,
}

/// `DELETE /api/v1/push/subscriptions` body: the subscription to forget.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeletePushSubscriptionRequest {
    pub endpoint: String,
}

/// What became of a push to every subscription it was sent to.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct PushSendResult {
    /// Subscriptions the push service accepted the message for.
    pub sent: u32,
    /// Subscriptions it refused the message for, other than by saying the
    /// subscription is gone (those are removed and not counted here).
    pub failed: u32,
    /// Subscriptions the message was for.
    pub subscriptions: u32,
}

/// `client.visibility`: whether the page of this connection is on screen. A
/// page that is visible gets its sessions' events itself and needs no Web
/// Push; a hidden one is woken by one.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClientVisibilityParams {
    pub visible: bool,
}

// ---------------------------------------------------------------------------
// Model catalog DTOs (`GET /api/v1/models`)
// ---------------------------------------------------------------------------

/// One model shown by `GET /api/v1/models`.
///
/// Only `id` is required; every other field is optional and missing fields
/// decode to `None` / empty lists (forward-compatible catalog files).
/// `agents: None` means the model is generic (usable by any agent); when
/// `Some`, it lists the agents that may use the model. `reasoningEffortOptions`
/// holds the effort levels the model accepts (e.g. `low`..`max`), and
/// `defaultReasoningEffort` the preferred level when unset. `tags` and
/// `deprecated` are free-form metadata.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub context_window: Option<i64>,
    #[serde(default)]
    pub max_output_tokens: Option<i64>,
    #[serde(default)]
    pub reasoning_effort_options: Vec<String>,
    #[serde(default)]
    pub default_reasoning_effort: Option<String>,
    #[serde(default)]
    pub supports_vision: Option<bool>,
    #[serde(default)]
    pub agents: Option<Vec<String>>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub deprecated: Option<bool>,
    /// The catalog gateway a model is on (`src_…`), when it is one of the
    /// model catalog's (E-07); `id` is then the picker's value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_name: Option<String>,
    /// Which Agent Runtime / machine serves this channel (e.g. "Mac Home", "办公机").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_name: Option<String>,
    /// Wire protocol spoken to this channel (e.g. "anthropic-messages", "openai-responses", "openai-completions", "google-generative-ai").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    /// Whether the machine the list was asked for can use the model just now
    /// (`false` carries `unavailable_reason`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available: Option<bool>,
    /// Why not: `no-key`, `machine-offline`, `machine-local`, `not-mounted`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
    /// Whether the session the list was asked for runs on this model now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_current: Option<bool>,
}

/// Authoritative per-channel summary returned by `GET /api/v1/models` so every
/// client (Web, iOS, Android) renders a consistent two-layer channel → model
/// picker showing (1) Agent Runtime, (2) Protocol, and (3) Channel name.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelChannelSummary {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    pub model_count: usize,
    pub available_count: usize,
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
    #[serde(default)]
    pub is_current: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_machine_name: Option<String>,
}

/// `GET /api/v1/models` response. `source` is `"builtin"` for the built-in
/// catalog or `"file:<path>"` when loaded from `BERRY_MODEL_CATALOG_FILE`.
/// `updatedAt` is the catalog file's mtime in epoch milliseconds (`null` for
/// the built-in list).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogResponse {
    pub models: Vec<ModelInfo>,
    pub source: String,
    #[serde(default)]
    pub updated_at: Option<i64>,
    /// The effort the session the list was asked for runs with now, when it
    /// says one (the picker opens on it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_effort_id: Option<String>,
    /// First-class channel summaries (ordered: active/reachable first,
    /// unreachable last) with exact model counts and availability.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub channels: Vec<ModelChannelSummary>,
    /// The channel id owning the session's current model, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_channel_id: Option<String>,
}

/// Per-model slice of a usage summary (`GET /api/v1/usage`). `model` is the
/// `UsageRecord.model` observed on `usage.updated` events (`"unknown"` when
/// the event carried no model); `events` counts the contributing events.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageSummary {
    pub model: String,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_creation_tokens: i64,
    pub thought_tokens: i64,
    pub total_tokens: i64,
    pub events: i64,
}

/// `GET /api/v1/usage?sessionId=&from=&to=&namespace=` 200 response: the
/// aggregate of `usage.updated` events in `session_events` matching the
/// filter (inclusive `from`/`to` epoch milliseconds).
///
/// `totalTokens` falls back to `inputTokens + outputTokens` for events that
/// omit `totalTokens`; missing cache/thought fields count as 0. Optional
/// fields (`firstTimestamp`, `lastTimestamp`, `byModel`) may be absent on the
/// wire; `byModel` is sorted by `model` ascending.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryResponse {
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_creation_tokens: i64,
    pub thought_tokens: i64,
    pub total_tokens: i64,
    pub events: i64,
    #[serde(default)]
    pub first_timestamp: Option<i64>,
    #[serde(default)]
    pub last_timestamp: Option<i64>,
    #[serde(default)]
    pub by_model: Vec<ModelUsageSummary>,
}

// ---------------------------------------------------------------------------
// Auxiliary routes (G-10..G-15): bootstrap / features / hub settings /
// directory / bind / maintenance / activity / telemetry
// ---------------------------------------------------------------------------

/// One boolean capability / feature flag entry (`GET /api/v1/features` and
/// the `features` array on `GET /api/v1/bootstrap`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FeatureFlagDto {
    pub name: String,
    pub enabled: bool,
}

/// `GET /api/v1/features` 200 response (`{features: [FeatureFlagDto]}`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FeaturesResponse {
    pub features: Vec<FeatureFlagDto>,
}

/// Public (non-secret) hub settings subset returned by `GET /api/v1/bootstrap`
/// and to non-admin callers of `GET /api/v1/hub/settings`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct PublicHubSettingsDto {
    #[serde(default)]
    pub site_name: Option<String>,
    pub registration_enabled: bool,
    #[serde(default)]
    pub default_model: Option<String>,
    pub telemetry_enabled: bool,
}

/// Optional client-facing contracts the hub serves (`2.1-W1-06` / `PR-P2`).
/// Each field is the legacy capability number (`1` = supported); omitted
/// means "not negotiated" — a client must never guess what a missing or
/// unknown number means. Only the subset the Rust hub actually serves is set.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct ClientCapabilities {
    /// Single-cursor timeline reads (`/snapshot` + `/timeline`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeline_read: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeline_range: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_batch: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change_check: Option<u32>,
    /// `/agent-profile` + the flavor directory endpoints.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_directory: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_commands: Option<u32>,
}

/// `GET /api/v1/bootstrap` 200 response. No secrets are ever included
/// (`loginMethods` only names the available login mechanisms:
/// `"password"` and optionally `"adminToken"`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapResponse {
    pub hub_version: String,
    pub protocol_version: u16,
    pub api_version: u16,
    /// `true` when no user exists yet (anonymous first-user registration is
    /// open).
    pub needs_bootstrap: bool,
    pub login_methods: Vec<String>,
    pub features: Vec<FeatureFlagDto>,
    pub settings: PublicHubSettingsDto,
    /// Capability negotiation subset; absent on an older hub.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_capabilities: Option<ClientCapabilities>,
}

/// What a session starts with when its creator says nothing else — the
/// old hub's "peer spawn defaults": the agent, the permission mode, and the
/// model per agent. One hub setting (`peerSpawnDefaults`), read by the old
/// Web's New Session form and its Settings page.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PeerSpawnDefaults {
    pub agent: String,
    pub permission_mode: String,
    #[serde(default)]
    pub models: BTreeMap<String, String>,
}

/// Whitelisted hub settings (stored in `hub_settings` as JSON; never holds
/// credentials).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct HubSettingsDto {
    #[serde(default)]
    pub site_name: Option<String>,
    pub registration_enabled: bool,
    #[serde(default)]
    pub default_model: Option<String>,
    pub telemetry_enabled: bool,
    #[serde(default)]
    pub feature_flags: BTreeMap<String, bool>,
    /// Kept by administrators only (absent in the restricted view).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_spawn_defaults: Option<PeerSpawnDefaults>,
}

/// `GET/PUT /api/v1/hub/settings` 200 response. `restricted: true` marks the
/// non-admin view (`featureFlags` omitted: empty, other fields only the
/// public subset). `updatedAt` is the newest settings row mtime (epoch ms).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubSettingsResponse {
    pub settings: HubSettingsDto,
    #[serde(default)]
    pub updated_at: Option<i64>,
    pub restricted: bool,
}

/// `PUT /api/v1/hub/settings` body shape (typed form; unknown keys are
/// rejected with 400 `unknown_setting`). At least one field must be present.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateHubSettingsRequest {
    #[serde(default)]
    pub site_name: Option<String>,
    #[serde(default)]
    pub registration_enabled: Option<bool>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub telemetry_enabled: Option<bool>,
    #[serde(default)]
    pub feature_flags: Option<BTreeMap<String, bool>>,
}

/// One `hub_audit` row (`GET /api/v1/hub/audit`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubAuditDto {
    pub id: String,
    pub actor: String,
    pub action: String,
    pub target: String,
    #[serde(default)]
    pub detail: Option<Value>,
    pub created_at: i64,
}

/// `GET /api/v1/hub/audit` 200 response (`{entries: [HubAuditDto]}`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubAuditResponse {
    pub entries: Vec<HubAuditDto>,
}

/// One directory entry returned by `GET /api/v1/agent/directory`.
/// `isSymlink` is `true` for symlinked entries; symlinks whose target escapes
/// the configured roots are omitted from the listing.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryEntryDto {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub hidden: bool,
    #[serde(default)]
    pub size: Option<i64>,
}

/// `GET /api/v1/agent/directory?path=&machineId=` 200 response. `parent` is
/// `null` when the listed directory is (one of) the configured root(s) or its
/// parent lies outside every allowed root. `truncated` is `true` when more
/// than `maxEntries` entries existed (sorted: directories first, then name).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentDirectoryResponse {
    pub path: String,
    #[serde(default)]
    pub parent: Option<String>,
    pub entries: Vec<DirectoryEntryDto>,
    pub truncated: bool,
    pub max_entries: u64,
}

/// `POST /api/v1/bind/codes` 201 response: one-time code (plaintext returned
/// once), its expiry (epoch ms) and a `berry://bind?hub=...&code=...` URI for
/// the client to render as a QR code.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BindCodeResponse {
    pub code: String,
    pub expires_at: i64,
    pub bind_uri: String,
}

/// `POST /api/v1/bind/complete` body.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompleteBindRequest {
    pub code: String,
}

/// `POST /api/v1/bind/complete` 200 response: a fresh user access token bound
/// to the code owner's account.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompleteBindResponse {
    pub access_token: String,
    #[serde(default)]
    pub expires_at: Option<i64>,
    pub user: UserDto,
    pub namespace: String,
}

/// `GET /api/v1/bind/codes/{code}` 200 response. `status` is one of
/// `"valid" | "used" | "expired"`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BindCodeStatusResponse {
    pub status: String,
    pub expires_at: i64,
    #[serde(default)]
    pub used_at: Option<i64>,
}

/// `POST /api/v1/maintenance/prune` body (all optional). `olderThanMs` is an
/// age in milliseconds (`cutoff = now - olderThanMs`); `days` is an age in
/// days (`cutoff = now - days*86400000`). Supplying both is 400
/// `invalid_request`; neither uses the configured default days.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MaintenancePruneRequest {
    #[serde(default)]
    pub older_than_ms: Option<u64>,
    #[serde(default)]
    pub days: Option<u64>,
}

/// `POST /api/v1/maintenance/prune` 200 response: rows/files removed per
/// category and the effective cutoff (epoch ms).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct MaintenancePruneResponse {
    pub cutoff_ms: i64,
    pub events: u64,
    pub commands: u64,
    pub auth_tokens: u64,
    pub bind_codes: u64,
    pub telemetry_events: u64,
    /// Archived sessions older than the cutoff purged (with their cascaded
    /// rows: events/messages/search/state/queue/read-state/...).
    #[serde(default)]
    pub archived_sessions: u64,
    /// `session_events` rows removed with purged archived sessions.
    #[serde(default)]
    pub archived_session_events: u64,
    /// `messages` rows removed with purged archived sessions.
    #[serde(default)]
    pub archived_session_messages: u64,
    pub expired_uploads: u64,
    pub expired_upload_chunks: u64,
    pub expired_upload_dirs: u64,
    pub orphan_blobs: u64,
    pub orphan_upload_dirs: u64,
    pub tmp_files: u64,
}

/// `GET /api/v1/maintenance/status` 200 response: row counts plus blob store
/// file count / total bytes under the configured blob root.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct MaintenanceStatusResponse {
    pub sessions: i64,
    pub events: i64,
    pub messages: i64,
    pub machines: i64,
    pub devices: i64,
    pub files: i64,
    pub file_uploads: i64,
    pub auth_tokens: i64,
    pub bind_codes: i64,
    pub observations: i64,
    pub telemetry_events: i64,
    pub hub_settings: i64,
    pub blob_files: u64,
    pub blob_bytes: u64,
}

/// One observation/activity item (`GET /api/v1/activity` and
/// `GET /api/v1/sessions/{id}/observations`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ObservationDto {
    pub seq: i64,
    pub id: String,
    pub namespace: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
    pub kind: String,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub payload: Option<Value>,
    pub created_at: i64,
}

/// `GET /api/v1/activity` 200 response: newest-first observations plus a
/// `nextCursor` (last `seq` as decimal string) when a full page was returned.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ActivityResponse {
    pub items: Vec<ObservationDto>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

/// One client-reported telemetry event in `POST /api/v1/telemetry/events`.
/// Wire key for `eventType` is `type` (`"type": "perf"`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryEventInput {
    #[serde(rename = "type")]
    pub event_type: String,
    pub name: String,
    #[serde(default)]
    pub value: Option<f64>,
    #[serde(default)]
    pub ts: Option<i64>,
    #[serde(default)]
    pub attributes: Option<Value>,
}

/// `POST /api/v1/telemetry/events` body (`events` 1..=configured batch max,
/// default 100).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryIngestRequest {
    pub events: Vec<TelemetryEventInput>,
}

/// `POST /api/v1/telemetry/events` 202 response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryIngestResponse {
    pub accepted: u64,
}

/// One aggregate bucket of `GET /api/v1/telemetry/summary` (`key` is the
/// `type` or `name` value; `sum`/`avg`/`min`/`max` are `null` when no event
/// carried a numeric `value`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryBucketDto {
    pub key: String,
    pub count: i64,
    #[serde(default)]
    pub sum: Option<f64>,
    #[serde(default)]
    pub avg: Option<f64>,
    #[serde(default)]
    pub min: Option<f64>,
    #[serde(default)]
    pub max: Option<f64>,
}

/// `GET /api/v1/telemetry/summary?from=&to=&namespace=` 200 response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySummaryResponse {
    #[serde(default)]
    pub from: Option<i64>,
    #[serde(default)]
    pub to: Option<i64>,
    pub total: i64,
    pub by_type: Vec<TelemetryBucketDto>,
    pub by_name: Vec<TelemetryBucketDto>,
}

/// One stored telemetry event (`GET /api/v1/telemetry/events`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryEventDto {
    pub id: String,
    pub namespace: String,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(rename = "type")]
    pub event_type: String,
    pub name: String,
    #[serde(default)]
    pub value: Option<f64>,
    pub ts: i64,
    #[serde(default)]
    pub attributes: Option<Value>,
    pub received_at: i64,
}

/// `GET /api/v1/telemetry/events` 200 response (newest first).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryEventsResponse {
    pub events: Vec<TelemetryEventDto>,
}
