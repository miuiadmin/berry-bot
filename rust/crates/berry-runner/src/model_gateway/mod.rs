//! Berry Agent Runtime's embedded model gateway (Track 3-B, 2026-12-30).
//!
//! A small Rust protocol-conversion engine that ships **inside** the Agent
//! Runtime: every host that runs `berry-runner` also runs this loopback
//! listener (`127.0.0.1:18790` by default). No separate container, no extra
//! deployment, a few MB of RSS inside the runner process.
//!
//! It accepts Anthropic Messages (`/v1/messages`), OpenAI Responses
//! (`/v1/responses`), Google Gemini (`/v1beta/models/{model}:generateContent`
//! and `:streamGenerateContent`) and OpenAI Chat (`/v1/chat/completions`) and
//! converts each request to the protocol of the route's upstream — including
//! a same-protocol byte-transparent passthrough.
//!
//! Routes live in a JSON file (`BERRY_RUNNER_MODEL_GATEWAY_ROUTES`, else
//! `<state_dir>/model-gateway.json`), e.g.
//!
//! ```json
//! {
//!   "routes": [
//!     {"model": "gemini-4-*", "upstream_protocol": "google-generative-ai",
//!      "base_url": "https://gateway.example.internal/v1beta",
//!      "api_key_env": "COMPANY_GATEWAY_KEY"},
//!     {"model": "*", "upstream_protocol": "openai-responses",
//!      "base_url": "https://gateway.example.internal/v1",
//!      "api_key_env": "COMPANY_GATEWAY_KEY"}
//!   ]
//! }
//! ```
//!
//! The hub's catalog points one source at `http://127.0.0.1:18790` with a
//! sealed key; a session on any machine reaches that machine's own engine
//! through the hub's machine relay. No provider key ever leaves the machine
//! that holds it (env var or 0600 file read by this process).

mod ir;
mod requests;
mod responses;
mod server;
mod stream;

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use server::GatewayState;
pub use server::{router, serve, serve_with_port_file};

/// Default loopback address of the embedded gateway.
pub const DEFAULT_BIND: &str = "127.0.0.1:18790";

/// One route: which models it serves and which upstream speaks what.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RouteConfig {
    /// Exact model id, a prefix ending in `*` (e.g. `gemini-4-*`), or `*`.
    pub model: String,
    /// `anthropic-messages` | `openai-responses` | `google-generative-ai` |
    /// `openai-completions` (aliases like `gemini`, `responses`, `chat` work).
    #[serde(alias = "upstream_protocol")]
    pub upstream_protocol: String,
    /// Upstream gateway root (with or without `/v1`, `/v1beta`).
    #[serde(alias = "base_url")]
    pub base_url: String,
    /// Model name to send upstream when it differs from the inbound model.
    #[serde(
        default,
        alias = "upstream_model",
        skip_serializing_if = "Option::is_none"
    )]
    pub upstream_model: Option<String>,
    /// Name of the env var holding the upstream API key.
    #[serde(
        default,
        alias = "api_key_env",
        skip_serializing_if = "Option::is_none"
    )]
    pub api_key_env: Option<String>,
    /// Or a 0600 file holding the upstream API key (trimmed).
    #[serde(
        default,
        alias = "api_key_file",
        skip_serializing_if = "Option::is_none"
    )]
    pub api_key_file: Option<String>,
    /// Or the key pushed by the hub for a channel bound to this runtime
    /// (`hub.gateway.configure`, 2.2-W1-08 / P10). Lives in memory only; it
    /// is never written to the routes file nor logged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// Catalog source id / channel this route came from (hub-managed routes).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    /// This channel is served by another runtime: forward the call through
    /// the hub relay with the agent's own session token instead of calling
    /// an upstream from here (`2.2-W1-08` / P10).
    #[serde(default, skip_serializing_if = "is_false")]
    pub relay_via_hub: bool,
    /// Agent facet for the hub relay path (`claude` | `dsh` | `codex`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_agent: Option<String>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// The gateway's routes file.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoutesConfig {
    /// Optional bearer token the gateway requires from its callers (the hub
    /// source key). Falls back to `BERRY_RUNNER_MODEL_GATEWAY_TOKEN`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(default)]
    pub routes: Vec<RouteConfig>,
}

