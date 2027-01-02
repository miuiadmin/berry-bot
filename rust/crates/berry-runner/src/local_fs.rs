//! File/directory helpers extracted from `local.rs` (`2.2-W0-09`).
//!
//! Credential blacklist (`sensitive_paths::is_credential_sensitive_resolved`)
//! applies to every read; arbitrary non-credential paths are allowed. The
//! directory lister is bounded (limit 500, 5s budget, 4 concurrent permits)
//! and guards against symlink loops and duplicate directory inodes.

use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, LazyLock, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use berry_protocol::{LocalDirectoryEntry, LocalFile, RpcError};
use serde_json::json;

pub(crate) const MAX_FILE_BYTES: usize = 1024 * 1024;
const LIST_BUDGET: Duration = Duration::from_secs(5);

fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn absolute(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}

fn modified_at_ms(metadata: Option<&fs::Metadata>) -> Option<i64> {
    metadata
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|since| since.as_millis() as i64)
}

pub(crate) fn list_directory(
    path: &Path,
    limit: usize,
) -> Result<Vec<LocalDirectoryEntry>, RpcError> {
    let _permit = ListPermit::acquire();
    let started = Instant::now();
    let entries = fs::read_dir(path).map_err(|err| local_fs_error("listed", path, &err))?;
    let canonical_dir = fs::canonicalize(path).ok();
    // W0-09: a credential directory (`.ssh`, `.aws`, `.berry-rust`, …) is
    // never listed, and credential entries inside an ordinary directory are
    // omitted — the blacklist applies to what a machine reads, both name and
    // bytes.
    if credential_sensitive(&canonical_dir.clone().unwrap_or_else(|| path.to_path_buf())) {
        return Err(credential_denied(path));
    }
    let mut out = Vec::new();
    let mut seen_dirs: HashSet<(u64, u64)> = HashSet::new();
    for (scanned, entry) in entries.flatten().enumerate() {
        if started.elapsed() > LIST_BUDGET || out.len() >= limit {
            break;
        }
        if scanned >= limit.saturating_mul(20).max(limit) {
            break;
        }
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let entry_path = entry.path();
        if credential_sensitive(&entry_path) {
            continue;
        }
        let is_symlink = kind.is_symlink();
        let mut is_dir = kind.is_dir();
        if is_symlink && entry_path.is_dir() {
            // Symlinks that point back to this directory (or an ancestor) are
            // loops; never mark them as navigable directories.
            match fs::canonicalize(&entry_path) {
                Ok(target) => {
                    let loops = canonical_dir
                        .as_ref()
                        .is_some_and(|dir| target == *dir || dir.starts_with(&target));
                    is_dir = !loops;
                }
                Err(err) if is_symlink_loop(&err) => is_dir = false,
                Err(_) => is_dir = false,
            }
        }
        if is_dir {
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if let Ok(metadata) = fs::metadata(&entry_path) {
                    let key = (metadata.dev(), metadata.ino());
                    if !seen_dirs.insert(key) {
                        continue;
                    }
                }
            }
            #[cfg(not(unix))]
            let _ = &mut seen_dirs;
        }
        let metadata = entry.metadata().ok();
        out.push(LocalDirectoryEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: path_text(&entry_path),
            is_dir,
            size: if is_dir {
                None
            } else {
                metadata.as_ref().map(|metadata| metadata.len())
            },
            modified_at: modified_at_ms(metadata.as_ref()),
            is_symlink,
            is_git_repo: is_dir && entry_path.join(".git").exists(),
        });
    }
    out.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then(a.name.cmp(&b.name))
    });
    out.truncate(limit);
    Ok(out)
}

fn is_symlink_loop(err: &std::io::Error) -> bool {
    err.to_string()
        .to_ascii_lowercase()
        .contains("too many levels of symbolic links")
        || err.raw_os_error() == Some(40)
        || err.raw_os_error() == Some(62)
}

