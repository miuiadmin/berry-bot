//! H-08 local runner state: per-session persistence of the native agent
//! session id (for resume), cwd, agent spec, model config and tracked goal.
//!
//! Storage layout (all files `0600`, directories `0700`):
//!
//! ```text
//! <state_dir>/
//!   sessions/<sanitized-session-id>-<hash8>.json   # SessionState
//!   children/<pid>.json                            # spawned agent child pid (H-16)
//!   auth.json                                      # `berry-runner auth` credentials
//!   spool/events.jsonl                             # offline event spool (H-09)
//! ```
//!
//! Persistence is **opt-in**: the state store is only created when
//! `BERRY_RUNNER_STATE_DIR` (or `--state-dir`) is set, so default runner
//! behaviour and existing tests never touch the user's home directory. The
//! CLI `auth`/`doctor` commands fall back to the data root `~/.berry` for
//! their own files (`BERRY_RUNTIME_STATE_DIR=$HOME/.berry`). The legacy
//! `~/.berry-runner` directory is still accepted when it is the only one that
//! exists so existing installations keep their auth and session state.
//!
//! Writes are atomic (`tmp` + `rename`) and tolerant of corruption: a file
//! that cannot be parsed is logged and ignored (removed by `cleanup`), and a
//! missing native session id simply starts a fresh agent session.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Explicit state directory override.
pub const STATE_DIR_ENV: &str = "BERRY_RUNNER_STATE_DIR";
/// Session state expiry (ms, default 30 days). `0` disables expiry cleanup.
pub const STATE_TTL_ENV: &str = "BERRY_RUNNER_STATE_TTL_MS";
pub const DEFAULT_STATE_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// Directory name under `$HOME` used by `auth`/`doctor` when no state dir is
/// configured.
pub const DEFAULT_STATE_DIR_NAME: &str = ".berry";
/// Legacy default before the 2.2-W0-12 rename (`runner` -> runtime).
pub const LEGACY_STATE_DIR_NAME: &str = ".berry-runner";

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// `$HOME/.berry` (used by `auth` and `doctor` defaults). Falls back to the
/// legacy `$HOME/.berry-runner` when only that directory exists.
pub fn home_default_state_dir() -> Option<PathBuf> {
    home_default_state_dir_in(&process_env)
}

/// [`home_default_state_dir`] as `env` says.
fn home_default_state_dir_in(env: &dyn Fn(&str) -> Option<String>) -> Option<PathBuf> {
    let home = env("HOME")
        .map(|home| home.trim().to_string())
        .filter(|home| !home.is_empty())?;
    let home = PathBuf::from(home);
    let canonical = home.join(DEFAULT_STATE_DIR_NAME);
    if canonical.exists() {
        return Some(canonical);
    }
    let legacy = home.join(LEGACY_STATE_DIR_NAME);
    if legacy.exists() {
        return Some(legacy);
    }
    Some(canonical)
}

/// Resolve the state directory: explicit CLI value > `BERRY_RUNNER_STATE_DIR`
/// > `None` (persistence disabled).
pub fn resolve_state_dir(cli: Option<&Path>) -> Option<PathBuf> {
    resolve_state_dir_with(cli, &process_env)
}

/// [`resolve_state_dir`] with the environment handed in, so the resolution
/// is the same whatever process runs it.
pub fn resolve_state_dir_with(
    cli: Option<&Path>,
    env: &dyn Fn(&str) -> Option<String>,
) -> Option<PathBuf> {
    if let Some(dir) = cli
        && !dir.as_os_str().is_empty()
    {
        return Some(dir.to_path_buf());
    }
    env(STATE_DIR_ENV)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// Resolve the state directory, falling back to `$HOME/.berry` (for
/// `auth` / `doctor` which need a concrete location even when unset).
pub fn resolve_state_dir_or_default(cli: Option<&Path>) -> Option<PathBuf> {
    resolve_state_dir_or_default_with(cli, &process_env)
}

/// [`resolve_state_dir_or_default`] with the environment handed in.
pub fn resolve_state_dir_or_default_with(
    cli: Option<&Path>,
    env: &dyn Fn(&str) -> Option<String>,
) -> Option<PathBuf> {
    resolve_state_dir_with(cli, env).or_else(|| home_default_state_dir_in(env))
}

/// The process's environment, as the functions taking one are given it.
fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// Resolve the session state TTL in milliseconds (`0` = never expire).
pub fn resolve_state_ttl_ms(raw: Option<&str>) -> i64 {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(text) => match text.parse::<i64>() {
            Ok(v) if v >= 0 => v,
            _ => {
                tracing::warn!(
                    value = text,
                    "invalid BERRY_RUNNER_STATE_TTL_MS; using default"
                );
                DEFAULT_STATE_TTL_MS
            }
        },
        None => DEFAULT_STATE_TTL_MS,
    }
}

