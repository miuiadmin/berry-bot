//! Reading OpenCode's configured model gateways (2.2-W1-08 / P10 — ACP family).
//!
//! OpenCode keeps its providers in `$OPENCODE_CONFIG` or
//! `~/.config/opencode/opencode.json` (or `.jsonc`):
//! `provider.<id>` with `options.baseURL`, `options.apiKey`, `npm`/`api` and
//! its declared `models`. Connects to those declarations only — no gateway
//! model listing is ever asked for.

use std::collections::BTreeMap;
use std::path::PathBuf;

use berry_protocol::CollectedGateway;
use serde_json::Value;

use super::dsh_protocol;

/// OpenCode's global config path: `$OPENCODE_CONFIG`, else the first existing
/// `opencode.json` / `opencode.jsonc` under `$XDG_CONFIG_HOME/opencode` or
/// `~/.config/opencode`.
pub fn opencode_config_path() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("OPENCODE_CONFIG")
        .map(PathBuf::from)
        .filter(|path| path.is_file())
    {
        return Some(path);
    }
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))?;
    let dir = base.join("opencode");
    ["opencode.json", "opencode.jsonc", "config.json"]
        .into_iter()
        .map(|name| dir.join(name))
        .find(|path| path.is_file())
}

/// Strip `//` line comments and `/* ... */` block comments outside strings,
/// as JSONC allows in `.jsonc` configs.
pub(super) fn strip_jsonc_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    let mut in_string = false;
    let mut escaped = false;
    while let Some(ch) = chars.next() {
        if in_string {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        if ch == '"' {
            in_string = true;
            out.push(ch);
            continue;
        }
        if ch == '/'
            && let Some(&next) = chars.peek()
        {
            if next == '/' {
                chars.next();
                for comment in chars.by_ref() {
                    if comment == '\n' {
                        out.push('\n');
                        break;
                    }
                }
                continue;
            }
            if next == '*' {
                chars.next();
                let mut prev = '\0';
                for comment in chars.by_ref() {
                    if prev == '*' && comment == '/' {
                        break;
                    }
                    prev = comment;
                }
                continue;
            }
        }
        out.push(ch);
    }
    out
}

