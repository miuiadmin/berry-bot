//! Platform abstraction for the Berry Bot Runtime (`2.2-W2-06` Windows).
//!
//! The A/B slot layout, launcher shim and OTA pipeline were originally
//! Unix/macOS only. This module gathers the OS-specific seams needed to run
//! the same layout on Windows without adding third-party crates:
//!
//! - **Config/data directory**: `%LOCALAPPDATA%\Berry` on Windows (fallback
//!   `%APPDATA%\Berry`, then `%USERPROFILE%\.berry`), `~/.berry` on Unix
//!   (legacy `~/.berry-runner` still read when it is the only one present).
//! - **Executable names**: `berry-bot.exe` / `berry.exe` on Windows versus
//!   `berry-bot` / `berry` on Unix.
//! - **`current` slot pointer**: an atomically replaced symlink on Unix; a
//!   pointer file containing `slots/slot-<a|b>` on Windows (a directory
//!   junction may point at the same target; the state file stays the source
//!   of truth for the shim).
//! - **Running `.exe` replacement**: Windows refuses to overwrite a mapped
//!   executable, but renaming one is allowed. `replace_staged_with` first
//!   tries an in-place replace (Unix and idle Windows), then renames the old
//!   executable aside (`<name>.old-<stamp>`) and moves the new build into
//!   place, and finally records a deferred replacement marker drained at the
//!   next startup (with a `MoveFileExW(..., MOVEFILE_DELAY_UNTIL_REBOOT)`
//!   fallback on Windows). A/B slots never touch the running slot at all.
//! - **Authenticode policy**: parsing for `BERRY_WINDOWS_AUTHENTICODE`
//!   (`off` / `warn` default / `require`), consumed by `ota_verify.rs`.
//!
//! This file is deliberately `std`-only so its `cfg(windows)` branch can be
//! type-checked from any host:
//! `rustc --target x86_64-pc-windows-msvc --crate-type lib --emit=metadata`.

use std::io;
use std::path::{Path, PathBuf};

/// Unix per-user data directory name under `$HOME`.
pub const UNIX_STATE_DIR_NAME: &str = ".berry";
/// Legacy pre-rename Unix data directory (read-only compatibility).
pub const LEGACY_STATE_DIR_NAME: &str = ".berry-runner";
/// Windows per-user data directory name under `%LOCALAPPDATA%` / `%APPDATA%`.
pub const WINDOWS_STATE_DIR_NAME: &str = "Berry";
/// Runtime root subdirectory (`<state_dir>/runtime`).
pub const RUNTIME_DIR_NAME: &str = "runtime";
/// The single Berry Bot executable base name inside each slot.
pub const BOT_BIN: &str = "berry-bot";
/// Compatibility CLI alias base name (`berry` -> `berry-bot`).
pub const CLI_BIN: &str = "berry";
/// Directory holding deferred executable replacements.
pub const DEFERRED_REPLACE_DIR: &str = "pending-replace";
/// Policy env for Windows Authenticode verification of OTA builds.
pub const WINDOWS_AUTHENTICODE_ENV: &str = "BERRY_WINDOWS_AUTHENTICODE";

fn env_nonempty(env: &dyn Fn(&str) -> Option<String>, name: &str) -> Option<String> {
    env(name)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

pub fn exe_suffix(windows: bool) -> &'static str {
    if windows { ".exe" } else { "" }
}

/// Platform executable file name for a base name (`berry-bot` + `.exe`).
pub fn exe_name_for(base: &str, windows: bool) -> String {
    format!("{base}{}", exe_suffix(windows))
}

/// Executable file name for the host platform.
pub fn exe_name(base: &str) -> String {
    exe_name_for(base, cfg!(windows))
}

/// Default state/config directory for `env` on `windows`.
///
/// On Unix this preserves the historical behavior: `$HOME/.berry`, or
/// `$HOME/.berry-runner` when only the legacy directory exists. On Windows it
/// returns `%LOCALAPPDATA%\Berry`, then `%APPDATA%\Berry`, then
/// `%USERPROFILE%\.berry` (with the same legacy fallback).
pub fn state_dir_from_env_for(
    env: &dyn Fn(&str) -> Option<String>,
    windows: bool,
) -> Option<PathBuf> {
    if windows {
        if let Some(local) = env_nonempty(env, "LOCALAPPDATA") {
            return Some(PathBuf::from(local).join(WINDOWS_STATE_DIR_NAME));
        }
        if let Some(roaming) = env_nonempty(env, "APPDATA") {
            return Some(PathBuf::from(roaming).join(WINDOWS_STATE_DIR_NAME));
        }
    }
    let home = env_nonempty(env, "HOME")
        .or_else(|| env_nonempty(env, "USERPROFILE"))
        .map(PathBuf::from)?;
    let canonical = home.join(UNIX_STATE_DIR_NAME);
    if canonical.exists() {
        return Some(canonical);
    }
    let legacy = home.join(LEGACY_STATE_DIR_NAME);
    if legacy.exists() {
        return Some(legacy);
    }
    Some(canonical)
}

