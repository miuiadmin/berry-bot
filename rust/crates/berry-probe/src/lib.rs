//! Asking a gateway whether it answers to a key, and what models it has.
//!
//! Shared by the hub — which holds the keys itself — and by a runner, which
//! holds its machine's. A probe never returns a key or a response body: only
//! what came of it.
//!
//! How a gateway is asked is what the old runner did (`probe.ts`): its model
//! list first, at the places gateways keep it (the root's own `/models` when
//! it ends in a version, `/v1/models`, `/models`, and the stripped root of
//! an Anthropic-style suffix), then — when it lists nothing and a model is
//! named to try — one token of that model in the route's protocol.

use std::time::{Duration, Instant};

use berry_protocol::ProbeResult;
use reqwest::header::{ACCEPT, AUTHORIZATION, HeaderMap, HeaderValue, USER_AGENT};

/// How long one request to a gateway may take.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(8);

const PROBE_USER_AGENT: &str = "berry-bot-model-probe";
const MAX_LISTED_MODELS: usize = 4000;
const MAX_MODEL_ID_LENGTH: usize = 256;

/// Compatibility path suffixes common on Anthropic-style proxy gateways
/// (DeepSeek `/anthropic`, DashScope `/apps/anthropic`): when the root's
/// own lists return 404, the stripped root's may answer.
const COMPAT_PATH_SUFFIXES: &[&str] = &[
    "/api/anthropic",
    "/apps/anthropic",
    "/anthropic",
    "/claudecode",
    "/coding",
];

/// new-api endpoint types that are never chat models.
const NON_CHAT_ENDPOINT_TYPES: &[&str] = &[
    "image-generation",
    "openai-video",
    "embeddings",
    "jina-rerank",
    "audio-speech",
    "audio-transcription",
];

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

    /// Ask `base_url` with `key` (in the way `protocol` carries it), and
    /// say what came of it. Without a key nothing is asked.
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
        let root = base_url.trim().trim_end_matches('/');
        let started = Instant::now();
        let elapsed = || started.elapsed().as_millis() as i64;

        // 1. The model list.
        let mut last_miss = 404u16;
        for url in models_candidate_urls(root, protocol) {
            match self.get(&url, key, protocol).await {
                Err(reason) => return unreachable_result(reason, elapsed()),
                Ok(response) => {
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
                    if (200..300).contains(&status) {
                        let text = response.text().await.unwrap_or_default();
                        let parsed = serde_json::from_str::<serde_json::Value>(&text).ok();
                        return match parsed.as_ref().and_then(extract_model_ids) {
                            Some(listed) => ProbeResult {
                                state: "reachable".into(),
                                reason_code: "ok".into(),
                                http_status: Some(status),
                                latency_ms: Some(elapsed()),
                                listed_model_ids: Some(listed),
                            },
                            None => ProbeResult {
                                state: "reachable".into(),
                                reason_code: "bad-response".into(),
                                http_status: Some(status),
                                latency_ms: Some(elapsed()),
                                ..Default::default()
                            },
                        };
                    }
                    if status != 404 && status != 405 {
                        return ProbeResult {
                            state: "reachable".into(),
                            reason_code: format!("http-{status}"),
                            http_status: Some(status),
                            latency_ms: Some(elapsed()),
                            ..Default::default()
                        };
                    }
                    last_miss = status;
                }
            }
        }

        // 2. Nothing listed: one token of a named model, when there is one.
        let Some(probe_model) = probe_model.filter(|model| !model.trim().is_empty()) else {
            return ProbeResult {
                state: "reachable".into(),
                reason_code: format!("http-{last_miss}"),
                http_status: Some(last_miss),
                latency_ms: Some(elapsed()),
                ..Default::default()
            };
        };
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

    async fn get(
        &self,
        url: &str,
        key: &str,
        protocol: &str,
    ) -> Result<reqwest::Response, &'static str> {
        self.http
            .get(url)
            .headers(auth_headers(key, protocol))
            .send()
            .await
            .map_err(|err| network_reason(&err))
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