fn default_version() -> u32 {
    1
}

/// Persisted goal snapshot (subset of [`crate::commands::TrackedGoal`]).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedGoal {
    pub objective: String,
    #[serde(default)]
    pub token_budget: Option<i64>,
    /// `active` | `paused` | `complete` | `blocked` | ...
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub updated_at: Option<i64>,
}

/// One session's persisted runner state.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    #[serde(default = "default_version")]
    pub version: u32,
    pub session_id: String,
    /// Native agent session id used to resume (`--resume`, `thread/resume`,
    /// ACP `session/load`, Pi `--session`).
    #[serde(default)]
    pub native_session_id: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub interaction_mode: Option<String>,
    #[serde(default)]
    pub goal: Option<PersistedGoal>,
    /// Adapter-owned scratch carried across turns and runner restarts
    /// (Claude's cumulative-usage baseline, ...). Opaque to the runner.
    #[serde(default)]
    pub adapter_scratch: std::collections::BTreeMap<String, serde_json::Value>,
    /// Last `sourceSeq` emitted for this session (continues monotonically
    /// across runner restarts when state is enabled).
    #[serde(default)]
    pub last_source_seq: i64,
    /// Runner pid that last wrote this state.
    #[serde(default)]
    pub runner_pid: Option<u32>,
    #[serde(default)]
    pub updated_at: i64,
}

impl SessionState {
    pub fn new(session_id: impl Into<String>) -> Self {
        Self {
            version: 1,
            session_id: session_id.into(),
            native_session_id: None,
            agent: None,
            cwd: None,
            model: None,
            reasoning_effort: None,
            permission_mode: None,
            interaction_mode: None,
            goal: None,
            adapter_scratch: Default::default(),
            last_source_seq: 0,
            runner_pid: Some(std::process::id()),
            updated_at: now_ms(),
        }
    }
}

/// Summary of a startup cleanup pass.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct CleanupReport {
    pub expired_removed: usize,
    pub corrupt_removed: usize,
    pub tmp_removed: usize,
    pub kept: usize,
}

/// File-backed session state store rooted at `dir`.
pub struct StateStore {
    dir: PathBuf,
    ttl_ms: i64,
}

impl StateStore {
    pub fn open(dir: impl Into<PathBuf>) -> Self {
        Self {
            dir: dir.into(),
            ttl_ms: DEFAULT_STATE_TTL_MS,
        }
    }

    pub fn with_ttl_ms(mut self, ttl_ms: i64) -> Self {
        self.ttl_ms = ttl_ms;
        self
    }

    pub fn open_shared(dir: impl Into<PathBuf>, ttl_ms: i64) -> Arc<Self> {
        Arc::new(Self::open(dir).with_ttl_ms(ttl_ms))
    }

    pub fn root(&self) -> &Path {
        &self.dir
    }

    pub fn sessions_dir(&self) -> PathBuf {
        self.dir.join("sessions")
    }

    /// Deterministic, traversal-safe state file path for a session id.
    pub fn session_file(&self, session_id: &str) -> PathBuf {
        let mut safe: String = session_id
            .chars()
            .take(48)
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        if safe.is_empty() || safe == "." || safe == ".." {
            safe = "session".to_string();
        }
        let digest = Sha256::digest(session_id.as_bytes());
        let hash = hex::encode(&digest[..4]);
        self.sessions_dir().join(format!("{safe}-{hash}.json"))
    }