/// Whether `path` — or the file it links to when it is a symlink — is on the
/// credential exfiltration blacklist (W0-09). Absolute and canonical forms
/// are both judged: a symlink to `~/.ssh/id_ed25519` is a credential too.
pub(crate) fn credential_sensitive(path: &Path) -> bool {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        absolute(path)
    };
    if crate::sensitive_paths::is_credential_sensitive_resolved(&absolute) {
        return true;
    }
    if let Ok(resolved) = fs::canonicalize(&absolute) {
        return crate::sensitive_paths::is_credential_sensitive_resolved(&resolved);
    }
    false
}

fn local_fs_error(operation: &str, path: &Path, err: &std::io::Error) -> RpcError {
    let shown = path_text(path);
    if err.kind() == std::io::ErrorKind::PermissionDenied {
        return permission_denied_error(
            path,
            format!("{shown} cannot be {operation}: {err}"),
            Some(err),
            false,
        );
    }
    if is_symlink_loop(err) {
        return RpcError::new(
            "symlink_loop",
            format!("{shown} has a symbolic link loop: {err}"),
        );
    }
    if err.kind() == std::io::ErrorKind::NotFound {
        return RpcError::new(
            "local_not_found",
            format!("{shown} cannot be {operation}: {err}"),
        );
    }
    RpcError::new(
        "local_failed",
        format!("{shown} cannot be {operation}: {err}"),
    )
}

/// `permission_denied` with structured authorization-guide fields in
/// `detail` (`path`, `osCode`, `guidance`, `requiresElevation`) so Hub and
/// clients can render the right OS guide (macOS TCC / Linux terminal /
/// Windows UAC) without parsing the message (`2.2-W2-06`).
fn permission_denied_error(
    path: &Path,
    message: String,
    err: Option<&std::io::Error>,
    credential: bool,
) -> RpcError {
    let shown = path_text(path);
    let denial = if credential {
        crate::platform::PermissionDenial::credential(shown)
    } else {
        match err {
            Some(err) => crate::platform::PermissionDenial::from_os_error(
                shown,
                err,
                cfg!(windows),
                cfg!(target_os = "macos"),
                cfg!(target_os = "linux"),
            ),
            None => crate::platform::PermissionDenial::without_os_error(
                shown,
                cfg!(windows),
                cfg!(target_os = "macos"),
                cfg!(target_os = "linux"),
            ),
        }
    };
    RpcError {
        code: "permission_denied".to_string(),
        message,
        detail: Some(json!({
            "path": denial.path,
            "osCode": denial.os_code,
            "guidance": denial.guidance,
            "requiresElevation": denial.requires_elevation,
        })),
        retryable: None,
    }
}

/// Refusal for a credential/sensitive path; shared with `local.rs` git checks.
pub(crate) fn credential_denied(path: &Path) -> RpcError {
    permission_denied_error(
        path,
        format!(
            "{} is in a protected credential/sensitive location",
            path_text(path)
        ),
        None,
        true,
    )
}

/// Refusal for a credential/sensitive path already rendered as text.
pub(crate) fn credential_denied_text(path: &str) -> RpcError {
    permission_denied_error(
        Path::new(path),
        format!("{path} is in a protected credential/sensitive location"),
        None,
        true,
    )
}

/// Resolve symlinks in the existing ancestors of a path that may not exist
/// yet, so `prepareBotHome` never creates a directory through a symlinked
/// parent and judges the real location.
pub(crate) fn resolve_for_create(path: &Path) -> Result<PathBuf, RpcError> {
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = path;
    loop {
        match fs::canonicalize(cursor) {
            Ok(mut resolved) => {
                for part in tail.iter().rev() {
                    resolved.push(part);
                }
                return Ok(resolved);
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                let Some(name) = cursor.file_name() else {
                    return Ok(absolute(path));
                };
                tail.push(name.to_os_string());
                match cursor.parent() {
                    Some(parent) if parent != cursor => cursor = parent,
                    _ => return Ok(absolute(path)),
                }
            }
            Err(err) => return Err(local_fs_error("resolved", cursor, &err)),
        }
    }
}

struct ListSlots {
    available: Mutex<usize>,
    changed: Condvar,
}