/// Default state/config directory for the host platform.
pub fn state_dir_from_env(env: &dyn Fn(&str) -> Option<String>) -> Option<PathBuf> {
    state_dir_from_env_for(env, cfg!(windows))
}

/// Runtime root (`<state_dir>/runtime`) resolution from the environment:
/// `BERRY_RUNTIME_ROOT` > `BERRY_RUNTIME_STATE_DIR`/`BERRY_RUNNER_STATE_DIR`
/// + `/runtime` > platform state dir + `/runtime`.
pub fn runtime_root_from_env_for(
    env: &dyn Fn(&str) -> Option<String>,
    windows: bool,
) -> Option<PathBuf> {
    if let Some(root) = env_nonempty(env, "BERRY_RUNTIME_ROOT") {
        return Some(PathBuf::from(root));
    }
    if let Some(state) = env_nonempty(env, "BERRY_RUNTIME_STATE_DIR")
        .or_else(|| env_nonempty(env, "BERRY_RUNNER_STATE_DIR"))
    {
        return Some(PathBuf::from(state).join(RUNTIME_DIR_NAME));
    }
    state_dir_from_env_for(env, windows).map(|dir| dir.join(RUNTIME_DIR_NAME))
}

/// Runtime root for the host platform's environment.
pub fn runtime_root_from_env(env: &dyn Fn(&str) -> Option<String>) -> Option<PathBuf> {
    runtime_root_from_env_for(env, cfg!(windows))
}

/// Create the slot CLI alias (`berry` -> `berry-bot`, or `berry.exe` ->
/// `berry-bot.exe` on Windows). Unix uses a relative symlink; Windows uses a
/// hard link on the same volume and falls back to a copy so `argv[0]` based
/// CLI routing keeps working even where symlinks need privileges.
pub fn link_cli_alias(slot_dir: &Path, windows: bool) -> Result<(), String> {
    let target_name = exe_name_for(BOT_BIN, windows);
    let link_name = exe_name_for(CLI_BIN, windows);
    let target = slot_dir.join(&target_name);
    let link = slot_dir.join(&link_name);
    let _ = std::fs::remove_file(&link);
    if windows {
        if std::fs::hard_link(&target, &link).is_ok() {
            return Ok(());
        }
        return std::fs::copy(&target, &link)
            .map(|_| ())
            .map_err(|err| format!("copy {} -> {}: {err}", target.display(), link.display()));
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&target_name, &link)
            .map_err(|err| format!("symlink {} -> {target_name}: {err}", link.display()))
    }
    #[cfg(not(unix))]
    {
        let _ = (target, link);
        Err("Unix symlink alias requested on a non-Unix host".to_string())
    }
}

/// Payload of the Windows `current` pointer file (`slots/slot-a\n`).
pub fn current_pointer_payload(slot: &str) -> String {
    format!("slots/slot-{slot}\n")
}

/// Atomically replace the `current` pointer file with `slots/slot-<slot>`.
pub fn write_current_pointer(link: &Path, slot: &str, stamp: &str) -> Result<(), String> {
    let tmp = link.with_file_name(format!(
        ".current.tmp-{stamp}-{}",
        link.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("current")
    ));
    let _ = std::fs::remove_file(&tmp);
    std::fs::write(&tmp, current_pointer_payload(slot))
        .map_err(|err| format!("write {}: {err}", tmp.display()))?;
    if link.is_file() {
        let _ = std::fs::remove_file(link);
    }
    std::fs::rename(&tmp, link).map_err(|err| {
        let _ = std::fs::remove_file(&tmp);
        format!("rename {} -> {}: {err}", tmp.display(), link.display())
    })
}

/// Read the relative target stored in a Windows-style `current` pointer file.
pub fn read_current_pointer(link: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(link).ok()?;
    let value = raw.trim().to_string();
    (!value.is_empty()).then_some(value)
}

/// FNV-1a 64-bit hash (stable across processes/platforms for hashing the
/// runtime root into a Windows named-pipe name or short Unix socket path).
pub fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Control endpoint used to talk to `berry-shim`: `<root>/shim.sock` on Unix
/// (or a short `/tmp/berry-shim-<hash>.sock` when the root is too long for
/// `sockaddr_un`), and `\\.\pipe\berry-shim-<hash>` on Windows.
pub fn shim_control_endpoint_for(root: &Path, windows: bool) -> PathBuf {
    if windows {
        let hash = fnv1a64(root.as_os_str().to_string_lossy().as_bytes());
        return PathBuf::from(format!(r"\\.\pipe\berry-shim-{hash:016x}"));
    }
    let primary = root.join("shim.sock");
    if primary.as_os_str().len() > 90 {
        let hash = fnv1a64(root.as_os_str().to_string_lossy().as_bytes());
        return PathBuf::from(format!("/tmp/berry-shim-{hash:016x}.sock"));
    }
    primary
}

