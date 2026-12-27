//! Bringing this runner to a build the hub keeps (`runner.upgrade`): the
//! executable is fetched with the grant the hub gave, checked against the
//! hash the hub states and put beside this one — in place of it at once when
//! nothing is running, else when nothing is — and this process ends so that
//! what runs the runner (launchd, systemd) starts the new one.
//!
//! Beside the executable: `<exe>.next` is a build fetched whole and checked,
//! `<exe>.next.sha256` says what it must hash to, `<exe>.download` is one on
//! its way in, and `<exe>.prev` is the executable as it was before the last
//! change.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use berry_protocol::{RunnerUpgradeParams, RunnerUpgradeResult, RpcError};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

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
static WATCHING: AtomicBool = AtomicBool::new(false);

/// This runner's executable as it runs now.
fn executable() -> Option<PathBuf> {
    let path = std::env::current_exe().ok()?;
    path.is_file().then_some(path)
}

/// A path beside the executable, its name with `suffix` on it.
fn beside(executable: &Path, suffix: &str) -> PathBuf {
    let mut name = executable.as_os_str().to_os_string();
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

/// The SHA-256 of this runner's own executable, hex; `None` when it cannot be
/// read. It is what this process runs, for as long as it runs.
pub fn own_sha() -> Option<String> {
    executable().and_then(|path| sha256_file(&path).ok())
}

/// Whether an executable on this platform can be replaced while it runs.
const CAN_REPLACE: bool = cfg!(unix);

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

/// Whether something is running on this runner.
pub type Idle = Arc<dyn Fn() -> bool + Send + Sync>;

/// Fetch the build and put it, checked, beside the executable. What went
/// wrong is the error's message; nothing is left on disk when something did.
async fn stage(origin: &str, params: &RunnerUpgradeParams) -> Result<(), RpcError> {
    let Some(executable) = executable() else {
        return Err(RpcError::new(
            "upgrade_unsupported",
            "this runner cannot find its own executable",
        ));
    };
    let partial = beside(&executable, ".download");
    let url = format!(
        "{origin}/api/v1/runner-builds/{}/content",
        urlencode(params.build_id.trim())
    );
    let cap = usize::try_from(params.size)
        .ok()
        .filter(|size| *size > 0)
        .map(|size| size.saturating_add(1))
        .unwrap_or(usize::try_from(MAX_BUILD_BYTES).unwrap_or(usize::MAX));
    let sent = tokio::time::timeout(
        FETCH_TIMEOUT,
        crate::relay_calls::http()
            .get(&url)
            .header(
                reqwest::header::AUTHORIZATION,
                format!("Bearer {}", params.download_token.trim()),
            )
            .send(),
    )
    .await;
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
    let mut file = tokio::fs::File::create(&partial)
        .await
        .map_err(|err| {
            RpcError::new(
                "upgrade_write_failed",
                format!("the build could not be written beside the executable: {err}"),
            )
        })?;
    let mut fetched = fetched;
    let mut hasher = Sha256::new();
    let mut written: usize = 0;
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
                    failed = Some(RpcError::new(
                        "upgrade_write_failed",
                        format!("the build could not be written beside the executable: {err}"),
                    ));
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
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(err);
    }
    if let Err(err) = flushed {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(RpcError::new(
            "upgrade_write_failed",
            format!("the build could not be written beside the executable: {err}"),
        ));
    }
    if too_large {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(RpcError::new(
            "upgrade_corrupt",
            "the build is larger than the hub said it is",
        ));
    }
    let digest = hex::encode(hasher.finalize());
    if !digest.eq_ignore_ascii_case(params.sha256.trim()) {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(RpcError::new(
            "upgrade_corrupt",
            "the build fetched does not hash to what the hub said it would",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = tokio::fs::set_permissions(&partial, std::fs::Permissions::from_mode(0o755)).await {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(RpcError::new(
                "upgrade_write_failed",
                format!("the build could not be made runnable: {err}"),
            ));
        }
    }
    let staged = beside(&executable, ".next");
    let stamp = beside(&executable, ".next.sha256");
    if let Err(err) = tokio::fs::rename(&partial, &staged).await {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(RpcError::new(
            "upgrade_write_failed",
            format!("the build could not be put beside the executable: {err}"),
        ));
    }
    if let Err(err) = tokio::fs::write(&stamp, format!("{digest}\n")).await {
        let _ = tokio::fs::remove_file(&staged).await;
        return Err(RpcError::new(
            "upgrade_write_failed",
            format!("the build could not be put beside the executable: {err}"),
        ));
    }
    tracing::info!(
        build_id = %params.build_id,
        version = params.version.as_deref().unwrap_or(""),
        sha256 = %digest,
        size = written,
        "a build of this runner is put beside its executable"
    );
    Ok(())
}

/// Take a build that is not whole — or is the one running — away from beside
/// the executable.
fn discard_staged(executable: &Path) {
    let _ = std::fs::remove_file(beside(executable, ".next"));
    let _ = std::fs::remove_file(beside(executable, ".next.sha256"));
}

/// Put the build beside the executable in its place, when there is one and
/// it is whole and not the one running. `Ok(true)` when it was.
fn apply_staged_now() -> Result<bool, String> {
    let Some(executable) = executable() else {
        return Err("this runner cannot find its own executable".to_string());
    };
    let staged = beside(&executable, ".next");
    let stamp = beside(&executable, ".next.sha256");
    let Ok(declared) = std::fs::read_to_string(&stamp) else {
        discard_staged(&executable);
        return Ok(false);
    };
    let declared = declared.trim().to_ascii_lowercase();
    let staged_sha = sha256_file(&staged);
    match staged_sha {
        Ok(sha) if sha == declared => {
            let running = own_sha();
            if running.as_deref() == Some(sha.as_str()) {
                // The one running already.
                discard_staged(&executable);
                return Ok(false);
            }
            std::fs::copy(&executable, beside(&executable, ".prev"))
                .map_err(|err| format!("the executable as it is could not be kept: {err}"))?;
            std::fs::rename(&staged, &executable).map_err(|err| {
                format!("the build beside the executable could not be put in its place: {err}")
            })?;
            let _ = std::fs::remove_file(&stamp);
            tracing::info!(
                previous = running.as_deref().unwrap_or(""),
                build = %sha,
                "a build was put in place of this runner's executable"
            );
            Ok(true)
        }
        _ => {
            // Not whole: it was not finished being put there.
            discard_staged(&executable);
            Ok(false)
        }
    }
}

/// Put a staged build in place of the executable and tell whether to start
/// again on it.
pub async fn apply_staged() -> Result<bool, String> {
    if !CAN_REPLACE {
        return Ok(false);
    }
    tokio::task::spawn_blocking(apply_staged_now)
        .await
        .unwrap_or_else(|err| Err(err.to_string()))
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
    if !CAN_REPLACE {
        return Err(RpcError::new(
            "upgrade_unsupported",
            "a runner cannot be replaced while it runs on this platform",
        ));
    }
    let previous = tokio::task::spawn_blocking(own_sha)
        .await
        .ok()
        .flatten();
    let wanted = params.sha256.trim().to_ascii_lowercase();
    if previous.as_deref() == Some(wanted.as_str()) {
        if let Some(executable) = executable() {
            discard_staged(&executable);
        }
        return Ok(RunnerUpgradeResult {
            state: "current".to_string(),
            previous_sha256: None,
            sha256: previous,
        });
    }
    let Some(origin) = crate::attachments::hub_origin(hub_url) else {
        return Err(RpcError::new(
            "upgrade_unsupported",
            "the hub has no http origin to fetch the build from",
        ));
    };
    stage(&origin, params).await?;
    if idle() {
        tokio::time::sleep(QUIET_HOLD).await;
        if idle() {
            return match apply_staged().await {
                Ok(true) => Ok(RunnerUpgradeResult {
                    state: "restarting".to_string(),
                    previous_sha256: previous,
                    sha256: Some(wanted),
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
    })
}

/// End this process once nothing is running, on the build beside the
/// executable; one such wait runs at a time.
pub fn watch_for_idle(idle: Idle) {
    if WATCHING.swap(true, Ordering::SeqCst) {
        return;
    }
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(IDLE_POLL).await;
            if !idle() {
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
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    std::process::exit(0);
                }
                Ok(false) => {
                    // Nothing is staged any more.
                    WATCHING.store(false, Ordering::SeqCst);
                    return;
                }
                Err(err) => {
                    tracing::warn!(error = %err, "the build beside the executable could not be put in place");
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
    if !CAN_REPLACE {
        return Ok(false);
    }
    apply_staged_now()
}
