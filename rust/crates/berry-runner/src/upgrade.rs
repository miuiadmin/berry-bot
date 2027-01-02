//! Bringing this runner to a build the hub keeps (`runner.upgrade`): the
//! executable is fetched with the grant the hub gave, checked against the
//! hash the hub states and put beside this one — in place of it at once when
//! nothing is running, else when nothing is — and this process ends so that
//! what runs the runner (launchd, systemd) starts the new one.
//!
//! Beside the executable: `<exe>.next` is a build fetched whole and checked,
//! `<exe>.next.sha256` says what it must hash to, `<exe>.download` is one on
//! its way in, and `<exe>.prev` is the executable as it was before the last
//! change. `<exe>.upgraded` is left when a new build is put in place, and
//! counts its starts until the hub accepts that runner's `runner.hello`; a
//! build that is started [`STARTS_ALLOWED`] times without coming up is
//! taken back off, and the one before it put in its place.
//!
//! The changing of files is done by functions that take the executable's
//! path, so they are tried on a stand-in; only the thin wrappers at the call
//! sites name this process's own executable.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use berry_protocol::{RpcError, RunnerUpgradeParams, RunnerUpgradeResult};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio_util::sync::CancellationToken;

/// How long the whole fetch may take: tens of megabytes over a slow link. The
/// hub, which waits for the answer, gives up a little after this.
const FETCH_TIMEOUT: Duration = Duration::from_secs(150);
/// How often the wait for a quiet moment looks again.
const IDLE_POLL: Duration = Duration::from_secs(3);
/// A quiet moment has to hold this long before the runner ends on it: a
/// prompt may be on its way.
const QUIET_HOLD: Duration = Duration::from_millis(1500);
/// The most a build may be when the hub did not say how big it is.
const MAX_BUILD_BYTES: u64 = 256 * 1024 * 1024;

/// Whether a wait for a quiet moment is already running.
/// Set while an upgrade request is swapping the staged build itself; the
/// idle watcher then leaves the swap (and the answer) to that request.
static APPLYING_FOR_REQUEST: AtomicBool = AtomicBool::new(false);

static WATCHING: AtomicBool = AtomicBool::new(false);

/// This runner's executable as it runs now.
fn executable() -> Option<PathBuf> {
    let path = std::env::current_exe().ok()?;
    path.is_file().then_some(path)
}

/// A path beside `target`, its name with `suffix` on it.
fn beside(target: &Path, suffix: &str) -> PathBuf {
    let mut name = target.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

/// The platform this runner runs on, as the hub names builds.
pub fn platform() -> String {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    };
    format!("{os}-{arch}")
}

/// What this build was called — the commit it was built from, written by
/// `build.rs`; `None` when it was not named.
pub fn build_label() -> Option<&'static str> {
    let label = include_str!(concat!(env!("OUT_DIR"), "/build_label.txt")).trim();
    (!label.is_empty()).then_some(label)
}

/// Structured compile-time build stamp for this Agent Runtime binary (`2.2-W0-10` / P9).
pub fn runtime_build_stamp() -> berry_protocol::BuildStamp {
    let target_raw = include_str!(concat!(env!("OUT_DIR"), "/build_target.txt")).trim();
    let target = if target_raw.is_empty() {
        platform()
    } else {
        target_raw.to_string()
    };
    berry_protocol::BuildStamp::from_compile_fields(
        env!("CARGO_PKG_VERSION"),
        include_str!(concat!(env!("OUT_DIR"), "/build_number.txt")),
        include_str!(concat!(env!("OUT_DIR"), "/build_git_sha.txt")),
        include_str!(concat!(env!("OUT_DIR"), "/build_label.txt")),
        include_str!(concat!(env!("OUT_DIR"), "/build_date.txt")),
        include_str!(concat!(env!("OUT_DIR"), "/build_channel.txt")),
        &target,
    )
}