impl RoutesConfig {
    /// Check every route before the gateway starts serving it.
    pub fn validate(&self) -> Result<(), String> {
        for route in &self.routes {
            if route.model.trim().is_empty() {
                return Err("a route has an empty model".to_string());
            }
            if ir::Protocol::parse(&route.upstream_protocol).is_none() {
                return Err(format!(
                    "route {} names unknown upstream_protocol {}",
                    route.model, route.upstream_protocol
                ));
            }
            if route.relay_via_hub {
                if route
                    .relay_agent
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or("")
                    .is_empty()
                {
                    return Err(format!("relay route {} names no agent", route.model));
                }
                if route
                    .source_id
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or("")
                    .is_empty()
                {
                    return Err(format!("relay route {} names no channel", route.model));
                }
                continue;
            }
            let url = reqwest::Url::parse(route.base_url.trim())
                .map_err(|_| format!("route {} has an invalid base_url", route.model))?;
            if !matches!(url.scheme(), "http" | "https") {
                return Err(format!(
                    "route {} base_url must be an http(s) URL",
                    route.model
                ));
            }
            if !url.username().is_empty() || url.password().is_some() {
                return Err(format!(
                    "route {} base_url must not carry credentials",
                    route.model
                ));
            }
        }
        Ok(())
    }

    pub fn load(path: &Path) -> Result<Self, String> {
        let raw =
            std::fs::read_to_string(path).map_err(|err| format!("{}: {err}", path.display()))?;
        let config: Self =
            serde_json::from_str(&raw).map_err(|err| format!("{}: {err}", path.display()))?;
        config
            .validate()
            .map_err(|err| format!("{}: {err}", path.display()))?;
        Ok(config)
    }

    /// The route for `model`: exact match first, then the longest `prefix*`,
    /// then `*`.
    pub fn route_for(&self, model: &str) -> Option<&RouteConfig> {
        let model = model.trim();
        if let Some(route) = self.routes.iter().find(|route| route.model == model) {
            return Some(route);
        }
        let mut best: Option<(&RouteConfig, usize)> = None;
        for route in &self.routes {
            if let Some(prefix) = route.model.strip_suffix('*')
                && model.starts_with(prefix)
                && best.is_none_or(|(_, len)| prefix.len() >= len)
            {
                best = Some((route, prefix.len()));
            }
        }
        best.map(|(route, _)| route)
            .or_else(|| self.routes.iter().find(|route| route.model == "*"))
    }

    /// Every configured model pattern (for `/v1/models` and logs).
    pub fn models(&self) -> Vec<String> {
        self.routes
            .iter()
            .map(|route| route.model.clone())
            .collect()
    }
}

fn is_loopback_bind(bind: &str) -> bool {
    let host = bind.trim();
    host.starts_with("127.")
        || host.starts_with("localhost:")
        || host.starts_with("[::1]")
        || host == "localhost"
        || host == "[::1]"
}

/// Whether a route's upstream API key is present (env var set or file
/// readable and non-empty) — for startup diagnostics only; never logs a key.
fn route_key_present(route: &RouteConfig) -> bool {
    if route
        .api_key
        .as_deref()
        .map(str::trim)
        .is_some_and(|key| !key.is_empty())
    {
        return true;
    }
    if let Some(name) = route.api_key_env.as_deref()
        && std::env::var(name)
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
    {
        return true;
    }
    if let Some(path) = route.api_key_file.as_deref()
        && std::fs::read_to_string(path)
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
    {
        return true;
    }
    false
}

