//! Builds of the runner, kept by the hub and handed to its machines — the
//! page's "upgrade this machine's runner". A build is put on the hub once
//! (`POST /api/v1/runner-builds`, the executable as the body); a machine's
//! runner is sent to it (`runner.upgrade`) with a grant to fetch it, checks
//! what it got against the hash the hub states, puts it in place of its own
//! executable and starts again when nothing is running on it.
//!
//! A platform's newest build is the one its machines are brought to: an
//! administrator asks for a machine, or the hub brings every connected runner
//! along by itself — when a build is put on and every few minutes — never
//! interrupting a turn for it (`bring_runners_to_builds`) — and not to
//! everyone at once: a platform's newest build goes to one runner of the
//! platform first and to the rest only after that one has been on it for the
//! soak (`may_send`), so a build that cannot run stops at one machine.

use std::collections::HashMap;
use std::time::Duration;

use axum::body::Body;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use berry_protocol::{RunnerUpgradeParams, methods};
use berry_store::{NewRunnerBuild, RunnerBuildRow};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::ApiError;
use crate::files::read_limited_body;
use crate::http::require_client;
use crate::runner_packages::{
    ByteRange, begin_machine_upgrade, manifest_header, parse_range, plan_upload,
};
use crate::state::{ActiveTurn, AppState, now_ms, runner_request};

/// The most one build may be: a runner is some tens of megabytes.
const MAX_BUILD_BYTES: u64 = 256 * 1024 * 1024;
/// The builds kept in the answer of a listing.
const BUILDS_LISTED: usize = 200;
/// How long a grant is good after the hub sent the upgrade it rides on, and
/// how many are kept at most.
const DOWNLOAD_GRANT_MS: i64 = 30 * 60 * 1000;
const DOWNLOAD_GRANTS_KEPT: usize = 2_000;
/// How long the hub waits for a runner to fetch a build and put it in place:
/// a slow link takes its time over tens of megabytes, and the page that asked
/// gives up a little after this.
const UPGRADE_TIMEOUT: Duration = Duration::from_secs(170);

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/runner-builds",
            post(upload_runner_build).get(list_runner_builds),
        )
        .route(
            "/api/v1/runner-builds/{id}/content",
            get(download_runner_build),
        )
        .route(
            "/api/v1/runner-builds/{id}",
            axum::routing::delete(delete_runner_build),
        )
        .route("/api/v1/machines/{id}/upgrade-runner", post(upgrade_runner))
        .route(
            "/api/v1/runtime-builds",
            post(upload_runner_build).get(list_runner_builds),
        )
        .route(
            "/api/v1/runtime-builds/{id}/content",
            get(download_runner_build),
        )
        .route(
            "/api/v1/runtime-builds/{id}",
            axum::routing::delete(delete_runner_build),
        )
        .route(
            "/api/v1/machines/{id}/upgrade-runtime",
            post(upgrade_runner),
        )
}

/// One grant: the build it opens and when it stops doing so.
pub struct BuildGrant {
    pub build_id: String,
    pub expires_at: i64,
}

/// A build as the hub states it to a client.
fn build_json(build: &RunnerBuildRow) -> Value {
    let mut value = json!({
        "id": build.id,
        "platform": build.platform,
        "version": build.version,
        "sha256": build.sha256,
        "size": build.size,
        "createdAt": build.created_at,
    });
    if let Some(format) = &build.package_format {
        value["packageFormat"] = json!(format);
    }
    if let Some(sha) = &build.package_sha256 {
        value["packageSha256"] = json!(sha);
    }
    if let Some(size) = build.package_size {
        value["packageSize"] = json!(size);
    }
    value
}

/// A platform name as the hub states it: `darwin-arm64`, `linux-x64`.
fn platform_name(raw: &str) -> Result<String, ApiError> {
    let platform = raw.trim().to_ascii_lowercase();
    let well_formed = !platform.is_empty()
        && platform.len() <= 32
        && platform
            .split('-')
            .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_alphanumeric()));
    if well_formed {
        Ok(platform)
    } else {
        Err(ApiError::bad_request(
            "invalid_request",
            "platform must be an operating system and an architecture, like darwin-arm64 or linux-x64",
        ))
    }
}

/// Whether the bytes begin as an executable does: a Mach-O file (thin or
/// universal), an ELF one, or a Windows one. A build that is anything else —
/// an archive, for one — is refused here rather than put on every machine.
fn looks_executable(bytes: &[u8]) -> bool {
    const MACHO64_LE: [u8; 4] = [0xcf, 0xfa, 0xed, 0xfe];
    const MACHO64_BE: [u8; 4] = [0xfe, 0xed, 0xfa, 0xcf];
    const MACHO_FAT: [u8; 4] = [0xca, 0xfe, 0xba, 0xbe];
    const ELF: [u8; 4] = [0x7f, b'E', b'L', b'F'];
    const WINDOWS: [u8; 2] = *b"MZ";
    if bytes.len() < 4 {
        return false;
    }
    let head: [u8; 4] = [bytes[0], bytes[1], bytes[2], bytes[3]];
    [MACHO64_LE, MACHO64_BE, MACHO_FAT, ELF].contains(&head) || head[..2] == WINDOWS
}

