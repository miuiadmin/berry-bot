//! Reading the gateways a machine's dsh profiles configure (2.2-W1-08 / P10).
//!
//! dsh keeps its configuration in patch layers: `$DSH_HOME/cordis.patch.yml`
//! (machine-wide) and `$DSH_HOME/profiles/<profile>/cordis.patch.yml`. An
//! `llm-pi-ai` entry's `config.providers.<channel>` names the gateway's
//! `baseURL`, its `api` protocol, the `apiKeyEnv` its key is read from and the
//! models it declares; an `agent-default-model` entry names a profile's
//! default provider and model. Exactly those declarations are reported — no
//! gateway model listing is ever asked for.

use std::collections::BTreeMap;
use std::path::PathBuf;

use berry_protocol::{CollectedGateway, DSH_DEFAULT_PROTOCOL, DSH_PROTOCOLS};
use serde_yaml::Value;

/// The active dsh home: `$DSH_HOME`, else `~/.dsh`.
pub fn dsh_home_dir() -> Option<PathBuf> {
    dsh_home_dir_in(std::env::var_os("DSH_HOME"), std::env::var_os("HOME"))
}

fn dsh_home_dir_in(
    dsh_home: Option<std::ffi::OsString>,
    home: Option<std::ffi::OsString>,
) -> Option<PathBuf> {
    dsh_home
        .filter(|value| !value.to_string_lossy().trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| home.map(|home| PathBuf::from(home).join(".dsh")))
}

/// The patch layers of the active dsh installation: the machine-wide
/// `cordis.patch.yml`, then each installed profile's (a directory under
/// `profiles/` with a `package.json`; backups such as `acp.bak-*` are not
/// profiles and are left out).
pub fn dsh_patch_paths() -> Vec<PathBuf> {
    dsh_patch_paths_in(dsh_home_dir())
}

fn dsh_patch_paths_in(root: Option<PathBuf>) -> Vec<PathBuf> {
    let Some(root) = root else {
        return Vec::new();
    };
    let mut paths = Vec::new();
    let global = root.join("cordis.patch.yml");
    if global.is_file() {
        paths.push(global);
    }
    let profiles = root.join("profiles");
    let Ok(read) = std::fs::read_dir(&profiles) else {
        return paths;
    };
    let mut dirs: Vec<PathBuf> = read
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|dir| {
            dir.is_dir()
                && dir.join("package.json").is_file()
                && dir
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| !name.contains(".bak"))
        })
        .collect();
    dirs.sort();
    for dir in dirs {
        let patch = dir.join("cordis.patch.yml");
        if patch.is_file() {
            paths.push(patch);
        }
    }
    paths
}

/// dsh gateways from the given patch-layer texts.
///
/// `env` and `refs` resolve an `apiKeyEnv` name to the key the platform has
/// configured for it (process environment first, then `.credentials.yaml`'s
/// `refs`). The same channel configured by several profiles is one gateway
/// with the union of their declared models.
pub fn collect_dsh<E: Fn(&str) -> Option<String>>(
    patch_texts: &[String],
    env: E,
    refs: Option<&BTreeMap<String, String>>,
) -> Vec<CollectedGateway> {
    let docs: Vec<Value> = patch_texts
        .iter()
        .filter_map(|text| serde_yaml::from_str::<Value>(text).ok())
        .collect();
    let entries = patch_entries(&docs);

    // `agent-default-model` may sit in any layer/profile: provider -> model.
    let mut defaults: BTreeMap<String, String> = BTreeMap::new();
    for entry in &entries {
        if disabled(entry) || text_in(entry, &["id"]).as_deref() != Some("agent-default-model") {
            continue;
        }
        let Some(config) = entry.get("config") else {
            continue;
        };
        if let (Some(provider), Some(model)) =
            (text_in(config, &["provider"]), text_in(config, &["model"]))
        {
            defaults.entry(provider).or_insert(model);
        }
    }

    let mut out: Vec<CollectedGateway> = Vec::new();
    for entry in entries {
        if disabled(entry) || text_in(entry, &["id"]).as_deref() != Some("llm-pi-ai") {
            continue;
        }
        let Some(providers) = entry
            .get("config")
            .and_then(|config| config.get("providers"))
            .and_then(Value::as_mapping)
        else {
            continue;
        };
        for (name, provider) in providers {
            let Some(channel) = name.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let Some(base_url) = text_in(provider, &["baseURL", "baseUrl", "base_url"]) else {
                continue;
            };
            let api_key_env = text_in(provider, &["apiKeyEnv"]);
            let inline_key = text_in(provider, &["apiKey", "api_key"]);
            let key = inline_key.or_else(|| {
                let name = api_key_env.as_deref()?;
                env(name)
                    .map(|value| value.trim().to_string())
                    .filter(|value| !value.is_empty())
                    .or_else(|| {
                        refs.and_then(|refs| refs.get(name))
                            .map(|value| value.trim().to_string())
                            .filter(|value| !value.is_empty())
                    })
            });
            let models: Vec<String> = provider
                .get("models")
                .and_then(Value::as_sequence)
                .map(|rows| {
                    rows.iter()
                        .filter_map(|row| match row {
                            Value::String(model) => Some(model.trim().to_string()),
                            Value::Mapping(_) => text_in(row, &["id", "name"]),
                            _ => None,
                        })
                        .filter(|model| !model.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            let default_model = text_in(provider, &["defaultModel", "model"])
                .or_else(|| defaults.get(channel).cloned());
            let gateway = CollectedGateway {
                platform: "dsh".to_string(),
                channel: channel.to_string(),
                display_name: text_in(provider, &["displayName", "name"])
                    .or_else(|| Some(channel.to_string())),
                base_url: Some(base_url),
                protocol: Some(dsh_protocol(text_in(provider, &["api"]).as_deref())),
                api_key: key,
                api_key_env,
                models,
                default_model,
                extra: BTreeMap::new(),
            };
            merge_gateway(&mut out, gateway);
        }
    }
    out
}

fn patch_entries<'a>(docs: &'a [Value]) -> Vec<&'a Value> {
    let mut out = Vec::new();
    for doc in docs {
        match doc {
            Value::Sequence(items) => out.extend(items.iter()),
            Value::Mapping(_) => out.push(doc),
            _ => {}
        }
    }
    out
}

fn disabled(entry: &Value) -> bool {
    entry.get("disabled").and_then(Value::as_bool) == Some(true)
}

fn text_in(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        value
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
    })
}