/// Start the embedded gateway beside the runner when the environment asks
/// for it (the default). Never blocks or fails the runner: a bind error is a
/// warning, and the rest of the runtime goes on.
pub fn spawn_in_background(state_dir: Option<&Path>) -> Option<std::sync::Arc<GatewayState>> {
    let bind = std::env::var("BERRY_RUNNER_MODEL_GATEWAY_BIND")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_BIND.to_string());
    if matches!(
        bind.to_ascii_lowercase().as_str(),
        "off" | "0" | "false" | "no"
    ) {
        tracing::info!("embedded model gateway disabled by BERRY_RUNNER_MODEL_GATEWAY_BIND");
        return None;
    }
    let routes_path = std::env::var("BERRY_RUNNER_MODEL_GATEWAY_ROUTES")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| state_dir.map(|dir| dir.join("model-gateway.json")))
        .or_else(|| {
            std::env::var("HOME").ok().map(|home| {
                PathBuf::from(home)
                    .join(".berry")
                    .join("model-gateway.json")
            })
        });
    let (config, origin) = match routes_path.as_deref() {
        Some(path) if path.exists() => match RoutesConfig::load(path) {
            Ok(config) => (config, path.display().to_string()),
            Err(err) => {
                tracing::warn!(error = %err, "embedded model gateway routes are invalid; starting with none");
                (RoutesConfig::default(), path.display().to_string())
            }
        },
        Some(path) => (
            RoutesConfig::default(),
            format!("{} (missing)", path.display()),
        ),
        None => (RoutesConfig::default(), "(no routes path)".to_string()),
    };
    let token = std::env::var("BERRY_RUNNER_MODEL_GATEWAY_TOKEN")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| config.token.clone());
    if !is_loopback_bind(&bind) && token.is_none() {
        tracing::warn!(
            bind = %bind,
            "embedded model gateway refuses a non-loopback bind without a token"
        );
        return None;
    }
    let missing_keys: Vec<&str> = config
        .routes
        .iter()
        .filter(|route| !route_key_present(route))
        .map(|route| route.model.as_str())
        .collect();
    if !missing_keys.is_empty() {
        tracing::warn!(routes = ?missing_keys, "embedded model gateway routes have no api key from their env/file");
    }
    let state = match GatewayState::new(config, token) {
        Ok(state) => {
            state.set_loopback(is_loopback_bind(&bind));
            std::sync::Arc::new(state)
        }
        Err(err) => {
            tracing::warn!(error = %err, "embedded model gateway could not start");
            return None;
        }
    };
    let route_count = state.routes_len();
    tracing::info!(
        bind = %bind,
        routes = route_count,
        routes_from = %origin,
        "embedded model gateway starting (Berry Agent Runtime)"
    );
    if route_count == 0 {
        tracing::warn!(
            routes_from = %origin,
            "embedded model gateway has no routes; every model call will return 404"
        );
    }
    let serve_state = state.clone();
    let port_file = std::env::var(crate::ab::GATEWAY_PORT_FILE_ENV)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var(crate::ab::RUN_DIR_ENV)
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .map(|dir| PathBuf::from(dir).join("gateway.port"))
        });
    tokio::spawn(async move {
        match serve_with_port_file(&bind, serve_state, port_file).await {
            Ok(()) => tracing::info!(bind = %bind, "embedded model gateway stopped"),
            Err(err) => {
                tracing::warn!(bind = %bind, error = %err, "embedded model gateway could not listen")
            }
        }
    });
    Some(state)
}

/// Parse a JSON value as `RoutesConfig` (tests/CLI).
pub fn routes_from_value(value: Value) -> Result<RoutesConfig, String> {
    let config: RoutesConfig = serde_json::from_value(value).map_err(|err| err.to_string())?;
    config.validate()?;
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn route_matching_prefers_exact_then_longest_prefix_then_wildcard() {
        let config = routes_from_value(json!({
            "routes": [
                {"model": "*", "upstream_protocol": "anthropic-messages", "base_url": "https://c", "api_key_env": "C"},
                {"model": "gemini-*", "upstream_protocol": "google-generative-ai", "base_url": "https://b", "api_key_env": "B"},
                {"model": "gemini-4-neon", "upstream_protocol": "openai-responses", "base_url": "https://a", "api_key_env": "A"}
            ]
        }))
        .unwrap();
        assert_eq!(
            config.route_for("gemini-4-neon").unwrap().base_url,
            "https://a"
        );
        assert_eq!(
            config.route_for("gemini-4-hydrogen").unwrap().base_url,
            "https://b"
        );
        assert_eq!(config.route_for("claude-x").unwrap().base_url, "https://c");
    }

    #[test]
    fn load_rejects_unknown_protocols_and_urls() {
        let dir = std::env::temp_dir().join(format!("berry-gw-routes-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("routes.json");
        std::fs::write(
            &path,
            r#"{"routes":[{"model":"m","upstream_protocol":"nope","base_url":"https://x"}]}"#,
        )
        .unwrap();
        assert!(RoutesConfig::load(&path).is_err());
        std::fs::write(
            &path,
            r#"{"routes":[{"model":"m","upstream_protocol":"responses","base_url":"not a url"}]}"#,
        )
        .unwrap();
        assert!(RoutesConfig::load(&path).is_err());
        std::fs::write(
            &path,
            r#"{"routes":[{"model":"m","upstream_protocol":"responses","base_url":"file:///etc/passwd"}]}"#,
        )
        .unwrap();
        assert!(
            RoutesConfig::load(&path).is_err(),
            "only http(s) upstreams are allowed"
        );
        std::fs::write(
            &path,
            r#"{"routes":[{"model":"m","upstream_protocol":"responses","base_url":"https://user:pass@x/v1"}]}"#,
        )
        .unwrap();
        assert!(
            RoutesConfig::load(&path).is_err(),
            "credentials must not be embedded in base_url"
        );
        std::fs::write(
            &path,
            r#"{"routes":[{"model":"m","upstream_protocol":"responses","base_url":"https://x/v1","api_key_env":"K"}]}"#,
        )
        .unwrap();
        assert_eq!(RoutesConfig::load(&path).unwrap().routes.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn loopback_detection() {
        assert!(is_loopback_bind("127.0.0.1:18790"));
        assert!(is_loopback_bind("[::1]:18790"));
        assert!(!is_loopback_bind("0.0.0.0:18790"));
    }
}