/// `POST /api/v1/runner-builds?platform=&version=` (admin) -> 201
/// `{id, platform, version, sha256, size, createdAt}`: the body is the
/// runner's executable for that platform. From then on it is the build a
/// runner of that platform is brought to.
async fn upload_runner_build(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Body,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let caller = require_client(&state, &headers).await?;
    crate::auth::require_admin(&caller)?;
    let platform = platform_name(query.get("platform").map(String::as_str).unwrap_or(""))?;
    let version = query
        .get("version")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty() && v.len() <= 64 && !v.chars().any(char::is_control))
        .ok_or_else(|| {
            ApiError::bad_request(
                "invalid_request",
                "version is required: a name for the build, at most 64 characters",
            )
        })?;
    let format = query
        .get("format")
        .map(|v| v.trim().to_ascii_lowercase())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "exe".to_string());
    if format != "exe" && format != "tar.zst" {
        return Err(ApiError::bad_request(
            "invalid_request",
            "format must be exe or tar.zst",
        ));
    }
    if let Some(len) = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        && len > MAX_BUILD_BYTES
    {
        return Err(ApiError::payload_too_large(
            "build_too_large",
            format!("a build must be at most {MAX_BUILD_BYTES} bytes"),
        ));
    }
    let bytes = read_limited_body(body, MAX_BUILD_BYTES, "build_too_large").await?;
    if format == "exe" && !looks_executable(&bytes) {
        return Err(ApiError::unsupported_media_type(
            "not_an_executable",
            "the body must be the runner's executable, not an archive of it",
        ));
    }
    let planned = plan_upload(
        &bytes,
        &format,
        headers.get("x-berry-ota-manifest"),
        &version,
    )?;
    let manifest_verification = match planned.ota_manifest.as_deref() {
        Some(manifest) => Some(crate::runner_packages::verify_manifest_detailed(
            manifest,
            &state.config.ota_public_keys,
        )?),
        None => None,
    };
    let put = state.blobs.put_bytes(&bytes).await.map_err(|err| {
        tracing::error!(error = %err, "blob write failed");
        ApiError::internal("failed to store the build")
    })?;
    let expected_blob = planned
        .package_sha256
        .as_deref()
        .unwrap_or(planned.runner_sha256.as_str());
    if !put.sha256.eq_ignore_ascii_case(expected_blob) {
        return Err(ApiError::internal("stored build hash mismatch"));
    }
    let row = state
        .store
        .insert_runner_build(&NewRunnerBuild {
            id: None,
            platform: platform.clone(),
            version: version.clone(),
            sha256: planned.runner_sha256,
            size: planned.runner_size,
            package_format: planned.package_format,
            package_sha256: planned.package_sha256,
            package_size: planned.package_size,
            ota_manifest: planned.ota_manifest,
        })
        .await
        .map_err(ApiError::from_store)?;
    let mut audit_detail = json!({
        "platform": row.platform,
        "version": row.version,
        "sha256": row.sha256,
    });
    if let Some(format) = &row.package_format {
        audit_detail["packageFormat"] = json!(format);
    }
    if let Some(verification) = &manifest_verification {
        audit_detail["trustedFingerprints"] = json!(verification.trusted_fingerprints);
        audit_detail["matchedFingerprints"] = json!(verification.matched_fingerprints);
        audit_detail["primarySignerFingerprint"] =
            json!(verification.primary_signature_fingerprint);
        audit_detail["declaredPubkeys"] = json!(verification.declared_pubkeys);
        audit_detail["signatureCount"] = json!(verification.signature_count);
    }
    let _ = state
        .store
        .append_hub_audit(
            crate::bootstrap::actor_label(&caller),
            "runner_build.put",
            &row.id,
            Some(&audit_detail),
        )
        .await;
    tracing::info!(
        build_id = %row.id,
        platform = %row.platform,
        version = %row.version,
        size = row.size,
        "runner build put on the hub"
    );
    // The machines are brought to it now, not at the next look.
    let hub = state.clone();
    tokio::spawn(async move {
        bring_runners_to_builds(&hub).await;
    });
    let mut body = build_json(&row);
    if let Some(verification) = &manifest_verification {
        body["signerFingerprint"] = json!(
            verification
                .primary_signature_fingerprint
                .clone()
                .or_else(|| verification.matched_fingerprints.first().cloned())
        );
        body["matchedFingerprints"] = json!(verification.matched_fingerprints);
        body["declaredPubkeys"] = json!(verification.declared_pubkeys);
    }
    Ok((StatusCode::CREATED, Json(body)))
}

/// `GET /api/v1/runner-builds` -> `{builds, latest}`: the builds put on the
/// hub, newest first, and for each platform the newest one.
async fn list_runner_builds(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    require_client(&state, &headers).await?;
    let rows = state
        .store
        .list_runner_builds()
        .await
        .map_err(ApiError::from_store)?;
    let rows: Vec<RunnerBuildRow> = rows.into_iter().take(BUILDS_LISTED).collect();
    let mut latest: HashMap<String, Value> = HashMap::new();
    for row in &rows {
        latest
            .entry(row.platform.clone())
            .or_insert_with(|| build_json(row));
    }
    Ok(Json(json!({
        "builds": rows.iter().map(build_json).collect::<Vec<_>>(),
        "latest": latest,
    })))
}

/// A grant to fetch `build_id`, as the token to present.
fn issue_grant(state: &AppState, build_id: &str) -> String {
    let now = now_ms();
    let token = crate::auth::generate_token();
    let mut grants = state
        .build_grants
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if grants.len() >= DOWNLOAD_GRANTS_KEPT {
        grants.retain(|_, grant| grant.expires_at > now);
    }
    grants.insert(
        crate::auth::sha256_hex(&token),
        BuildGrant {
            build_id: build_id.to_string(),
            expires_at: now + DOWNLOAD_GRANT_MS,
        },
    );
    token
}

/// Whether the request's bearer token is a live grant for the build `id`.
fn build_by_grant(state: &AppState, headers: &HeaderMap, id: &str) -> Option<()> {
    let token = crate::auth::bearer_from_headers(headers)?;
    let grants = state
        .build_grants
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let grant = grants.get(&crate::auth::sha256_hex(&token))?;
    (grant.build_id == id && grant.expires_at > now_ms()).then_some(())
}

