//! Small shared helpers: mutex poison recovery, cwd policy for client-supplied
//! working directories, and bounded outbound queue sizing.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

/// Lock `mutex`, recovering the guard if a previous holder panicked (the
/// mutex is poisoned). Production code must not cascade a single panic into
/// the whole runner via `.lock().unwrap()`.
pub fn lock_or_recover<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Env override for the terminal shell program (server-side only; the
/// client-supplied `terminal.open.shell` is always ignored).
pub const TERMINAL_SHELL_ENV: &str = "BERRY_RUNNER_TERMINAL_SHELL";
/// Colon-separated list of allowed root directories for terminal cwd and
/// prompt cwd. Unset/blank = no root restriction.
pub const ALLOWED_ROOTS_ENV: &str = "BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS";
/// Optional bounded outbound queue capacity (frames) for the hub WebSocket.
pub const OUTBOUND_QUEUE_ENV: &str = "BERRY_RUNNER_OUTBOUND_QUEUE";
/// Default outbound queue capacity when [`OUTBOUND_QUEUE_ENV`] is unset.
pub const DEFAULT_OUTBOUND_QUEUE_CAPACITY: usize = 1024;

/// Resolve the bounded outbound queue capacity. Invalid/zero values fall back
/// to [`DEFAULT_OUTBOUND_QUEUE_CAPACITY`].
pub fn resolve_outbound_queue_capacity(raw: Option<&str>) -> usize {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| s.parse::<usize>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(DEFAULT_OUTBOUND_QUEUE_CAPACITY)
}

/// Parse `BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS`-style input.
///
/// - `None` or blank string => `None` (no restriction configured).
/// - Otherwise `Some(roots)` where each root is canonicalized and must be an
///   existing directory (invalid roots are logged and skipped). If every
///   configured root is invalid this returns `Some(vec![])`, which denies
///   every cwd (fail-closed).
pub fn parse_allowed_roots(raw: Option<&str>) -> Option<Vec<PathBuf>> {
    let raw = raw?.trim();
    if raw.is_empty() {
        return None;
    }
    let mut roots = Vec::new();
    for part in raw.split(':') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let path = PathBuf::from(part);
        match std::fs::canonicalize(&path) {
            Ok(canonical) if canonical.is_dir() => roots.push(canonical),
            Ok(canonical) => {
                tracing::warn!(root = %canonical.display(), "allowed root is not a directory; ignoring");
            }
            Err(err) => {
                tracing::warn!(root = %path.display(), error = %err, "allowed root is not accessible; ignoring");
            }
        }
    }
    Some(roots)
}

/// Policy for client-controlled working directories.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CwdPolicy {
    /// `None` = no root restriction configured; `Some(roots)` = the
    /// canonicalized cwd must be inside one of the canonical roots.
    pub allowed_roots: Option<Vec<PathBuf>>,
}

impl CwdPolicy {
    pub fn from_env() -> Self {
        let raw = std::env::var(ALLOWED_ROOTS_ENV).ok();
        Self {
            allowed_roots: parse_allowed_roots(raw.as_deref()),
        }
    }

    /// Validate a working directory that is about to be used for a spawned
    /// process (terminal shell or agent turn).
    ///
    /// - With `require_existing` the path must canonicalize to an existing
    ///   directory even when no allowed roots are configured (terminal cwd).
    /// - When `allowed_roots` is `Some`, the canonicalized path must live
    ///   under one of the canonical roots; `Some(vec![])` denies everything.
    ///   On success the canonicalized path is returned so callers spawn in the
    ///   resolved directory rather than the raw client string.
    /// - With no allowed roots and `require_existing == false` the path is
    ///   returned unchanged (default behaviour for prompt cwd).
    pub fn check(&self, cwd: &Path, require_existing: bool) -> Result<PathBuf, String> {
        let enforce_roots = self.allowed_roots.is_some();
        if !enforce_roots && !require_existing {
            return Ok(cwd.to_path_buf());
        }
        let canonical = match std::fs::canonicalize(cwd) {
            Ok(path) => path,
            Err(err) => {
                return Err(format!(
                    "cwd not allowed: `{}` is not an accessible directory ({err})",
                    cwd.display()
                ));
            }
        };
        if !canonical.is_dir() {
            return Err(format!(
                "cwd not allowed: `{}` is not a directory",
                cwd.display()
            ));
        }
        if let Some(roots) = &self.allowed_roots {
            let allowed = roots.iter().any(|root| canonical.starts_with(root));
            if !allowed {
                return Err(format!("cwd not allowed: `{}`", cwd.display()));
            }
        }
        Ok(canonical)
    }
}

/// Compute a lightweight `(mtime_ms, size)` fingerprint for a resolved binary
/// path (following symlinks) plus `~/.dsh/plugins` mtime when present (`RC-P10`).
pub(crate) fn disk_binary_fingerprint(bin: &str) -> String {
    let resolved = resolve_on_path(bin).unwrap_or_else(|| std::path::PathBuf::from(bin));
    let canonical = std::fs::canonicalize(&resolved).unwrap_or(resolved);
    let bin_part = path_mtime_size(&canonical);
    let plugins_part = std::env::var_os("HOME")
        .map(|h| std::path::PathBuf::from(h).join(".dsh").join("plugins"))
        .filter(|p| p.exists())
        .map(|p| path_mtime_size(&p))
        .unwrap_or_default();
    format!("{bin_part};{plugins_part}")
}