/// The model-list addresses of a gateway root, most direct first.
pub fn models_candidate_urls(root: &str, protocol: &str) -> Vec<String> {
    let mut urls = Vec::new();
    let mut add = |url: String| {
        if !urls.contains(&url) {
            urls.push(url);
        }
    };
    if protocol == "google-generative-ai" {
        add(format!("{root}/models"));
        add(format!("{root}/v1beta/models"));
    } else if ends_in_version(root) {
        add(format!("{root}/models"));
    }
    add(format!("{root}/v1/models"));
    add(format!("{root}/models"));
    let lower = root.to_ascii_lowercase();
    for suffix in COMPAT_PATH_SUFFIXES {
        if lower.ends_with(suffix) && root.len() > suffix.len() {
            let stripped = root[..root.len() - suffix.len()].trim_end_matches('/');
            if !stripped.is_empty() {
                if *suffix == "/apps/anthropic" {
                    add(format!("{stripped}/compatible-mode/v1/models"));
                }
                add(format!("{stripped}/v1/models"));
                add(format!("{stripped}/models"));
            }
            break;
        }
    }
    urls
}

/// A root ending in a version segment (`…/v1`, `…/v1beta`): a dsh route's
/// usually does, and it lists at its own `/models`.
fn ends_in_version(root: &str) -> bool {
    let last = root.rsplit('/').next().unwrap_or(root);
    let Some(rest) = last.strip_prefix('v') else {
        return false;
    };
    let digits = rest.chars().take_while(char::is_ascii_digit).count();
    digits > 0 && rest[digits..].chars().all(|c| c.is_ascii_alphabetic())
}

/// The ids in a model-list answer, or `None` when it is none.
pub fn extract_model_ids(parsed: &serde_json::Value) -> Option<Vec<String>> {
    let entries = parsed
        .get("data")
        .or_else(|| parsed.get("models"))?
        .as_array()?;
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for entry in entries {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        if non_chat_only(entry) {
            continue;
        }
        let mut raw = entry
            .get("id")
            .or_else(|| entry.get("name"))
            .and_then(serde_json::Value::as_str);
        if let Some(value) = raw
            && let Some(stripped) = value.strip_prefix("models/")
        {
            // Gemini-style listings name a model "models/<id>".
            raw = Some(stripped);
        }
        let Some(raw) = raw
            .map(str::trim)
            .filter(|raw| !raw.is_empty() && raw.len() <= MAX_MODEL_ID_LENGTH)
        else {
            continue;
        };
        if seen.insert(raw.to_string()) {
            out.push(raw.to_string());
            if out.len() >= MAX_LISTED_MODELS {
                break;
            }
        }
    }
    Some(out)
}