/// `GET /api/v1/runner-builds/{id}/content`: the executable's bytes. A
/// runner sent to a build fetches it with the grant the hub gave it (as the
/// bearer token), for the grant's half hour; anyone else has to be an
/// administrator.
async fn download_runner_build(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    // Authenticate before looking the build up: an unauthenticated caller
    // must not be able to probe which build ids exist (401/403 first, 404
    // only for a caller that may read builds).
    if build_by_grant(&state, &headers, &id).is_none() {
        let caller = require_client(&state, &headers).await?;
        crate::auth::require_admin(&caller)?;
    }
    let build = state
        .store
        .get_runner_build(&id)
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| ApiError::not_found("build_not_found", format!("build {id} not found")))?;
    let content_sha = build
        .package_sha256
        .as_deref()
        .unwrap_or(build.sha256.as_str());
    let bytes = match state.blobs.read_bytes(content_sha).await {
        Ok(Some(bytes)) => bytes,
        Ok(None) => {
            return Err(ApiError::not_found(
                "build_not_found",
                format!("content for build {id} is not available"),
            ));
        }
        Err(err) => {
            tracing::error!(error = %err, build_id = %id, "failed to read blob");
            return Err(ApiError::internal("failed to read build content"));
        }
    };
    let total = bytes.len();
    let range = parse_range(headers.get(header::RANGE), total);
    if range == ByteRange::Unsatisfiable {
        return Err(ApiError::new(
            StatusCode::RANGE_NOT_SATISFIABLE,
            "range_not_satisfiable",
            format!("requested range is outside the {total}-byte build"),
        ));
    }
    let (status, body_bytes, content_range) = match range {
        ByteRange::Partial { start, end } => (
            StatusCode::PARTIAL_CONTENT,
            bytes[start..=end].to_vec(),
            Some(format!("bytes {start}-{end}/{total}")),
        ),
        ByteRange::Full | ByteRange::Unsatisfiable => (StatusCode::OK, bytes, None),
    };
    let length = HeaderValue::from_str(&body_bytes.len().to_string())
        .unwrap_or_else(|_| HeaderValue::from_static("0"));
    let etag = HeaderValue::from_str(&format!("\"{content_sha}\""))
        .unwrap_or_else(|_| HeaderValue::from_static("\"0\""));
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CONTENT_DISPOSITION, "attachment")
        .header(header::CONTENT_LENGTH, length)
        .header(header::ETAG, etag)
        .header(header::ACCEPT_RANGES, "bytes")
        .header("x-content-type-options", "nosniff")
        .header(
            "x-berry-build-format",
            build.package_format.as_deref().unwrap_or("exe"),
        );
    if let Some(content_range) = content_range {
        builder = builder.header(header::CONTENT_RANGE, content_range);
    }
    if let Some(raw_manifest) = &build.ota_manifest
        && let Some(header_value) = manifest_header(raw_manifest)
    {
        builder = builder.header("x-berry-ota-manifest", header_value);
    }
    let mut resp = builder
        .body(Body::from(body_bytes))
        .map_err(|_| ApiError::internal("failed to build download response"))?;
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=0"),
    );
    Ok(resp.into_response())
}

/// `DELETE /api/v1/runner-builds/{id}` (admin) -> 204. A machine that runs
/// the build keeps running it; the build is only no longer offered.
async fn delete_runner_build(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let caller = require_client(&state, &headers).await?;
    crate::auth::require_admin(&caller)?;
    let gone = state
        .store
        .delete_runner_build(&id)
        .await
        .map_err(ApiError::from_store)?;
    if !gone {
        return Err(ApiError::not_found(
            "build_not_found",
            format!("build {id} not found"),
        ));
    }
    let _ = state
        .store
        .append_hub_audit(
            crate::bootstrap::actor_label(&caller),
            "runner_build.delete",
            &id,
            None,
        )
        .await;
    Ok(StatusCode::NO_CONTENT)
}

/// What a runner said about its own build in its hello.
struct RunnerBuild {
    platform: Option<String>,
    sha256: Option<String>,
}