/// A dsh `api` value as one of [`DSH_PROTOCOLS`]; unrecognised values fall
/// back to [`DSH_DEFAULT_PROTOCOL`].
pub(super) fn dsh_protocol(raw: Option<&str>) -> String {
    let Some(raw) = raw.map(str::trim).filter(|text| !text.is_empty()) else {
        return DSH_DEFAULT_PROTOCOL.to_string();
    };
    let lower = raw.to_ascii_lowercase();
    if let Some(known) = DSH_PROTOCOLS.iter().find(|known| **known == lower) {
        return (*known).to_string();
    }
    match lower.as_str() {
        "openai-chat" | "openai-chat-completions" | "chat" => "openai-completions".to_string(),
        "openai" | "responses" => "openai-responses".to_string(),
        "anthropic" => "anthropic-messages".to_string(),
        "google" | "gemini" => "google-generative-ai".to_string(),
        _ => DSH_DEFAULT_PROTOCOL.to_string(),
    }
}

fn merge_gateway(out: &mut Vec<CollectedGateway>, next: CollectedGateway) {
    let trimmed_url = |url: Option<&String>| url.map(|url| url.trim_end_matches('/').to_string());
    let index = out.iter().position(|existing| {
        existing.platform == next.platform
            && existing.channel == next.channel
            && trimmed_url(existing.base_url.as_ref()) == trimmed_url(next.base_url.as_ref())
    });
    let Some(index) = index else {
        out.push(next);
        return;
    };
    let existing = &mut out[index];
    for model in next.models {
        if !existing.models.contains(&model) {
            existing.models.push(model);
        }
    }
    if existing.default_model.is_none() {
        existing.default_model = next.default_model;
    }
    if existing.api_key.is_none() {
        existing.api_key = next.api_key;
    }
    if existing.api_key_env.is_none() {
        existing.api_key_env = next.api_key_env;
    }
    if existing.display_name.is_none() {
        existing.display_name = next.display_name;
    }
    for (key, value) in next.extra {
        existing.extra.entry(key).or_insert(value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refs(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect()
    }

    const ACP_PATCH: &str = r#"
- id: llm-pi-ai
  config:
    providers:
      super:
        models:
        - name: glm-5.3-flash
          id: glm-5.3-flash
        - name: glm-5.4
          id: glm-5.4
        api: anthropic-messages
        displayName: super
        baseURL: https://llm.supertoken.lol
        apiKeyEnv: CC_SWITCH_DSH_SUPER
"#;

    #[test]
    fn dsh_providers_are_read_with_models_and_keys() {
        let own_refs = refs(&[("CC_SWITCH_DSH_SUPER", "sk-from-refs")]);
        let gateways = collect_dsh(
            &[ACP_PATCH.to_string()],
            |name| (name == "CC_SWITCH_DSH_SUPER").then(|| "sk-from-env".to_string()),
            Some(&own_refs),
        );
        assert_eq!(gateways.len(), 1);
        let gateway = &gateways[0];
        assert_eq!(gateway.platform, "dsh");
        assert_eq!(gateway.channel, "super");
        assert_eq!(gateway.display_name.as_deref(), Some("super"));
        assert_eq!(
            gateway.base_url.as_deref(),
            Some("https://llm.supertoken.lol")
        );
        assert_eq!(gateway.protocol.as_deref(), Some("anthropic-messages"));
        assert_eq!(gateway.api_key.as_deref(), Some("sk-from-env"));
        assert_eq!(gateway.api_key_env.as_deref(), Some("CC_SWITCH_DSH_SUPER"));
        assert_eq!(
            gateway.models,
            vec!["glm-5.3-flash".to_string(), "glm-5.4".to_string()]
        );

        let gateways = collect_dsh(&[ACP_PATCH.to_string()], |_| None, Some(&own_refs));
        assert_eq!(gateways[0].api_key.as_deref(), Some("sk-from-refs"));
    }

    #[test]
    fn dsh_profiles_merge_flat_and_default_models() {
        let other = r#"
- id: llm-pi-ai
  config:
    providers:
      super:
        models:
        - id: glm-5.4
        - id: glm-5.2
        api: anthropic-messages
        baseURL: https://llm.supertoken.lol/
        apiKeyEnv: CC_SWITCH_DSH_SUPER
- id: agent-default-model
  config:
    provider: super
    model: glm-5.4
"#;
        let gateways = collect_dsh(&[ACP_PATCH.to_string(), other.to_string()], |_| None, None);
        assert_eq!(gateways.len(), 1);
        assert_eq!(
            gateways[0].models,
            vec![
                "glm-5.3-flash".to_string(),
                "glm-5.4".to_string(),
                "glm-5.2".to_string()
            ]
        );
        assert_eq!(gateways[0].default_model.as_deref(), Some("glm-5.4"));
    }

    #[test]
    fn dsh_protocols_aliases_and_inline_key_are_mapped() {
        let text = r#"
- id: llm-pi-ai
  config:
    providers:
      gw:
        models:
        - id: gpt-5.5
        api: openai-chat
        baseURL: https://gw.example.com/v1
        apiKey: sk-inline
- id: llm-pi-ai
  disabled: true
  config:
    providers:
      gone:
        baseURL: https://gone.example.com
"#;
        let gateways = collect_dsh(&[text.to_string()], |_| None, None);
        assert_eq!(gateways.len(), 1);
        assert_eq!(gateways[0].channel, "gw");
        assert_eq!(gateways[0].protocol.as_deref(), Some("openai-completions"));
        assert_eq!(gateways[0].api_key.as_deref(), Some("sk-inline"));
        assert_eq!(dsh_protocol(Some("gemini")), "google-generative-ai");
        assert_eq!(dsh_protocol(None), DSH_DEFAULT_PROTOCOL);
    }

    #[test]
    fn unreadable_dsh_yaml_yields_nothing() {
        assert!(
            collect_dsh(
                &["not: [yaml".to_string(), "[]".to_string()],
                |_| None,
                None
            )
            .is_empty()
        );
    }

    #[test]
    fn only_installed_profiles_are_patch_layers() {
        let dir = std::env::temp_dir().join(format!("berry-dsh-paths-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("profiles/acp")).unwrap();
        std::fs::create_dir_all(dir.join("profiles/acp.bak-1")).unwrap();
        std::fs::write(dir.join("cordis.patch.yml"), "[]").unwrap();
        std::fs::write(dir.join("profiles/acp/package.json"), "{}").unwrap();
        std::fs::write(dir.join("profiles/acp/cordis.patch.yml"), "[]").unwrap();
        std::fs::write(dir.join("profiles/acp.bak-1/package.json"), "{}").unwrap();
        std::fs::write(dir.join("profiles/acp.bak-1/cordis.patch.yml"), "[]").unwrap();
        let paths = dsh_patch_paths_in(Some(dir.clone()));
        assert_eq!(
            paths,
            vec![
                dir.join("cordis.patch.yml"),
                dir.join("profiles/acp/cordis.patch.yml")
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dsh_own_home_wins_over_the_users() {
        use std::ffi::OsString;
        assert_eq!(
            dsh_home_dir_in(None, Some(OsString::from("/Users/x"))),
            Some(PathBuf::from("/Users/x/.dsh"))
        );
        assert_eq!(
            dsh_home_dir_in(
                Some(OsString::from("/opt/dsh")),
                Some(OsString::from("/Users/x"))
            ),
            Some(PathBuf::from("/opt/dsh"))
        );
        assert_eq!(
            dsh_home_dir_in(Some(OsString::from("  ")), Some(OsString::from("/Users/x"))),
            Some(PathBuf::from("/Users/x/.dsh"))
        );
    }
}
