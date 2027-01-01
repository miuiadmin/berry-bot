//! Reading Pi's configured model gateways (2.2-W1-08 / P10 — the ACP family).
//!
//! Pi keeps its providers in `$PI_CODING_AGENT_DIR/models.json` (else
//! `~/.pi/agent/models.json`): `providers.<name>` with `name`, `baseUrl`,
//! `api`, `apiKey` and the declared `models`. Exactly those declarations are
//! collected — no gateway model listing is ever asked for.

use std::collections::BTreeMap;
use std::path::PathBuf;

use berry_protocol::CollectedGateway;
use serde_json::Value;

use super::dsh_protocol;

/// Pi's agent directory: `$PI_CODING_AGENT_DIR`, else `~/.pi/agent`.
pub fn pi_agent_dir() -> Option<PathBuf> {
    pi_agent_dir_in(
        std::env::var_os("PI_CODING_AGENT_DIR"),
        std::env::var_os("HOME"),
    )
}

fn pi_agent_dir_in(
    agent_dir: Option<std::ffi::OsString>,
    home: Option<std::ffi::OsString>,
) -> Option<PathBuf> {
    agent_dir
        .filter(|value| !value.to_string_lossy().trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| home.map(|home| PathBuf::from(home).join(".pi").join("agent")))
}

pub fn pi_models_path() -> Option<PathBuf> {
    pi_agent_dir().map(|dir| dir.join("models.json"))
}

/// Pi's configured providers as `hub.collect` reports them.
pub fn collect_pi(
    models_json: &str,
    env: impl Fn(&str) -> Option<String>,
) -> Vec<CollectedGateway> {
    let Ok(root) = serde_json::from_str::<Value>(models_json) else {
        return Vec::new();
    };
    let Some(providers) = root.get("providers").and_then(Value::as_object) else {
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
        let Some(base_url) = text(provider, "baseUrl").or_else(|| text(provider, "base_url"))
        else {
            continue;
        };
        let api_key_env = text(provider, "apiKeyEnv");
        let inline = text(provider, "apiKey").or_else(|| text(provider, "api_key"));
        let resolve_env_ref = |raw: String| -> Option<String> {
            let trimmed = raw.trim();
            let name = trimmed
                .strip_prefix("${")
                .and_then(|rest| rest.strip_suffix('}'))
                .or_else(|| trimmed.strip_prefix('$'))
                .filter(|name| {
                    !name.is_empty()
                        && name
                            .chars()
                            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
                });
            match name {
                Some(name) => env(name).filter(|value| !value.trim().is_empty()),
                None => Some(trimmed.to_string()),
            }
        };
        let key = inline
            .and_then(&resolve_env_ref)
            .or_else(|| api_key_env.as_deref().and_then(|name| env(name)))
            .filter(|key| !key.trim().is_empty());
        let models: Vec<String> = provider
            .get("models")
            .and_then(Value::as_array)
            .map(|rows| {
                rows.iter()
                    .filter_map(|row| match row {
                        Value::String(model) => Some(model.trim().to_string()),
                        Value::Object(_) => text(row, "id").or_else(|| text(row, "name")),
                        _ => None,
                    })
                    .filter(|model| !model.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let mut extra = BTreeMap::new();
        extra.insert("acpPlatform".to_string(), Value::String("pi".to_string()));
        out.push(CollectedGateway {
            platform: "pi".to_string(),
            channel: channel.to_string(),
            display_name: text(provider, "name").or_else(|| Some(channel.to_string())),
            base_url: Some(base_url),
            protocol: Some(dsh_protocol(text(provider, "api").as_deref())),
            api_key: key,
            api_key_env,
            models,
            default_model: text(provider, "defaultModel"),
            extra,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pi_providers_are_read_with_inline_and_env_keys() {
        let text = r#"{
            "providers": {
                "newapi": {
                    "name": "super",
                    "baseUrl": "https://llm.supertoken.lol",
                    "api": "anthropic-messages",
                    "apiKey": "sk-inline",
                    "models": [
                        {"id": "glm-5.4", "name": "glm-5.4"},
                        {"id": "glm-5.3-flash"}
                    ]
                },
                "envgw": {
                    "baseUrl": "https://gw.example.com/v1",
                    "api": "openai-responses",
                    "apiKey": "$PI_GW_KEY",
                    "models": [{"id": "gpt-5.5"}]
                },
                "nobase": {"api": "anthropic-messages", "models": []}
            }
        }"#;
        let gateways = collect_pi(text, |name| {
            (name == "PI_GW_KEY").then(|| "sk-from-env".to_string())
        });
        assert_eq!(gateways.len(), 2);
        let newapi = gateways
            .iter()
            .find(|gateway| gateway.channel == "newapi")
            .unwrap();
        assert_eq!(newapi.platform, "pi");
        assert_eq!(newapi.display_name.as_deref(), Some("super"));
        assert_eq!(
            newapi.base_url.as_deref(),
            Some("https://llm.supertoken.lol")
        );
        assert_eq!(newapi.protocol.as_deref(), Some("anthropic-messages"));
        assert_eq!(newapi.api_key.as_deref(), Some("sk-inline"));
        assert_eq!(
            newapi.models,
            vec!["glm-5.4".to_string(), "glm-5.3-flash".to_string()]
        );
        let envgw = gateways
            .iter()
            .find(|gateway| gateway.channel == "envgw")
            .unwrap();
        assert_eq!(envgw.protocol.as_deref(), Some("openai-responses"));
        assert_eq!(envgw.api_key.as_deref(), Some("sk-from-env"));
        assert_eq!(envgw.models, vec!["gpt-5.5".to_string()]);
    }

    #[test]
    fn pi_agent_dir_env_and_home_fallbacks() {
        use std::ffi::OsString;
        assert_eq!(
            pi_agent_dir_in(None, Some(OsString::from("/Users/x"))),
            Some(PathBuf::from("/Users/x/.pi/agent"))
        );
        assert_eq!(
            pi_agent_dir_in(
                Some(OsString::from("/opt/pi")),
                Some(OsString::from("/Users/x"))
            ),
            Some(PathBuf::from("/opt/pi"))
        );
        assert!(collect_pi("not json", |_| None).is_empty());
    }
}