/// A file's SHA-256, hex.
fn sha256_file(path: &Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 256 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// The SHA-256 of this runner's own executable, read once: what this process
/// runs does not change for as long as it runs, while the file it was read
/// from may — an upgrade replaces it before this process ends.
static OWN_SHA: OnceLock<Option<String>> = OnceLock::new();

/// The SHA-256 of this runner's own executable, hex; `None` when it cannot be
/// read. It is what this process runs, for as long as it runs.
pub fn own_sha() -> Option<String> {
    OWN_SHA
        .get_or_init(|| executable().and_then(|path| sha256_file(&path).ok()))
        .clone()
}

/// Whether an executable on this platform can be replaced while it runs.
/// Unix replaces in place; Windows uses the rename-aside / deferred replace
/// path in [`crate::platform`] (`2.2-W2-06`).
const CAN_REPLACE: bool = cfg!(any(unix, windows));

/// Directory holding markers for executable swaps deferred because the target
/// stayed locked across the rename-aside attempt (`2.2-W2-06`).
fn pending_replace_dir(executable: &Path) -> PathBuf {
    crate::ab::runtime_root()
        .unwrap_or_else(|| {
            executable
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .to_path_buf()
        })
        .join(crate::platform::DEFERRED_REPLACE_DIR)
}

/// Percent-encode a path piece.
fn urlencode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Verify optional `X-Berry-Ota-Manifest` (base64-encoded Ed25519 signed JSON
/// envelope) against the embedded release public key (`ota-public.pem`) and
/// bind it to the requested `(sha256, size)`. Fails closed when
/// `BERRY_OTA_REQUIRE_SIGNATURE=1` and the header is missing or invalid.
fn verify_ota_manifest_header(
    headers: &reqwest::header::HeaderMap,
    params: &RunnerUpgradeParams,
) -> Result<Option<crate::ota_verify::VerifiedOtaManifest>, RpcError> {
    use base64::Engine as _;
    let require_sig = std::env::var("BERRY_OTA_REQUIRE_SIGNATURE")
        .ok()
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);
    let Some(raw_header) = headers.get("x-berry-ota-manifest") else {
        if require_sig {
            return Err(RpcError::new(
                "upgrade_signature_missing",
                "BERRY_OTA_REQUIRE_SIGNATURE is enabled but X-Berry-Ota-Manifest header is missing",
            ));
        }
        return Ok(None);
    };
    let b64 = raw_header.to_str().map_err(|err| {
        RpcError::new(
            "upgrade_signature_invalid",
            format!("X-Berry-Ota-Manifest header is not valid ASCII: {err}"),
        )
    })?;
    let manifest_bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim().as_bytes())
        .map_err(|err| {
            RpcError::new(
                "upgrade_signature_invalid",
                format!("X-Berry-Ota-Manifest base64 decode failed: {err}"),
            )
        })?;
    let verified = crate::ota_verify::verify_signed_manifest(&manifest_bytes).map_err(|err| {
        RpcError::new(
            "upgrade_signature_invalid",
            format!("OTA manifest Ed25519 verification failed: {err}"),
        )
    })?;
    let expects_package = params
        .package_sha256
        .as_deref()
        .map(str::trim)
        .is_some_and(|sha| !sha.is_empty());
    if verified.is_tar_zstd() {
        let Some(package_sha) = params
            .package_sha256
            .as_deref()
            .map(str::trim)
            .filter(|sha| !sha.is_empty())
        else {
            return Err(RpcError::new(
                "upgrade_signature_mismatch",
                "signed tar.zst manifest arrived but packageSha256 is missing",
            ));
        };
        if !verified.sha256.eq_ignore_ascii_case(package_sha) {
            return Err(RpcError::new(
                "upgrade_signature_mismatch",
                format!(
                    "verified package sha256 ({}) does not match packageSha256 ({package_sha})",
                    verified.sha256
                ),
            ));
        }
        if params.package_size.unwrap_or(0) > 0
            && verified.size != params.package_size.unwrap_or(0) as u64
        {
            return Err(RpcError::new(
                "upgrade_signature_mismatch",
                format!(
                    "verified package size ({}) does not match packageSize ({:?})",
                    verified.size, params.package_size
                ),
            ));
        }
        let bot = verified
            .file(crate::ota_package::BOT_ENTRY)
            .ok_or_else(|| {
                RpcError::new(
                    "upgrade_signature_invalid",
                    "signed tar.zst manifest is missing berry-bot identity",
                )
            })?;
        if !bot.sha256.eq_ignore_ascii_case(params.sha256.trim()) {
            return Err(RpcError::new(
                "upgrade_signature_mismatch",
                format!(
                    "verified berry-bot sha256 ({}) does not match build sha256 ({})",
                    bot.sha256,
                    params.sha256.trim()
                ),
            ));
        }
        if params.size > 0 && bot.size != params.size as u64 {
            return Err(RpcError::new(
                "upgrade_signature_mismatch",
                format!(
                    "verified berry-bot size ({}) does not match build size ({})",
                    bot.size, params.size
                ),
            ));
        }
    } else {
        if expects_package {
            return Err(RpcError::new(
                "upgrade_signature_mismatch",
                "params describe a tar.zst package but the signed manifest is not one",
            ));
        }
        if !verified.sha256.eq_ignore_ascii_case(params.sha256.trim()) {
            return Err(RpcError::new(
                "upgrade_signature_mismatch",
                format!(
                    "verified OTA manifest sha256 ({}) does not match build sha256 ({})",
                    verified.sha256,
                    params.sha256.trim()
                ),
            ));
        }
        if let Ok(expected_size) = u64::try_from(params.size)
            && expected_size > 0
            && verified.size != expected_size
        {
            return Err(RpcError::new(
                "upgrade_signature_mismatch",
                format!(
                    "verified OTA manifest size ({}) does not match build size ({})",
                    verified.size, params.size
                ),
            ));
        }
    }
    Ok(Some(verified))
}

/// Whether something is running on this runner.
pub type Idle = Arc<dyn Fn() -> bool + Send + Sync>;

/// What downloaded bytes must hash to and may weigh, for either a bare
/// executable build or a signed `tar.zst` package.
fn expected_content(params: &RunnerUpgradeParams) -> Result<(String, u64), RpcError> {
    if let Some(sha) = params
        .package_sha256
        .as_deref()
        .map(str::trim)
        .filter(|sha| !sha.is_empty())
    {
        let size = params.package_size.unwrap_or(0);
        if size <= 0 {
            return Err(RpcError::new(
                "upgrade_corrupt",
                "package build is missing a positive packageSize",
            ));
        }
        return Ok((sha.to_ascii_lowercase(), size as u64));
    }
    Ok((
        params.sha256.trim().to_ascii_lowercase(),
        params.size.max(0) as u64,
    ))
}

