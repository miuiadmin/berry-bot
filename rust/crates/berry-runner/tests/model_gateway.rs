//! The embedded Berry Agent Runtime model gateway (Track 3-B): protocol
//! conversion across Anthropic Messages, OpenAI Responses, Google Gemini and
//! Chat, streaming SSE shapes, tool calls, passthrough, auth and errors.

use std::sync::{Arc, Mutex};

use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::IntoResponse;
use axum::{Json, Router};
use berry_runner::model_gateway::{GatewayState, routes_from_value};
use bytes::Bytes;
use serde_json::{Value, json};

#[derive(Debug, Clone)]
struct Seen {
    path: String,
    headers: Vec<(String, String)>,
    body: Value,
}

type Log = Arc<Mutex<Vec<Seen>>>;
type Responder = Arc<dyn Fn(&Seen) -> (StatusCode, Value) + Send + Sync>;

async fn spawn_upstream(
    log: Log,
    responder: impl Fn(&Seen) -> (StatusCode, Value) + Send + Sync + 'static,
) -> String {
    let responder: Responder = Arc::new(responder);
    let app = Router::new()
        .fallback(
            move |State((log, responder)): State<(Log, Responder)>,
                  uri: Uri,
                  headers: HeaderMap,
                  body: Bytes| async move {
                let value: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                let seen = Seen {
                    path: uri.path().to_string(),
                    headers: headers
                        .iter()
                        .filter_map(|(name, value)| {
                            value
                                .to_str()
                                .ok()
                                .map(|v| (name.as_str().to_string(), v.to_string()))
                        })
                        .collect(),
                    body: value,
                };
                let response = responder(&seen);
                log.lock().unwrap().push(seen);
                (response.0, Json(response.1)).into_response()
            },
        )
        .layer(DefaultBodyLimit::max(64 * 1024 * 1024))
        .with_state((log, responder));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind upstream");
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://127.0.0.1:{port}")
}

async fn spawn_gateway(routes: Value, token: &str) -> String {
    let config = routes_from_value(routes).expect("routes");
    let state =
        Arc::new(GatewayState::new(config, Some(token.to_string())).expect("gateway state"));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind gateway");
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, berry_runner::model_gateway::router(state)).await;
    });
    format!("http://127.0.0.1:{port}")
}

fn header<'a>(seen: &'a Seen, name: &str) -> Option<&'a str> {
    seen.headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

#[tokio::test]
async fn anthropic_stream_converts_to_responses_upstream_with_tool_call_and_usage() {
    let log: Log = Arc::new(Mutex::new(Vec::new()));
    let upstream = spawn_upstream(log.clone(), |_seen| {
        (
            StatusCode::OK,
            json!({
                "id": "resp_up",
                "object": "response",
                "status": "completed",
                "model": "gpt-6.3-astra",
                "output": [
                    {"type": "message", "role": "assistant", "content": [
                        {"type": "output_text", "text": "Checking the weather."}
                    ]},
                    {"type": "function_call", "call_id": "call_weather", "name": "get_weather", "arguments": "{\"city\":\"Paris\"}"}
                ],
                "usage": {"input_tokens": 12, "output_tokens": 5, "input_tokens_details": {"cached_tokens": 2}}
            }),
        )
    })
    .await;
    let env_name = "BERRY_TEST_GW_KEY_A";
    // SAFETY: tests in this binary set disjoint env names before use.
    unsafe { std::env::set_var(env_name, "upstream-secret-a") };
    let gateway = spawn_gateway(
        json!({
            "token": "gateway-token",
            "routes": [
                {"model": "gpt-6.3-astra", "upstream_protocol": "openai-responses", "base_url": format!("{upstream}/v1"), "api_key_env": env_name}
            ]
        }),
        "gateway-token",
    )
    .await;
    let client = reqwest::Client::new();
    let response = client
        .post(format!("{gateway}/v1/messages?beta=true"))
        .header("x-api-key", "gateway-token")
        .json(&json!({
            "model": "gpt-6.3-astra",
            "max_tokens": 128,
            "stream": true,
            "system": "be brief",
            "messages": [{"role": "user", "content": "Weather in Paris?"}],
            "tools": [{
                "name": "get_weather",
                "description": "weather",
                "input_schema": {"type": "object", "properties": {"city": {"type": "string"}}}
            }]
        }))
        .send()
        .await
        .expect("gateway call");
    assert_eq!(response.status(), 200);
    let text = response.text().await.unwrap();
    assert!(text.contains("event: message_start"), "{text}");
    assert!(
        text.contains("\"input_tokens\":10"),
        "cached read split out: {text}"
    );
    assert!(text.contains("event: content_block_start"), "{text}");
    assert!(text.contains("\"type\":\"tool_use\""), "{text}");
    assert!(text.contains("input_json_delta"), "{text}");
    assert!(text.contains("\\\"city\\\":\\\"Paris\\\""), "{text}");
    assert!(text.contains("\"stop_reason\":\"tool_use\""), "{text}");
    assert!(text.contains("event: message_stop"), "{text}");

    let requests = log.lock().unwrap();
    assert_eq!(requests.len(), 1);
    let seen = &requests[0];
    assert_eq!(seen.path, "/v1/responses");
    assert_eq!(
        header(seen, "authorization"),
        Some("Bearer upstream-secret-a")
    );
    assert_eq!(seen.body["model"], "gpt-6.3-astra");
    assert_eq!(seen.body["instructions"], "be brief");
    assert_eq!(
        seen.body["stream"], true,
        "streaming conversion asks the upstream to stream"
    );
    assert_eq!(
        seen.body["input"][0]["content"][0]["text"],
        "Weather in Paris?"
    );
    assert_eq!(seen.body["tools"][0]["name"], "get_weather");
}

