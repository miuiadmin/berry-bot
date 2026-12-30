//! Track 3-A: Codex CLI per-turn model relay injection.
//!
//! Turns a Hub [`ModelLaunchPlan`] (`codex: Some(CodexLaunch)`) + [`RelayGrant`]
//! into per-turn child-process environment variables (`env_key = relay_token`)
//! and `thread/start|resume` JSON-RPC parameters (`modelProvider` + `config`)
//! without ever modifying `~/.codex/config.toml` or `~/.codex/auth.json`.

use std::collections::BTreeMap;

use berry_protocol::{ModelLaunchPlan, RelayGrant};
use serde_json::{Value, json};

/// Per-turn environment & JSON-RPC override injected into `codex app-server`.
#[derive(Debug, Clone, PartialEq)]
pub struct CodexRelayInjection {
    pub env: BTreeMap<String, String>,
    pub model_provider: String,
    pub model: String,
    pub config: Value,
}

/// Build the per-turn Codex relay injection when the Hub launch plan specifies
/// a managed Codex gateway (`!key_here` + matching `RelayGrant`). Returns
/// `None` when the session uses the machine's local `~/.codex` configuration.
pub fn build_codex_injection(
    plan: Option<&ModelLaunchPlan>,
    relay: Option<&RelayGrant>,
) -> Option<CodexRelayInjection> {
    let codex = plan?.codex.as_ref()?;
    if codex.key_here {
        return None;
    }
    let grant = relay?;
    let expected_scope = format!("codex:{}", codex.source_id);
    if !grant.sources.iter().any(|s| s == &expected_scope) {
        return None;
    }
    let relay_base = format!(
        "{}/codex/{}",
        grant.url_base.trim_end_matches('/'),
        codex.source_id
    );
    let mut env = BTreeMap::new();
    env.insert(codex.env_key.clone(), grant.token.clone());
    let mut providers = serde_json::Map::new();
    providers.insert(
        codex.provider_id.clone(),
        json!({
            "name": codex.provider_id,
            "base_url": relay_base,
            "wire_api": "responses",
            "env_key": codex.env_key,
            "requires_openai_auth": false,
            "supports_websockets": false,
        }),
    );
    let config = json!({
        "model_providers": providers,
    });
    Some(CodexRelayInjection {
        env,
        model_provider: codex.provider_id.clone(),
        model: codex.model.clone(),
        config,
    })
}

/// The model id Codex must send in `thread/start` and `turn/start`: the real
/// upstream model from a relay injection, never the picker's
/// `src_xxx:model` catalog value that names the gateway. Falls back to the
/// session's own model when the session runs on local Codex config.
pub fn effective_model<'a>(
    injection: Option<&'a CodexRelayInjection>,
    session_model: Option<&'a str>,
) -> Option<&'a str> {
    injection
        .map(|inj| inj.model.trim())
        .filter(|model| !model.is_empty())
        .or_else(|| {
            session_model
                .map(str::trim)
                .filter(|model| !model.is_empty())
        })
}

/// Apply a [`CodexRelayInjection`] onto `thread/start` or `thread/resume` params.
pub fn apply_to_thread_params(thread_params: &mut Value, injection: &CodexRelayInjection) {
    thread_params["modelProvider"] = json!(injection.model_provider);
    thread_params["config"] = injection.config.clone();
    if !injection.model.trim().is_empty() {
        thread_params["model"] = json!(injection.model);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::CodexLaunch;

    fn sample_plan(key_here: bool) -> ModelLaunchPlan {
        ModelLaunchPlan {
            catalog_revision: 1,
            model: Some("gpt-6.3-astra".into()),
            claude: None,
            dsh: None,
            codex: Some(CodexLaunch {
                source_id: "src_12345678".into(),
                base_url: "https://gw.example/v1".into(),
                model: "gpt-6.3-astra".into(),
                provider_id: "berry-12345678".into(),
                env_key: "BERRY_CODEX_KEY_12345678".into(),
                key_here,
            }),
        }
    }

    fn sample_grant() -> RelayGrant {
        RelayGrant {
            url_base: "https://berry.ucyy.cn/api/v1/relay".into(),
            token: "rel_secret_session_token".into(),
            sources: vec!["codex:src_12345678".into()],
            expires_at: 9_999_999_999_000,
        }
    }

    #[test]
    fn builds_per_turn_env_and_thread_params_without_touching_home_codex() {
        let plan = sample_plan(false);
        let grant = sample_grant();
        let inj = build_codex_injection(Some(&plan), Some(&grant)).expect("injection");
        assert_eq!(
            inj.env.get("BERRY_CODEX_KEY_12345678").map(String::as_str),
            Some("rel_secret_session_token")
        );
        let mut params = json!({"cwd": "/tmp/work"});
        apply_to_thread_params(&mut params, &inj);
        assert_eq!(params["modelProvider"], "berry-12345678");
        assert_eq!(params["model"], "gpt-6.3-astra");
        let prov = &params["config"]["model_providers"]["berry-12345678"];
        assert_eq!(
            prov["base_url"],
            "https://berry.ucyy.cn/api/v1/relay/codex/src_12345678"
        );
        assert_eq!(prov["wire_api"], "responses");
        assert_eq!(prov["env_key"], "BERRY_CODEX_KEY_12345678");
        assert_eq!(prov["requires_openai_auth"], false);
        assert_eq!(prov["supports_websockets"], false);
    }

    #[test]
    fn effective_model_strips_the_catalog_gateway_prefix_when_relayed() {
        let plan = sample_plan(false);
        let grant = sample_grant();
        let inj = build_codex_injection(Some(&plan), Some(&grant)).expect("injection");
        assert_eq!(
            effective_model(Some(&inj), Some("src_12345678:gpt-6.3-astra")),
            Some("gpt-6.3-astra"),
            "Codex must send the upstream model, not the picker's src:model value"
        );
        assert_eq!(
            effective_model(None, Some("gpt-6.3-astra")),
            Some("gpt-6.3-astra")
        );
        assert_eq!(effective_model(None, Some("  ")), None);
    }

    #[test]
    fn key_here_falls_back_to_local_codex_setup() {
        let plan = sample_plan(true);
        let grant = sample_grant();
        assert!(build_codex_injection(Some(&plan), Some(&grant)).is_none());
    }
}