fn runner_build(capabilities: Option<&Value>) -> RunnerBuild {
    let text = |key: &str| {
        capabilities
            .and_then(|caps| caps.get(key))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    RunnerBuild {
        platform: text("buildPlatform"),
        sha256: text("buildSha256"),
    }
}

/// What every connected runner that named its build is on, by machine: the
/// row of `runner_builds` with the hash its hello named. A runner that is
/// away, said no hash, or runs a build the hub no longer keeps is absent.
pub async fn builds_of_connected(state: &AppState) -> HashMap<String, RunnerBuildRow> {
    let named: Vec<(String, String)> = {
        let runners = state.runners.read().await;
        runners
            .iter()
            .filter_map(|(machine_id, handle)| {
                handle
                    .build_sha256
                    .clone()
                    .filter(|sha| !sha.is_empty())
                    .map(|sha| (machine_id.clone(), sha))
            })
            .collect()
    };
    if named.is_empty() {
        return HashMap::new();
    }
    let Ok(keeps) = state.store.list_runner_builds().await else {
        return HashMap::new();
    };
    named
        .into_iter()
        .filter_map(|(machine_id, sha)| {
            keeps
                .iter()
                .find(|build| build.sha256 == sha)
                .cloned()
                .map(|build| (machine_id, build))
        })
        .collect()
}

/// A runner of a build that cannot upgrade itself (it predates `runner.upgrade`).
fn runner_predates_upgrade() -> ApiError {
    ApiError::new(
        StatusCode::NOT_IMPLEMENTED,
        "runner_too_old",
        "this machine's runner is of a build that cannot upgrade itself; replace its executable once by hand",
    )
}

/// What there is to do for a machine whose runner is connected.
#[allow(clippy::large_enum_variant)]
enum Due {
    /// It already is the newest build kept for its platform.
    Current(RunnerBuildRow),
    /// It is to be sent to this build.
    Upgrade {
        handle: crate::state::RunnerHandle,
        build: RunnerBuildRow,
    },
}

/// Look at a machine's runner: connected, able to upgrade itself, and which
/// build of its platform it is to be brought to. A runner that predates the
/// upgrade: `runner_too_old`; no build for its platform: `no_build`.
async fn upgrade_due(state: &AppState, machine_id: &str) -> Result<Due, ApiError> {
    let machine = state
        .store
        .get_machine(machine_id)
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| {
            ApiError::not_found(
                "machine_not_found",
                format!("machine {machine_id} not found"),
            )
        })?;
    let handle = state
        .runners
        .read()
        .await
        .get(&machine.id)
        .cloned()
        .ok_or_else(|| {
            ApiError::conflict(
                "runner_unavailable",
                "the machine's runner is not connected",
            )
        })?;
    let own = runner_build(machine.capabilities.as_ref());
    let Some(platform) = own.platform.as_deref() else {
        return Err(runner_predates_upgrade());
    };
    let build = state
        .store
        .latest_runner_build(platform)
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| {
            ApiError::conflict(
                "no_build",
                format!("no build of the runner for {platform} has been put on the hub"),
            )
        })?;
    if own.sha256.as_deref() == Some(build.sha256.as_str()) {
        return Ok(Due::Current(build));
    }
    if build.package_format.as_deref() == Some("tar.zst")
        && !machine
            .capabilities
            .as_ref()
            .and_then(|capabilities| capabilities.get("otaTarZstd"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    {
        return Err(ApiError::conflict(
            "build_package_unsupported",
            "the newest runner build is a signed tar.zst package, but this runner cannot install it; migrate the machine to berry-shim A/B slots first",
        ));
    }
    // Dual-key rotation (`2.2-W2-02`): do not send a build whose signed
    // manifest the target runner cannot verify. Runners declaring
    // `otaPubkeys` accept any signature matching a declared key; old runners
    // omitting it only verify the legacy `signature` field with the first
    // configured (legacy) key.
    if let Some(manifest) = build.ota_manifest.as_deref()
        && let Err(err) = crate::runner_packages::manifest_compatible_with_machine(
            manifest,
            &state.config.ota_public_keys,
            machine.capabilities.as_ref(),
        )
    {
        tracing::warn!(
            machine_id = %machine_id,
            build_id = %build.id,
            version = %build.version,
            reason = %err.code,
            message = %err.message,
            "runner build manifest is not verifiable by this machine's OTA keys"
        );
        return Err(err);
    }
    Ok(Due::Upgrade { handle, build })
}

/// What came of sending a runner to a build: what the runner said it did.
struct Sent {
    state: String,
    previous: Option<String>,
}

/// Send the machine's runner to `build` and say what it did — `restarting`
/// when it put the build in place and is about to start again, `staged` when
/// something was running and it put the build beside its own.
async fn send_upgrade(
    state: &AppState,
    handle: &crate::state::RunnerHandle,
    build: &RunnerBuildRow,
) -> Result<Sent, ApiError> {
    let token = issue_grant(state, &build.id);
    let result = match runner_request(
        state,
        handle,
        methods::RUNNER_UPGRADE,
        json!(RunnerUpgradeParams {
            build_id: build.id.clone(),
            version: Some(build.version.clone()),
            sha256: build.sha256.clone(),
            size: build.size,
            package_sha256: build.package_sha256.clone(),
            package_size: build.package_size,
            download_token: token,
        }),
        UPGRADE_TIMEOUT,
    )
    .await
    {
        Ok(result) => result,
        Err(err) if err.code == "method_not_found" => return Err(runner_predates_upgrade()),
        Err(err) => return Err(ApiError::conflict(err.code, err.message)),
    };
    Ok(Sent {
        state: result
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("staged")
            .to_string(),
        previous: result
            .get("previousSha256")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

/// What the answer says of what the runner did.
fn message_for(state: &str, build: &RunnerBuildRow) -> String {
    match state {
        "restarting" => format!(
            "the machine's runner is restarting on build {}",
            build.version
        ),
        "staged" => format!(
            "build {} is in place on the machine; its runner changes to it when nothing is running",
            build.version
        ),
        "candidate_booting" => format!(
            "build {} is installed in the inactive A/B slot on the machine; its candidate is booting and the hub cuts over when it is ready",
            build.version
        ),
        other => format!(
            "the machine's runner answered `{other}` for build {}",
            build.version
        ),
    }
}

/// `POST /api/v1/machines/{id}/upgrade-runner` body.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpgradeRunnerBody {
    /// How the runner takes the build over: `idle` when nothing is running
    /// on it; `forced` after its running turns are cancelled — the
    /// administrator chose interruption over waiting; `resume` is `forced`
    /// and the interrupted turns' prompts are sent again once the runner is
    /// back on the new build; `stalled` is `resume` for the turns nobody is
    /// driving only, and `idle` for a turn at work. **Omitted means
    /// `stalled`** — an update asked for is brought in without cutting a
    /// turn that is at work.
    #[serde(default)]
    pub mode: Option<String>,
}

/// `POST /api/v1/machines/{id}/upgrade-runner {mode?}` (admin) -> `{ok,
/// state, build, mode, cancelledTurns, previousSha256?, message}`: the
/// machine's runner is sent to the newest build for its platform. `current`
/// when it already is that build; `restarting` when it put the build in place
/// and is about to start again; `staged` when something was running, so it
/// put the build beside its own and changes to it when nothing is. A runner
/// that predates the upgrade: 501 `runner_too_old`. No build for its
/// platform: 409 `no_build`.
async fn upgrade_runner(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<UpgradeRunnerBody>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    crate::auth::require_admin(&caller)?;
    let body = crate::http::parse_json(body)?;
    let mode = body.mode.as_deref().map(str::trim).unwrap_or("stalled");
    if !matches!(mode, "idle" | "drain" | "stalled" | "forced" | "resume") {
        return Err(ApiError::bad_request(
            "invalid_request",
            "mode must be idle, drain, stalled, forced or resume",
        ));
    }
    state
        .store
        .get_machine(&id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|machine| caller.can_access_machine(machine))
        .ok_or_else(|| {
            ApiError::not_found("machine_not_found", format!("machine {id} not found"))
        })?;
    let Some(_upgrade_guard) = begin_machine_upgrade(&id) else {
        return Err(ApiError::conflict(
            "upgrade_in_progress",
            "an upgrade of this machine's runner is already in flight",
        ));
    };
    let (handle, build) = match upgrade_due(&state, &id).await? {
        Due::Current(build) => {
            return Ok(Json(json!({
                "ok": true,
                "state": "current",
                "build": build_json(&build),
                "mode": mode,
                "cancelledTurns": 0,
                "message": format!("the machine's runner already is build {}", build.version),
            })));
        }
        Due::Upgrade { handle, build } => (handle, build),
    };
    // `forced`: what runs on the machine is stopped first, so the runner has
    // nothing to wait for. The prompts are the hub's own to settle after.
    // `resume` does the same and remembers what each cut turn was asked to
    // do, to send again once the runner is on the new build. `stalled` cuts
    // only the turns nobody is driving — started, not waiting on the person,
    // and with no word from the agent for `BERRY_HUB_UPGRADE_CUT_QUIET_MS`
    // — and keeps the prompt of each to send again, unless it had answered
    // already (nothing of it is lost, and sending it again would be a second
    // answer). A turn at work is left alone: the build is staged for its
    // runner, as under `idle`.
    let mut cancelled_turns = 0usize;
    let mut resume_ids: Vec<i64> = Vec::new();
    let cut_all = matches!(mode, "forced" | "resume");
    let cut_stalled = mode == "stalled" && state.config.upgrade_cut_quiet_ms > 0;
    if cut_all || cut_stalled {
        let quiet_ms = state.config.upgrade_cut_quiet_ms;
        let busy: Vec<(String, ActiveTurn)> = state
            .active_turns
            .read()
            .await
            .iter()
            .map(|(session_id, turn)| (session_id.clone(), turn.clone()))
            .collect();
        for (session_id, turn) in busy {
            let Ok(Some(session)) = state.store.get_session(&session_id).await else {
                continue;
            };
            if session.machine_id.as_deref() != Some(id.as_str()) {
                continue;
            }
            let resume = if cut_stalled {
                let Some(silence) =
                    crate::turn_notices::silence(&state, &session.id, &turn, now_ms()).await
                else {
                    continue;
                };
                if silence.silent_ms < quiet_ms {
                    continue;
                }
                if silence.answered {
                    None
                } else {
                    resume_of_turn(&state, &session.id).await
                }
            } else if mode == "resume" {
                resume_of_turn(&state, &session.id).await
            } else {
                None
            };
            match crate::http::dispatch_cancel(
                &state,
                &caller,
                &session.id,
                None,
                Some("runner upgraded by an administrator"),
            )
            .await
            {
                Ok(_) => {
                    cancelled_turns += 1;
                    if let Some((message_id, prompt, attachments)) = resume {
                        match state
                            .store
                            .insert_runner_resume(
                                &id,
                                &session.id,
                                message_id.as_deref(),
                                &prompt,
                                &attachments,
                                &build.sha256,
                                now_ms(),
                            )
                            .await
                        {
                            Ok(resume_id) => resume_ids.push(resume_id),
                            Err(err) => tracing::warn!(
                                session_id = %session.id,
                                error = %err,
                                "a turn cut by the upgrade could not be kept for resuming"
                            ),
                        }
                    }
                }
                Err(err) => tracing::warn!(
                    session_id = %session.id,
                    reason = %err.code,
                    "a turn could not be cancelled before the runner's upgrade"
                ),
            }
        }
        if cancelled_turns > 0 {
            // The turns end on the machine a moment after they are told to.
            tokio::time::sleep(Duration::from_millis(1500)).await;
        }
    }
    // `drain` (Wave 3 / D3): pause dispatching new turns for a bounded lease
    // (`DEFAULT_DRAIN_LEASE_MS`, 3 min) so in-flight turns finish cleanly
    // without cancellation. If sibling long-running sessions keep the runner
    // busy past the lease, the watchdog clears the drain hold and immediately
    // flushes queued prompts so idle sessions can never freeze indefinitely.
    let drain_lease_ms = if mode == "drain" {
        AppState::DEFAULT_DRAIN_LEASE_MS
    } else {
        0
    };
    if mode == "drain" {
        state.set_machine_draining_for(&id, drain_lease_ms);
    } else if state.is_machine_draining(&id) {
        state.set_machine_draining(&id, false);
        let flush_state = state.clone();
        let flush_id = id.clone();
        tokio::spawn(async move {
            let _gate = flush_state.queue_gate.lock().await;
            crate::queue::dispatch_machine_queues_locked(&flush_state, &flush_id).await;
        });
    }
    let sent = match send_upgrade(&state, &handle, &build).await {
        Ok(sent) => sent,
        Err(err) => {
            if mode == "drain" {
                state.set_machine_draining(&id, false);
                let flush_state = state.clone();
                let flush_id = id.clone();
                tokio::spawn(async move {
                    let _gate = flush_state.queue_gate.lock().await;
                    crate::queue::dispatch_machine_queues_locked(&flush_state, &flush_id).await;
                });
            }
            // The kept prompts stay. The call failing does not mean the
            // runner stayed on the old build: it swaps the staged build and
            // exits (its idle watcher may beat the reply), so this error can
            // arrive while the new build is already coming up. The prompts go
            // out on that build's hello; if it never comes, the resume
            // window prunes them.
            if !resume_ids.is_empty() {
                tracing::info!(
                    machine_id = %id,
                    resume_prompts = resume_ids.len(),
                    error = %err.code,
                    "the upgrade call failed; the cut turns' prompts stay for the next hello on the new build"
                );
            }
            return Err(err);
        }
    };
    if mode == "drain" {
        if sent.state == "current" {
            state.set_machine_draining(&id, false);
        } else {
            let effective_ms = match sent.state.as_str() {
                "restarting" => 30_000,
                // An A/B candidate boots beside the active generation while
                // the drain hold keeps new prompts queued; the cutover task
                // waits for in-flight turns and releases the hold when it
                // switches (or aborts), with this lease as the hard timeout.
                "candidate_booting" => drain_lease_ms,
                _ => drain_lease_ms,
            };
            state.set_machine_draining_for(&id, effective_ms);
            let watch_state = state.clone();
            let watch_id = id.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis((effective_ms + 250) as u64)).await;
                if watch_state.clear_expired_machine_drain(&watch_id) {
                    tracing::warn!(
                        machine_id = %watch_id,
                        lease_ms = effective_ms,
                        "runner drain lease expired while machine stayed busy; releasing hold and flushing queued prompts"
                    );
                    let _gate = watch_state.queue_gate.lock().await;
                    crate::queue::dispatch_machine_queues_locked(&watch_state, &watch_id).await;
                }
            });
        }
    }
    let message = message_for(&sent.state, &build);
    let _ = state
        .store
        .append_hub_audit(
            crate::bootstrap::actor_label(&caller),
            "runner.upgrade",
            &id,
            Some(&json!({
                "platform": build.platform,
                "version": build.version,
                "sha256": build.sha256,
                "state": sent.state,
                "mode": mode,
                "cancelledTurns": cancelled_turns,
                "previousSha256": sent.previous,
            })),
        )
        .await;
    tracing::info!(
        machine_id = %id,
        build_id = %build.id,
        version = %build.version,
        state = %sent.state,
        mode,
        cancelled_turns,
        "a runner sent to a build"
    );
    Ok(Json(json!({
        "ok": true,
        "state": sent.state,
        "build": build_json(&build),
        "mode": mode,
        "cancelledTurns": cancelled_turns,
        "previousSha256": sent.previous,
        "message": message,
    })))
}