#[tokio::test]
async fn responses_stream_converts_to_gemini_upstream() {
    let log: Log = Arc::new(Mutex::new(Vec::new()));
    let upstream = spawn_upstream(log.clone(), |_seen| {
        (
            StatusCode::OK,
            json!({
                "candidates": [{
                    "content": {"role": "model", "parts": [{"text": "HELLO_GEMINI"}]},
                    "finishReason": "STOP"
                }],
                "usageMetadata": {"promptTokenCount": 6, "candidatesTokenCount": 2, "thoughtsTokenCount": 1}
            }),
        )
    })
    .await;
    let env_name = "BERRY_TEST_GW_KEY_B";
    unsafe { std::env::set_var(env_name, "upstream-secret-b") };
    let gateway = spawn_gateway(
        json!({
            "routes": [
                {"model": "gemini-4-*", "upstream_protocol": "google-generative-ai", "base_url": format!("{upstream}/v1beta"), "api_key_env": env_name}
            ]
        }),
        "gateway-token",
    )
    .await;
    let client = reqwest::Client::new();
    let response = client
        .post(format!("{gateway}/v1/responses"))
        .header("authorization", "Bearer gateway-token")
        .json(&json!({
            "model": "gemini-4-hydrogen",
            "stream": true,
            "store": false,
            "input": "Reply with exactly: HELLO_GEMINI"
        }))
        .send()
        .await
        .expect("gateway call");
    assert_eq!(response.status(), 200);
    let text = response.text().await.unwrap();
    assert!(text.contains("event: response.created"), "{text}");
    assert!(text.contains("response.output_text.delta"), "{text}");
    assert!(text.contains("HELLO_GEMINI"), "{text}");
    assert!(text.contains("event: response.completed"), "{text}");
    assert!(text.contains("\"input_tokens\":6"), "{text}");
    assert!(
        text.contains("\"output_tokens\":3"),
        "candidates+thoughts: {text}"
    );

    let requests = log.lock().unwrap();
    let seen = &requests[0];
    assert_eq!(
        seen.path,
        "/v1beta/models/gemini-4-hydrogen:streamGenerateContent"
    );
    assert_eq!(header(seen, "x-goog-api-key"), Some("upstream-secret-b"));
    assert_eq!(seen.body["contents"][0]["role"], "user");
    assert_eq!(
        seen.body["contents"][0]["parts"][0]["text"],
        "Reply with exactly: HELLO_GEMINI"
    );
}