static LIST_SLOTS: LazyLock<ListSlots> = LazyLock::new(|| ListSlots {
    available: Mutex::new(4),
    changed: Condvar::new(),
});

struct ListPermit;

impl ListPermit {
    fn acquire() -> Self {
        let mut available = LIST_SLOTS
            .available
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while *available == 0 {
            available = LIST_SLOTS
                .changed
                .wait(available)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        *available -= 1;
        Self
    }
}

impl Drop for ListPermit {
    fn drop(&mut self) {
        let mut available = LIST_SLOTS
            .available
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *available += 1;
        LIST_SLOTS.changed.notify_one();
    }
}

pub(crate) fn read_file(path: &Path, _cwd: &Path, _agent: &str) -> Result<LocalFile, RpcError> {
    let canonical = fs::canonicalize(path).map_err(|err| local_fs_error("read", path, &err))?;
    if !canonical.is_file() {
        return Err(RpcError::new(
            "local_not_a_file",
            format!("{} is not a file", path_text(path)),
        ));
    }
    if crate::sensitive_paths::is_credential_sensitive_resolved(&canonical) {
        return Err(credential_denied(&canonical));
    }
    let file =
        fs::File::open(&canonical).map_err(|err| local_fs_error("read", &canonical, &err))?;
    let size = file.metadata().map(|metadata| metadata.len()).unwrap_or(0);
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|err| RpcError::new("local_failed", err.to_string()))?;
    let truncated = bytes.len() > MAX_FILE_BYTES;
    bytes.truncate(MAX_FILE_BYTES);
    let (encoding, content) = match String::from_utf8(bytes) {
        Ok(text) => ("utf-8".to_string(), text),
        Err(err) if truncated && err.utf8_error().error_len().is_none() => {
            // Cut inside a character: keep the whole characters there were.
            let valid = err.utf8_error().valid_up_to();
            (
                "utf-8".to_string(),
                String::from_utf8_lossy(&err.into_bytes()[..valid]).into_owned(),
            )
        }
        Err(err) => ("base64".to_string(), STANDARD.encode(err.into_bytes())),
    };
    let modified_at = fs::metadata(&canonical)
        .ok()
        .and_then(|metadata| modified_at_ms(Some(&metadata)));
    Ok(LocalFile {
        path: path_text(&canonical),
        size,
        truncated,
        encoding,
        content,
        modified_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_denied_carries_path_guidance_and_no_elevation() {
        let err = credential_denied(Path::new("/home/me/.ssh/id_ed25519"));
        assert_eq!(err.code, "permission_denied");
        let detail = err.detail.expect("detail");
        assert_eq!(detail["path"], json!("/home/me/.ssh/id_ed25519"));
        assert_eq!(detail["guidance"], json!("protected_credential_path"));
        assert_eq!(detail["requiresElevation"], json!(false));
        assert_eq!(detail["osCode"], json!(null));
        assert!(
            err.message
                .contains("protected credential/sensitive location")
        );
    }

    #[test]
    fn os_permission_denial_maps_os_code_and_platform_guidance() {
        let raw = if cfg!(windows) { 5 } else { 13 };
        let io_err = std::io::Error::from_raw_os_error(raw);
        let err = local_fs_error("listed", Path::new("/srv/secret"), &io_err);
        assert_eq!(err.code, "permission_denied");
        let detail = err.detail.expect("detail");
        assert_eq!(detail["path"], json!("/srv/secret"));
        let expected_code = if cfg!(windows) {
            "ERROR_ACCESS_DENIED"
        } else {
            "EACCES"
        };
        assert_eq!(detail["osCode"], json!(expected_code));
        let expected_guidance = if cfg!(windows) {
            "windows_uac"
        } else if cfg!(target_os = "macos") {
            "macos_full_disk_access"
        } else {
            "linux_terminal"
        };
        assert_eq!(detail["guidance"], json!(expected_guidance));
        assert_eq!(detail["requiresElevation"], json!(cfg!(windows)));
    }
}