/// How long the hub waits before it asks a runner again that stayed on its
/// old build — it had something running and staged the new one.
const ASK_AGAIN_MS: i64 = 10 * 60 * 1000;

/// How long a turn cut by a `resume` upgrade waits for its runner to come
/// back on the new build.
const RESUME_TTL_MS: i64 = 30 * 60 * 1000;

/// What the session's running turn was asked to do — the prompt and its
/// attachments, read from the projected user message (the active turn's
/// prompt row while the hub still knows it, the newest user message
/// otherwise). `None` when the session holds no prompt to send again.
async fn resume_of_turn(
    state: &AppState,
    session_id: &str,
) -> Option<(Option<String>, String, Vec<berry_protocol::AttachmentRef>)> {
    let prompt_id = state
        .active_turns
        .read()
        .await
        .get(session_id)
        .and_then(|turn| turn.prompt_message_id.clone());
    let mut row = match prompt_id.as_deref() {
        Some(id) => state.store.get_message(session_id, id).await.ok().flatten(),
        None => None,
    };
    if row.is_none() {
        row = state
            .store
            .list_messages(session_id, 50, None)
            .await
            .ok()
            .and_then(|mut rows| {
                rows.sort_by_key(|row| row.seq);
                rows.into_iter()
                    .rev()
                    .find(|row| row.role.as_deref() == Some("user"))
            });
    }
    let row = row?;
    let prompt = row
        .content
        .get("text")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)?;
    let attachments: Vec<berry_protocol::AttachmentRef> = row
        .content
        .get("attachments")
        .cloned()
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or_default();
    Some((Some(row.id.clone()), prompt, attachments))
}