    /// Load a session's state. Missing or corrupt files yield `None` (a warn is
    /// logged for corrupt files; they are removed by [`StateStore::cleanup`]).
    pub fn load(&self, session_id: &str) -> Option<SessionState> {
        let path = self.session_file(session_id);
        let raw = match std::fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return None,
            Err(err) => {
                tracing::warn!(path = %path.display(), error = %err, "failed to read runner session state");
                return None;
            }
        };
        match serde_json::from_str::<SessionState>(&raw) {
            Ok(state) if state.version == 1 && state.session_id == session_id => Some(state),
            Ok(_) => {
                tracing::warn!(path = %path.display(), "ignoring runner session state with mismatched id/version");
                None
            }
            Err(err) => {
                tracing::warn!(path = %path.display(), error = %err, "ignoring corrupt runner session state");
                None
            }
        }
    }

    /// Atomically persist a session state (`0600` file, `0700` dirs).
    pub fn save(&self, state: &SessionState) -> Result<(), String> {
        let mut to_write = state.clone();
        to_write.version = 1;
        to_write.updated_at = now_ms();
        to_write.runner_pid = Some(std::process::id());
        let path = self.session_file(&to_write.session_id);
        atomic_write_json(&path, &to_write)
    }

    /// Remove one session's state. Returns whether a file was deleted.
    pub fn delete(&self, session_id: &str) -> bool {
        let path = self.session_file(session_id);
        match std::fs::remove_file(&path) {
            Ok(()) => true,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
            Err(err) => {
                tracing::warn!(path = %path.display(), error = %err, "failed to remove runner session state");
                false
            }
        }
    }

    /// List all readable session states (corrupt files skipped).
    pub fn list(&self) -> Vec<SessionState> {
        let mut out = Vec::new();
        let dir = self.sessions_dir();
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return out;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Ok(raw) = std::fs::read_to_string(&path) else {
                continue;
            };
            if let Ok(state) = serde_json::from_str::<SessionState>(&raw)
                && state.version == 1
            {
                out.push(state);
            }
        }
        out.sort_by(|a, b| a.session_id.cmp(&b.session_id));
        out
    }

    /// Startup cleanup: remove corrupt state files, states older than the TTL
    /// (`ttl_ms != 0`) and leftover temp files under the state directory.
    pub fn cleanup(&self) -> CleanupReport {
        let mut report = CleanupReport::default();
        let now = now_ms();
        let sessions = self.sessions_dir();
        if let Ok(entries) = std::fs::read_dir(&sessions) {
            for entry in entries.flatten() {
                let path = entry.path();
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if name.contains(".tmp-") {
                    if stale_tmp(&path) {
                        remove_file_counted(&path, &mut report.tmp_removed);
                    }
                    continue;
                }
                if path.extension().and_then(|e| e.to_str()) != Some("json") {
                    continue;
                }
                let Ok(raw) = std::fs::read_to_string(&path) else {
                    remove_file_counted(&path, &mut report.corrupt_removed);
                    continue;
                };
                match serde_json::from_str::<SessionState>(&raw) {
                    Ok(state)
                        if state.version == 1 && session_file_matches(&path, &state.session_id) =>
                    {
                        if self.ttl_ms > 0 && now.saturating_sub(state.updated_at) > self.ttl_ms {
                            remove_file_counted(&path, &mut report.expired_removed);
                        } else {
                            report.kept += 1;
                        }
                    }
                    _ => remove_file_counted(&path, &mut report.corrupt_removed),
                }
            }
        }
        // Temp files directly in the state root (atomic writes of auth etc.).
        if let Ok(entries) = std::fs::read_dir(&self.dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let name = entry.file_name();
                if name.to_string_lossy().contains(".tmp-") && stale_tmp(&path) {
                    remove_file_counted(&path, &mut report.tmp_removed);
                }
            }
        }
        report
    }
}

/// Check a state file's name belongs to `session_id` (sanitized prefix +
/// sha256 hash suffix written by [`StateStore::session_file`]).
fn session_file_matches(path: &Path, session_id: &str) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let Some(stem) = name.strip_suffix(".json") else {
        return false;
    };
    let digest = Sha256::digest(session_id.as_bytes());
    let hash = hex::encode(&digest[..4]);
    stem.ends_with(&format!("-{hash}"))
}

fn remove_file_counted(path: &Path, counter: &mut usize) {
    if std::fs::remove_file(path).is_ok() {
        *counter += 1;
    }
}

fn stale_tmp(path: &Path) -> bool {
    // Temp files are only removed once they are clearly abandoned (age > 1h).
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|mtime| mtime.elapsed().ok())
        .map(|age| age.as_secs() > 3600)
        .unwrap_or(false)
}

/// Atomically write a JSON value with mode `0600` (`tmp` + `rename`).
pub fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("path has no parent: {}", path.display()))?;
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("create state dir {}: {e}", parent.display()))?;
    restrict_dir(parent);
    let text = serde_json::to_string_pretty(value).map_err(|e| format!("serialize state: {e}"))?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(
        ".{}.tmp-{}-{nanos}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("state"),
        std::process::id()
    ));
    write_file_private(&tmp, text.as_bytes())?;
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("rename {}: {err}", path.display()));
    }
    Ok(())
}

/// Write bytes to `path` with mode `0600` (creating parents `0700`).
pub fn write_file_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("create dir {}: {e}", parent.display()))?;
        restrict_dir(parent);
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|e| format!("open {}: {e}", path.display()))?;
    file.write_all(bytes)
        .map_err(|e| format!("write {}: {e}", path.display()))?;
    file.flush()
        .map_err(|e| format!("flush {}: {e}", path.display()))?;
    // A/B handoff fence: the session state and `slot-state.json` written
    // before `turn.ended` must be on stable storage before the next
    // generation may resume the session.
    let _ = file.sync_all();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

