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
    CollectedClaudeSetup, CollectedGateway,
};

mod acp_json;
mod dsh;
mod opencode;
mod pi;
pub use acp_json::*;
pub use dsh::*;
pub use opencode::*;
pub use pi::*;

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
        let config_dir = claude_config_dir();
        let settings_doc = config_dir
            .as_deref()
            .map(|dir| dir.join("settings.json"))
            .and_then(|path| read_claude_settings_value(&path));
        let settings = settings_doc
            .as_ref()
            .map(claude_env_from_value)
            .unwrap_or_default();
        let setup = collect_claude(
            &settings,
            |name| std::env::var(name).ok(),
            config_dir.as_deref(),
        );
        let models = claude_models(settings_doc.as_ref(), &setup.seats);
        if let Some(gateway) = claude_gateway(&setup, models) {
            response.gateways.push(gateway);
        }
        response.claude = Some(setup);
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
    // Gateways configured on this machine's supported agent platforms
    // (2.2-W1-08 / P10): exactly the channels and models each platform's own
    // config declares — nothing is discovered from a gateway's model listing.
    if let Some(text) = read_to_string(codex_config_path()) {
        let auth = read_to_string(codex_auth_path());
        response.gateways.extend(collect_codex(
            &text,
            |name| non_blank(std::env::var(name).ok()),
            auth.as_deref(),
        ));
    }
    let dsh_patches: Vec<String> = dsh_patch_paths()
        .into_iter()
        .filter_map(|path| read_to_string(Some(path)))
        .collect();
    if !dsh_patches.is_empty() {
        response.gateways.extend(collect_dsh(
            &dsh_patches,
            |name| non_blank(std::env::var(name).ok()),
            refs.as_ref(),
        ));
    }
    if let Some(text) = read_to_string(pi_models_path()) {
        response.gateways.extend(collect_pi(&text, |name| {
            non_blank(std::env::var(name).ok())
        }));
    }
    if let Some(text) = read_to_string(opencode_config_path()) {
        response.gateways.extend(collect_opencode(&text, |name| {
            non_blank(std::env::var(name).ok())
        }));
    }
    for (platform, path) in acp_config_paths() {
        if let Some(text) = read_to_string(Some(path)) {
            response
                .gateways
                .extend(collect_acp_json(&platform, &text, |name| {
                    non_blank(std::env::var(name).ok())
                }));
        }
    }
    response
}

fn read_to_string(path: Option<PathBuf>) -> Option<String> {
    let path = path?;
    let metadata = std::fs::metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() > 4 * 1024 * 1024 {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

/// Where Codex CLI keeps its configuration: `$CODEX_HOME`, else `~/.codex`.
fn codex_home() -> Option<PathBuf> {
    std::env::var_os("CODEX_HOME")
        .filter(|value| !value.to_string_lossy().trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".codex")))
}

fn codex_config_path() -> Option<PathBuf> {
    codex_home().map(|dir| dir.join("config.toml"))
}

fn codex_auth_path() -> Option<PathBuf> {
    codex_home().map(|dir| dir.join("auth.json"))
}