/// Control endpoint for the host platform.
pub fn shim_control_endpoint(root: &Path) -> PathBuf {
    shim_control_endpoint_for(root, cfg!(windows))
}

/// Windows error codes for a file that is in use by another process:
/// `ERROR_ACCESS_DENIED` (5), `ERROR_SHARING_VIOLATION` (32) and
/// `ERROR_LOCK_VIOLATION` (33). Tests on other hosts inject an `io::Error`
/// with these raw OS codes via the injected rename closure.
pub fn is_locked_error(err: &io::Error) -> bool {
    matches!(err.raw_os_error(), Some(5 | 32 | 33))
}

/// Result of replacing a target executable with a staged build.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplaceOutcome {
    /// The staged build replaced the target in one rename.
    Replaced,
    /// The target was renamed aside (Windows allows renaming a running
    /// `.exe`) and the staged build took its place.
    RenamedAside { backup: PathBuf },
    /// Replacement failed because the target stayed locked; the build was
    /// copied into `deferred_dir` and a marker was written for the next
    /// startup to finish the swap.
    Deferred { marker: PathBuf },
}

fn beside(target: &Path, suffix: &str) -> PathBuf {
    let mut name = target.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

/// Replace `target` with `staged`, handling a running/locked `.exe`.
///
/// `rename` is injected so tests on Unix can simulate Windows sharing
/// violations (`raw_os_error` 5/32/33). Returns:
/// - `Replaced` when `rename(staged, target)` succeeds (always on Unix);
/// - `RenamedAside` when a locked target could be renamed aside and the new
///   build moved into place;
/// - `Deferred` when the target still cannot be moved: the build is copied
///   under `deferred_dir` with a `<name>.replace` marker containing the
///   target path and the pending build path on two lines, to be drained by
///   [`drain_deferred_replaces`] at the next startup.
pub fn replace_staged_with<R>(
    target: &Path,
    staged: &Path,
    deferred_dir: &Path,
    stamp: &str,
    mut rename: R,
) -> Result<ReplaceOutcome, String>
where
    R: FnMut(&Path, &Path) -> io::Result<()>,
{
    if !staged.is_file() {
        return Err(format!("staged build missing: {}", staged.display()));
    }
    let first = match rename(staged, target) {
        Ok(()) => return Ok(ReplaceOutcome::Replaced),
        Err(err) => err,
    };
    if !is_locked_error(&first) {
        return Err(format!("replace {}: {first}", target.display()));
    }
    // Windows lets a running executable be renamed even though it cannot be
    // overwritten. Move the old file aside and put the new build in place.
    let backup = beside(target, &format!(".old-{stamp}"));
    let _ = std::fs::remove_file(&backup);
    match rename(target, &backup) {
        Ok(()) => match rename(staged, target) {
            Ok(()) => return Ok(ReplaceOutcome::RenamedAside { backup }),
            Err(second) => {
                let _ = rename(&backup, target);
                if !is_locked_error(&second) {
                    return Err(format!(
                        "replace {} after renaming the old build aside: {second}",
                        target.display()
                    ));
                }
            }
        },
        Err(err) if !is_locked_error(&err) => {
            return Err(format!("rename {} aside: {err}", target.display()));
        }
        Err(_) => {}
    }
    defer_replace(staged, target, deferred_dir, stamp)
}

fn defer_replace(
    staged: &Path,
    target: &Path,
    deferred_dir: &Path,
    stamp: &str,
) -> Result<ReplaceOutcome, String> {
    std::fs::create_dir_all(deferred_dir)
        .map_err(|err| format!("create {}: {err}", deferred_dir.display()))?;
    let base = target
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("berry-bot");
    let pending = deferred_dir.join(format!("{base}-{stamp}.pending"));
    let marker = deferred_dir.join(format!("{base}-{stamp}.replace"));
    let _ = std::fs::remove_file(&pending);
    std::fs::copy(staged, &pending).map_err(|err| {
        format!(
            "copy staged build {} to {}: {err}",
            staged.display(),
            pending.display()
        )
    })?;
    let body = format!("{}\n{}\n", target.display(), pending.display());
    if let Err(err) = std::fs::write(&marker, body) {
        let _ = std::fs::remove_file(&pending);
        return Err(format!("write {}: {err}", marker.display()));
    }
    Ok(ReplaceOutcome::Deferred { marker })
}

/// Drain deferred replacements written by [`replace_staged_with`]. Each
/// marker is attempted once: direct rename, then Windows rename-aside, then
/// (on Windows) `MoveFileExW` reboot-deferred fallback. Returns targets that
/// were successfully replaced.
pub fn drain_deferred_replaces(deferred_dir: &Path) -> Vec<PathBuf> {
    let mut replaced = Vec::new();
    let Ok(entries) = std::fs::read_dir(deferred_dir) else {
        return replaced;
    };
    let mut markers: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "replace"))
        .collect();
    markers.sort();
    for marker in markers {
        let Ok(raw) = std::fs::read_to_string(&marker) else {
            continue;
        };
        let mut lines = raw.lines();
        let (Some(target), Some(pending)) = (lines.next(), lines.next()) else {
            let _ = std::fs::remove_file(&marker);
            continue;
        };
        let target = PathBuf::from(target);
        let pending = PathBuf::from(pending);
        if !pending.is_file() {
            let _ = std::fs::remove_file(&marker);
            continue;
        }
        match std::fs::rename(&pending, &target) {
            Ok(()) => {
                let _ = std::fs::remove_file(&marker);
                replaced.push(target);
            }
            Err(err) if is_locked_error(&err) => {
                let stamp = marker
                    .file_stem()
                    .and_then(|stem| stem.to_str())
                    .unwrap_or("deferred");
                let backup = beside(&target, &format!(".old-{stamp}"));
                let _ = std::fs::remove_file(&backup);
                if std::fs::rename(&target, &backup).is_ok() {
                    if std::fs::rename(&pending, &target).is_ok() {
                        let _ = std::fs::remove_file(&marker);
                        replaced.push(target);
                        continue;
                    }
                    let _ = std::fs::rename(&backup, &target);
                }
                #[cfg(windows)]
                {
                    if schedule_replace_on_reboot(&pending, &target) {
                        let _ = std::fs::remove_file(&marker);
                    }
                }
                #[cfg(not(windows))]
                {
                    let _ = (pending, target);
                }
            }
            Err(_) => {}
        }
    }
    replaced
}