/// Fetch the build's bytes into `partial`, verify the signed manifest when
/// supplied and check the downloaded content against the hash/size the hub
/// stated (archive hash/size for a package, executable hash/size otherwise).
async fn fetch_checked(
    client: &reqwest::Client,
    partial: &Path,
    origin: &str,
    params: &RunnerUpgradeParams,
) -> Result<Option<crate::ota_verify::VerifiedOtaManifest>, RpcError> {
    let (expected_sha, expected_size) = expected_content(params)?;
    let url = format!(
        "{origin}/api/v1/runner-builds/{}/content",
        urlencode(params.build_id.trim())
    );
    let cap = if expected_size > 0 {
        usize::try_from(expected_size.saturating_add(1)).unwrap_or(usize::MAX)
    } else {
        usize::try_from(MAX_BUILD_BYTES).unwrap_or(usize::MAX)
    };
    let existing_len: u64 = tokio::fs::metadata(partial)
        .await
        .ok()
        .map(|m| m.len())
        .filter(|len| {
            *len > 0 && (*len as usize) < cap && (expected_size == 0 || *len < expected_size)
        })
        .unwrap_or(0);
    let mut req = client.get(&url).header(
        reqwest::header::AUTHORIZATION,
        format!("Bearer {}", params.download_token.trim()),
    );
    if existing_len > 0 {
        req = req.header(reqwest::header::RANGE, format!("bytes={existing_len}-"));
    }
    let sent = tokio::time::timeout(FETCH_TIMEOUT, req.send()).await;
    let fetched = match sent {
        Ok(Ok(response)) => response,
        Ok(Err(err)) => {
            return Err(RpcError::new(
                "upgrade_fetch_failed",
                format!("the build could not be fetched: {}", err.without_url()),
            ));
        }
        Err(_) => {
            return Err(RpcError::new(
                "upgrade_timeout",
                "the build could not be fetched in time",
            ));
        }
    };
    if !fetched.status().is_success() {
        return Err(RpcError::new(
            "upgrade_fetch_failed",
            format!(
                "the build could not be fetched (HTTP {})",
                fetched.status().as_u16()
            ),
        ));
    }
    let manifest = verify_ota_manifest_header(fetched.headers(), params)?;
    let expects_package = params
        .package_sha256
        .as_deref()
        .map(str::trim)
        .is_some_and(|sha| !sha.is_empty());
    if expects_package && manifest.is_none() {
        return Err(RpcError::new(
            "upgrade_signature_missing",
            "a signed tar.zst package requires the X-Berry-Ota-Manifest header",
        ));
    }
    let write_failed = |err: std::io::Error| {
        RpcError::new(
            "upgrade_write_failed",
            format!("the build could not be written beside the executable: {err}"),
        )
    };
    let mut hasher = Sha256::new();
    let mut written: usize = 0;
    let resumed = existing_len > 0 && fetched.status() == reqwest::StatusCode::PARTIAL_CONTENT;
    let mut file = if resumed {
        let prefix = tokio::fs::read(partial).await.map_err(write_failed)?;
        hasher.update(&prefix);
        written = prefix.len();
        tokio::fs::OpenOptions::new()
            .append(true)
            .open(partial)
            .await
            .map_err(write_failed)?
    } else {
        if let Some(parent) = partial.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(write_failed)?;
        }
        tokio::fs::File::create(partial)
            .await
            .map_err(write_failed)?
    };
    let mut fetched = fetched;
    let mut too_large = false;
    let mut failed: Option<RpcError> = None;
    loop {
        match tokio::time::timeout(FETCH_TIMEOUT, fetched.chunk()).await {
            Ok(Ok(Some(bytes))) => {
                written = written.saturating_add(bytes.len());
                if written > cap {
                    too_large = true;
                    break;
                }
                hasher.update(&bytes);
                if let Err(err) = file.write_all(&bytes).await {
                    failed = Some(write_failed(err));
                    break;
                }
            }
            Ok(Ok(None)) => break,
            Ok(Err(err)) => {
                failed = Some(RpcError::new(
                    "upgrade_fetch_failed",
                    format!("the build stopped coming: {}", err.without_url()),
                ));
                break;
            }
            Err(_) => {
                failed = Some(RpcError::new(
                    "upgrade_timeout",
                    "the build stopped coming in time",
                ));
                break;
            }
        }
    }
    let flushed = file.flush().await;
    drop(file);
    if let Some(err) = failed {
        let _ = tokio::fs::remove_file(partial).await;
        return Err(err);
    }
    if let Err(err) = flushed {
        let _ = tokio::fs::remove_file(partial).await;
        return Err(write_failed(err));
    }
    if too_large {
        let _ = tokio::fs::remove_file(partial).await;
        return Err(RpcError::new(
            "upgrade_corrupt",
            "the build is larger than the hub said it is",
        ));
    }
    let digest = hex::encode(hasher.finalize());
    if !digest.eq_ignore_ascii_case(&expected_sha) {
        let _ = tokio::fs::remove_file(partial).await;
        return Err(RpcError::new(
            "upgrade_corrupt",
            "the build fetched does not hash to what the hub said it would",
        ));
    }
    Ok(manifest)
}