fn resolve_on_path(bin: &str) -> Option<std::path::PathBuf> {
    let p = std::path::Path::new(bin);
    if p.components().count() > 1 {
        return p.exists().then(|| p.to_path_buf());
    }
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(bin);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn path_mtime_size(path: &std::path::Path) -> String {
    let Ok(meta) = std::fs::metadata(path) else {
        return String::new();
    };
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{}:{}", mtime, meta.len())
}

/// A fresh UUID-shaped id (v4 text form) for protocol frames that carry one:
/// the Claude CLI dedupes a re-sent stdin user message by its `uuid` and
/// silently drops a resumed prompt that repeats an id it saw before
/// (2026-12-29: the constant `berry-user-1` made every `--resume` turn a
/// no-op with only a `command_lifecycle` answer).
pub fn fresh_uuid() -> String {
    use sha2::{Digest, Sha256};
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    let count = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let digest = Sha256::digest(format!("{nanos}-{}-{count}", std::process::id()).as_bytes());
    let hex = hex::encode(digest);
    format!(
        "{}-{}-4{}-8{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[13..16],
        &hex[17..20],
        &hex[20..32]
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    static NEXT_DIR: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "berry-runner-util-{tag}-{}-{nanos:x}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn lock_or_recover_recovers_after_poison() {
        let mutex = Mutex::new(7u32);
        let poisoned = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = mutex.lock().unwrap();
            panic!("poison the mutex");
        }));
        assert!(poisoned.is_err());
        assert!(mutex.is_poisoned());
        assert_eq!(*lock_or_recover(&mutex), 7);
    }

    #[test]
    fn outbound_queue_capacity_parsing() {
        assert_eq!(resolve_outbound_queue_capacity(None), 1024);
        assert_eq!(resolve_outbound_queue_capacity(Some("")), 1024);
        assert_eq!(resolve_outbound_queue_capacity(Some("  ")), 1024);
        assert_eq!(resolve_outbound_queue_capacity(Some("0")), 1024);
        assert_eq!(resolve_outbound_queue_capacity(Some("-5")), 1024);
        assert_eq!(resolve_outbound_queue_capacity(Some("nope")), 1024);
        assert_eq!(resolve_outbound_queue_capacity(Some("256")), 256);
        assert_eq!(resolve_outbound_queue_capacity(Some(" 64 ")), 64);
    }

    #[test]
    fn parse_allowed_roots_handles_unset_blank_and_colons() {
        assert_eq!(parse_allowed_roots(None), None);
        assert_eq!(parse_allowed_roots(Some("   ")), None);
        // Configured with only separators: fail-closed (empty root list).
        assert_eq!(parse_allowed_roots(Some("::")), Some(Vec::new()));

        let root = temp_dir("roots");
        let root2 = temp_dir("roots2");
        let raw = format!(" {} : :{} ", root.display(), root2.display());
        let parsed = parse_allowed_roots(Some(&raw)).expect("roots parsed");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0], std::fs::canonicalize(&root).unwrap());
        assert_eq!(parsed[1], std::fs::canonicalize(&root2).unwrap());
        assert!(parsed[0].is_dir());
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&root2);
    }

    #[test]
    fn parse_allowed_roots_fails_closed_when_no_root_is_valid() {
        let missing = temp_dir("missing");
        let _ = std::fs::remove_dir_all(&missing);
        let parsed = parse_allowed_roots(Some(&missing.display().to_string())).expect("configured");
        assert!(parsed.is_empty(), "configured but invalid => deny all");
    }

    #[test]
    fn cwd_policy_checks_roots_and_existence() {
        let root = temp_dir("cwd-root");
        let sub = root.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        let evil = temp_dir("cwd-root-evil");
        let missing = root.join("does-not-exist");

        let unrestricted = CwdPolicy {
            allowed_roots: None,
        };
        // Prompt cwd (require_existing=false) is unchanged when unrestricted.
        assert_eq!(
            unrestricted.check(&missing, false).unwrap(),
            missing.clone()
        );
        // Terminal cwd (require_existing=true) is canonicalized & must exist.
        assert_eq!(
            unrestricted.check(&sub, true).unwrap(),
            std::fs::canonicalize(&sub).unwrap()
        );
        assert!(unrestricted.check(&missing, true).is_err());

        let policy = CwdPolicy {
            allowed_roots: Some(vec![std::fs::canonicalize(&root).unwrap()]),
        };
        assert_eq!(
            policy.check(&sub, false).unwrap(),
            std::fs::canonicalize(&sub).unwrap()
        );
        // Sibling directory sharing a string prefix must not pass.
        let err = policy.check(&evil, false).unwrap_err();
        assert!(err.contains("cwd not allowed"), "{err}");
        let err = policy.check(&missing, false).unwrap_err();
        assert!(err.contains("cwd not allowed"), "{err}");
        // Escaping via `..` is resolved by canonicalize and rejected.
        let escape = sub.join("..").join("..");
        let err = policy.check(&escape, false).unwrap_err();
        assert!(err.contains("cwd not allowed"), "{err}");

        // Fail-closed empty root list denies everything.
        let deny_all = CwdPolicy {
            allowed_roots: Some(Vec::new()),
        };
        assert!(deny_all.check(&sub, false).is_err());

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&evil);
    }

    #[tokio::test]
    async fn bounded_channel_blocking_send_applies_backpressure() {
        let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(1);
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        let handle = std::thread::spawn(move || {
            assert!(tx.blocking_send("first".to_string()).is_ok());
            assert!(tx.blocking_send("second".to_string()).is_ok());
            let _ = done_tx.send(());
        });
        // The second blocking_send must wait until the first frame is drained.
        std::thread::sleep(Duration::from_millis(50));
        assert!(
            done_rx.try_recv().is_err(),
            "second blocking_send must not complete while the bounded channel is full"
        );
        assert_eq!(rx.recv().await.as_deref(), Some("first"));
        done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("blocking_send unblocked after capacity freed");
        assert_eq!(rx.recv().await.as_deref(), Some("second"));
        handle.join().expect("writer thread finished");
    }
}