/// Codex CLI's configured gateways as `hub.collect` reports them.
///
/// The config's `model_provider` names the provider table under
/// `[model_providers.<id>]`; that table's `base_url`, `wire_api` and
/// `env_key` (or the `~/.codex/auth.json` `OPENAI_API_KEY`) make one
/// gateway, and the top-level `model` is the model the platform config
/// declares for it. Other provider tables are reported only when they name
/// a base URL and (through a profile) a model of their own; every provider
/// config declares is kept — no `/v1/models` listing is ever asked for.
pub fn collect_codex(
    config_text: &str,
    env: impl Fn(&str) -> Option<String>,
    auth_json: Option<&str>,
) -> Vec<CollectedGateway> {
    let Ok(root) = toml::from_str::<toml::Value>(config_text) else {
        return Vec::new();
    };
    let Some(table) = root.as_table() else {
        return Vec::new();
    };
    let text = |value: Option<&toml::Value>| {
        value
            .and_then(toml::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let selected = text(table.get("model_provider")).unwrap_or_else(|| "openai".to_string());
    let default_model = text(table.get("model"));
    let providers = table.get("model_providers").and_then(toml::Value::as_table);
    let auth_key = || {
        auth_json
            .and_then(|json| serde_json::from_str::<serde_json::Value>(json).ok())
            .and_then(|value| {
                value
                    .get("OPENAI_API_KEY")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
    };
    let mut ids: Vec<String> = providers
        .map(|providers| providers.keys().cloned().collect())
        .unwrap_or_default();
    if !ids.iter().any(|id| id == &selected) && selected != "openai" {
        ids.push(selected.clone());
    }
    if ids.iter().all(|id| id != &selected) {
        ids.insert(0, selected.clone());
    }
    let mut out = Vec::new();
    for id in ids {
        let provider = providers.and_then(|providers| providers.get(&id));
        let provider_table = provider.and_then(toml::Value::as_table);
        let base_url = text(provider_table.and_then(|p| p.get("base_url")));
        let env_key = text(provider_table.and_then(|p| p.get("env_key")));
        let name = text(provider_table.and_then(|p| p.get("name"))).unwrap_or_else(|| id.clone());
        let requires_openai_auth = provider_table
            .and_then(|p| p.get("requires_openai_auth"))
            .and_then(toml::Value::as_bool)
            .unwrap_or(false);
        let wire_api = text(provider_table.and_then(|p| p.get("wire_api")));
        let protocol = match wire_api.as_deref().map(str::to_ascii_lowercase).as_deref() {
            Some("chat") | Some("chat_completions") => "openai-completions".to_string(),
            _ => berry_protocol::CODEX_DEFAULT_PROTOCOL.to_string(),
        };
        let key = if let Some(name) = env_key.as_deref() {
            non_blank(env(name))
        } else if requires_openai_auth || id == selected || id == "openai" {
            auth_key().or_else(|| non_blank(env("OPENAI_API_KEY")))
        } else {
            non_blank(env("OPENAI_API_KEY"))
        };
        let models = if id == selected {
            default_model.clone().into_iter().collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        // Only a provider that names its gateway is a configured channel; the
        // built-in provider nobody configured stays out.
        if base_url.is_none() {
            continue;
        }
        let mut extra = BTreeMap::new();
        if let Some(wire_api) = wire_api {
            extra.insert("wireApi".to_string(), serde_json::Value::String(wire_api));
        }
        if requires_openai_auth {
            extra.insert(
                "requiresOpenaiAuth".to_string(),
                serde_json::Value::Bool(true),
            );
        }
        let is_selected = id == selected;
        out.push(CollectedGateway {
            platform: "codex".to_string(),
            channel: id,
            display_name: Some(name),
            base_url,
            protocol: Some(protocol),
            api_key: key,
            api_key_env: env_key,
            models,
            default_model: if is_selected {
                default_model.clone()
            } else {
                None
            },
            extra,
        });
    }
    out
}

/// Claude Code's declared models: the keys of the settings' `modelSettings`
/// table (the models its seat table is configured for), the top-level `model`
/// and the model seats of its environment. Aliases and the `[1m]` suffix are
/// not model names.
pub fn claude_models(
    settings_doc: Option<&serde_json::Value>,
    seats: &BTreeMap<String, String>,
) -> Vec<String> {
    const ALIASES: &[&str] = &[
        "default", "auto", "opus", "sonnet", "haiku", "fable", "opusplan",
    ];
    let mut candidates: Vec<String> = Vec::new();
    if let Some(doc) = settings_doc {
        if let Some(table) = doc
            .get("modelSettings")
            .and_then(serde_json::Value::as_object)
        {
            candidates.extend(table.keys().cloned());
        }
        if let Some(model) = doc.get("model").and_then(serde_json::Value::as_str) {
            candidates.push(model.to_string());
        }
    }
    for (key, value) in seats {
        if key == "ANTHROPIC_MODEL"
            || key == "CLAUDE_CODE_SUBAGENT_MODEL"
            || key.ends_with("_MODEL")
        {
            candidates.push(value.clone());
        }
    }
    let mut models: Vec<String> = Vec::new();
    for raw in candidates {
        let trimmed = raw.trim();
        if trimmed.is_empty()
            || ALIASES
                .iter()
                .any(|alias| alias.eq_ignore_ascii_case(trimmed))
        {
            continue;
        }
        let bare = berry_protocol::strip_claude_1m_suffix(trimmed).trim();
        if bare.is_empty() || models.iter().any(|model| model == bare) {
            continue;
        }
        models.push(bare.to_string());
    }
    models
}

/// A managed Claude Code setup as a collected gateway (2.2-W1-08 / P10).
pub fn claude_gateway(
    setup: &CollectedClaudeSetup,
    models: Vec<String>,
) -> Option<CollectedGateway> {
    if setup.status != "managed" {
        return None;
    }
    let base_url = setup
        .base_url
        .clone()
        .filter(|url| !url.trim().is_empty())?;
    Some(CollectedGateway {
        platform: "claude".to_string(),
        channel: "claude-code".to_string(),
        display_name: Some("Claude Code".to_string()),
        base_url: Some(base_url),
        protocol: Some("anthropic-messages".to_string()),
        api_key: setup.key.clone(),
        api_key_env: setup.auth_env_name.clone(),
        models,
        default_model: None,
        extra: BTreeMap::new(),
    })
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
    read_claude_settings_value(path)
        .map(|value| claude_env_from_value(&value))
        .unwrap_or_default()
}

fn read_claude_settings_value(path: &std::path::Path) -> Option<serde_json::Value> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<serde_json::Value>(&text).ok()
}

fn claude_env_from_value(value: &serde_json::Value) -> BTreeMap<String, String> {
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

    #[test]
    fn codex_gateway_is_read_from_its_config_then_auth_file() {
        let config = r#"
model_provider = "custom"
model = "gpt-5.5"

[model_providers.custom]
name = "custom"
wire_api = "responses"
requires_openai_auth = true
base_url = "https://code.example.com/v1"
"#;
        let gateways = collect_codex(
            config,
            |_| None,
            Some(r#"{"OPENAI_API_KEY":"sk-codex-file"}"#),
        );
        assert_eq!(gateways.len(), 1);
        let gateway = &gateways[0];
        assert_eq!(gateway.platform, "codex");
        assert_eq!(gateway.channel, "custom");
        assert_eq!(gateway.display_name.as_deref(), Some("custom"));
        assert_eq!(
            gateway.base_url.as_deref(),
            Some("https://code.example.com/v1")
        );
        assert_eq!(gateway.protocol.as_deref(), Some("openai-responses"));
        assert_eq!(gateway.api_key.as_deref(), Some("sk-codex-file"));
        assert_eq!(gateway.models, vec!["gpt-5.5".to_string()]);
        assert_eq!(gateway.default_model.as_deref(), Some("gpt-5.5"));
    }

    #[test]
    fn codex_env_key_and_chat_wire_api_are_mapped() {
        let config = r#"
model_provider = "gw"
model = "gpt-5.3-codex"

[model_providers.gw]
name = "Gateway"
wire_api = "chat"
env_key = "GW_CODEX_KEY"
base_url = "https://gw.example.com/v1"
"#;
        let gateways = collect_codex(
            config,
            |name| (name == "GW_CODEX_KEY").then(|| "sk-env".to_string()),
            None,
        );
        assert_eq!(gateways.len(), 1);
        let gateway = &gateways[0];
        assert_eq!(gateway.channel, "gw");
        assert_eq!(gateway.display_name.as_deref(), Some("Gateway"));
        assert_eq!(gateway.protocol.as_deref(), Some("openai-completions"));
        assert_eq!(gateway.api_key.as_deref(), Some("sk-env"));
        assert_eq!(gateway.api_key_env.as_deref(), Some("GW_CODEX_KEY"));
        assert_eq!(gateway.models, vec!["gpt-5.3-codex".to_string()]);
    }

    #[test]
    fn claude_models_come_from_model_settings_and_seats() {
        let doc = serde_json::json!({
            "model": "glm-5.4",
            "modelSettings": {
                "glm-5.4": { "autoCompactWindow": 900000 },
                "glm-5.3-flash": {},
                "opus": {}
            },
            "env": { "ANTHROPIC_BASE_URL": "https://gw.example.com" }
        });
        let seats = Map::from([
            (
                "ANTHROPIC_SMALL_FAST_MODEL".to_string(),
                "glm-5.3-flash".to_string(),
            ),
            (
                "ANTHROPIC_DEFAULT_SONNET_MODEL".to_string(),
                "deepseek-v4-pro[1m]".to_string(),
            ),
            (
                "CLAUDE_CODE_SUBAGENT_MODEL".to_string(),
                "glm-5.4".to_string(),
            ),
            ("SOMETHING".to_string(), "not a model".to_string()),
        ]);
        assert_eq!(
            claude_models(Some(&doc), &seats),
            vec![
                "glm-5.3-flash".to_string(),
                "glm-5.4".to_string(),
                "deepseek-v4-pro".to_string()
            ]
        );
        assert!(claude_models(None, &Map::new()).is_empty());
    }

    #[test]
    fn a_managed_claude_setup_makes_a_collected_gateway() {
        let setup = CollectedClaudeSetup {
            status: "managed".to_string(),
            base_url: Some("https://gw.example.com".to_string()),
            auth_env_name: Some("ANTHROPIC_AUTH_TOKEN".to_string()),
            key: Some("sk-claude".to_string()),
            seats: Map::from([(
                "ANTHROPIC_SMALL_FAST_MODEL".to_string(),
                "glm-5.3-flash".to_string(),
            )]),
            note: None,
        };
        let models = claude_models(None, &setup.seats);
        let gateway = claude_gateway(&setup, models).unwrap();
        assert_eq!(gateway.platform, "claude");
        assert_eq!(gateway.base_url.as_deref(), Some("https://gw.example.com"));
        assert_eq!(gateway.api_key.as_deref(), Some("sk-claude"));
        assert_eq!(gateway.models, vec!["glm-5.3-flash".to_string()]);
        assert!(
            claude_gateway(
                &CollectedClaudeSetup {
                    status: "legacy".into(),
                    ..Default::default()
                },
                vec![]
            )
            .is_none()
        );
    }

    #[test]
    fn an_unparseable_or_empty_codex_config_yields_nothing() {
        assert!(collect_codex("not = [toml", |_| None, None).is_empty());
        assert!(
            collect_codex("model = \"gpt-5.5\"\n", |_| None, None).is_empty(),
            "no configured gateway without a base_url"
        );
    }
}
