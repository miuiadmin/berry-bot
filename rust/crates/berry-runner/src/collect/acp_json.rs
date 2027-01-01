//! Generic JSON/JSONC provider configs of ACP-family agents (2.2-W1-08 / P10:
//! Cursor, Copilot, Agy). Each keeps providers in its own config file under a
//! `providers` or `provider` table; a provider names its `baseUrl`, `apiKey`
//! and declared `models`. Only those declarations are reported — no gateway
//! model listing is ever requested.

use std::collections::BTreeMap;
use std::path::PathBuf;

use berry_protocol::CollectedGateway;
use serde_json::Value;

use super::{dsh_protocol, opencode::strip_jsonc_comments};

/// Candidate config files of the ACP agents, most specific first.
pub fn acp_config_paths() -> Vec<(String, PathBuf)> {
    let mut paths = Vec::new();
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let xdg = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| home.as_ref().map(|h| h.join(".config")));
    if let Some(dir) = std::env::var_os("CURSOR_CONFIG_DIR").map(PathBuf::from) {
        paths.push(("cursor".to_string(), dir.join("cli-config.json")));
    }
    if let Some(home) = &home {
        paths.push((
            "cursor".to_string(),
            home.join(".cursor").join("cli-config.json"),
        ));
        paths.push((
            "cursor".to_string(),
            home.join(".cursor").join("config.json"),
        ));
    }
    if let Some(xdg) = &xdg {
        paths.push((
            "copilot".to_string(),
            xdg.join("github-copilot").join("config.json"),
        ));
        paths.push((
            "copilot".to_string(),
            xdg.join("github-copilot").join("config.jsonc"),
        ));
        paths.push(("agy".to_string(), xdg.join("agy").join("config.json")));
    }
    if let Some(home) = &home {
        paths.push(("agy".to_string(), home.join(".agy").join("config.json")));
    }
    paths
}

/// One ACP agent's configured providers from its config text.
pub fn collect_acp_json(
    platform: &str,
    config_text: &str,
    env: impl Fn(&str) -> Option<String>,
) -> Vec<CollectedGateway> {
    let cleaned = strip_jsonc_comments(config_text);
    let Ok(root) = serde_json::from_str::<Value>(&cleaned) else {
        return Vec::new();
    };
    let providers = root
        .get("providers")
        .and_then(Value::as_object)
        .or_else(|| root.get("provider").and_then(Value::as_object));
    let Some(providers) = providers else {
        return Vec::new();
    };
    let text = |value: &Value, keys: &[&str]| -> Option<String> {
        keys.iter().find_map(|key| {
            value
                .get(*key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_string)
        })
    };
    let mut out = Vec::new();
    for (channel, provider) in providers {
        let channel = channel.trim();
        if channel.is_empty() {
            continue;
        }
        let options = provider.get("options");
        let base_url = text(provider, &["baseUrl", "baseURL", "endpoint"])
            .or_else(|| options.and_then(|o| text(o, &["baseURL", "baseUrl"])));
        let Some(base_url) = base_url else {
            continue;
        };
        let raw_key = text(provider, &["apiKey", "key"])
            .or_else(|| options.and_then(|o| text(o, &["apiKey", "key"])));
        let key = raw_key.and_then(|raw| {
            let trimmed = raw.trim();
            let env_name = trimmed
                .strip_prefix("{env:")
                .and_then(|rest| rest.strip_suffix('}'))
                .or_else(|| {
                    trimmed
                        .strip_prefix("${")
                        .and_then(|rest| rest.strip_suffix('}'))
                })
                .or_else(|| trimmed.strip_prefix('$'))
                .filter(|name| {
                    !name.is_empty()
                        && name
                            .chars()
                            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
                });
            match env_name {
                Some(name) => env(name).filter(|value| !value.trim().is_empty()),
                None => Some(trimmed.to_string()).filter(|key| !key.is_empty()),
            }
        });
        let protocol = if let Some(api) = text(provider, &["api", "protocol"]) {
            dsh_protocol(Some(&api))
        } else {
            let npm = text(provider, &["npm"])
                .unwrap_or_default()
                .to_ascii_lowercase();
            if npm.contains("anthropic") {
                "anthropic-messages".to_string()
            } else if npm.contains("google") || npm.contains("gemini") {
                "google-generative-ai".to_string()
            } else if npm.contains("responses") {
                "openai-responses".to_string()
            } else if npm.contains("openai") {
                "openai-completions".to_string()
            } else {
                "anthropic-messages".to_string()
            }
        };
        let models: Vec<String> = match provider.get("models") {
            Some(Value::Object(table)) => table.keys().cloned().collect(),
            Some(Value::Array(rows)) => rows
                .iter()
                .filter_map(|row| match row {
                    Value::String(id) => Some(id.trim().to_string()),
                    Value::Object(_) => text(row, &["id", "name"]),
                    _ => None,
                })
                .filter(|id| !id.is_empty())
                .collect(),
            _ => Vec::new(),
        };
        let mut extra = BTreeMap::new();
        extra.insert(
            "acpPlatform".to_string(),
            Value::String(platform.to_string()),
        );
        out.push(CollectedGateway {
            platform: platform.to_string(),
            channel: channel.to_string(),
            display_name: text(provider, &["name"]).or_else(|| Some(channel.to_string())),
            base_url: Some(base_url),
            protocol: Some(protocol),
            api_key: key,
            api_key_env: None,
            models,
            default_model: text(provider, &["model", "defaultModel"]),
            extra,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acp_json_providers_are_read_with_env_keys_and_models() {
        let config = r#"{
            // cursor-like config
            "providers": {
                "custom": {
                    "name": "Custom",
                    "baseUrl": "https://acp.example.com/v1",
                    "api": "openai-responses",
                    "apiKey": "${ACP_KEY}",
                    "models": ["gpt-5.5", { "id": "gpt-5.4" }]
                }
            }
        }"#;
        let gateways = collect_acp_json("cursor", config, |name| {
            (name == "ACP_KEY").then(|| "sk-acp".to_string())
        });
        assert_eq!(gateways.len(), 1);
        let gateway = &gateways[0];
        assert_eq!(gateway.platform, "cursor");
        assert_eq!(gateway.channel, "custom");
        assert_eq!(
            gateway.base_url.as_deref(),
            Some("https://acp.example.com/v1")
        );
        assert_eq!(gateway.protocol.as_deref(), Some("openai-responses"));
        assert_eq!(gateway.api_key.as_deref(), Some("sk-acp"));
        assert_eq!(
            gateway.models,
            vec!["gpt-5.5".to_string(), "gpt-5.4".to_string()]
        );
        assert_eq!(
            gateway.extra.get("acpPlatform").and_then(Value::as_str),
            Some("cursor")
        );
    }

    #[test]
    fn an_acp_config_without_providers_yields_nothing() {
        assert!(
            collect_acp_json(
                "copilot",
                r#"{"providers": {"no-url": {"models": []}}}"#,
                |_| None
            )
            .is_empty()
        );
        assert!(collect_acp_json("agy", "not json", |_| None).is_empty());
    }
}
