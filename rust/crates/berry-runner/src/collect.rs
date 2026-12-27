//! Reading this machine's agent setups and keys for the hub (`hub.collect`,
//! E-07). The answer goes one way only — up to the hub, which seals the keys
//! and keeps them; nothing here ever receives a key. What is read:
//!
//! * Claude Code: the `env` block of its settings (`$CLAUDE_CONFIG_DIR/
//!   settings.json`, else `~/.claude/settings.json`) — the gateway's
//!   address, the key, and the model seats; the process environment stands
//!   in for what the file does not say.
//! * dsh: the values of the environment variables the hub names (the key
//!   variables of the machine's own routes), from the process environment
//!   and from `~/.dsh/.credentials.yaml`'s `refs` — that file only when it
//!   is the owner's alone (mode 0600), as dsh itself insists.

use std::collections::BTreeMap;
use std::path::PathBuf;

use berry_protocol::{
    CLAUDE_LAUNCH_ENV_KEYS, CollectModelSetupRequest, CollectModelSetupResponse,
    CollectedClaudeSetup,
};

/// The three keys of a Claude Code `env` block that are not model seats.
const CLAUDE_AUTH_URL_KEYS: &[&str] = &[
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
];

fn non_blank(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.trim().is_empty())
}

/// Answer a `hub.collect` request from this machine.
pub fn collect(request: &CollectModelSetupRequest) -> CollectModelSetupResponse {
    let mut response = CollectModelSetupResponse::default();
    if request.claude {
        response.claude = Some(collect_claude(
            &claude_settings_env(),
            |name| std::env::var(name).ok(),
            claude_config_dir().as_deref(),
        ));
    }
    let refs = dsh_credentials_path()
        .as_deref()
        .and_then(dsh_credential_refs);
    for name in &request.key_env_names {
        let from_file = refs.as_ref().and_then(|refs| refs.get(name).cloned());
        if let Some(value) = non_blank(std::env::var(name).ok()).or(from_file) {
            response.key_refs.insert(name.clone(), value);
        }
    }
    response
}

/// Claude Code's setup as this machine has it.
pub fn collect_claude(
    settings: &BTreeMap<String, String>,
    process_env: impl Fn(&str) -> Option<String>,
    config_dir: Option<&std::path::Path>,
) -> CollectedClaudeSetup {
    let setting = |name: &str| non_blank(settings.get(name).cloned());
    let base_url =
        setting("ANTHROPIC_BASE_URL").or_else(|| non_blank(process_env("ANTHROPIC_BASE_URL")));
    let key = |name: &str| setting(name).or_else(|| non_blank(process_env(name)));
    let (auth_env_name, key) = match (
        key("ANTHROPIC_AUTH_TOKEN").filter(|value| value.chars().count() <= 4096),
        key("ANTHROPIC_API_KEY").filter(|value| value.chars().count() <= 4096),
    ) {
        (Some(token), _) => (Some("ANTHROPIC_AUTH_TOKEN".to_string()), Some(token)),
        (None, Some(api_key)) => (Some("ANTHROPIC_API_KEY".to_string()), Some(api_key)),
        (None, None) => (None, None),
    };
    let seats: BTreeMap<String, String> = CLAUDE_LAUNCH_ENV_KEYS
        .iter()
        .filter(|key| !CLAUDE_AUTH_URL_KEYS.contains(key))
        .filter_map(|key| {
            setting(key)
                .or_else(|| non_blank(process_env(key)))
                .map(|value| ((*key).to_string(), value))
        })
        .collect();
    // A login or a helper of Claude Code's own: nothing the catalog can hand out.
    let config_dir = config_dir
        .map(std::path::Path::to_path_buf)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".claude")));
    let legacy = settings.contains_key("apiKeyHelper")
        || settings.contains_key("CLAUDE_CODE_OAUTH_TOKEN")
        || config_dir.is_some_and(|dir| dir.join(".credentials.json").exists());
    let status = match (&base_url, &key) {
        (Some(_), Some(_)) => "managed",
        _ if legacy || base_url.is_some() => "legacy",
        _ => "unconfigured",
    };
    let note = match status {
        "legacy" => Some("Claude Code on this machine is signed in on its own, or its gateway's key was not readable".to_string()),
        "unconfigured" => Some("Claude Code on this machine names no gateway".to_string()),
        _ => None,
    };
    CollectedClaudeSetup {
        status: status.to_string(),
        base_url: base_url.filter(|url| url.chars().count() <= 2048),
        auth_env_name,
        key,
        seats,
        note,
    }
}

