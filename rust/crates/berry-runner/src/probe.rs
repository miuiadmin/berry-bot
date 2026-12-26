//! `hub.probe`: try gateways from this machine with this machine's own keys
//! — the one Claude Code's settings hold for a gateway's address, and the
//! one a dsh route reads from the variable the catalog names. Nothing goes
//! up but what came of each try.

use std::time::Duration;

use berry_probe::Prober;
use berry_protocol::{ProbeModelSourcesRequest, ProbeModelSourcesResponse, ProbeSourceResults};
use futures_util::{StreamExt, stream};

/// How long one request to a gateway may take.
const TIMEOUT: Duration = Duration::from_secs(8);
/// Gateways tried at once.
const CONCURRENCY: usize = 4;

/// Answer a `hub.probe` request from this machine.
pub async fn probe(request: &ProbeModelSourcesRequest) -> ProbeModelSourcesResponse {
    let refs = crate::collect::dsh_credentials_path()
        .as_deref()
        .and_then(crate::collect::dsh_credential_refs);
    probe_with(request, &crate::collect::claude_settings_env(), |name| {
        key_value(name, refs.as_ref())
    })
    .await
}

/// [`probe`] over given settings, a dsh key being read with `dsh_key_of`.
pub async fn probe_with(
    request: &ProbeModelSourcesRequest,
    settings: &std::collections::BTreeMap<String, String>,
    dsh_key_of: impl Fn(&str) -> Option<String>,
) -> ProbeModelSourcesResponse {
    let prober = match Prober::new(TIMEOUT) {
        Ok(prober) => prober,
        Err(err) => {
            tracing::warn!(error = %err, "gateways cannot be probed from this machine");
            return ProbeModelSourcesResponse {
                results: request
                    .sources
                    .iter()
                    .map(|source| ProbeSourceResults {
                        id: source.id.clone(),
                        claude: berry_probe::skipped("not-asked"),
                        dsh: berry_probe::skipped("not-asked"),
                    })
                    .collect(),
            };
        }
    };
    let dsh_key_of = &dsh_key_of;
    let prober = &prober;
    // What each try needs, owned: the source, and this machine's keys for it.
    let targets: Vec<(berry_protocol::ProbeSource, Option<String>, Option<String>)> = request
        .sources
        .iter()
        .map(|source| {
            let claude_key = crate::model_launch::local_claude_key_in(
                settings,
                |name| std::env::var(name).ok(),
                &source.base_url,
            );
            let dsh_key = source.dsh_key_env.as_deref().and_then(dsh_key_of);
            (source.clone(), claude_key, dsh_key)
        })
        .collect();
    let results: Vec<ProbeSourceResults> = stream::iter(targets)
        .map(|(source, claude_key, dsh_key)| async move {
            let (claude, dsh) = tokio::join!(
                prober.probe(
                    &source.base_url,
                    claude_key.as_deref(),
                    source.probe_model.as_deref(),
                    berry_protocol::DSH_DEFAULT_PROTOCOL,
                ),
                prober.probe(
                    &source.base_url,
                    dsh_key.as_deref(),
                    source.probe_model.as_deref(),
                    source
                        .protocol
                        .as_deref()
                        .unwrap_or(berry_protocol::DSH_DEFAULT_PROTOCOL),
                ),
            );
            ProbeSourceResults {
                id: source.id.clone(),
                claude,
                dsh,
            }
        })
        .buffer_unordered(CONCURRENCY)
        .collect()
        .await;
    tracing::info!(sources = results.len(), "hub.probe answered");
    ProbeModelSourcesResponse { results }
}

/// The value of an environment variable the catalog named, from this
/// process or from dsh's credentials.
fn key_value(
    name: &str,
    refs: Option<&std::collections::BTreeMap<String, String>>,
) -> Option<String> {
    std::env::var(name)
        .ok()
        .or_else(|| refs.and_then(|refs| refs.get(name).cloned()))
        .filter(|value| !value.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::get;
    use serde_json::json;

    /// A gateway answering only to `machine-key`, with one model.
    async fn gateway() -> String {
        let router = Router::new().route(
            "/v1/models",
            get(|headers: HeaderMap| async move {
                let key = headers
                    .get("authorization")
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.strip_prefix("Bearer "));
                if key == Some("machine-key") {
                    axum::Json(json!({"data": [{"id": "glm-5.4"}]})).into_response()
                } else {
                    (StatusCode::UNAUTHORIZED, "no").into_response()
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        base
    }

    #[tokio::test]
    async fn a_gateway_is_tried_with_the_key_this_machine_holds_for_it() {
        let base = gateway().await;
        // Claude Code's key for that address, as the machine's settings hold it.
        let settings = std::collections::BTreeMap::from([
            ("ANTHROPIC_BASE_URL".to_string(), base.clone()),
            (
                "ANTHROPIC_AUTH_TOKEN".to_string(),
                "machine-key".to_string(),
            ),
        ]);
        assert_eq!(
            crate::model_launch::local_claude_key_in(&settings, |_| None, &base).as_deref(),
            Some("machine-key")
        );
        // Another address holds no key here.
        assert!(
            crate::model_launch::local_claude_key_in(
                &settings,
                |_| None,
                "https://other.example.com"
            )
            .is_none()
        );

        let settings = std::collections::BTreeMap::new();
        // Without a key held for it: skipped, not asked.
        let request = ProbeModelSourcesRequest {
            sources: vec![berry_protocol::ProbeSource {
                id: "src_aaaaaaaa".into(),
                base_url: base.clone(),
                ..Default::default()
            }],
        };
        let answer = probe_with(&request, &settings, |_| None).await;
        assert_eq!(answer.results.len(), 1);
        assert_eq!(answer.results[0].id, "src_aaaaaaaa");
        assert_eq!(
            (
                answer.results[0].claude.state.as_str(),
                answer.results[0].claude.reason_code.as_str()
            ),
            ("skipped", "no-key"),
            "nothing is asked without a key"
        );
        assert_eq!(
            (
                answer.results[0].dsh.state.as_str(),
                answer.results[0].dsh.reason_code.as_str()
            ),
            ("skipped", "no-key")
        );

        // A named variable with a value: dsh's side tries it.
        let request = ProbeModelSourcesRequest {
            sources: vec![berry_protocol::ProbeSource {
                id: "src_aaaaaaaa".into(),
                base_url: base.clone(),
                dsh_key_env: Some("DSH_KEY".into()),
                ..Default::default()
            }],
        };
        let answer = probe_with(&request, &settings, |name| {
            (name == "DSH_KEY").then(|| "machine-key".to_string())
        })
        .await;
        assert_eq!(
            (
                answer.results[0].dsh.state.as_str(),
                answer.results[0].dsh.reason_code.as_str()
            ),
            ("reachable", "ok")
        );
        assert_eq!(
            answer.results[0].dsh.listed_model_ids.as_deref(),
            Some(&["glm-5.4".to_string()][..])
        );
    }
}