/// Fetch the build and put it, checked, beside `target` as `<target>.next`.
/// What went wrong is the error's message; nothing is left on disk when
/// something did. Signed dual-binary packages are only installed into A/B
/// slots by [`upgrade_ab`]; a single-slot runner refuses them instead of
/// installing a half pair.
async fn stage_beside(
    client: &reqwest::Client,
    target: &Path,
    origin: &str,
    params: &RunnerUpgradeParams,
) -> Result<(), RpcError> {
    let partial = beside(target, ".download");
    let manifest = fetch_checked(client, &partial, origin, params).await?;
    let is_package = params
        .package_sha256
        .as_deref()
        .map(str::trim)
        .is_some_and(|sha| !sha.is_empty())
        || manifest.as_ref().is_some_and(|m| m.is_tar_zstd());
    if is_package {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(RpcError::new(
            "upgrade_unsupported",
            "signed tar.zst packages require berry-shim A/B slots",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) =
            tokio::fs::set_permissions(&partial, std::fs::Permissions::from_mode(0o755)).await
        {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(RpcError::new(
                "upgrade_write_failed",
                format!("the build could not be made runnable: {err}"),
            ));
        }
    }
    let staged = beside(target, ".next");
    let stamp = beside(target, ".next.sha256");
    if let Err(err) = crate::ota_verify::verify_platform_codesign(&partial) {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(RpcError::new("upgrade_codesign_failed", err));
    }
    let write_failed = |err: std::io::Error| {
        RpcError::new(
            "upgrade_write_failed",
            format!("the build could not be written beside the executable: {err}"),
        )
    };
    if let Err(err) = tokio::fs::rename(&partial, &staged).await {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(write_failed(err));
    }
    let digest = params.sha256.trim().to_ascii_lowercase();
    if let Err(err) = tokio::fs::write(&stamp, format!("{digest}\n")).await {
        let _ = tokio::fs::remove_file(&staged).await;
        return Err(write_failed(err));
    }
    tracing::info!(
        build_id = %params.build_id,
        version = params.version.as_deref().unwrap_or(""),
        sha256 = %digest,
        "a build of this runner is put beside its executable"
    );
    Ok(())
}

/// Take a build that is not whole — or is the one running — away from beside
/// `target`.
fn discard_staged(target: &Path) {
    let _ = std::fs::remove_file(beside(target, ".next"));
    let _ = std::fs::remove_file(beside(target, ".next.sha256"));
}

/// The build beside `target`, when one is there and whole: it hashes to what
/// its stamp says.
fn staged_hash(target: &Path) -> Option<String> {
    let declared = std::fs::read_to_string(beside(target, ".next.sha256")).ok()?;
    let declared = declared.trim().to_ascii_lowercase();
    let sha = sha256_file(&beside(target, ".next")).ok()?;
    (sha == declared).then_some(sha)
}

/// Starts a build put in place is given to come up in — each ending before
/// the hub accepts its `runner.hello` — before the one before it is put back.
pub const STARTS_ALLOWED: u32 = 3;

/// `<target>.upgraded`: how many times the build put in place has been
/// started without the hub accepting it.
fn upgrade_mark(target: &Path) -> PathBuf {
    beside(target, ".upgraded")
}

/// Say that the executable at `target` is a build newly put in place.
fn mark_upgraded(target: &Path) {
    let _ = std::fs::write(upgrade_mark(target), b"0\n");
}

/// A start of `target`. `Ok(true)` when the build put in place has had
/// [`STARTS_ALLOWED`] starts without coming up, and the one before it was put
/// back in its place: the caller ends this process so that what runs the
/// runner starts that one. A start is only counted while the mark says so:
/// a runner that came up clears it ([`note_up`]).
fn take_start_on_upgraded(target: &Path) -> Result<bool, String> {
    let mark = upgrade_mark(target);
    let Ok(text) = std::fs::read_to_string(&mark) else {
        return Ok(false);
    };
    let starts = text.trim().parse::<u32>().unwrap_or(0);
    if starts < STARTS_ALLOWED {
        std::fs::write(&mark, format!("{}\n", starts + 1))
            .map_err(|err| format!("the new build's start could not be counted: {err}"))?;
        return Ok(false);
    }
    let previous = beside(target, ".prev");
    let put_back = std::fs::copy(&previous, beside(target, ".back"))
        .and_then(|_| std::fs::rename(beside(target, ".back"), target));
    let _ = std::fs::remove_file(&mark);
    tracing::error!(
        starts,
        "the new build did not come up: the build before it is put back in its place"
    );
    put_back
        .map(|_| true)
        .map_err(|err| format!("the build before could not be put back: {err}"))
}

/// Atomically restore `<target>.prev` back over `target` (`berry-runner rollback`,
/// Berry 2.1 `2.1-W3-01` / `RC-P4`), preserving executable mode and clearing
/// any pending `.upgraded` marker.
pub fn rollback_target(target: &Path) -> Result<PathBuf, String> {
    let previous = beside(target, ".prev");
    if !previous.is_file() {
        return Err(format!(
            "no previous runner build found at {}",
            previous.display()
        ));
    }
    let back = beside(target, ".back");
    std::fs::copy(&previous, &back)
        .map_err(|err| format!("failed to stage rollback copy: {err}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&back, std::fs::Permissions::from_mode(0o755));
    }
    let stamp = format!("rollback-{}-{}", std::process::id(), crate::state::now_ms());
    let outcome = crate::platform::replace_staged_with(
        target,
        &back,
        &pending_replace_dir(target),
        &stamp,
        |from, to| std::fs::rename(from, to),
    )
    .map_err(|err| format!("failed to replace executable during rollback: {err}"))?;
    if let crate::platform::ReplaceOutcome::Deferred { marker } = outcome {
        let _ = std::fs::remove_file(beside(target, ".back"));
        return Err(format!(
            "the executable is locked; rollback deferred until next start ({})",
            marker.display()
        ));
    }
    let _ = std::fs::remove_file(upgrade_mark(target));
    Ok(previous)
}

/// Restore this runner's own `<exe>.prev` backup atomically.
pub fn rollback_self() -> Result<PathBuf, String> {
    let target =
        executable().ok_or_else(|| "cannot resolve current runner executable".to_string())?;
    rollback_target(&target)
}

/// The hub accepted this runner's `runner.hello`: the build running is up,
/// and is no longer one whose starts are counted.
pub fn note_up() {
    if let Some(executable) = executable() {
        let _ = std::fs::remove_file(upgrade_mark(&executable));
    }
}

/// Put the build beside `target` in its place, when there is one and it is
/// whole and not the one running. The executable as it was is kept as
/// `<target>.prev`. `Ok(true)` when the build was put in place.
fn apply_staged_at(target: &Path) -> Result<bool, String> {
    let staged = beside(target, ".next");
    match staged_hash(target) {
        Some(sha) => {
            let running = sha256_file(target).ok();
            if running.as_deref() == Some(sha.as_str()) {
                // The one running already.
                discard_staged(target);
                return Ok(false);
            }
            // The staged build was verified when it arrived; verify again at
            // swap time (covers binaries placed beside the executable by an
            // older process) and require the stable macOS certificate identity
            // (`2.2-W0-12`) or the configured Windows Authenticode policy
            // (`2.2-W2-06`).
            crate::ota_verify::verify_platform_codesign(&staged)?;
            std::fs::copy(target, beside(target, ".prev"))
                .map_err(|err| format!("the executable as it is could not be kept: {err}"))?;
            let stamp = format!("{}-{}", std::process::id(), crate::state::now_ms());
            let outcome = crate::platform::replace_staged_with(
                target,
                &staged,
                &pending_replace_dir(target),
                &stamp,
                |from, to| std::fs::rename(from, to),
            )
            .map_err(|err| {
                format!("the build beside the executable could not be put in its place: {err}")
            })?;
            match outcome {
                crate::platform::ReplaceOutcome::Replaced => {}
                crate::platform::ReplaceOutcome::RenamedAside { backup } => {
                    tracing::info!(
                        backup = %backup.display(),
                        "running executable was renamed aside before the swap (Windows lock handling)"
                    );
                }
                crate::platform::ReplaceOutcome::Deferred { marker } => {
                    // The staged copy now lives under `pending-replace/`; the
                    // next startup drains it before anything else runs.
                    let _ = std::fs::remove_file(&staged);
                    tracing::warn!(
                        marker = %marker.display(),
                        "executable is still locked; swap deferred to next startup"
                    );
                }
            }
            mark_upgraded(target);
            let _ = std::fs::remove_file(beside(target, ".next.sha256"));
            tracing::info!(
                previous = running.as_deref().unwrap_or(""),
                build = %sha,
                "a build was put in place of this runner's executable"
            );
            Ok(true)
        }
        None => {
            // Nothing, or not whole: it was not finished being put there.
            discard_staged(target);
            Ok(false)
        }
    }
}

/// Fetch the build and put it, checked, beside this runner's executable.
async fn stage(
    client: &reqwest::Client,
    origin: &str,
    params: &RunnerUpgradeParams,
) -> Result<(), RpcError> {
    let Some(executable) = executable() else {
        return Err(RpcError::new(
            "upgrade_unsupported",
            "this runner cannot find its own executable",
        ));
    };
    stage_beside(client, &executable, origin, params).await
}

/// Put a staged build in place of this runner's executable and tell whether
/// to start again on it.
async fn apply_staged() -> Result<bool, String> {
    if !CAN_REPLACE {
        return Ok(false);
    }
    tokio::task::spawn_blocking(|| {
        let Some(executable) = executable() else {
            return Err("this runner cannot find its own executable".to_string());
        };
        apply_staged_at(&executable)
    })
    .await
    .unwrap_or_else(|err| Err(err.to_string()))
}

/// One upgrade of this runner at a time. Two asks together — a build put on
/// the hub while its look was already sending — wrote the same download path
/// at once on 2026-12-29 05:40: one landed, the other answered
/// `upgrade_write_failed`. The ask that finds another in flight is refused,
/// and the hub asks again later as it does after any refusal.
static IN_FLIGHT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn one_at_a_time() -> Result<tokio::sync::MutexGuard<'static, ()>, RpcError> {
    IN_FLIGHT.try_lock().map_err(|_| {
        RpcError::new(
            "upgrade_in_progress",
            "another upgrade of this runner is being fetched",
        )
    })
}

/// Answer a `runner.upgrade`: fetch the build, check it, and — when nothing
/// is running — put it in place and say so (`restarting`); else leave it
/// beside the executable (`staged`) and have `watch` called, which ends this
/// process on it once nothing is running.
pub async fn upgrade(
    hub_url: &str,
    params: &RunnerUpgradeParams,
    idle: Idle,
    watch: impl FnOnce() + Send + 'static,
) -> Result<RunnerUpgradeResult, RpcError> {
    let _one_at_a_time = one_at_a_time()?;
    if crate::ab::enabled() {
        return upgrade_ab(hub_url, params, &wanted_sha(params)).await;
    }
    if !CAN_REPLACE {
        return Err(RpcError::new(
            "upgrade_unsupported",
            "a runner cannot be replaced while it runs on this platform",
        ));
    }
    let previous = tokio::task::spawn_blocking(own_sha).await.ok().flatten();
    let wanted = params.sha256.trim().to_ascii_lowercase();
    if previous.as_deref() == Some(wanted.as_str()) {
        if let Some(executable) = executable() {
            discard_staged(&executable);
        }
        return Ok(RunnerUpgradeResult {
            state: "current".to_string(),
            previous_sha256: None,
            sha256: previous,
            slot: None,
            generation: None,
        });
    }
    // A build already beside the executable and whole need not come again:
    // the hub asks again while the runner has something running.
    let staged = tokio::task::spawn_blocking(|| executable().and_then(|exe| staged_hash(&exe)))
        .await
        .ok()
        .flatten();
    if staged.as_deref() != Some(wanted.as_str()) {
        let Some(origin) = crate::attachments::hub_origin(hub_url) else {
            return Err(RpcError::new(
                "upgrade_unsupported",
                "the hub has no http origin to fetch the build from",
            ));
        };
        stage(crate::relay_calls::http(), &origin, params).await?;
    } else {
        tracing::info!(
            sha256 = %wanted,
            "the build is already beside the executable; it is not fetched again"
        );
    }
    if idle() {
        // The idle watcher steps aside while this request swaps the build
        // itself: its own swap-and-exit once cut this reply short and the
        // hub, reading that as a failed upgrade, dropped the prompts a
        // `resume` upgrade had just kept for the next hello.
        APPLYING_FOR_REQUEST.store(true, Ordering::SeqCst);
        tokio::time::sleep(QUIET_HOLD).await;
        let outcome = if idle() {
            Some(apply_staged().await)
        } else {
            None
        };
        APPLYING_FOR_REQUEST.store(false, Ordering::SeqCst);
        if let Some(outcome) = outcome {
            return match outcome {
                Ok(true) => Ok(RunnerUpgradeResult {
                    state: "restarting".to_string(),
                    previous_sha256: previous,
                    sha256: Some(wanted),
                    slot: None,
                    generation: None,
                }),
                Ok(false) => Err(RpcError::new(
                    "upgrade_not_applied",
                    "the build was fetched but could not be told whole",
                )),
                Err(message) => Err(RpcError::new("upgrade_swap_failed", message)),
            };
        }
    }
    watch();
    Ok(RunnerUpgradeResult {
        state: "staged".to_string(),
        previous_sha256: previous,
        sha256: None,
        slot: None,
        generation: None,
    })
}

fn wanted_sha(params: &RunnerUpgradeParams) -> String {
    params.sha256.trim().to_ascii_lowercase()
}

/// A/B slot upgrade (`P12`): install the build into the inactive slot, write
/// `slot-state.json` and boot a candidate process; the hub cuts traffic over
/// on `runner.hello(role="candidate")` and drains this generation afterwards.
async fn upgrade_ab(
    hub_url: &str,
    params: &RunnerUpgradeParams,
    wanted: &str,
) -> Result<RunnerUpgradeResult, RpcError> {
    let store = crate::ab::SlotStore::from_env().map_err(|err| {
        RpcError::new(
            "upgrade_unsupported",
            format!("A/B runtime root unavailable: {err}"),
        )
    })?;
    let current_exe = executable().ok_or_else(|| {
        RpcError::new(
            "upgrade_unsupported",
            "this runner cannot find its own executable",
        )
    })?;
    let mut state = store.ensure_initialized(&current_exe).map_err(|err| {
        RpcError::new(
            "upgrade_slot_failed",
            format!("cannot initialize slot layout: {err}"),
        )
    })?;
    let previous = tokio::task::spawn_blocking(own_sha).await.ok().flatten();
    if previous.as_deref() == Some(wanted) {
        return Ok(RunnerUpgradeResult {
            state: "current".to_string(),
            previous_sha256: None,
            sha256: previous,
            slot: Some(state.active_slot.as_str().to_string()),
            generation: Some(state.active_generation),
        });
    }
    // Reuse an already installed candidate of the same hash instead of
    // downloading tens of megabytes again.
    let expects_package = params
        .package_sha256
        .as_deref()
        .map(str::trim)
        .is_some_and(|sha| !sha.is_empty());
    let mut slot = state.candidate_slot.filter(|slot| {
        store
            .read_manifest(*slot)
            .ok()
            .and_then(|manifest| manifest.sha256)
            .is_some_and(|sha| sha.eq_ignore_ascii_case(wanted))
            && (!expects_package || store.slot_bin(*slot).is_file())
    });
    let generation;
    if let Some(existing) = slot {
        generation = state
            .candidate_generation
            .unwrap_or_else(|| state.active_generation.saturating_add(1));
        state.phase = "candidate_booting".to_string();
        state.confirmed = false;
        state.updated_at_ms = crate::state::now_ms();
        let _ = store.save_state(&state);
        tracing::info!(
            slot = existing.as_str(),
            generation,
            "A/B candidate build already installed; booting it again"
        );
    } else {
        let Some(origin) = crate::attachments::hub_origin(hub_url) else {
            return Err(RpcError::new(
                "upgrade_unsupported",
                "the hub has no http origin to fetch the build from",
            ));
        };
        let incoming = store.root().join(format!(
            ".incoming-{}.download",
            &wanted[..wanted.len().min(16)]
        ));
        let unpack_dir = store.root().join(format!(
            ".incoming-{}-unpacked",
            &wanted[..wanted.len().min(16)]
        ));
        let _ = std::fs::remove_file(&incoming);
        let _ = std::fs::remove_dir_all(&unpack_dir);
        let manifest =
            match fetch_checked(crate::relay_calls::http(), &incoming, &origin, params).await {
                Ok(manifest) => manifest,
                Err(err) => {
                    let _ = std::fs::remove_file(&incoming);
                    return Err(err);
                }
            };
        let installed = if expects_package || manifest.as_ref().is_some_and(|m| m.is_tar_zstd()) {
            let Some(manifest) = manifest else {
                let _ = std::fs::remove_file(&incoming);
                return Err(RpcError::new(
                    "upgrade_signature_missing",
                    "a signed tar.zst package requires the X-Berry-Ota-Manifest header",
                ));
            };
            let unpacked =
                match crate::ota_package::unpack_tar_zstd(&incoming, &unpack_dir, &manifest) {
                    Ok(unpacked) => unpacked,
                    Err(err) => {
                        let _ = std::fs::remove_file(&incoming);
                        let _ = std::fs::remove_dir_all(&unpack_dir);
                        return Err(RpcError::new("upgrade_package_invalid", err));
                    }
                };
            let installed =
                store.install_candidate(&unpacked.bot, wanted, params.version.as_deref());
            let _ = std::fs::remove_file(&incoming);
            let _ = std::fs::remove_dir_all(&unpack_dir);
            installed
        } else {
            let installed = store.install_candidate(&incoming, wanted, params.version.as_deref());
            let _ = std::fs::remove_file(&incoming);
            installed
        };
        let (installed_slot, installed_generation, _state) = installed.map_err(|err| {
            RpcError::new(
                "upgrade_slot_failed",
                format!("cannot install candidate slot: {err}"),
            )
        })?;
        slot = Some(installed_slot);
        generation = installed_generation;
    }
    let slot = slot.expect("slot is set above");
    if let Err(err) = crate::ab::launch_candidate(slot, generation) {
        let _ = store.rollback_candidate();
        return Err(RpcError::new(
            "upgrade_candidate_failed",
            format!(
                "candidate slot {} could not be started: {err}",
                slot.as_str()
            ),
        ));
    }
    tracing::info!(
        slot = slot.as_str(),
        generation,
        sha256 = %wanted,
        "A/B candidate installed and boot requested"
    );
    Ok(RunnerUpgradeResult {
        state: "candidate_booting".to_string(),
        previous_sha256: previous,
        sha256: Some(wanted.to_string()),
        slot: Some(slot.as_str().to_string()),
        generation: Some(generation),
    })
}

/// Put the build beside the executable in place once nothing is running and
/// stop this process through `shutdown` so the supervisor starts the new one;
/// one such wait runs at a time. The connection loop drains what is queued
/// and `run_forever` settles before the process ends — no bare exit.
pub fn watch_for_idle(idle: Idle, shutdown: CancellationToken) {
    if WATCHING.swap(true, Ordering::SeqCst) {
        return;
    }
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(IDLE_POLL).await;
            // An upgrade request is answering the hub with this very build.
            if APPLYING_FOR_REQUEST.load(Ordering::SeqCst) || !idle() {
                continue;
            }
            tokio::time::sleep(QUIET_HOLD).await;
            if !idle() {
                continue;
            }
            match apply_staged().await {
                Ok(true) => {
                    WATCHING.store(false, Ordering::SeqCst);
                    tracing::info!(
                        "nothing is running: starting again on the build put beside this runner's executable"
                    );
                    shutdown.cancel();
                    return;
                }
                Ok(false) => {
                    // Nothing is staged any more.
                    WATCHING.store(false, Ordering::SeqCst);
                    return;
                }
                Err(err) => {
                    tracing::warn!(
                        error = %err,
                        "the build beside the executable could not be put in place"
                    );
                    WATCHING.store(false, Ordering::SeqCst);
                    return;
                }
            }
        }
    });
}