/// The machine's runner said hello: send again the turns a `resume` upgrade
/// cut, those whose build is the one the runner now reports. A hello from
/// the old process leaves the rows for the next one; rows older than
/// [`RESUME_TTL_MS`] are dropped. A row is not sent when the session no
/// longer belongs to this machine, already runs something (a newer prompt
/// took the turn), or the user wrote again since the cut.
pub async fn resume_after_upgrade(state: &AppState, machine_id: &str, build_sha256: Option<&str>) {
    let now = now_ms();
    if let Err(err) = state.store.prune_runner_resumes(now - RESUME_TTL_MS).await {
        tracing::warn!(error = %err, "could not prune old runner resume rows");
    }
    let Some(sha) = build_sha256.filter(|sha| !sha.trim().is_empty()) else {
        return;
    };
    let rows = match state.store.list_runner_resumes(machine_id, sha).await {
        Ok(rows) => rows,
        Err(err) => {
            tracing::warn!(
                error = %err,
                machine_id = %machine_id,
                "could not read the turns a resume upgrade cut"
            );
            return;
        }
    };
    if rows.is_empty() {
        return;
    }
    let mut consumed: Vec<i64> = Vec::with_capacity(rows.len());
    for row in rows {
        consumed.push(row.resume_id);
        let Ok(Some(session)) = state.store.get_session(&row.session_id).await else {
            continue;
        };
        if session.machine_id.as_deref() != Some(machine_id) {
            continue;
        }
        if state
            .active_turns
            .read()
            .await
            .contains_key(&row.session_id)
        {
            continue;
        }
        if session
            .last_user_message_at
            .is_some_and(|at| at > row.created_at)
        {
            continue;
        }
        // The prompt was taken before the cut — that is what is being resumed
        // — so it goes out as the hub's own request for it, not as one the
        // hub is still waiting to hear about.
        match crate::http::dispatch_prompt_again(
            state,
            &row.session_id,
            &row.prompt,
            row.message_id.as_deref(),
            &row.attachments,
        )
        .await
        {
            Ok(response) => tracing::info!(
                machine_id = %machine_id,
                session_id = %row.session_id,
                state = %response.state,
                "a turn cut by the runner upgrade is sent again"
            ),
            Err(err) => tracing::warn!(
                machine_id = %machine_id,
                session_id = %row.session_id,
                error = %err.code,
                "a turn cut by the runner upgrade could not be sent again"
            ),
        }
    }
    if let Err(err) = state.store.delete_runner_resumes(&consumed).await {
        tracing::warn!(error = %err, "could not drop the runner resumes just handled");
    }
}