/// Register `MoveFileExW(staged, target, MOVEFILE_DELAY_UNTIL_REBOOT)` so the
/// swap completes after the next reboot when the executable stayed locked.
#[cfg(windows)]
fn schedule_replace_on_reboot(staged: &Path, target: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    }
    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(Some(0)).collect()
    }
    const MOVEFILE_DELAY_UNTIL_REBOOT: u32 = 0x0000_0004;
    let from = wide(staged);
    let to = wide(target);
    // SAFETY: both paths are NUL-terminated UTF-16 buffers owned by this call.
    unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_DELAY_UNTIL_REBOOT) != 0 }
}

/// The Windows tool-transport endpoint name for one turn: a named pipe
/// `\\.\pipe\berry-tool-gen-<N>-<tag>` when the A/B generation is known
/// (generation-scoped so a draining slot and its successor never collide), or
/// `\\.\pipe\berry-tool-<tag>` outside A/B mode.
pub fn tool_pipe_name(tag: &str, generation: Option<u64>) -> String {
    match generation {
        Some(generation) => format!(r"\\.\pipe\berry-tool-gen-{generation}-{tag}"),
        None => format!(r"\\.\pipe\berry-tool-{tag}"),
    }
}

/// Endpoint exposed as `BERRY_TOOL_SOCK` for one turn. Unix keeps the short
/// `0600` socket `<run_dir>/tool-sock/<tag>.sock` (default `/tmp/br`); Windows
/// uses the named pipe above (the run directory is irrelevant for pipes).
pub fn tool_transport_endpoint_for(
    run_dir: Option<&Path>,
    tag: &str,
    generation: Option<u64>,
    windows: bool,
) -> PathBuf {
    if windows {
        return PathBuf::from(tool_pipe_name(tag, generation));
    }
    let dir = run_dir
        .map(|root| root.join("tool-sock"))
        .unwrap_or_else(|| PathBuf::from("/tmp/br"));
    dir.join(format!("{tag}.sock"))
}

