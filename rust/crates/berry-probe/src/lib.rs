//! Asking a gateway whether it answers to a key — connectivity only
//! (`2.2-W1-08` / P10): no model listing (never `/v1/models`), just one
//! token of a model the platform config already declared. A probe never
//! returns a key or a response body: only what came of it.
//!
//! Shared by the hub and by a runner, which holds its machine's keys.

use std::time::{Duration, Instant};

use berry_protocol::ProbeResult;
use reqwest::header::{ACCEPT, AUTHORIZATION, HeaderMap, HeaderValue, USER_AGENT};

/// How long one request to a gateway may take.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(8);

const PROBE_USER_AGENT: &str = "berry-bot-model-probe";

/// Sends the probes.
pub struct Prober {
    http: reqwest::Client,
}

impl Prober {
    /// A prober whose every request times out after `timeout` and follows
    /// no redirect (a gateway's answer is what is asked for).
    pub fn new(timeout: Duration) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|err| format!("probe http client: {err}"))?;
        Ok(Self { http })
    }

    /// Ask `base_url` with `key` (in the way `protocol` carries it) for one
    /// token of `probe_model`, and say what came of it. Without a key or a
    /// declared model nothing is asked.
    pub async fn probe(
        &self,
        base_url: &str,
        key: Option<&str>,
        probe_model: Option<&str>,
        protocol: &str,
    ) -> ProbeResult {
        let Some(key) = key.filter(|key| !key.trim().is_empty()) else {
            return skipped("no-key");
        };
        let Some(probe_model) = probe_model.map(str::trim).filter(|model| !model.is_empty()) else {
            return skipped("no-model");
        };
        let root = base_url.trim().trim_end_matches('/');
        let started = Instant::now();
        let elapsed = || started.elapsed().as_millis() as i64;
        let one = one_token_request(root, protocol, probe_model);
        let response = self
            .http
            .post(one.url)
            .headers(auth_headers(key, protocol))
            .header("content-type", "application/json")
            .body(one.body)
            .send()
            .await;
        let response = match response {
            Err(err) => return unreachable_result(network_reason(&err), elapsed()),
            Ok(response) => response,
        };
        let status = response.status().as_u16();
        if status == 401 || status == 403 {
            return ProbeResult {
                state: "unauthorized".into(),
                reason_code: format!("http-{status}"),
                http_status: Some(status),
                latency_ms: Some(elapsed()),
                ..Default::default()
            };
        }
        ProbeResult {
            state: "reachable".into(),
            reason_code: if (200..300).contains(&status) {
                "ok".into()
            } else {
                format!("http-{status}")
            },
            http_status: Some(status),
            latency_ms: Some(elapsed()),
            ..Default::default()
        }
    }
}

pub fn skipped(reason: &str) -> ProbeResult {
    ProbeResult {
        state: "skipped".into(),
        reason_code: reason.into(),
        ..Default::default()
    }
}

fn unreachable_result(reason: &str, latency_ms: i64) -> ProbeResult {
    ProbeResult {
        state: "unreachable".into(),
        reason_code: reason.into(),
        latency_ms: Some(latency_ms),
        ..Default::default()
    }
}

fn network_reason(err: &reqwest::Error) -> &'static str {
    if err.is_timeout() {
        "timeout"
    } else {
        "network"
    }
}

/// How a protocol's key travels: an anthropic-messages key in both
/// `authorization` and `x-api-key`, an OpenAI-protocol key as a bearer
/// token, a Google key as `x-goog-api-key`.
fn auth_headers(key: &str, protocol: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    let value = |text: &str| HeaderValue::from_str(text).ok();
    if let Some(value) = value(PROBE_USER_AGENT) {
        headers.insert(USER_AGENT, value);
    }
    if let Some(value) = value("application/json") {
        headers.insert(ACCEPT, value);
    }
    let bearer = || value(&format!("Bearer {key}"));
    match protocol {
        "google-generative-ai" => {
            if let Some(value) = bearer() {
                headers.insert(AUTHORIZATION, value);
            }
            if let Some(value) = value(key) {
                headers.insert("x-goog-api-key", value);
            }
        }
        "openai-responses" | "openai-completions" => {
            if let Some(value) = bearer() {
                headers.insert(AUTHORIZATION, value);
            }
        }
        _ => {
            if let Some(value) = bearer() {
                headers.insert(AUTHORIZATION, value);
            }
            if let Some(value) = value(key) {
                headers.insert("x-api-key", value);
            }
        }
    }
    headers
}