/// When each machine's runner was last sent to the build it is still not on.
fn asked() -> &'static std::sync::Mutex<HashMap<String, (String, i64)>> {
    static ASKED: std::sync::OnceLock<std::sync::Mutex<HashMap<String, (String, i64)>>> =
        std::sync::OnceLock::new();
    ASKED.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn asked_recently(machine_id: &str, build_sha256: &str) -> bool {
    let asked = asked();
    let asked = asked
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    asked
        .get(machine_id)
        .is_some_and(|(sha256, at)| sha256 == build_sha256 && now_ms() - *at < ASK_AGAIN_MS)
}

fn note_asked(machine_id: &str, build_sha256: &str) {
    let asked = asked();
    asked
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(machine_id.to_string(), (build_sha256.to_string(), now_ms()));
}

fn forget_asked(machine_id: &str) {
    let asked = asked();
    asked
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(machine_id);
}

/// Bring every connected runner to the newest build kept for its platform,
/// as the old hub's own upgrade loop brought its runners along: a runner that
/// can upgrade itself and is not on that build is sent to it — it fetches the
/// build, and changes to it when nothing is running. Nothing is interrupted;
/// a runner of a build that cannot upgrade itself is left for an
/// administrator; a runner that stayed on its old build is asked again after
/// [`ASK_AGAIN_MS`], not at every look. How many runners were sent.
///
/// One look at a time ([`AppState::upgrade_look`]): a build put on the hub
/// looks at once, and so does the tick — two looks that overlap both find a
/// runner not yet asked and send it to a build twice at once (2026-12-29
/// 05:40: the runner staged the build with one ask and answered
/// `upgrade_write_failed` to the other). A look that finds another running
/// stands aside: the running one sees the same runners, and the next tick
/// looks again.
pub async fn bring_runners_to_builds(state: &AppState) -> usize {
    let Ok(_looking) = state.upgrade_look.try_lock() else {
        return 0;
    };
    let machine_ids: Vec<String> = state.runners.read().await.keys().cloned().collect();
    // What every connected runner is on and for how long, for the canary rule.
    let now = now_ms();
    let mut seen = Vec::with_capacity(machine_ids.len());
    for machine_id in &machine_ids {
        let connected_at_ms = state
            .runners
            .read()
            .await
            .get(machine_id)
            .map(|handle| handle.connected_at_ms);
        let Ok(Some(machine)) = state.store.get_machine(machine_id).await else {
            continue;
        };
        let Some(connected_at_ms) = connected_at_ms else {
            continue;
        };
        let own = runner_build(machine.capabilities.as_ref());
        seen.push(Seen {
            machine_id: machine.id.clone(),
            platform: own.platform.unwrap_or_default(),
            sha256: own.sha256,
            connected_for: Duration::from_millis((now - connected_at_ms).max(0) as u64),
        });
    }
    let soak = Duration::from_millis(state.config.runner_upgrade_soak_ms);
    let mut sent = 0usize;
    for machine_id in machine_ids {
        let (handle, build) = match upgrade_due(state, &machine_id).await {
            Ok(Due::Upgrade { handle, build }) => (handle, build),
            Ok(Due::Current(_)) => {
                forget_asked(&machine_id);
                continue;
            }
            // Too old a runner, no build for its platform, or it went away
            // between the listing and the look: nothing to send.
            Err(err)
                if matches!(
                    err.code.as_str(),
                    "runner_too_old" | "no_build" | "machine_not_found"
                ) =>
            {
                continue;
            }
            Err(err) => {
                tracing::debug!(machine_id = %machine_id, reason = %err.code, "a runner was not looked at");
                continue;
            }
        };
        if let Some(me) = seen.iter().find(|runner| runner.machine_id == machine_id) {
            match may_send(
                me,
                &seen,
                &build.sha256,
                &state.config.runner_canary_machines,
                soak,
            ) {
                May::Yes => {}
                May::WaitForCanary { canary } => {
                    tracing::debug!(
                        machine_id = %machine_id,
                        version = %build.version,
                        canary = %canary,
                        soak_secs = soak.as_secs(),
                        "a runner waits for its platform's canary to be on the build"
                    );
                    continue;
                }
            }
        }
        if asked_recently(&machine_id, &build.sha256) {
            continue;
        }
        let Some(upgrade_guard) = begin_machine_upgrade(&machine_id) else {
            continue;
        };
        note_asked(&machine_id, &build.sha256);
        sent += 1;
        let state = state.clone();
        let id = machine_id.clone();
        tokio::spawn(async move {
            let _upgrade_guard = upgrade_guard;
            match send_upgrade(&state, &handle, &build).await {
                Ok(sent) => tracing::info!(
                    machine_id = %id,
                    version = %build.version,
                    state = %sent.state,
                    "a runner brought to the newest build kept for it"
                ),
                Err(err) => tracing::warn!(
                    machine_id = %id,
                    version = %build.version,
                    reason = %err.code,
                    "a runner could not be brought to the newest build kept for it"
                ),
            }
        });
    }
    sent
}

/// Look every `runner_upgrade_tick_ms` and bring the runners along; nothing
/// when that is `0`.
pub fn spawn_runner_upgrades(state: AppState) {
    if state.config.runner_upgrade_tick_ms == 0 {
        return;
    }
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(
                state.config.runner_upgrade_tick_ms.max(1_000),
            ))
            .await;
            bring_runners_to_builds(&state).await;
        }
    });
}

/// One connected runner as the canary rule sees it.
#[derive(Debug, Clone)]
pub struct Seen {
    pub machine_id: String,
    pub platform: String,
    /// The build the runner said it is on, when it said.
    pub sha256: Option<String>,
    /// For how long its connection has been up — a runner that changed its
    /// build starts again, so also for how long it has been on that build.
    pub connected_for: Duration,
}