/// OpenCode's configured providers as `hub.collect` reports them.
pub fn collect_opencode(
    config_text: &str,
    env: impl Fn(&str) -> Option<String>,
) -> Vec<CollectedGateway> {
    let cleaned = strip_jsonc_comments(config_text);
    let Ok(root) = serde_json::from_str::<Value>(&cleaned) else {
        return Vec::new();
    };
    let Some(providers) = root.get("provider").and_then(Value::as_object) else {
        return Vec::new();
    };
    let text = |value: &Value, key: &str| {
        value
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
    };
    let mut out = Vec::new();
    for (channel, provider) in providers {
        let channel = channel.trim();
        if channel.is_empty() {
            continue;
        }
        let options = provider.get("options");
        let base_url = options
            .and_then(|opts| text(opts, "baseURL"))
            .or_else(|| options.and_then(|opts| text(opts, "baseUrl")))
            .or_else(|| text(provider, "baseURL"));
        let Some(base_url) = base_url else {
            continue;
        };
        let raw_key = options.and_then(|opts| text(opts, "apiKey"));
        let api_key_env =
            text(provider, "apiKeyEnv").or_else(|| raw_key.as_deref().and_then(env_reference));
        let key = raw_key
            .as_deref()
            .and_then(|raw| resolve_key(raw, &env))
            .or_else(|| api_key_env.as_deref().and_then(|name| env(name)))
            .filter(|key| !key.trim().is_empty());
        let protocol = if let Some(api) = text(provider, "api") {
            dsh_protocol(Some(&api))
        } else {
            let npm = text(provider, "npm")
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
            Some(Value::Object(table)) => table
                .iter()
                .map(|(id, spec)| {
                    spec.get("id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|id| !id.is_empty())
                        .unwrap_or(id)
                        .to_string()
                })
                .collect(),
            Some(Value::Array(rows)) => rows
                .iter()
                .filter_map(|row| match row {
                    Value::String(id) => Some(id.trim().to_string()),
                    Value::Object(_) => text(row, "id").or_else(|| text(row, "name")),
                    _ => None,
                })
                .filter(|id| !id.is_empty())
                .collect(),
            _ => Vec::new(),
        };
        let mut extra = BTreeMap::new();
        extra.insert(
            "acpPlatform".to_string(),
            Value::String("opencode".to_string()),
        );
        out.push(CollectedGateway {
            platform: "opencode".to_string(),
            channel: channel.to_string(),
            display_name: text(provider, "name").or_else(|| Some(channel.to_string())),
            base_url: Some(base_url),
            protocol: Some(protocol),
            api_key: key,
            api_key_env,
            models,
            default_model: text(provider, "model")
                .or_else(|| options.and_then(|opts| text(opts, "model"))),
            extra,
        });
    }
    out
}

fn env_reference(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if let Some(name) = trimmed
        .strip_prefix("{env:")
        .and_then(|rest| rest.strip_suffix('}'))
    {
        return Some(name.trim().to_string()).filter(|name| !name.is_empty());
    }
    trimmed
        .strip_prefix("${")
        .and_then(|rest| rest.strip_suffix('}'))
        .or_else(|| trimmed.strip_prefix('$'))
        .filter(|name| {
            !name.is_empty()
                && name
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
        })
        .map(str::to_string)
}

fn resolve_key(raw: &str, env: &impl Fn(&str) -> Option<String>) -> Option<String> {
    match env_reference(raw) {
        Some(name) => env(&name).filter(|value| !value.trim().is_empty()),
        None => Some(raw.trim().to_string()).filter(|key| !key.is_empty()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opencode_providers_are_read_with_protocols_and_env_keys() {
        let text = r#"{
            // JSONC comment
            "provider": {
                "gw-anth": {
                    "name": "Company",
                    "npm": "@ai-sdk/anthropic",
                    "options": { "baseURL": "https://gw.example.com", "apiKey": "{env:GW_KEY}" },
                    "models": { "claude-x": { "name": "Claude X" }, "claude-y": {} }
                },
                "gw-chat": {
                    "npm": "@ai-sdk/openai-compatible",
                    "options": { "baseURL": "https://chat.example.com/v1", "apiKey": "sk-inline" },
                    "models": { "gpt-5.5": {} }
                },
                "no-base": { "models": { "x": {} } }
            }
        }"#;
        let gateways = collect_opencode(text, |name| {
            (name == "GW_KEY").then(|| "sk-env".to_string())
        });
        assert_eq!(gateways.len(), 2);
        let anth = gateways.iter().find(|g| g.channel == "gw-anth").unwrap();
        assert_eq!(anth.platform, "opencode");
        assert_eq!(anth.display_name.as_deref(), Some("Company"));
        assert_eq!(anth.protocol.as_deref(), Some("anthropic-messages"));
        assert_eq!(anth.api_key.as_deref(), Some("sk-env"));
        assert_eq!(anth.api_key_env.as_deref(), Some("GW_KEY"));
        assert_eq!(
            anth.models,
            vec!["claude-x".to_string(), "claude-y".to_string()]
        );
        let chat = gateways.iter().find(|g| g.channel == "gw-chat").unwrap();
        assert_eq!(chat.protocol.as_deref(), Some("openai-completions"));
        assert_eq!(chat.api_key.as_deref(), Some("sk-inline"));
    }

    #[test]
    fn jsonc_comments_are_stripped_outside_strings_only() {
        let text = r#"{"a": "http://x/y", /* block */ "b": 1 // tail
        }"#;
        let value: Value = serde_json::from_str(&strip_jsonc_comments(text)).unwrap();
        assert_eq!(value["a"], "http://x/y");
        assert_eq!(value["b"], 1);
        assert!(collect_opencode("not json", |_| None).is_empty());
    }
}