/// A build put beside the executable while something was running is put in
/// place now, before anything runs. `Ok(true)` when it was: the caller ends
/// this process so that what runs the runner starts the new one.
pub fn apply_staged_at_start() -> Result<bool, String> {
    if crate::ab::enabled() {
        return Ok(false);
    }
    if !CAN_REPLACE {
        return Ok(false);
    }
    let Some(executable) = executable() else {
        return Err("this runner cannot find its own executable".to_string());
    };
    // Finish any executable swap deferred on a previous start (Windows
    // running-.exe lock handling, `2.2-W2-06`). Restart once so the process
    // actually executes the new build.
    let drained = crate::platform::drain_deferred_replaces(&pending_replace_dir(&executable));
    if drained.iter().any(|path| {
        path == &executable
            || (path.canonicalize().ok().is_some()
                && path.canonicalize().ok() == executable.canonicalize().ok())
    }) {
        mark_upgraded(&executable);
        return Ok(true);
    }
    if apply_staged_at(&executable)? {
        return Ok(true);
    }
    take_start_on_upgraded(&executable)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_build_that_never_comes_up_is_taken_back_off() {
        let dir = std::env::temp_dir().join(format!("berry-upgrade-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("berry-runner");
        std::fs::write(&exe, b"new").unwrap();
        std::fs::write(beside(&exe, ".prev"), b"before").unwrap();
        mark_upgraded(&exe);
        // Starts are counted while the build has not come up …
        for counted in 1..=STARTS_ALLOWED {
            assert!(!take_start_on_upgraded(&exe).unwrap());
            assert_eq!(
                std::fs::read_to_string(upgrade_mark(&exe)).unwrap().trim(),
                counted.to_string()
            );
        }
        // … and past the last, the build before is put back and nothing is counted any more.
        assert!(take_start_on_upgraded(&exe).unwrap());
        assert_eq!(std::fs::read(&exe).unwrap(), b"before");
        assert!(!upgrade_mark(&exe).exists());
        assert!(!take_start_on_upgraded(&exe).unwrap());

        // A runner that came up clears the mark: its restarts are not counted.
        mark_upgraded(&exe);
        assert!(!take_start_on_upgraded(&exe).unwrap());
        let _ = std::fs::remove_file(upgrade_mark(&exe));
        assert!(!take_start_on_upgraded(&exe).unwrap());
        assert_eq!(std::fs::read(&exe).unwrap(), b"before");
        let _ = std::fs::remove_dir_all(&dir);
    }
    use std::sync::Mutex;

    /// A directory holding a stand-in executable with `content`, and its path.
    fn stand_in(tag: &str, content: &[u8]) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("berry-upgrade-test-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("berry-runner");
        std::fs::write(&exe, content).unwrap();
        exe
    }

    fn stage_by_hand(exe: &Path, content: &[u8], declared: &str) {
        std::fs::write(beside(exe, ".next"), content).unwrap();
        std::fs::write(beside(exe, ".next.sha256"), format!("{declared}\n")).unwrap();
    }

    /// Answer one request with `body` and hand back what was asked for.
    async fn serve_once(status: &'static str, body: Vec<u8>) -> (String, Arc<Mutex<String>>) {
        serve_once_with_headers(status, Vec::new(), body).await
    }

    async fn serve_once_with_headers(
        status: &'static str,
        extra_headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) -> (String, Arc<Mutex<String>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let asked = Arc::new(Mutex::new(String::new()));
        let seen = asked.clone();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buffer = [0u8; 1024];
            loop {
                let read = socket.read(&mut buffer).await.unwrap();
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..read]);
                if request.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            *seen.lock().unwrap() = String::from_utf8_lossy(&request).to_string();
            let mut head = format!(
                "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n",
                body.len()
            );
            for (name, value) in extra_headers {
                head.push_str(&format!("{name}: {value}\r\n"));
            }
            head.push_str("\r\n");
            socket.write_all(head.as_bytes()).await.unwrap();
            socket.write_all(&body).await.unwrap();
        });
        (origin, asked)
    }

    fn params(build_id: &str, sha256: &str, size: i64) -> RunnerUpgradeParams {
        RunnerUpgradeParams {
            build_id: build_id.to_string(),
            version: Some("test".to_string()),
            sha256: sha256.to_string(),
            size,
            package_sha256: None,
            package_size: None,
            download_token: "a-grant".to_string(),
        }
    }

    fn sha(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    fn clean(exe: &Path) {
        let _ = std::fs::remove_dir_all(exe.parent().unwrap());
    }

    #[test]
    fn the_platform_is_named_as_the_hub_names_builds() {
        let platform = platform();
        let mut parts = platform.split('-');
        let (os, arch) = (parts.next().unwrap(), parts.next().unwrap());
        assert!(parts.next().is_none());
        let word = |part: &str| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        };
        assert!(word(os) && word(arch));
    }

    #[test]
    fn one_upgrade_at_a_time() {
        let held = one_at_a_time().expect("the first ask goes");
        let refused = one_at_a_time().expect_err("a second ask while the first is in flight");
        assert_eq!(refused.code, "upgrade_in_progress");
        drop(held);
        assert!(one_at_a_time().is_ok(), "released with the first ask");
    }

    #[test]
    fn a_whole_staged_build_is_put_in_place_and_the_old_one_kept() {
        let exe = stand_in("whole", b"the build running");
        stage_by_hand(&exe, b"the build fetched", &sha(b"the build fetched"));
        assert_eq!(apply_staged_at(&exe), Ok(true));
        assert_eq!(std::fs::read(&exe).unwrap(), b"the build fetched");
        assert_eq!(
            std::fs::read(beside(&exe, ".prev")).unwrap(),
            b"the build running"
        );
        assert!(!beside(&exe, ".next").exists());
        assert!(!beside(&exe, ".next.sha256").exists());
        clean(&exe);
    }

    #[test]
    fn a_staged_build_that_is_not_whole_is_dropped() {
        let exe = stand_in("partial", b"the build running");
        // Interrupted on its way in: its stamp names the whole, it is not that.
        stage_by_hand(&exe, b"the build fet", &sha(b"the build fetched"));
        assert_eq!(apply_staged_at(&exe), Ok(false));
        assert_eq!(std::fs::read(&exe).unwrap(), b"the build running");
        assert!(!beside(&exe, ".next").exists());
        assert!(!beside(&exe, ".next.sha256").exists());
        clean(&exe);
    }

    #[test]
    fn a_staged_build_that_is_the_one_running_is_dropped() {
        let exe = stand_in("same", b"the build running");
        stage_by_hand(&exe, b"the build running", &sha(b"the build running"));
        assert_eq!(apply_staged_at(&exe), Ok(false));
        assert!(!beside(&exe, ".next").exists());
        clean(&exe);
    }

    #[test]
    fn a_build_beside_the_executable_is_known_whole_only_with_its_stamp() {
        let exe = stand_in("staged-hash", b"the build running");
        assert_eq!(staged_hash(&exe), None);
        stage_by_hand(&exe, b"the build fetched", &sha(b"the build fetched"));
        assert_eq!(staged_hash(&exe), Some(sha(b"the build fetched")));
        stage_by_hand(&exe, b"the build fet", &sha(b"the build fetched"));
        assert_eq!(staged_hash(&exe), None);
        clean(&exe);
    }

    #[test]
    fn with_nothing_staged_the_executable_is_left_alone() {
        let exe = stand_in("none", b"the build running");
        assert_eq!(apply_staged_at(&exe), Ok(false));
        assert_eq!(std::fs::read(&exe).unwrap(), b"the build running");
        assert!(!beside(&exe, ".prev").exists());
        clean(&exe);
    }

    #[tokio::test]
    async fn a_fetched_build_is_checked_before_it_is_put_beside_the_executable() {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let exe = stand_in("fetched", b"the build running");
        let (origin, asked) = serve_once("200 OK", b"the build fetched".to_vec()).await;
        let fetched = sha(b"the build fetched");
        stage_beside(&client, &exe, &origin, &params("build 1", &fetched, 16))
            .await
            .unwrap();
        assert_eq!(
            std::fs::read(beside(&exe, ".next")).unwrap(),
            b"the build fetched"
        );
        assert_eq!(
            std::fs::read_to_string(beside(&exe, ".next.sha256")).unwrap(),
            format!("{fetched}\n")
        );
        assert!(!beside(&exe, ".download").exists());
        let request = asked.lock().unwrap().clone();
        assert!(request.starts_with("GET /api/v1/runner-builds/build%201/content HTTP/1.1"));
        assert!(
            request.contains("authorization: Bearer a-grant"),
            "{request}"
        );
        clean(&exe);
    }

    #[tokio::test]
    async fn a_build_that_does_not_hash_to_what_the_hub_said_is_not_kept() {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let exe = stand_in("corrupt", b"the build running");
        let (origin, _) = serve_once("200 OK", b"another build".to_vec()).await;
        let answer = stage_beside(
            &client,
            &exe,
            &origin,
            &params("build 1", &sha(b"the build fetched"), 32),
        )
        .await;
        assert_eq!(answer.unwrap_err().code, "upgrade_corrupt");
        assert_eq!(std::fs::read(&exe).unwrap(), b"the build running");
        assert!(!beside(&exe, ".next").exists());
        assert!(!beside(&exe, ".download").exists());
        clean(&exe);
    }

    #[tokio::test]
    async fn a_build_larger_than_the_hub_said_is_not_kept() {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let exe = stand_in("large", b"the build running");
        let (origin, _) = serve_once("200 OK", b"the build fetched".to_vec()).await;
        let answer = stage_beside(
            &client,
            &exe,
            &origin,
            &params("build 1", &sha(b"the build fetched"), 4),
        )
        .await;
        assert_eq!(answer.unwrap_err().code, "upgrade_corrupt");
        assert!(!beside(&exe, ".next").exists());
        clean(&exe);
    }

    #[tokio::test]
    async fn a_build_the_hub_does_not_hand_over_is_not_kept() {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let exe = stand_in("refused", b"the build running");
        let (origin, _) = serve_once("404 Not Found", b"{}".to_vec()).await;
        let answer = stage_beside(
            &client,
            &exe,
            &origin,
            &params("build 1", &sha(b"the build fetched"), 32),
        )
        .await;
        assert_eq!(answer.unwrap_err().code, "upgrade_fetch_failed");
        assert!(!beside(&exe, ".download").exists());
        clean(&exe);
    }

    #[tokio::test]
    async fn a_package_without_signed_manifest_is_refused_before_staging() {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let exe = stand_in("pkg-no-manifest", b"the build running");
        let body = b"\x28\xb5\x2f\xfd-unsigned-package".to_vec();
        let (origin, _) = serve_once("200 OK", body.clone()).await;
        let mut p = params("pkg 1", &"b".repeat(64), 10);
        p.package_sha256 = Some(sha(&body));
        p.package_size = Some(body.len() as i64);
        let err = stage_beside(&client, &exe, &origin, &p).await.unwrap_err();
        assert_eq!(err.code, "upgrade_signature_missing");
        assert!(!beside(&exe, ".next").exists());
        clean(&exe);
    }

    #[tokio::test]
    async fn a_build_with_an_invalid_ota_manifest_header_is_refused() {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let exe = stand_in("bad-manifest", b"the build running");
        let (origin, _) = serve_once_with_headers(
            "200 OK",
            vec![(
                "x-berry-ota-manifest".to_string(),
                "not-base64!!".to_string(),
            )],
            b"the build fetched".to_vec(),
        )
        .await;
        let err = stage_beside(
            &client,
            &exe,
            &origin,
            &params("build 1", &sha(b"the build fetched"), 17),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "upgrade_signature_invalid");
        assert!(!beside(&exe, ".next").exists());
        clean(&exe);
    }

    #[tokio::test]
    async fn a_partial_download_resumes_with_range_and_hashes_prefix_plus_suffix() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let exe = stand_in("resume", b"the build running");
        let body = b"the build fetched".to_vec();
        std::fs::write(beside(&exe, ".download"), &body[..5]).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let body_for_server = body.clone();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buffer = [0u8; 1024];
            loop {
                let read = socket.read(&mut buffer).await.unwrap();
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..read]);
                if request.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            let lower = String::from_utf8_lossy(&request).to_ascii_lowercase();
            assert!(lower.contains("range: bytes=5-"), "{lower}");
            let suffix = &body_for_server[5..];
            let head = format!(
                "HTTP/1.1 206 Partial Content\r\ncontent-length: {}\r\ncontent-range: bytes 5-{}/{}\r\nconnection: close\r\n\r\n",
                suffix.len(),
                body_for_server.len() - 1,
                body_for_server.len()
            );
            socket.write_all(head.as_bytes()).await.unwrap();
            socket.write_all(suffix).await.unwrap();
        });
        stage_beside(
            &client,
            &exe,
            &origin,
            &params("build 1", &sha(&body), body.len() as i64),
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(beside(&exe, ".next")).unwrap(), body);
        assert!(!beside(&exe, ".download").exists());
        clean(&exe);
    }

    #[test]
    fn rollback_target_restores_prev_binary_atomically_and_fails_when_missing() {
        let exe = stand_in("rollback", b"new-broken-build");
        assert!(rollback_target(&exe).is_err());
        std::fs::write(beside(&exe, ".prev"), b"good-previous-build").unwrap();
        std::fs::write(upgrade_mark(&exe), b"1\n").unwrap();
        let prev = rollback_target(&exe).expect("rollback succeeds");
        assert_eq!(prev, beside(&exe, ".prev"));
        assert_eq!(std::fs::read(&exe).unwrap(), b"good-previous-build");
        assert!(!upgrade_mark(&exe).exists());
        clean(&exe);
    }
}
