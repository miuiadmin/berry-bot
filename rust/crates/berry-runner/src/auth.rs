//! H-18 local auth store (`berry-runner auth login|status|logout`).
//!
//! Persists the hub URL + runner bearer token in `<state_dir>/auth.json`
//! (`0600`) so `berry-runner run` can omit `--hub`/`--token`. The token is
//! never logged or printed by status/doctor output; the stored struct has a
//! redacting `Debug` implementation.

use std::fmt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::state::{atomic_write_json, now_ms};

pub const AUTH_FILE_NAME: &str = "auth.json";

/// Stored credentials (custom `Debug` redacts the token).
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredAuth {
    #[serde(default = "default_version")]
    pub version: u32,
    pub hub_url: String,
    pub token: String,
    #[serde(default)]
    pub saved_at: i64,
}

fn default_version() -> u32 {
    1
}

impl fmt::Debug for StoredAuth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StoredAuth")
            .field("version", &self.version)
            .field("hub_url", &self.hub_url)
            .field("token", &"<redacted>")
            .field("saved_at", &self.saved_at)
            .finish()
    }
}

pub fn auth_file(state_dir: &Path) -> PathBuf {
    state_dir.join(AUTH_FILE_NAME)
}

/// Load stored auth; missing or corrupt files yield `None` (corrupt logged).
pub fn load_auth(state_dir: &Path) -> Option<StoredAuth> {
    let path = auth_file(state_dir);
    let raw = std::fs::read_to_string(&path).ok()?;
    match serde_json::from_str::<StoredAuth>(&raw) {
        Ok(auth) if auth.version == 1 && !auth.token.trim().is_empty() => Some(auth),
        Ok(_) => {
            tracing::warn!(path = %path.display(), "ignoring incomplete or unsupported auth file");
            None
        }
        Err(err) => {
            tracing::warn!(path = %path.display(), error = %err, "ignoring corrupt auth file");
            None
        }
    }
}

/// Atomically store the hub URL + token (`0600`).
pub fn save_auth(state_dir: &Path, hub_url: &str, token: &str) -> Result<StoredAuth, String> {
    let hub_url = hub_url.trim();
    let token = token.trim();
    if hub_url.is_empty() {
        return Err("hub URL must not be empty".into());
    }
    if token.is_empty() {
        return Err("token must not be empty".into());
    }
    let stored = StoredAuth {
        version: 1,
        hub_url: hub_url.to_string(),
        token: token.to_string(),
        saved_at: now_ms(),
    };
    atomic_write_json(&auth_file(state_dir), &stored)?;
    Ok(stored)
}

/// Remove stored credentials. Returns whether a file existed.
pub fn clear_auth(state_dir: &Path) -> bool {
    match std::fs::remove_file(auth_file(state_dir)) {
        Ok(()) => true,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(err) => {
            tracing::warn!(error = %err, "failed to remove auth file");
            false
        }
    }
}

/// Public-safe auth status (never includes the token value).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatus {
    pub state_dir: String,
    pub auth_file: String,
    pub file_exists: bool,
    pub hub_url: Option<String>,
    pub has_token: bool,
    #[serde(default)]
    pub saved_at: Option<i64>,
    /// `auth_file` | `environment` | `none` (env presence is evaluated by the
    /// caller; `load_auth_status` only reports the file).
    pub source: String,
}

/// Inspect stored auth without exposing the token.
pub fn auth_status(state_dir: &Path) -> AuthStatus {
    let file = auth_file(state_dir);
    match load_auth(state_dir) {
        Some(auth) => AuthStatus {
            state_dir: state_dir.display().to_string(),
            auth_file: file.display().to_string(),
            file_exists: true,
            hub_url: Some(auth.hub_url),
            has_token: true,
            saved_at: Some(auth.saved_at),
            source: "auth_file".to_string(),
        },
        None => AuthStatus {
            state_dir: state_dir.display().to_string(),
            auth_file: file.display().to_string(),
            file_exists: file.exists(),
            hub_url: None,
            has_token: false,
            saved_at: None,
            source: "none".to_string(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT_DIR: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "berry-runner-auth-{tag}-{}-{nanos:x}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn auth_save_load_clear_roundtrip_and_mode() {
        let dir = temp_dir("roundtrip");
        assert!(load_auth(&dir).is_none());
        let stored =
            save_auth(&dir, "wss://hub.example/ws/v1/runner", "secret-token").expect("save");
        assert_eq!(stored.hub_url, "wss://hub.example/ws/v1/runner");
        let loaded = load_auth(&dir).expect("load");
        assert_eq!(loaded.token, "secret-token");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = auth_file(&dir);
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "auth file must be 0600");
        }
        assert!(clear_auth(&dir));
        assert!(!clear_auth(&dir));
        assert!(load_auth(&dir).is_none());
        // Empty inputs are rejected.
        assert!(save_auth(&dir, "", "token").is_err());
        assert!(save_auth(&dir, "wss://hub", "  ").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn auth_status_and_debug_never_expose_token() {
        let dir = temp_dir("redact");
        save_auth(&dir, "wss://hub.example/ws/v1/runner", "super-secret-value").unwrap();
        let status = auth_status(&dir);
        assert!(status.has_token);
        assert_eq!(status.source, "auth_file");
        let status_json = serde_json::to_string(&status).unwrap();
        assert!(!status_json.contains("super-secret-value"), "{status_json}");
        let debug = format!("{:?}", load_auth(&dir).unwrap());
        assert!(!debug.contains("super-secret-value"), "{debug}");
        assert!(debug.contains("<redacted>"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_auth_file_is_ignored() {
        let dir = temp_dir("corrupt");
        std::fs::write(auth_file(&dir), "{bad json").unwrap();
        assert!(load_auth(&dir).is_none());
        let status = auth_status(&dir);
        assert!(!status.has_token);
        assert!(status.file_exists);
        assert_eq!(status.source, "none");
        // Empty token in file is treated as absent.
        std::fs::write(
            auth_file(&dir),
            r#"{"version":1,"hubUrl":"wss://h","token":"  "}"#,
        )
        .unwrap();
        assert!(load_auth(&dir).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