/// A listing entry every endpoint type of which is not a chat model.
fn non_chat_only(entry: &serde_json::Map<String, serde_json::Value>) -> bool {
    let Some(types) = entry
        .get("supported_endpoint_types")
        .and_then(serde_json::Value::as_array)
    else {
        return false;
    };
    let types: Vec<&str> = types
        .iter()
        .filter_map(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .collect();
    !types.is_empty()
        && types
            .iter()
            .all(|value| NON_CHAT_ENDPOINT_TYPES.contains(&value.to_ascii_lowercase().as_str()))
}

/// The one-token request a gateway gets when it lists nothing.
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
            body: serde_json::json!({"model": model, "input": "hi", "max_output_tokens": 1}).to_string(),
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
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use serde_json::json;

    #[test]
    fn the_model_list_is_looked_for_where_gateways_keep_it() {
        assert_eq!(
            models_candidate_urls("https://gw.example.com", "anthropic-messages"),
            vec![
                "https://gw.example.com/v1/models",
                "https://gw.example.com/models"
            ]
        );
        // A route root that ends in a version lists at its own `/models`
        // first; the same address is asked once.
        assert_eq!(
            models_candidate_urls("https://gw.example.com/v1", "openai-responses"),
            vec![
                "https://gw.example.com/v1/models",
                "https://gw.example.com/v1/v1/models"
            ]
        );

        assert_eq!(
            models_candidate_urls("https://api.deepseek.com/anthropic", "anthropic-messages"),
            vec![
                "https://api.deepseek.com/anthropic/v1/models",
                "https://api.deepseek.com/anthropic/models",
                "https://api.deepseek.com/v1/models",
                "https://api.deepseek.com/models"
            ]
        );
        assert_eq!(
            models_candidate_urls("https://gw.example.com/v1beta", "google-generative-ai"),
            vec![
                "https://gw.example.com/v1beta/models",
                "https://gw.example.com/v1beta/v1beta/models",
                "https://gw.example.com/v1beta/v1/models"
            ]
        );
    }

    #[test]
    fn model_ids_are_read_from_either_listing_shape() {
        let listed = extract_model_ids(&json!({"data": [{"id": "a"}, {"id": "a"}, {"id": " "}, {"id": "x", "supported_endpoint_types": ["embeddings"]}, {"name": "b"}]})).unwrap();
        assert_eq!(listed, vec!["a".to_string(), "b".to_string()]);
        assert_eq!(
            extract_model_ids(&json!({"models": [{"name": "models/gemini-x"}]})).unwrap(),
            vec!["gemini-x".to_string()]
        );
        assert!(extract_model_ids(&json!({"object": "list"})).is_none());
    }

    /// A gateway answering only to `key`: it lists one model, answers one
    /// token of a model under `/quiet`, and refuses under `/plain`.
    async fn gateway(key: &'static str) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use axum::response::IntoResponse;
        use std::sync::{Arc, Mutex};
        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let router = Router::new()
            .route(
                "/v1/models",
                get(move |headers: HeaderMap| async move {
                    if headers
                        .get("x-api-key")
                        .and_then(|value| value.to_str().ok())
                        != Some(key)
                    {
                        (axum::http::StatusCode::UNAUTHORIZED, "no").into_response()
                    } else {
                        Json(json!({"data": [{"id": "glm-5.4"}]})).into_response()
                    }
                }),
            )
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
    async fn a_gateway_is_asked_with_its_key_and_answered_in_words() {
        let (base, seen) = gateway("upstream-key").await;
        let prober = Prober::new(Duration::from_secs(5)).unwrap();
        let reached = prober
            .probe(&base, Some("upstream-key"), None, "anthropic-messages")
            .await;
        assert_eq!(
            (reached.state.as_str(), reached.reason_code.as_str()),
            ("reachable", "ok")
        );
        assert_eq!(
            reached.listed_model_ids.as_deref(),
            Some(&["glm-5.4".to_string()][..])
        );
        assert_eq!(reached.http_status, Some(200));

        let refused = prober
            .probe(&base, Some("another-key"), None, "anthropic-messages")
            .await;
        assert_eq!(
            (refused.state.as_str(), refused.reason_code.as_str()),
            ("unauthorized", "http-401")
        );
        assert!(
            refused.listed_model_ids.is_none(),
            "nothing of a refusal is a listing"
        );

        assert_eq!(
            prober
                .probe(&base, None, None, "anthropic-messages")
                .await
                .reason_code,
            "no-key"
        );

        // A gateway that lists nothing gets one token of the named model.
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
        assert_eq!(
            seen.lock().unwrap().as_slice(),
            ["Bearer upstream-key".to_string()].as_slice()
        );
        let none = prober
            .probe(&quiet, Some("upstream-key"), None, "anthropic-messages")
            .await;
        assert_eq!(
            (none.state.as_str(), none.reason_code.as_str()),
            ("reachable", "http-404")
        );

        // One that refuses the key is unauthorized, whichever request is made.
        let plain = format!("{base}/plain");
        let refused = prober
            .probe(
                &plain,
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
        // A port nothing listens on.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let prober = Prober::new(Duration::from_secs(2)).unwrap();
        let result = prober
            .probe(&base, Some("k"), None, "anthropic-messages")
            .await;
        assert_eq!(result.state, "unreachable");
        assert!(
            matches!(result.reason_code.as_str(), "network" | "timeout"),
            "{}",
            result.reason_code
        );
    }
}