#[cfg(unix)]
fn restrict_dir(dir: &Path) {
    // Best-effort: do not chmod pre-existing shared dirs like /tmp.
    if let Some(name) = dir.file_name().and_then(|n| n.to_str())
        && !name.starts_with("berry-")
    {
        return;
    }
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
fn restrict_dir(_dir: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_DIR: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "berry-runner-state-{tag}-{}-{nanos:x}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn session_state_roundtrip_and_permissions() {
        let dir = temp_dir("roundtrip");
        let store = StateStore::open(&dir);
        let state = SessionState {
            native_session_id: Some("native-abc".into()),
            agent: Some("claude".into()),
            cwd: Some("/tmp/work".into()),
            model: Some("glm-5.4".into()),
            reasoning_effort: Some("high".into()),
            permission_mode: Some("default".into()),
            interaction_mode: Some("plan".into()),
            goal: Some(PersistedGoal {
                objective: "ship".into(),
                token_budget: Some(100),
                status: Some("active".into()),
                updated_at: Some(42),
            }),
            last_source_seq: 17,
            ..SessionState::new("sess/one with spaces")
        };
        store.save(&state).expect("save");
        let loaded = store.load("sess/one with spaces").expect("load");
        assert_eq!(loaded.session_id, "sess/one with spaces");
        assert_eq!(loaded.native_session_id.as_deref(), Some("native-abc"));
        assert_eq!(loaded.model.as_deref(), Some("glm-5.4"));
        assert_eq!(loaded.reasoning_effort.as_deref(), Some("high"));
        assert_eq!(loaded.last_source_seq, 17);
        assert_eq!(loaded.goal.as_ref().unwrap().objective, "ship");
        assert_eq!(loaded.version, 1);
        assert_eq!(loaded.runner_pid, Some(std::process::id()));
        let path = store.session_file("sess/one with spaces");
        assert!(path.starts_with(dir.join("sessions")));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "state file must be 0600");
        }
        // No leftover temp files after an atomic save.
        let leftovers: Vec<_> = std::fs::read_dir(dir.join("sessions"))
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty());
        assert!(store.delete("sess/one with spaces"));
        assert!(store.load("sess/one with spaces").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_and_mismatched_state_is_ignored_then_cleaned() {
        let dir = temp_dir("corrupt");
        let store = StateStore::open(&dir);
        store.save(&SessionState::new("good")).unwrap();
        let bad = store.session_file("bad");
        std::fs::create_dir_all(bad.parent().unwrap()).unwrap();
        std::fs::write(&bad, "{not json").unwrap();
        let mismatched = store.session_file("other");
        std::fs::write(
            &mismatched,
            serde_json::to_string(&SessionState::new("different")).unwrap(),
        )
        .unwrap();
        assert!(store.load("bad").is_none());
        assert!(store.load("other").is_none());
        let report = store.cleanup();
        assert_eq!(report.corrupt_removed, 2, "{report:?}");
        assert_eq!(report.kept, 1, "{report:?}");
        assert!(store.load("good").is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_removes_expired_sessions_but_keeps_fresh() {
        let dir = temp_dir("expiry");
        let store = StateStore::open(&dir).with_ttl_ms(1_000);
        let mut old = SessionState::new("old");
        old.updated_at = now_ms() - 10_000;
        let old_path = store.session_file("old");
        std::fs::create_dir_all(old_path.parent().unwrap()).unwrap();
        std::fs::write(&old_path, serde_json::to_string(&old).unwrap()).unwrap();
        store.save(&SessionState::new("fresh")).unwrap();
        let report = store.cleanup();
        assert_eq!(report.expired_removed, 1, "{report:?}");
        assert_eq!(report.kept, 1, "{report:?}");
        assert!(store.load("old").is_none());
        assert!(store.load("fresh").is_some());
        // ttl 0 disables expiry.
        let store_no_expiry = StateStore::open(&dir).with_ttl_ms(0);
        assert_eq!(store_no_expiry.cleanup().expired_removed, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_returns_readable_states_sorted() {
        let dir = temp_dir("list");
        let store = StateStore::open(&dir);
        store.save(&SessionState::new("b")).unwrap();
        store.save(&SessionState::new("a")).unwrap();
        let listed = store.list();
        let ids: Vec<&str> = listed.iter().map(|s| s.session_id.as_str()).collect();
        assert_eq!(ids, vec!["a", "b"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_file_names_are_traversal_safe() {
        let store = StateStore::open("/tmp/berry-runner-irrelevant");
        let path = store.session_file("../../etc/passwd");
        let name = path.file_name().unwrap().to_string_lossy().to_string();
        assert!(!name.contains('/'), "{name}");
        assert!(!name.contains('\\'), "{name}");
        assert!(name.ends_with(".json"));
        assert_eq!(path.parent().unwrap(), store.sessions_dir());
    }
}