#[tokio::test]
async fn gemini_request_converts_to_anthropic_and_passthrough_is_byte_exact() {
    let log: Log = Arc::new(Mutex::new(Vec::new()));
    let upstream = spawn_upstream(log.clone(), |seen| {
        if seen.path.ends_with("/messages") {
            (
                StatusCode::OK,
                json!({
                    "id": "msg_up",
                    "type": "message",
                    "role": "assistant",
                    "model": "claude-x",
                    "content": [{"type": "text", "text": "FROM_ANTHROPIC"}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 4, "output_tokens": 2}
                }),
            )
        } else {
            (StatusCode::NOT_FOUND, json!({"error": {"message": "no"}}))
        }
    })
    .await;
    let env_name = "BERRY_TEST_GW_KEY_C";
    unsafe { std::env::set_var(env_name, "upstream-secret-c") };
    let gateway = spawn_gateway(
        json!({
            "routes": [
                {"model": "claude-x", "upstream_protocol": "anthropic-messages", "base_url": format!("{upstream}/v1"), "api_key_env": env_name}
            ]
        }),
        "gateway-token",
    )
    .await;
    let client = reqwest::Client::new();
    // Gemini inbound (non-stream) -> Anthropic upstream (conversion).
    let response = client
        .post(format!("{gateway}/v1beta/models/claude-x:generateContent"))
        .header("x-goog-api-key", "gateway-token")
        .json(&json!({
            "contents": [{"role": "user", "parts": [{"text": "hi from gemini"}]}]
        }))
        .send()
        .await
        .expect("gemini call");
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    assert_eq!(
        body["candidates"][0]["content"]["parts"][0]["text"],
        "FROM_ANTHROPIC"
    );
    assert_eq!(body["usageMetadata"]["promptTokenCount"], 4);
    {
        let requests = log.lock().unwrap();
        let seen = &requests[0];
        assert_eq!(seen.path, "/v1/messages");
        assert_eq!(header(seen, "x-api-key"), Some("upstream-secret-c"));
        assert_eq!(
            seen.body["messages"][0]["content"][0]["text"],
            "hi from gemini"
        );
        assert_eq!(seen.body["stream"], false);
    }
    // Anthropic inbound -> Anthropic upstream: passthrough (same path/body).
    let response = client
        .post(format!("{gateway}/v1/messages"))
        .header("x-api-key", "gateway-token")
        .header("anthropic-beta", "context-1m-2025-08-07")
        .json(&json!({
            "model": "claude-x",
            "max_tokens": 8,
            "messages": [{"role": "user", "content": "same protocol"}]
        }))
        .send()
        .await
        .expect("passthrough call");
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["content"][0]["text"], "FROM_ANTHROPIC");
    {
        let requests = log.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[1].body["messages"][0]["content"], "same protocol");
        assert_eq!(
            header(&requests[1], "anthropic-beta"),
            Some("context-1m-2025-08-07"),
            "the beta header is passed through on the byte-transparent path too"
        );
    }
    // count_tokens estimates locally (200 with input_tokens).
    let count: Value = client
        .post(format!("{gateway}/v1/messages/count_tokens"))
        .header("x-api-key", "gateway-token")
        .json(
            &json!({"model": "claude-x", "messages": [{"role": "user", "content": "hello there"}]}),
        )
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(count["input_tokens"].as_i64().unwrap() > 0);
}