/// Put `exe` into `cli_dir` under the CLI alias name (`berry` on Unix,
/// `berry.exe` on Windows). Unix uses a symlink; Windows hard-links (same
/// volume) and falls back to copying so the alias needs no symlink privilege.
pub fn link_exe_as_cli(exe: &Path, cli_dir: &Path, windows: bool) -> Result<PathBuf, String> {
    std::fs::create_dir_all(cli_dir)
        .map_err(|err| format!("create {}: {err}", cli_dir.display()))?;
    let bin = cli_dir.join(exe_name_for(CLI_BIN, windows));
    let _ = std::fs::remove_file(&bin);
    if windows {
        if std::fs::hard_link(exe, &bin).is_ok() {
            return Ok(bin);
        }
        std::fs::copy(exe, &bin)
            .map_err(|err| format!("copy {} -> {}: {err}", exe.display(), bin.display()))?;
        return Ok(bin);
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(exe, &bin)
            .map_err(|err| format!("symlink {} -> {}: {err}", exe.display(), bin.display()))?;
        Ok(bin)
    }
    #[cfg(not(unix))]
    {
        let _ = exe;
        Err("Unix CLI alias requested on a non-Unix host".to_string())
    }
}

/// Stable client-side authorization guidance kinds (`permission_denied`).
pub const GUIDANCE_PROTECTED_CREDENTIAL: &str = "protected_credential_path";
pub const GUIDANCE_MACOS_FULL_DISK_ACCESS: &str = "macos_full_disk_access";
pub const GUIDANCE_LINUX_TERMINAL: &str = "linux_terminal";
pub const GUIDANCE_WINDOWS_UAC: &str = "windows_uac";
pub const GUIDANCE_GENERIC: &str = "generic_permission";

/// Symbolic OS error code for a permission failure (`EACCES`/`EPERM` on Unix;
/// `ERROR_ACCESS_DENIED` / `ERROR_PRIVILEGE_NOT_HELD` /
/// `ERROR_ELEVATION_REQUIRED` on Windows). Shared-file errors are mapped too
/// because they surface as permission denials during locked-`.exe` replaces.
pub fn os_error_code_name(err: &io::Error, windows: bool) -> Option<&'static str> {
    let raw = err.raw_os_error()?;
    if windows {
        return match raw {
            5 => Some("ERROR_ACCESS_DENIED"),
            32 => Some("ERROR_SHARING_VIOLATION"),
            33 => Some("ERROR_LOCK_VIOLATION"),
            740 => Some("ERROR_ELEVATION_REQUIRED"),
            1314 => Some("ERROR_PRIVILEGE_NOT_HELD"),
            _ => None,
        };
    }
    match raw {
        1 => Some("EPERM"),
        13 => Some("EACCES"),
        _ => None,
    }
}

/// Which OS authorization guide a `permission_denied` error should show.
pub fn permission_guidance_kind(
    windows: bool,
    macos: bool,
    linux: bool,
    credential: bool,
) -> &'static str {
    if credential {
        return GUIDANCE_PROTECTED_CREDENTIAL;
    }
    if windows {
        GUIDANCE_WINDOWS_UAC
    } else if macos {
        GUIDANCE_MACOS_FULL_DISK_ACCESS
    } else if linux {
        GUIDANCE_LINUX_TERMINAL
    } else {
        GUIDANCE_GENERIC
    }
}

/// Structured fields carried in a `permission_denied` error detail so clients
/// can render the OS authorization guide (TCC / terminal diagnostic / UAC).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionDenial {
    pub path: String,
    pub os_code: Option<String>,
    pub guidance: &'static str,
    /// Windows: granting access usually needs an ACL edit or UAC elevation.
    pub requires_elevation: bool,
}

impl PermissionDenial {
    pub fn credential(path: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            os_code: None,
            guidance: GUIDANCE_PROTECTED_CREDENTIAL,
            requires_elevation: false,
        }
    }

    pub fn from_os_error(
        path: impl Into<String>,
        err: &io::Error,
        windows: bool,
        macos: bool,
        linux: bool,
    ) -> Self {
        Self {
            path: path.into(),
            os_code: os_error_code_name(err, windows).map(str::to_string),
            guidance: permission_guidance_kind(windows, macos, linux, false),
            requires_elevation: windows,
        }
    }

    pub fn without_os_error(
        path: impl Into<String>,
        windows: bool,
        macos: bool,
        linux: bool,
    ) -> Self {
        Self {
            path: path.into(),
            os_code: None,
            guidance: permission_guidance_kind(windows, macos, linux, false),
            requires_elevation: windows,
        }
    }
}

/// Windows process start marker based on the `GetProcessTimes` creation
/// FILETIME (100ns ticks since 1601), stable across pid reuse.
pub fn windows_creation_marker(creation_100ns: u64) -> String {
    format!("win-{creation_100ns}")
}

/// Windows Authenticode verification policy for OTA builds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthenticodePolicy {
    /// Skip Authenticode checks entirely.
    Off,
    /// Verify and log a warning on missing/invalid signatures (default).
    Warn,
    /// Fail the install unless a valid Authenticode signature is present.
    Require,
}