/// Whether a runner may be sent to its platform's newest build now.
#[derive(Debug, PartialEq, Eq)]
pub enum May {
    Yes,
    /// Another runner of the platform goes first, and has to be on the build
    /// for the soak before anyone else is sent to it.
    WaitForCanary {
        canary: String,
    },
}

/// The canary rule. A platform's newest build reaches one runner of the
/// platform first — a designated one when any is connected, else the one
/// whose connection is the oldest — and the others only once a runner has
/// been on that build for `soak`, by the clock of its connection. A build
/// that takes its canary down never gets past it: the canary keeps coming
/// back, and never stays up for the soak. With no soak every runner is sent
/// at once.
pub fn may_send(
    seen: &Seen,
    others: &[Seen],
    build_sha256: &str,
    designated: &[String],
    soak: Duration,
) -> May {
    if soak.is_zero() {
        return May::Yes;
    }
    let is_designated = |runner: &Seen| designated.contains(&runner.machine_id);
    let platform: Vec<&Seen> = others
        .iter()
        .filter(|other| other.platform == seen.platform && other.machine_id != seen.machine_id)
        .chain(std::iter::once(seen))
        .collect();
    // A runner already on the build, the one on it the longest, is what the
    // others wait for.
    let reference = platform
        .iter()
        .copied()
        .filter(|runner| runner.sha256.as_deref() == Some(build_sha256))
        .max_by_key(|runner| (is_designated(runner), runner.connected_for));
    if let Some(reference) = reference {
        return if reference.connected_for >= soak || reference.machine_id == seen.machine_id {
            May::Yes
        } else {
            May::WaitForCanary {
                canary: reference.machine_id.clone(),
            }
        };
    }
    // Nobody is on the build yet: one goes first.
    let first = platform
        .iter()
        .copied()
        .max_by_key(|runner| (is_designated(runner), runner.connected_for))
        .expect("a platform has the runner asked about");
    if first.machine_id == seen.machine_id {
        May::Yes
    } else {
        May::WaitForCanary {
            canary: first.machine_id.clone(),
        }
    }
}

#[cfg(test)]
mod canary_tests {
    use super::*;

    fn seen(id: &str, platform: &str, sha256: Option<&str>, connected_for: Duration) -> Seen {
        Seen {
            machine_id: id.to_string(),
            platform: platform.to_string(),
            sha256: sha256.map(str::to_string),
            connected_for,
        }
    }

    fn mins(n: u64) -> Duration {
        Duration::from_secs(n * 60)
    }

    fn ids(list: &[&str]) -> Vec<String> {
        list.iter().map(|id| id.to_string()).collect()
    }

    const BUILD: &str = "sha-new";

    #[test]
    fn the_longest_connected_runner_goes_first_and_the_rest_wait_for_it() {
        let home = seen("home", "darwin-arm64", Some("sha-old"), mins(600));
        let office = seen("office", "darwin-arm64", Some("sha-old"), mins(20));
        assert_eq!(
            may_send(&home, std::slice::from_ref(&office), BUILD, &[], mins(30)),
            May::Yes
        );
        assert_eq!(
            may_send(&office, std::slice::from_ref(&home), BUILD, &[], mins(30)),
            May::WaitForCanary {
                canary: "home".into()
            }
        );
    }

    #[test]
    fn a_designated_canary_goes_first_even_when_it_connected_last() {
        let home = seen("home", "darwin-arm64", Some("sha-old"), mins(1));
        let office = seen("office", "darwin-arm64", Some("sha-old"), mins(900));
        let designated = ids(&["home"]);
        assert_eq!(
            may_send(
                &home,
                std::slice::from_ref(&office),
                BUILD,
                &designated,
                mins(30)
            ),
            May::Yes
        );
        assert_eq!(
            may_send(
                &office,
                std::slice::from_ref(&home),
                BUILD,
                &designated,
                mins(30)
            ),
            May::WaitForCanary {
                canary: "home".into()
            }
        );
    }

    #[test]
    fn the_rest_go_once_the_canary_has_been_on_the_build_for_the_soak() {
        let office = seen("office", "darwin-arm64", Some("sha-old"), mins(900));
        let canary_short = seen("home", "darwin-arm64", Some(BUILD), mins(29));
        let canary_long = seen("home", "darwin-arm64", Some(BUILD), mins(30));
        assert_eq!(
            may_send(&office, &[canary_short], BUILD, &[], mins(30)),
            May::WaitForCanary {
                canary: "home".into()
            }
        );
        assert_eq!(
            may_send(&office, &[canary_long], BUILD, &[], mins(30)),
            May::Yes
        );
    }

    #[test]
    fn a_canary_that_keeps_coming_back_never_lets_the_build_past_it() {
        let office = seen("office", "darwin-arm64", Some("sha-old"), mins(900));
        // On the build for four minutes, then gone, then back for four again.
        let canary = seen("home", "darwin-arm64", Some(BUILD), mins(4));
        for _ in 0..10 {
            assert_eq!(
                may_send(&office, std::slice::from_ref(&canary), BUILD, &[], mins(30)),
                May::WaitForCanary {
                    canary: "home".into()
                }
            );
        }
    }

    #[test]
    fn one_runner_of_a_platform_and_another_platform_are_not_held_back() {
        let alone = seen("home", "darwin-arm64", Some("sha-old"), mins(1));
        assert_eq!(may_send(&alone, &[], BUILD, &[], mins(30)), May::Yes);
        let other_platform = seen("server", "linux-x64", Some("sha-old"), mins(900));
        assert_eq!(
            may_send(&alone, &[other_platform], BUILD, &[], mins(30)),
            May::Yes
        );
    }

    #[test]
    fn with_no_soak_every_runner_is_sent_at_once() {
        let home = seen("home", "darwin-arm64", Some("sha-old"), mins(600));
        let office = seen("office", "darwin-arm64", Some("sha-old"), mins(1));
        assert_eq!(
            may_send(&office, &[home], BUILD, &[], Duration::ZERO),
            May::Yes
        );
    }
}