#[tokio::test]
async fn auth_routes_and_native_error_envelopes() {
    let log: Log = Arc::new(Mutex::new(Vec::new()));
    let upstream = spawn_upstream(log.clone(), |_| (StatusCode::OK, json!({}))).await;
    let env_name = "BERRY_TEST_GW_KEY_D";
    unsafe { std::env::set_var(env_name, "k") };
    let gateway = spawn_gateway(
        json!({"routes": [{"model": "m", "upstream_protocol": "openai-responses", "base_url": upstream, "api_key_env": env_name}]}),
        "gateway-token",
    )
    .await;
    let client = reqwest::Client::new();
    let health: Value = client
        .get(format!("{gateway}/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["service"], "berry-model-gateway");
    assert_eq!(health["routes"], 1);

    let models = client
        .get(format!("{gateway}/v1/models"))
        .send()
        .await
        .unwrap();
    assert_eq!(models.status(), 401, "the model list needs the token too");
    let models: Value = client
        .get(format!("{gateway}/v1/models"))
        .header("authorization", "Bearer gateway-token")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(models["data"][0]["id"], "m");

    let unauthorized = client
        .post(format!("{gateway}/v1/responses"))
        .json(&json!({"model": "m", "input": "hi"}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauthorized.status(), 401);
    let body: Value = unauthorized.json().await.unwrap();
    assert!(
        body["error"]["code"] == "gateway-unauthorized"
            || body["error"]["reasonCode"] == "gateway-unauthorized",
        "{body}"
    );

    let no_route = client
        .post(format!("{gateway}/v1/messages"))
        .header("x-api-key", "gateway-token")
        .json(&json!({"model": "unknown-model", "max_tokens": 8, "messages": [{"role": "user", "content": "hi"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(no_route.status(), 404);
    let body: Value = no_route.json().await.unwrap();
    assert_eq!(body["type"], "error", "Anthropic envelope: {body}");
    assert!(
        log.lock().unwrap().is_empty(),
        "no upstream call for refused requests"
    );
}

#[tokio::test]
async fn codex_relay_shape_and_chat_inbound_convert_through_anthropic_upstream() {
    let log: Log = Arc::new(Mutex::new(Vec::new()));
    let upstream = spawn_upstream(log.clone(), |_seen| {
        (
            StatusCode::OK,
            json!({
                "id": "msg_up",
                "type": "message",
                "role": "assistant",
                "model": "claude-x",
                "content": [{"type": "text", "text": "FROM_ANTHROPIC"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 7, "output_tokens": 3}
            }),
        )
    })
    .await;
    let env_name = "BERRY_TEST_GW_KEY_E";
    unsafe { std::env::set_var(env_name, "upstream-secret-e") };
    let gateway = spawn_gateway(
        json!({
            "token": "gateway-token",
            "routes": [{
                "model": "claude-x",
                "upstream_protocol": "anthropic-messages",
                "base_url": format!("{upstream}/v1"),
                "api_key_env": env_name
            }]
        }),
        "gateway-token",
    )
    .await;
    let client = reqwest::Client::new();

    // Codex talks to its hub relay, which ends in `/responses` with Bearer.
    let response = client
        .post(format!("{gateway}/responses?beta=true"))
        .header("authorization", "Bearer gateway-token")
        .header("anthropic-beta", "interleaved-thinking-2025-05-14")
        .json(&json!({
            "model": "claude-x",
            "stream": true,
            "input": [{"role": "user", "content": [{"type": "input_text", "text": "from codex"}]}],
            "tools": [{
                "type": "function",
                "name": "get_weather",
                "description": "weather",
                "parameters": {"type": "object"}
            }]
        }))
        .send()
        .await
        .expect("codex-shaped call");
    assert_eq!(response.status(), 200);
    let text = response.text().await.unwrap();
    assert!(text.contains("event: response.created"), "{text}");
    assert!(text.contains("response.output_text.delta"), "{text}");
    assert!(text.contains("FROM_ANTHROPIC"), "{text}");
    assert!(text.contains("event: response.completed"), "{text}");
    {
        let requests = log.lock().unwrap();
        let seen = &requests[0];
        assert_eq!(seen.path, "/v1/messages");
        assert_eq!(header(seen, "x-api-key"), Some("upstream-secret-e"));
        assert_eq!(
            header(seen, "anthropic-beta"),
            Some("interleaved-thinking-2025-05-14"),
            "Claude Code beta features survive the conversion path"
        );
        assert_eq!(seen.body["messages"][0]["content"][0]["text"], "from codex");
        assert_eq!(seen.body["tools"][0]["name"], "get_weather");
        assert_eq!(seen.body["stream"], true);
    }

    // OpenAI Chat Completions inbound, non-stream, same upstream.
    let response = client
        .post(format!("{gateway}/v1/chat/completions"))
        .header("authorization", "Bearer gateway-token")
        .json(&json!({
            "model": "claude-x",
            "messages": [
                {"role": "system", "content": "be brief"},
                {"role": "user", "content": "from chat"}
            ]
        }))
        .send()
        .await
        .expect("chat-shaped call");
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["choices"][0]["message"]["content"], "FROM_ANTHROPIC");
    assert_eq!(body["usage"]["prompt_tokens"], 7);
    assert_eq!(body["usage"]["completion_tokens"], 3);
    {
        let requests = log.lock().unwrap();
        assert_eq!(requests.len(), 2);
        let seen = &requests[1];
        assert_eq!(seen.path, "/v1/messages");
        assert_eq!(seen.body["system"], "be brief");
        assert_eq!(seen.body["messages"][0]["content"][0]["text"], "from chat");
    }
}

#[tokio::test]
async fn a_large_request_body_is_not_cut_at_axums_two_mib_default() {
    let log: Log = Arc::new(Mutex::new(Vec::new()));
    let upstream = spawn_upstream(log.clone(), |_seen| {
        (
            StatusCode::OK,
            json!({
                "id": "msg_big",
                "type": "message",
                "role": "assistant",
                "model": "claude-x",
                "content": [{"type": "text", "text": "OK"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1}
            }),
        )
    })
    .await;
    let env_name = "BERRY_TEST_GW_KEY_F";
    unsafe { std::env::set_var(env_name, "upstream-secret-f") };
    let gateway = spawn_gateway(
        json!({
            "token": "gateway-token",
            "routes": [{
                "model": "claude-x",
                "upstream_protocol": "anthropic-messages",
                "base_url": format!("{upstream}/v1"),
                "api_key_env": env_name
            }]
        }),
        "gateway-token",
    )
    .await;
    let big = "x".repeat(2_500_000);
    let response = reqwest::Client::new()
        .post(format!("{gateway}/v1/messages"))
        .header("x-api-key", "gateway-token")
        .json(&json!({
            "model": "claude-x",
            "max_tokens": 8,
            "messages": [{"role": "user", "content": [{"type": "text", "text": big}]}]
        }))
        .send()
        .await
        .expect("large call");
    assert_eq!(
        response.status(),
        200,
        "not 413 from the default body limit"
    );
    let requests = log.lock().unwrap();
    let seen = &requests[0];
    assert_eq!(
        seen.body["messages"][0]["content"][0]["text"]
            .as_str()
            .map(str::len),
        Some(2_500_000),
        "the whole body reached the upstream"
    );
}

#[tokio::test]
async fn streaming_conversion_errors_keep_status_and_gemini_schemas_are_lowercased() {
    let log: Log = Arc::new(Mutex::new(Vec::new()));
    let upstream = spawn_upstream(log.clone(), |seen| {
        if seen.body["model"] == "missing-model" {
            (
                StatusCode::NOT_FOUND,
                json!({"error": {"message": "no such model"}}),
            )
        } else {
            (
                StatusCode::OK,
                json!({
                    "id": "msg_up",
                    "type": "message",
                    "role": "assistant",
                    "model": "claude-x",
                    "content": [{"type": "text", "text": "OK"}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 2, "output_tokens": 1}
                }),
            )
        }
    })
    .await;
    let env_name = "BERRY_TEST_GW_KEY_G";
    unsafe { std::env::set_var(env_name, "upstream-secret-g") };
    let gateway = spawn_gateway(
        json!({
            "token": "gateway-token",
            "routes": [
                {"model": "claude-x", "upstream_protocol": "anthropic-messages", "base_url": format!("{upstream}/v1"), "api_key_env": env_name},
                {"model": "*", "upstream_protocol": "anthropic-messages", "base_url": format!("{upstream}/v1"), "api_key_env": env_name}
            ]
        }),
        "gateway-token",
    )
    .await;
    let client = reqwest::Client::new();

    // Gemini's uppercase tool schema is normalized before going to Anthropic.
    let response = client
        .post(format!(
            "{gateway}/v1beta/models/claude-x:streamGenerateContent?alt=sse"
        ))
        .header("x-goog-api-key", "gateway-token")
        .json(&json!({
            "contents": [{"role": "user", "parts": [{"text": "Weather in Paris?"}]}],
            "tools": [{"functionDeclarations": [{
                "name": "get_weather",
                "description": "weather",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {"city": {"type": "STRING"}},
                    "required": ["city"]
                }
            }]}]
        }))
        .send()
        .await
        .expect("gemini streaming call");
    assert_eq!(response.status(), 200);
    let text = response.text().await.unwrap();
    assert!(text.contains("\"text\":\"OK\""), "{text}");
    {
        let requests = log.lock().unwrap();
        let seen = &requests[0];
        assert_eq!(seen.body["tools"][0]["input_schema"]["type"], "object");
        assert_eq!(
            seen.body["tools"][0]["input_schema"]["properties"]["city"]["type"],
            "string"
        );
    }

    // Upstream 4xx on a streaming conversion stays a real HTTP error with the
    // caller's native JSON envelope (no 200 SSE error event).
    let response = client
        .post(format!("{gateway}/v1/responses"))
        .header("authorization", "Bearer gateway-token")
        .json(&json!({
            "model": "missing-model",
            "stream": true,
            "input": "hi"
        }))
        .send()
        .await
        .expect("responses streaming error call");
    assert_eq!(response.status(), 404);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"]["message"], "no such model");

    let response = client
        .post(format!(
            "{gateway}/v1beta/models/missing-model:streamGenerateContent?alt=sse"
        ))
        .header("x-goog-api-key", "gateway-token")
        .json(&json!({"contents": [{"role": "user", "parts": [{"text": "hi"}]}]}))
        .send()
        .await
        .expect("gemini streaming error call");
    assert_eq!(response.status(), 404);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"]["message"], "no such model");
}

#[tokio::test]
async fn anthropic_to_gemini_tool_result_carries_the_function_name_and_reads_sse() {
    let log: Log = Arc::new(Mutex::new(Vec::new()));
    // A streaming Gemini upstream URL returns SSE frames; prove the engine
    // handles real Gemini SSE as well as a JSON fallback.
    let sse_upstream = spawn_sse_upstream(log.clone(), vec![
        r#"data: {"candidates":[{"content":{"parts":[{"text":"It is "}]}}]}"#.to_string(),
        r#"data: {"candidates":[{"content":{"parts":[{"text":"sunny."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":11,"candidatesTokenCount":4}}"#.to_string(),
    ])
    .await;
    let env_name = "BERRY_TEST_GW_KEY_H";
    unsafe { std::env::set_var(env_name, "upstream-secret-h") };
    let gateway = spawn_gateway(
        json!({
            "token": "gateway-token",
            "routes": [{
                "model": "gemini-4-neon",
                "upstream_protocol": "google-generative-ai",
                "base_url": format!("{sse_upstream}/v1beta"),
                "api_key_env": env_name
            }]
        }),
        "gateway-token",
    )
    .await;
    let response = reqwest::Client::new()
        .post(format!("{gateway}/v1/messages?beta=true"))
        .header("x-api-key", "gateway-token")
        .header("anthropic-beta", "interleaved-thinking-2025-05-14")
        .json(&json!({
            "model": "gemini-4-neon",
            "max_tokens": 256,
            "stream": true,
            "messages": [
                {"role": "assistant", "content": [
                    {"type": "tool_use", "id": "gemini_call_0", "name": "get_weather", "input": {"city": "Paris"}}
                ]},
                {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "gemini_call_0", "content": "sunny"}
                ]}
            ],
            "tools": [{"name": "get_weather", "description": "w", "input_schema": {"type": "object"}}]
        }))
        .send()
        .await
        .expect("gemini streamed call");
    assert_eq!(response.status(), 200);
    let text = response.text().await.unwrap();
    let deltas: String = text
        .lines()
        .filter_map(|line| line.strip_prefix("data: "))
        .filter_map(|data| serde_json::from_str::<Value>(data).ok())
        .filter_map(|value| {
            value
                .pointer("/delta/text")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect();
    assert_eq!(deltas, "It is sunny.", "{text}");
    assert!(text.contains("event: message_stop"), "{text}");
    // The reused `log` sees the Gemini upstream body: the functionResponse
    // must name `get_weather`, not the synthesized tool id.
    let requests = log.lock().unwrap();
    let sent = requests.last().expect("upstream request");
    let contents = sent.body["contents"].as_array().unwrap();
    let last_parts = contents.last().unwrap()["parts"].as_array().unwrap();
    assert_eq!(
        last_parts[0]["functionResponse"]["name"], "get_weather",
        "a tool result from Anthropic is paired by name: {sent:?}"
    );
}

async fn spawn_sse_upstream(log: Log, frames: Vec<String>) -> String {
    let raw = frames.join("\n\n") + "\n\n";
    let app = Router::new()
        .fallback(
            move |axum::extract::State(log): axum::extract::State<Log>,
                  uri: Uri,
                  headers: HeaderMap,
                  body: Bytes| async move {
                let value: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                log.lock().unwrap().push(Seen {
                    path: uri.path().to_string(),
                    headers: headers
                        .iter()
                        .filter_map(|(name, value)| {
                            value
                                .to_str()
                                .ok()
                                .map(|v| (name.as_str().to_string(), v.to_string()))
                        })
                        .collect(),
                    body: value,
                });
                axum::response::Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", "text/event-stream")
                    .body(axum::body::Body::from(raw.clone()))
                    .unwrap()
            },
        )
        .with_state(log);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind sse upstream");
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://127.0.0.1:{port}")
}