impl AuthenticodePolicy {
    /// Parse `BERRY_WINDOWS_AUTHENTICODE`. Anything other than explicit
    /// off/require values falls back to `warn` so typos do not silently
    /// disable the check.
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
            Some("off" | "skip" | "0" | "false" | "no") => Self::Off,
            Some("require" | "strict" | "1" | "true" | "yes" | "on") => Self::Require,
            _ => Self::Warn,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Warn => "warn",
            Self::Require => "require",
        }
    }
}

/// Effective Authenticode policy from the environment.
pub fn authenticode_policy() -> AuthenticodePolicy {
    AuthenticodePolicy::parse(std::env::var(WINDOWS_AUTHENTICODE_ENV).ok().as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> + 'static {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |name: &str| map.get(name).cloned()
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "berry-platform-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn executable_names_carry_exe_suffix_only_on_windows() {
        assert_eq!(exe_name_for("berry-bot", false), "berry-bot");
        assert_eq!(exe_name_for("berry-bot", true), "berry-bot.exe");
        assert_eq!(exe_name_for("berry", true), "berry.exe");
        assert_eq!(
            exe_name("berry-shim"),
            exe_name_for("berry-shim", cfg!(windows))
        );
    }

    #[test]
    fn windows_state_dir_prefers_localappdata_then_appdata_then_userprofile() {
        let local = env_of(&[
            ("LOCALAPPDATA", r"C:\Users\u\AppData\Local"),
            ("APPDATA", r"C:\Users\u\AppData\Roaming"),
            ("USERPROFILE", r"C:\Users\u"),
        ]);
        assert_eq!(
            state_dir_from_env_for(&local, true).unwrap(),
            PathBuf::from(r"C:\Users\u\AppData\Local").join("Berry")
        );
        let roaming = env_of(&[
            ("APPDATA", r"C:\Users\u\AppData\Roaming"),
            ("USERPROFILE", r"C:\Users\u"),
        ]);
        assert_eq!(
            state_dir_from_env_for(&roaming, true).unwrap(),
            PathBuf::from(r"C:\Users\u\AppData\Roaming").join("Berry")
        );
        let profile = env_of(&[("USERPROFILE", r"C:\Users\u")]);
        assert_eq!(
            state_dir_from_env_for(&profile, true).unwrap(),
            PathBuf::from(r"C:\Users\u").join(".berry")
        );
        assert_eq!(state_dir_from_env_for(&env_of(&[]), true), None);
    }

    #[test]
    fn unix_state_dir_keeps_home_berry_and_legacy_fallback() {
        let dir = temp_dir("state-home");
        let home = dir.to_str().unwrap();
        let env = env_of(&[("HOME", home)]);
        assert_eq!(
            state_dir_from_env_for(&env, false).unwrap(),
            dir.join(".berry")
        );
        std::fs::create_dir_all(dir.join(".berry-runner")).unwrap();
        assert_eq!(
            state_dir_from_env_for(&env, false).unwrap(),
            dir.join(".berry-runner")
        );
        std::fs::create_dir_all(dir.join(".berry")).unwrap();
        assert_eq!(
            state_dir_from_env_for(&env, false).unwrap(),
            dir.join(".berry")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn runtime_root_uses_explicit_overrides_and_windows_state_dir() {
        let local = env_of(&[
            ("BERRY_RUNTIME_ROOT", r"D:\berry\runtime"),
            ("LOCALAPPDATA", r"C:\Users\u\AppData\Local"),
        ]);
        assert_eq!(
            runtime_root_from_env_for(&local, true).unwrap(),
            PathBuf::from(r"D:\berry\runtime")
        );
        let state = env_of(&[
            ("BERRY_RUNNER_STATE_DIR", r"C:\berry-state"),
            ("LOCALAPPDATA", r"C:\Users\u\AppData\Local"),
        ]);
        assert_eq!(
            runtime_root_from_env_for(&state, true).unwrap(),
            PathBuf::from(r"C:\berry-state").join("runtime")
        );
        let default = env_of(&[("LOCALAPPDATA", r"C:\Users\u\AppData\Local")]);
        assert_eq!(
            runtime_root_from_env_for(&default, true).unwrap(),
            PathBuf::from(r"C:\Users\u\AppData\Local")
                .join("Berry")
                .join("runtime")
        );
    }

    #[test]
    fn current_pointer_round_trips_and_has_a_stable_payload() {
        let dir = temp_dir("pointer");
        let link = dir.join("current");
        write_current_pointer(&link, "b", "test").unwrap();
        assert_eq!(read_current_pointer(&link).as_deref(), Some("slots/slot-b"));
        assert_eq!(current_pointer_payload("a"), "slots/slot-a\n");
        write_current_pointer(&link, "a", "test2").unwrap();
        assert_eq!(read_current_pointer(&link).as_deref(), Some("slots/slot-a"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cli_alias_uses_symlink_on_unix_and_hardlink_or_copy_on_windows() {
        let dir = temp_dir("alias");
        std::fs::write(dir.join("berry-bot.exe"), b"bot-exe").unwrap();
        link_cli_alias(&dir, true).unwrap();
        assert_eq!(std::fs::read(dir.join("berry.exe")).unwrap(), b"bot-exe");
        #[cfg(unix)]
        {
            std::fs::write(dir.join("berry-bot"), b"bot-unix").unwrap();
            link_cli_alias(&dir, false).unwrap();
            assert_eq!(
                std::fs::read_link(dir.join("berry")).unwrap(),
                PathBuf::from("berry-bot")
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn shim_endpoint_is_a_named_pipe_on_windows_and_short_socket_on_unix() {
        let root = PathBuf::from(r"C:\Users\u\AppData\Local\Berry\runtime");
        let pipe = shim_control_endpoint_for(&root, true);
        let text = pipe.to_string_lossy();
        assert!(text.starts_with(r"\\.\pipe\berry-shim-"), "{text}");
        let unix = shim_control_endpoint_for(Path::new("/tmp/berry-root"), false);
        assert_eq!(unix, PathBuf::from("/tmp/berry-root/shim.sock"));
        let long_root = PathBuf::from(format!("/tmp/{}", "x".repeat(120)));
        let long = shim_control_endpoint_for(&long_root, false);
        assert!(
            long.to_string_lossy().starts_with("/tmp/berry-shim-"),
            "{}",
            long.display()
        );
    }

    #[test]
    fn locked_target_is_renamed_aside_when_direct_replace_fails() {
        let dir = temp_dir("locked-aside");
        let target = dir.join("berry-bot.exe");
        let staged = dir.join("berry-bot.next");
        std::fs::write(&target, b"old-running").unwrap();
        std::fs::write(&staged, b"new-build").unwrap();
        let deferred = dir.join("pending");
        let mut calls = 0;
        let mut failed_once = false;
        let outcome = replace_staged_with(&target, &staged, &deferred, "s1", |from, to| {
            calls += 1;
            if from == staged && to == target && !failed_once {
                failed_once = true;
                return Err(io::Error::from_raw_os_error(32));
            }
            std::fs::rename(from, to)
        })
        .unwrap();
        assert!(matches!(outcome, ReplaceOutcome::RenamedAside { .. }));
        assert!(
            calls >= 3,
            "expected direct, aside and final rename: {calls}"
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"new-build");
        let backup = match outcome {
            ReplaceOutcome::RenamedAside { backup } => backup,
            _ => unreachable!(),
        };
        assert_eq!(std::fs::read(&backup).unwrap(), b"old-running");
        assert!(!deferred.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn locked_target_that_cannot_be_renamed_is_deferred_then_drained() {
        let dir = temp_dir("locked-defer");
        let target = dir.join("berry-bot.exe");
        let staged = dir.join("berry-bot.next");
        std::fs::write(&target, b"old-locked").unwrap();
        std::fs::write(&staged, b"new-build").unwrap();
        let deferred = dir.join("pending-replace");
        let outcome = replace_staged_with(&target, &staged, &deferred, "s2", |from, _to| {
            if from == staged || from == target {
                return Err(io::Error::from_raw_os_error(5));
            }
            Ok(())
        })
        .unwrap();
        let marker = match outcome {
            ReplaceOutcome::Deferred { marker } => marker,
            other => panic!("expected deferred outcome, got {other:?}"),
        };
        assert!(marker.is_file(), "deferred marker must exist");
        assert_eq!(std::fs::read(&target).unwrap(), b"old-locked");
        // Simulate the next start after the old process exited: drain swaps it in.
        let replaced = drain_deferred_replaces(&deferred);
        assert_eq!(replaced, vec![target.clone()]);
        assert_eq!(std::fs::read(&target).unwrap(), b"new-build");
        assert!(!marker.exists(), "drained marker must be removed");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn drain_does_not_touch_unrelated_files_and_cleans_corrupt_markers() {
        let dir = temp_dir("drain-misc");
        let deferred = dir.join("pending");
        std::fs::create_dir_all(&deferred).unwrap();
        std::fs::write(deferred.join("keep.txt"), b"keep").unwrap();
        std::fs::write(deferred.join("broken.replace"), b"only-one-line\n").unwrap();
        let replaced = drain_deferred_replaces(&deferred);
        assert!(replaced.is_empty());
        assert!(!deferred.join("broken.replace").exists());
        assert!(deferred.join("keep.txt").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn authenticode_policy_parses_off_warn_require_with_safe_default() {
        assert_eq!(AuthenticodePolicy::parse(None), AuthenticodePolicy::Warn);
        assert_eq!(
            AuthenticodePolicy::parse(Some(" off ")),
            AuthenticodePolicy::Off
        );
        assert_eq!(
            AuthenticodePolicy::parse(Some("skip")),
            AuthenticodePolicy::Off
        );
        assert_eq!(
            AuthenticodePolicy::parse(Some("require")),
            AuthenticodePolicy::Require
        );
        assert_eq!(
            AuthenticodePolicy::parse(Some("strict")),
            AuthenticodePolicy::Require
        );
        assert_eq!(
            AuthenticodePolicy::parse(Some("warn")),
            AuthenticodePolicy::Warn
        );
        assert_eq!(
            AuthenticodePolicy::parse(Some("typo")),
            AuthenticodePolicy::Warn
        );
        assert_eq!(AuthenticodePolicy::Require.as_str(), "require");
    }

    #[test]
    fn tool_transport_endpoints_use_named_pipes_on_windows_and_short_sockets_on_unix() {
        assert_eq!(
            tool_pipe_name("abcdef0123", Some(7)),
            r"\\.\pipe\berry-tool-gen-7-abcdef0123"
        );
        assert_eq!(
            tool_pipe_name("abcdef0123", None),
            r"\\.\pipe\berry-tool-abcdef0123"
        );
        assert_eq!(
            tool_transport_endpoint_for(None, "abcdef0123", Some(7), true),
            PathBuf::from(r"\\.\pipe\berry-tool-gen-7-abcdef0123")
        );
        assert_eq!(
            tool_transport_endpoint_for(
                Some(Path::new("/state/run/gen-7")),
                "abcdef0123",
                Some(7),
                false
            ),
            PathBuf::from("/state/run/gen-7/tool-sock/abcdef0123.sock")
        );
        assert_eq!(
            tool_transport_endpoint_for(None, "abcdef0123", None, false),
            PathBuf::from("/tmp/br/abcdef0123.sock")
        );
    }

    #[test]
    fn cli_alias_dir_links_the_running_exe_for_both_platform_shapes() {
        let dir = temp_dir("cli-alias-exe");
        let exe = dir.join("berry-bot");
        std::fs::write(&exe, b"exe-bytes").unwrap();
        let win_dir = dir.join("win-cli");
        let win_bin = link_exe_as_cli(&exe, &win_dir, true).unwrap();
        assert_eq!(win_bin, win_dir.join("berry.exe"));
        assert_eq!(std::fs::read(&win_bin).unwrap(), b"exe-bytes");
        #[cfg(unix)]
        {
            let unix_dir = dir.join("unix-cli");
            let unix_bin = link_exe_as_cli(&exe, &unix_dir, false).unwrap();
            assert_eq!(unix_bin, unix_dir.join("berry"));
            assert_eq!(std::fs::read_link(&unix_bin).unwrap(), exe);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn permission_denial_maps_os_codes_and_guidance_for_each_platform() {
        let credential = PermissionDenial::credential("/home/u/.ssh/id_ed25519");
        assert_eq!(credential.guidance, GUIDANCE_PROTECTED_CREDENTIAL);
        assert_eq!(credential.os_code, None);
        assert!(!credential.requires_elevation);

        let win_err = io::Error::from_raw_os_error(5);
        let win = PermissionDenial::from_os_error(r"C:\Secret", &win_err, true, false, false);
        assert_eq!(win.os_code.as_deref(), Some("ERROR_ACCESS_DENIED"));
        assert_eq!(win.guidance, GUIDANCE_WINDOWS_UAC);
        assert!(win.requires_elevation);
        let priv_err = io::Error::from_raw_os_error(1314);
        assert_eq!(
            PermissionDenial::from_os_error("C:\\Locked", &priv_err, true, false, false)
                .os_code
                .as_deref(),
            Some("ERROR_PRIVILEGE_NOT_HELD")
        );

        let unix_err = io::Error::from_raw_os_error(13);
        let mac = PermissionDenial::from_os_error("/opt/private", &unix_err, false, true, false);
        assert_eq!(mac.os_code.as_deref(), Some("EACCES"));
        assert_eq!(mac.guidance, GUIDANCE_MACOS_FULL_DISK_ACCESS);
        assert!(!mac.requires_elevation);
        let linux = PermissionDenial::from_os_error("/srv/data", &unix_err, false, false, true);
        assert_eq!(linux.guidance, GUIDANCE_LINUX_TERMINAL);
        let generic = PermissionDenial::without_os_error("x", false, false, false);
        assert_eq!(generic.guidance, GUIDANCE_GENERIC);
        assert_eq!(
            windows_creation_marker(133_000_000_000_000_000),
            "win-133000000000000000"
        );
    }
}