/// The one-token request a gateway gets.
struct OneToken {
    url: String,
    body: String,
}

fn one_token_request(root: &str, protocol: &str, probe_model: &str) -> OneToken {
    let model = serde_json::json!(probe_model);
    match protocol {
        "google-generative-ai" => OneToken {
            url: format!("{root}/models/{probe_model}:generateContent"),
            body: serde_json::json!({
                "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
                "generationConfig": {"maxOutputTokens": 1},
            })
            .to_string(),
        },
        "openai-responses" => OneToken {
            url: format!("{root}/responses"),
            body: serde_json::json!({"model": model, "input": "hi", "max_output_tokens": 1})
                .to_string(),
        },
        "openai-completions" => OneToken {
            url: format!("{root}/chat/completions"),
            body: serde_json::json!({"model": model, "messages": [{"role": "user", "content": "hi"}], "max_tokens": 1})
                .to_string(),
        },
        _ => OneToken {
            url: format!("{root}/v1/messages"),
            body: serde_json::json!({"model": model, "max_tokens": 1, "messages": [{"role": "user", "content": "hi"}]})
                .to_string(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::http::HeaderMap;
    use axum::routing::post;

    async fn gateway() -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use std::sync::{Arc, Mutex};
        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let router = Router::new()
            .route(
                "/quiet/v1/messages",
                post(move |headers: HeaderMap| {
                    log.lock().unwrap().push(
                        headers
                            .get("authorization")
                            .and_then(|value| value.to_str().ok())
                            .unwrap_or("")
                            .to_string(),
                    );
                    async { (axum::http::StatusCode::OK, "{}") }
                }),
            )
            .route(
                "/plain/v1/messages",
                post(|| async { (axum::http::StatusCode::FORBIDDEN, "") }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        (base, seen)
    }

    #[tokio::test]
    async fn a_gateway_is_probed_with_one_token_and_never_lists_models() {
        let (base, seen) = gateway().await;
        let prober = Prober::new(Duration::from_secs(5)).unwrap();
        let quiet = format!("{base}/quiet");
        let one = prober
            .probe(
                &quiet,
                Some("upstream-key"),
                Some("glm-5.4"),
                "anthropic-messages",
            )
            .await;
        assert_eq!(
            (
                one.state.as_str(),
                one.reason_code.as_str(),
                one.http_status
            ),
            ("reachable", "ok", Some(200))
        );
        assert!(one.listed_model_ids.is_none());
        assert_eq!(
            seen.lock().unwrap().as_slice(),
            ["Bearer upstream-key".to_string()].as_slice()
        );
        let none = prober
            .probe(&quiet, Some("upstream-key"), None, "anthropic-messages")
            .await;
        assert_eq!(
            (none.state.as_str(), none.reason_code.as_str()),
            ("skipped", "no-model")
        );
        assert_eq!(
            prober
                .probe(&base, None, Some("glm-5.4"), "anthropic-messages")
                .await
                .reason_code,
            "no-key"
        );
        let refused = prober
            .probe(
                &format!("{base}/plain"),
                Some("upstream-key"),
                Some("glm-5.4"),
                "anthropic-messages",
            )
            .await;
        assert_eq!(
            (refused.state.as_str(), refused.reason_code.as_str()),
            ("unauthorized", "http-403")
        );

        let mut headers = auth_headers("k", "google-generative-ai");
        assert_eq!(
            headers
                .get("x-goog-api-key")
                .and_then(|value| value.to_str().ok()),
            Some("k")
        );
        headers = auth_headers("k", "openai-responses");
        assert!(headers.get("x-api-key").is_none());
        assert_eq!(
            headers
                .get(AUTHORIZATION)
                .and_then(|value| value.to_str().ok()),
            Some("Bearer k")
        );
    }

    #[tokio::test]
    async fn a_gateway_that_cannot_be_reached_says_so() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let prober = Prober::new(Duration::from_secs(2)).unwrap();
        let result = prober
            .probe(&base, Some("k"), Some("glm-5.4"), "anthropic-messages")
            .await;
        assert_eq!(result.state, "unreachable");
        assert!(
            matches!(result.reason_code.as_str(), "network" | "timeout"),
            "{}",
            result.reason_code
        );
    }
}