/// `$CLAUDE_CONFIG_DIR`, else `~/.claude` (when the home is known).
pub fn claude_config_dir() -> Option<PathBuf> {
    std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".claude")))
}

/// The `env` block of Claude Code's settings on this machine (string values
/// only); empty when there is none or it cannot be read.
pub fn claude_settings_env() -> BTreeMap<String, String> {
    claude_config_dir()
        .map(|dir| read_claude_settings(&dir.join("settings.json")))
        .unwrap_or_default()
}

/// [`claude_settings_env`] over a given file.
pub fn read_claude_settings(path: &std::path::Path) -> BTreeMap<String, String> {
    let Ok(text) = std::fs::read_to_string(path) else {
        return BTreeMap::new();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
        return BTreeMap::new();
    };
    value
        .get("env")
        .and_then(serde_json::Value::as_object)
        .map(|env| {
            env.iter()
                .filter_map(|(key, value)| {
                    value.as_str().map(|value| (key.clone(), value.to_string()))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `$DSH_HOME/.credentials.yaml`, else `~/.dsh/.credentials.yaml`.
pub fn dsh_credentials_path() -> Option<PathBuf> {
    dsh_credentials_path_in(std::env::var_os("DSH_HOME"), std::env::var_os("HOME"))
}

/// [`dsh_credentials_path`] over given variables: dsh's own home when it
/// names one, else `.dsh` under the user's.
fn dsh_credentials_path_in(
    dsh_home: Option<std::ffi::OsString>,
    home: Option<std::ffi::OsString>,
) -> Option<PathBuf> {
    let dir = dsh_home
        .filter(|value| !value.to_string_lossy().trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| home.map(|home| PathBuf::from(home).join(".dsh")))?;
    Some(dir.join(".credentials.yaml"))
}

/// The `refs` of dsh's credentials file: environment variable name → value.
/// `None` when there is no file, or it is readable by others (dsh refuses
/// one that is not the owner's alone; so does this).
pub fn dsh_credential_refs(path: &std::path::Path) -> Option<BTreeMap<String, String>> {
    use std::os::unix::fs::PermissionsExt;
    let metadata = std::fs::metadata(path).ok()?;
    if metadata.permissions().mode() & 0o077 != 0 {
        return None;
    }
    let text = std::fs::read_to_string(path).ok()?;
    Some(parse_credential_refs(&text))
}

/// The `refs:` block of a credentials file: a two-space indented `NAME:
/// value` list under it. Values may be quoted.
pub fn parse_credential_refs(text: &str) -> BTreeMap<String, String> {
    let mut refs = BTreeMap::new();
    let mut in_refs = false;
    for line in text.lines() {
        let trimmed = line.trim_end();
        if trimmed.trim_start().starts_with('#') || trimmed.trim().is_empty() {
            continue;
        }
        let indented = trimmed.starts_with([' ', '\t']);
        if !indented {
            in_refs = trimmed.trim_end_matches(':') == "refs";
            continue;
        }
        if !in_refs {
            continue;
        }
        let Some((name, value)) = trimmed.trim().split_once(':') else {
            continue;
        };
        let name = unquote(name.trim());
        if name.is_empty() {
            continue;
        }
        let value = unquote(value.trim());
        if value.is_empty() {
            continue;
        }
        refs.insert(name.to_string(), value.to_string());
    }
    refs
}

/// A credentials value as dsh writes it, with its quotes off.
fn unquote(word: &str) -> &str {
    word.strip_prefix('"')
        .and_then(|word| word.strip_suffix('"'))
        .or_else(|| {
            word.strip_prefix('\'')
                .and_then(|word| word.strip_suffix('\''))
        })
        .unwrap_or(word)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap as Map;
    use std::path::Path;

    #[test]
    fn claude_setup_is_read_from_the_settings_file_then_the_process() {
        let settings = Map::from([
            (
                "ANTHROPIC_BASE_URL".to_string(),
                "https://gw.example.com".to_string(),
            ),
            ("ANTHROPIC_AUTH_TOKEN".to_string(), "file-key".to_string()),
            (
                "ANTHROPIC_DEFAULT_SONNET_MODEL".to_string(),
                "glm-5.4[1m]".to_string(),
            ),
            ("SOMETHING_ELSE".to_string(), "not a seat".to_string()),
        ]);
        let setup = collect_claude(&settings, |_| None, Some(Path::new("/nowhere")));
        assert_eq!(setup.status, "managed");
        assert_eq!(setup.base_url.as_deref(), Some("https://gw.example.com"));
        assert_eq!(setup.auth_env_name.as_deref(), Some("ANTHROPIC_AUTH_TOKEN"));
        assert_eq!(setup.key.as_deref(), Some("file-key"));
        assert_eq!(
            setup.seats,
            Map::from([(
                "ANTHROPIC_DEFAULT_SONNET_MODEL".to_string(),
                "glm-5.4[1m]".to_string()
            )])
        );

        let setup = collect_claude(
            &Map::new(),
            |name| (name == "ANTHROPIC_API_KEY").then(|| "proc-key".to_string()),
            Some(Path::new("/nowhere")),
        );
        assert_eq!(setup.status, "unconfigured", "a key without a gateway");
        assert_eq!(setup.key.as_deref(), Some("proc-key"));

        let settings = Map::from([("apiKeyHelper".to_string(), "/helper".to_string())]);
        assert_eq!(
            collect_claude(&settings, |_| None, Some(Path::new("/nowhere"))).status,
            "legacy"
        );
    }

    #[test]
    fn dsh_credentials_are_read_only_as_the_owners_refs() {
        let text = "# a comment\nrefs:\n  CC_SWITCH_DSH_SUPER: sk-super\n  \"QUOTED_NAME\": 'quoted value'\n  EMPTY:\nother:\n  NAME: not-a-ref\n";
        let refs = parse_credential_refs(text);
        assert_eq!(
            refs.get("CC_SWITCH_DSH_SUPER").map(String::as_str),
            Some("sk-super")
        );
        assert_eq!(
            refs.get("QUOTED_NAME").map(String::as_str),
            Some("quoted value")
        );
        assert!(!refs.contains_key("EMPTY"));
        assert!(!refs.contains_key("NAME"), "only under refs");
    }

    #[test]
    fn dshs_credentials_are_sought_under_its_home_or_the_users() {
        use std::ffi::OsString;
        // `.dsh` is a directory under the home, not a suffix of its name
        // (2026-12-27: the path came out as `/Users/x.dsh/…` and no key of
        // dsh's was ever read).
        assert_eq!(
            dsh_credentials_path_in(None, Some(OsString::from("/Users/x"))),
            Some(Path::new("/Users/x/.dsh/.credentials.yaml").to_path_buf())
        );
        assert_eq!(
            dsh_credentials_path_in(
                Some(OsString::from("/opt/dsh")),
                Some(OsString::from("/Users/x"))
            ),
            Some(Path::new("/opt/dsh/.credentials.yaml").to_path_buf()),
            "dsh's own home wins"
        );
        assert_eq!(
            dsh_credentials_path_in(Some(OsString::from("  ")), Some(OsString::from("/Users/x"))),
            Some(Path::new("/Users/x/.dsh/.credentials.yaml").to_path_buf()),
            "blank is not set"
        );
        assert_eq!(dsh_credentials_path_in(None, None), None);
    }

    #[test]
    fn a_credentials_file_others_can_read_is_left_alone() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("berry-collect-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("credentials.yaml");
        std::fs::write(&path, "refs:\n  A: b\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(dsh_credential_refs(&path).is_none(), "readable by others");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            dsh_credential_refs(&path)
                .unwrap()
                .get("A")
                .map(String::as_str),
            Some("b")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_collect_answer_hands_up_the_named_keys() {
        let request = CollectModelSetupRequest {
            claude: false,
            key_env_names: vec!["PATH_LIKE_UNKNOWN_KEY".into()],
        };
        let answer = collect(&request);
        assert!(answer.claude.is_none());
        assert!(answer.key_refs.is_empty());
    }
}
