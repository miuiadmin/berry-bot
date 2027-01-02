//! The model relay end to end (MySQL + in-process hub + a fake gateway): a
//! machine's setup read through its runner, a session's launch plan and
//! relay token stated with its prompt, calls streamed to the gateway and
//! back, refusals, and the record of every call.

mod common;

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::Response;
use axum::routing::{any, get};
use axum::{Json, Router};
use base64::Engine as _;
use bytes::Bytes;
use common::*;
use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message as WsMessage;

const WAIT: Duration = Duration::from_secs(3);
/// Shaped like a legacy runner's machine id.
const HOME: &str = "11111111-2222-4333-8444-555555555555";
/// A modern Agent Runtime that takes pushed gateway routes (`2.2-W1-08`).
/// Sorts after [`HOME`] so machine-list assertions keep their order.
const RUNTIME: &str = "zzzzzzzz-2222-4333-8444-555555555555";
const GATEWAY_KEY: &str = "upstream-secret-key";

/// One request the fake gateway saw.
#[derive(Debug, Clone)]
struct Seen {
    method: String,
    uri: String,
    /// The two places a key can come in, as `name=value`.
    auth: Vec<String>,
    version: Option<String>,
    body: Vec<u8>,
}

fn auth_of(headers: &HeaderMap) -> Vec<String> {
    ["authorization", "x-api-key"]
        .iter()
        .filter_map(|name| {
            headers
                .get(*name)
                .and_then(|value| value.to_str().ok())
                .map(|value| format!("{name}={value}"))
        })
        .collect()
}

type Log = Arc<Mutex<Vec<Seen>>>;

fn seen(log: &Log) -> Vec<Seen> {
    log.lock().unwrap().clone()
}

/// A gateway that speaks the Anthropic Messages protocol: it answers only
/// to its own key, streams three events, lists two models, and has no
/// `count_tokens`.
fn gateway(key: &'static str, log: Log) -> Router {
    Router::new()
        .route("/v1/messages", any(messages))
        .route("/v1/models", get(models))
        .layer(DefaultBodyLimit::max(64 * 1024 * 1024))
        .with_state((key, log))
}

fn authorized(key: &str, headers: &HeaderMap) -> Option<String> {
    let auth = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let api_key = headers
        .get("x-api-key")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let given = auth.or(api_key);
    (given.as_deref() == Some(key) || given.as_deref() == Some(&format!("Bearer {key}")[..]))
        .then_some(given.unwrap_or_default())
}

async fn messages(
    State((key, log)): State<(&'static str, Log)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    log.lock().unwrap().push(Seen {
        method: method.to_string(),
        uri: uri.to_string(),
        auth: auth_of(&headers),
        version: headers
            .get("anthropic-version")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string),
        body: body.to_vec(),
    });
    if authorized(key, &headers).is_none() {
        return unauthorized();
    }
    if uri.path().ends_with("/count_tokens") {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"type":"error","error":{"type":"not_found_error","message":"no such interface"}})),
        )
            .into_response();
    }
    let events = [
        "event: message_start\ndata: {\"type\":\"message_start\"}\n\n",
        "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":\"hi\"}\n\n",
        "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
    ];
    let stream = futures_util::stream::iter(events)
        .enumerate()
        .then(|(index, event)| async move {
            if index > 0 {
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
            Ok::<_, Infallible>(Bytes::from(event))
        });
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "text/event-stream")
        .header("request-id", "req_gateway_1")
        .body(Body::from_stream(stream))
        .unwrap()
}

use axum::response::IntoResponse;

fn unauthorized() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({"type":"error","error":{"type":"authentication_error","message":"bad key"}})),
    )
        .into_response()
}

async fn models(State((key, log)): State<(&'static str, Log)>, headers: HeaderMap) -> Response {
    log.lock().unwrap().push(Seen {
        method: "GET".into(),
        uri: "/v1/models".into(),
        auth: auth_of(&headers),
        version: None,
        body: vec![],
    });
    if authorized(key, &headers).is_none() {
        return unauthorized();
    }
    Json(json!({"data":[{"id":"glm-5.4"},{"id":"glm-5.3-flash"}]})).into_response()
}

async fn spawn_gateway() -> (String, Log) {
    let log: Log = Arc::new(Mutex::new(Vec::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind gateway");
    let addr = listener.local_addr().expect("gateway addr");
    let app = gateway(GATEWAY_KEY, log.clone());
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    // Addressed as `0.0.0.0`, which connects to this host but is not a
    // machine's loopback address: the gateway counts as a remote one.
    (format!("http://0.0.0.0:{}", addr.port()), log)
}

/// Connect a runner that can have its setup read, answer the hub's
/// `hub.collect` with Claude Code pointing at `gateway`, and return the
/// socket (the prompt command will come next).
async fn connect_runner_with_setup(hub: &Hub, gateway: &str) -> Ws {
    connect_runner_as(hub, HOME, gateway).await
}

/// [`connect_runner_with_setup`], for machine `machine`.
async fn connect_runner_as(hub: &Hub, machine: &str, gateway: &str) -> Ws {
    connect_runner_with_claude(
        hub,
        machine,
        json!({
            "status": "managed",
            "baseUrl": gateway,
            "authEnvName": "ANTHROPIC_AUTH_TOKEN",
            "key": GATEWAY_KEY,
            "seats": {"ANTHROPIC_MODEL": "glm-5.4"}
        }),
    )
    .await
}

/// [`connect_runner_as`], answering the hub's `hub.collect` with `claude` as
/// the machine's Claude Code setup, and no dsh credential.
async fn connect_runner_with_claude(hub: &Hub, machine: &str, claude: Value) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    send_json(
        &mut ws,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": machine,
                "runnerVersion": "test-runner-0.1.0",
                "capabilities": {"agents": ["claude"], "modelSetup": true}
            }
        }),
    )
    .await;
    let resp = recv_response(&mut ws, "h1", WAIT)
        .await
        .expect("runner.hello response");
    assert!(resp.get("error").is_none(), "runner.hello failed: {resp}");

    // The hub asks for the machine's setup; the runner hands Claude Code's
    // setup up (never the other way).
    let mut ask = None;
    for _ in 0..5 {
        let frame = recv_json(&mut ws, WAIT).await.expect("a frame after hello");
        if frame["method"] == "hub.collect" {
            ask = Some(frame);
            break;
        }
    }
    let ask = ask.expect("the hub asks hub.collect");
    let id = ask["id"].clone();
    assert_eq!(
        ask["params"]["claude"], true,
        "Claude Code's setup is asked for"
    );
    send_json(
        &mut ws,
        &json!({
            "id": id,
            "result": {"claude": claude, "keyRefs": {}}
        }),
    )
    .await;
    ws
}

/// A modern runtime's gateway route as pushed by `hub.gateway.configure`.
#[derive(Clone)]
struct FakeRoute {
    base_url: String,
    api_key: Option<String>,
}

/// A fake Agent Runtime that advertises `gatewayRoutes` and carries every
/// `hub.relay_open` the hub hands it to the route pushed for its channel.
/// It stands in for the runner's embedded loopback gateway in tests that
/// exercise hub relay behaviour against a fake upstream gateway.
struct FakeRuntime {
    routes: Arc<Mutex<HashMap<String, FakeRoute>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for FakeRuntime {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl FakeRuntime {
    /// Wait until the hub has pushed `source_id` to this runtime's routes.
    async fn wait_route(&self, source_id: &str) {
        for _ in 0..100 {
            if self.routes.lock().unwrap().contains_key(source_id) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        panic!("runtime never received a gateway route for {source_id}");
    }
}

/// Connect [`RUNTIME`]: a runner with `gatewayRoutes`, answering collection
/// (unconfigured), probes (skipped), route pushes, and relay calls.
async fn connect_fake_runtime(hub: &Hub) -> FakeRuntime {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect fake runtime ws");
    send_json(
        &mut ws,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": RUNTIME,
                "runnerVersion": "test-runner-0.2.0",
                "capabilities": {
                    "agents": ["claude", "codex", "dsh"],
                    "modelSetup": true,
                    "gatewayRoutes": true
                },
                "relaysModelCalls": true
            }
        }),
    )
    .await;
    let routes: Arc<Mutex<HashMap<String, FakeRoute>>> = Arc::new(Mutex::new(HashMap::new()));
    let task_routes = routes.clone();
    let task = tokio::spawn(async move {
        let client = reqwest::Client::new();
        while let Some(Ok(message)) = ws.next().await {
            let WsMessage::Text(text) = message else {
                continue;
            };
            let Ok(frame) = serde_json::from_str::<Value>(text.as_str()) else {
                continue;
            };
            let Some(method) = frame["method"].as_str() else {
                continue;
            };
            let id = frame["id"].clone();
            match method {
                "hub.collect" => {
                    send_json(
                        &mut ws,
                        &json!({
                            "id": id,
                            "result": {
                                "claude": {"status": "unconfigured"},
                                "keyRefs": {}
                            }
                        }),
                    )
                    .await;
                }
                "hub.probe" => {
                    let sources = frame["params"]["sources"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default();
                    let results: Vec<Value> = sources
                        .iter()
                        .filter_map(|source| source["id"].as_str())
                        .map(|source| {
                            json!({
                                "id": source,
                                "claude": berry_probe::skipped("no-key"),
                                "dsh": berry_probe::skipped("no-key")
                            })
                        })
                        .collect();
                    send_json(&mut ws, &json!({"id": id, "result": {"results": results}})).await;
                }
                "hub.gateway.configure" => {
                    let mut next = HashMap::new();
                    if let Some(list) = frame["params"]["routes"].as_array() {
                        for route in list {
                            let (Some(source), Some(base)) =
                                (route["sourceId"].as_str(), route["baseUrl"].as_str())
                            else {
                                continue;
                            };
                            next.insert(
                                source.to_string(),
                                FakeRoute {
                                    base_url: base.to_string(),
                                    api_key: route["apiKey"].as_str().map(str::to_string),
                                },
                            );
                        }
                    }
                    let applied = next.len();
                    *task_routes.lock().unwrap() = next;
                    send_json(
                        &mut ws,
                        &json!({
                            "id": id,
                            "result": {
                                "runtimeId": frame["params"]["runtimeId"].clone(),
                                "revision": frame["params"]["revision"].clone(),
                                "applied": applied
                            }
                        }),
                    )
                    .await;
                }
                "hub.relay_open" => {
                    answer_relay_open(&mut ws, &client, &task_routes, &frame).await;
                }
                _ => {}
            }
        }
    });
    for _ in 0..100 {
        if hub
            .state
            .model_catalog
            .snapshot()
            .await
            .machines
            .iter()
            .any(|machine| machine.machine_id == RUNTIME)
        {
            return FakeRuntime { routes, task };
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    panic!("the fake runtime was never listed in the catalog");
}

/// Carry one `hub.relay_open` to the route pushed for its channel and stream
/// the gateway's answer back as `runner.relay_chunk` / `runner.relay_end`.
async fn answer_relay_open(
    ws: &mut Ws,
    client: &reqwest::Client,
    routes: &Arc<Mutex<HashMap<String, FakeRoute>>>,
    frame: &Value,
) {
    let id = frame["id"].clone();
    let params = &frame["params"];
    let call_id = params["callId"].as_str().unwrap_or_default().to_string();
    let url = params["url"].as_str().unwrap_or_default();
    let source = params["headers"]["x-berry-source-id"]
        .as_str()
        .unwrap_or_default();
    let route = routes.lock().unwrap().get(source).cloned();
    let Some(route) = route else {
        send_json(
            ws,
            &json!({
                "id": id,
                "error": {"code": "gateway-unreachable", "message": "no route for this channel"}
            }),
        )
        .await;
        return;
    };
    let parsed = reqwest::Url::parse(url).expect("runtime gateway url");
    let mut path = parsed.path().to_string();
    if let Some(query) = parsed.query() {
        path.push('?');
        path.push_str(query);
    }
    let base = route.base_url.trim_end_matches('/');
    let rel = path.trim_start_matches('/');
    let target = if base.ends_with("/v1") && (rel.starts_with("v1/") || rel == "v1") {
        let rest = rel.strip_prefix("v1").unwrap_or(rel);
        format!("{base}{rest}")
    } else {
        format!("{base}/{rel}")
    };
    let method =
        reqwest::Method::from_bytes(params["method"].as_str().unwrap_or("POST").as_bytes())
            .expect("method");
    let mut request = client.request(method, target);
    let headers = params["headers"].as_object().cloned().unwrap_or_default();
    for (name, value) in &headers {
        let Some(value) = value.as_str() else {
            continue;
        };
        let lower = name.to_ascii_lowercase();
        if lower.starts_with("x-berry-")
            || matches!(
                lower.as_str(),
                "host"
                    | "content-length"
                    | "connection"
                    | "authorization"
                    | "x-api-key"
                    | "x-goog-api-key"
            )
        {
            continue;
        }
        request = request.header(name.as_str(), value);
    }
    if let Some(key) = route.api_key.as_deref() {
        let token_place = ["authorization", "x-api-key", "x-goog-api-key"]
            .into_iter()
            .find(|name| headers.contains_key(*name))
            .unwrap_or("x-api-key");
        let value = if token_place == "authorization" {
            format!("Bearer {key}")
        } else {
            key.to_string()
        };
        request = request.header(token_place, value);
    }
    let body = if let Some(text) = params["body"].as_str() {
        text.as_bytes().to_vec()
    } else if let Some(b64) = params["bodyB64"].as_str() {
        base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap_or_default()
    } else if let Some(zstd_b64) = params["bodyZstdB64"].as_str() {
        let packed = base64::engine::general_purpose::STANDARD
            .decode(zstd_b64)
            .unwrap_or_default();
        zstd::stream::decode_all(&packed[..]).unwrap_or_default()
    } else {
        Vec::new()
    };
    match request.body(body).send().await {
        Ok(response) => {
            let status = response.status().as_u16();
            let mut response_headers = serde_json::Map::new();
            for (name, value) in response.headers() {
                if let Ok(value) = value.to_str() {
                    response_headers.insert(name.as_str().to_string(), json!(value));
                }
            }
            send_json(
                ws,
                &json!({
                    "id": id,
                    "result": {"status": status, "headers": response_headers}
                }),
            )
            .await;
            let mut stream = response.bytes_stream();
            while let Some(chunk) = stream.next().await {
                match chunk {
                    Ok(bytes) => {
                        for piece in bytes.chunks(48 * 1024) {
                            send_json(
                                ws,
                                &json!({
                                    "method": "runner.relay_chunk",
                                    "params": {
                                        "callId": call_id,
                                        "data": base64::engine::general_purpose::STANDARD.encode(piece)
                                    }
                                }),
                            )
                            .await;
                        }
                    }
                    Err(err) => {
                        send_json(
                            ws,
                            &json!({
                                "method": "runner.relay_failed",
                                "params": {"callId": call_id, "message": err.to_string()}
                            }),
                        )
                        .await;
                        return;
                    }
                }
            }
            send_json(
                ws,
                &json!({"method": "runner.relay_end", "params": {"callId": call_id}}),
            )
            .await;
        }
        Err(err) => {
            let code = if err.is_timeout() {
                "gateway-first-byte-timeout"
            } else {
                "gateway-unreachable"
            };
            send_json(
                ws,
                &json!({"id": id, "error": {"code": code, "message": err.to_string()}}),
            )
            .await;
        }
    }
}

/// Bind a catalog source to [`RUNTIME`] (owner action).
async fn bind_serving_runtime(client: &reqwest::Client, hub: &Hub, source_id: &str) {
    let response = client
        .patch(hub.url(&format!("/api/v1/model-catalog/sources/{source_id}")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"servingRuntimeId": RUNTIME}))
        .send()
        .await
        .expect("PATCH servingRuntimeId");
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    assert!(status.is_success(), "bind serving runtime failed: {text}");
}

/// Answer the hub's `hub.probe` asks the way a runner holding this gateway's
/// key does: probe every source the hub names from this machine, Claude Code
/// with the key it holds, dsh with none. (`answer_probes` reads frames until
/// it has answered `count` asks; a gateway a machine holds is probed on the
/// machine side now, not by the hub.)
async fn answer_probes(ws: &mut Ws, count: usize) {
    let prober = berry_probe::Prober::new(Duration::from_secs(3)).expect("prober");
    let mut answered = 0;
    while answered < count {
        let frame = recv_json(ws, Duration::from_secs(10))
            .await
            .expect("a frame while waiting to answer a probe");
        if frame["method"] != "hub.probe" {
            continue;
        }
        let sources = frame["params"]["sources"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut results = Vec::new();
        for source in sources {
            let id = source["id"].as_str().unwrap_or_default().to_string();
            let base_url = source["baseUrl"].as_str().unwrap_or_default();
            let probe_model = source["probeModel"].as_str();
            let claude = prober
                .probe(
                    base_url,
                    Some(GATEWAY_KEY),
                    probe_model,
                    berry_protocol::DSH_DEFAULT_PROTOCOL,
                )
                .await;
            results.push(json!({
                "id": id,
                "claude": claude,
                "dsh": berry_probe::skipped("no-key"),
            }));
        }
        send_json(
            ws,
            &json!({"id": frame["id"], "result": {"results": results}}),
        )
        .await;
        answered += 1;
    }
}

/// Store, as the importer does, a catalog of one gateway at `gateway` with a
/// model for Claude Code — brought over from another hub, where the machine
/// that holds its key still is: no key on this hub.
async fn store_gateway_nobody_holds_a_key_for(db: &common::TempDb, gateway: &str) {
    use berry_protocol::{CatalogSourceClaude, ModelCatalogModel, ModelCatalogSource};
    use berry_store::{CatalogModelRow, CatalogSourceRow, CatalogState};

    let stamp = db.store.next_catalog_stamp().await.expect("catalog stamp");
    db.store
        .upsert_catalog_sources(&[CatalogSourceRow {
            source: ModelCatalogSource {
                id: "src_office".into(),
                name: "office gateway".into(),
                base_url: gateway.to_string(),
                claude: Some(CatalogSourceClaude {
                    auth_env_name: "ANTHROPIC_AUTH_TOKEN".to_string(),
                    ..Default::default()
                }),
                ..Default::default()
            },
            api_key_enc: None,
            created_at: stamp,
            updated_at: stamp,
        }])
        .await
        .expect("store the gateway");
    db.store
        .upsert_catalog_models(&[CatalogModelRow {
            model: ModelCatalogModel {
                id: "m_office_glm".into(),
                source_id: "src_office".into(),
                model: "glm-5.4".into(),
                agents: vec!["claude".to_string()],
                shown_in_picker: true,
                ..Default::default()
            },
            created_at: stamp,
            updated_at: stamp,
        }])
        .await
        .expect("store the model");
    db.store
        .save_catalog_state(&CatalogState {
            revision: 16887,
            updated_at: stamp,
            disabled: false,
            ..Default::default()
        })
        .await
        .expect("store the catalog state");
}

async fn status(client: &reqwest::Client, hub: &Hub) -> Value {
    let resp = client
        .get(hub.url("/api/v1/model-catalog"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET model-catalog");
    assert_eq!(resp.status(), 200);
    resp.json().await.expect("catalog json")
}

/// The model catalog's status once it names sources, or as it is after
/// `WAIT` times ten: the wait is on what the test reads next.
async fn wait_for_sources(client: &reqwest::Client, hub: &Hub) -> Value {
    let deadline = tokio::time::Instant::now() + WAIT * 10;
    loop {
        let catalog = status(client, hub).await;
        if catalog["catalog"]["sources"]
            .as_array()
            .is_some_and(|sources| !sources.is_empty())
        {
            return catalog;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the catalog never named a source: {catalog}"
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

/// Wait until the catalog holds a gateway with a key, and return its id.
async fn wait_for_gateway(client: &reqwest::Client, hub: &Hub) -> String {
    for _ in 0..50 {
        let catalog = status(client, hub).await;
        if let Some(source) = catalog["catalog"]["sources"]
            .as_array()
            .and_then(|sources| sources.iter().find(|source| source["hasKey"] == true))
        {
            return source["id"].as_str().unwrap().to_string();
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    panic!(
        "the gateway never gained a key: {:?}",
        status(client, hub).await
    );
}

/// Wait until the catalog holds a second gateway with a key, and return its id.
async fn wait_for_second_gateway(client: &reqwest::Client, hub: &Hub) -> String {
    for _ in 0..50 {
        let catalog = status(client, hub).await;
        let with_key: Vec<&Value> = catalog["catalog"]["sources"]
            .as_array()
            .expect("sources")
            .iter()
            .filter(|source| source["hasKey"] == true)
            .collect();
        if with_key.len() == 2 {
            return with_key[1]["id"].as_str().unwrap().to_string();
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    panic!(
        "a second gateway never gained a key: {:?}",
        status(client, hub).await
    );
}

/// Wait until `machine`'s probes say Claude Code reaches `source`, and
/// return that view (a view is kept only once the machine's probes are over).
async fn wait_reachable(client: &reqwest::Client, hub: &Hub, machine: &str, source: &str) -> Value {
    for _ in 0..150 {
        let catalog = status(client, hub).await;
        if let Some(view) = catalog["machines"]
            .as_array()
            .expect("machines")
            .iter()
            .find(|entry| entry["machineId"] == machine)
            .and_then(|entry| entry["reachability"][source].as_object())
            .filter(|view| view["claude"]["state"] == "reachable")
        {
            return Value::Object(view.clone());
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    let catalog = status(client, hub).await;
    panic!(
        "Claude Code on {machine} never reached {source}: {}",
        catalog["machines"]
    );
}

/// Pick `model` for the session; its status and body.
async fn pick_model(
    client: &reqwest::Client,
    hub: &Hub,
    session_id: &str,
    model: &str,
) -> (reqwest::StatusCode, String) {
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/model")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"model": model}))
        .send()
        .await
        .expect("POST model");
    let status = resp.status();
    (status, resp.text().await.expect("the answer"))
}

async fn create_session(client: &reqwest::Client, hub: &Hub, agent: &str, model: &str) -> String {
    let resp = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": HOME, "agent": agent, "model": model, "cwd": "/tmp"}))
        .send()
        .await
        .expect("POST /sessions");
    assert!(resp.status().is_success());
    resp.json::<Value>().await.expect("session json")["session"]["id"]
        .as_str()
        .unwrap()
        .to_string()
}

#[tokio::test]
async fn a_session_reaches_its_gateway_through_the_relay_with_its_token() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let (gateway, log) = spawn_gateway().await;
    // The gateway is the hub's own (brought in from another hub): the
    // machine's settings are unconfigured, so it holds no key for it and a
    // session reaches it through the relay with the hub's sealed key.
    store_gateway_nobody_holds_a_key_for(&db, &gateway).await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();

    // The catalog holds the gateway, with no key on this hub yet.
    let empty = status(&client, &hub).await;
    assert_eq!(empty["disabled"], false);
    let source = &empty["catalog"]["sources"][0];
    assert_eq!(source["baseUrl"], gateway);
    assert_eq!(source["hasKey"], false);

    let mut runner =
        connect_runner_with_claude(&hub, HOME, json!({"status": "unconfigured"})).await;
    let source_id = "src_office".to_string();
    let key_path = format!("/api/v1/model-catalog/sources/{source_id}/key");
    let put = client
        .put(hub.url(&key_path))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"key": GATEWAY_KEY}))
        .send()
        .await
        .expect("PUT key");
    let put_status = put.status();
    let put_text = put.text().await.expect("PUT key body");
    assert!(put_status.is_success(), "{put_text}");
    let source_id = wait_for_gateway(&client, &hub).await;
    assert_eq!(source_id, "src_office");

    // The machine holds nothing: the hub keeps the key sealed (never shown),
    // and the machine record says unconfigured.
    let catalog = status(&client, &hub).await;
    let source = &catalog["catalog"]["sources"][0];
    assert_eq!(source["baseUrl"], gateway);
    assert_eq!(source["claude"]["authEnvName"], "ANTHROPIC_AUTH_TOKEN");
    assert!(source.get("apiKey").is_none(), "never a key on the page");
    assert_eq!(source["hasKey"], true);
    let machine = &catalog["machines"][0];
    assert_eq!(machine["machineId"], HOME);
    assert_eq!(machine["claude"]["status"], "unconfigured");
    assert_eq!(machine["holds"]["claude"], Value::Null);
    assert_eq!(machine["capable"], true);
    // Calls are served by the modern runtime the channel is bound to; the
    // hub never dials the gateway itself.
    let runtime = connect_fake_runtime(&hub).await;
    bind_serving_runtime(&client, &hub, &source_id).await;
    runtime.wait_route(&source_id).await;
    let models = catalog["catalog"]["models"].as_array().unwrap();
    assert!(
        models
            .iter()
            .any(|model| model["model"] == "glm-5.4" && model["shownInPicker"] == true),
        "the seeded model is in the catalog: {models:?}"
    );

    // Connectivity is probed with one token of a declared model; the
    // gateway's model list is never asked for (2.2-W1-08 / P10).
    for _ in 0..100 {
        if seen(&log)
            .iter()
            .any(|request| request.uri == "/v1/messages")
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert!(
        !seen(&log).iter().any(|request| request.uri == "/v1/models"),
        "discovery is gone; no model list is read: {:?}",
        seen(&log)
    );
    assert!(
        seen(&log)
            .iter()
            .any(|request| request.uri == "/v1/messages"),
        "connectivity probe sends one token of the declared model: {:?}",
        seen(&log)
    );

    // A session on the machine, and its prompt: the runner is told how the
    // agent reaches the model (the gateway's address, the seats, no key) and
    // given the session's relay token for exactly that gateway.
    let session_id = create_session(&client, &hub, "claude", "glm-5.4").await;
    let prompt = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "hello"}))
        .send()
        .await
        .expect("POST /prompt");
    assert_eq!(prompt.status(), 202);
    let command = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the prompt reaches the runner");
    let stated = &command["params"]["session"];
    let claude = &stated["modelLaunch"]["claude"];
    assert_eq!(claude["sourceId"], source_id);
    assert_eq!(claude["baseUrl"], gateway);
    assert_eq!(claude["keyHere"], false);
    assert_eq!(claude["model"], "glm-5.4");
    assert_eq!(claude["env"]["ANTHROPIC_MODEL"], "glm-5.4");
    let relay = &stated["relay"];
    let token = relay["token"].as_str().expect("a relay token").to_string();
    assert_eq!(relay["urlBase"], "https://hub.test/api/v1/relay");
    assert_eq!(relay["sources"], json!([format!("claude:{source_id}")]));
    assert!(
        !serde_json::to_string(&claude)
            .unwrap()
            .contains(GATEWAY_KEY)
    );

    // The agent's call: streamed to the gateway and back as it came, with
    // the gateway's key where the token was.
    let call = client
        .post(hub.url(&format!(
            "/api/v1/relay/claude/{source_id}/v1/messages?beta=true"
        )))
        .header("x-api-key", &token)
        .header("anthropic-version", "2023-06-01")
        .header("anthropic-beta", "prompt-caching-2024-07-31")
        .header("x-berry-relay-caps", "zstd")
        .body(
            json!({"model": "glm-5.4", "max_tokens": 16, "stream": true, "messages": []})
                .to_string(),
        )
        .send()
        .await
        .expect("relay call");
    assert_eq!(call.status(), 200);
    assert_eq!(
        call.headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("text/event-stream")
    );
    assert_eq!(
        call.headers()
            .get("request-id")
            .and_then(|v| v.to_str().ok()),
        Some("req_gateway_1")
    );
    let text = call.text().await.expect("the stream");
    assert!(
        text.contains("message_start")
            && text.contains("content_block_delta")
            && text.contains("message_stop"),
        "{text}"
    );
    let requests = seen(&log);
    let forwarded = requests
        .iter()
        .rev()
        .find(|r| r.uri.starts_with("/v1/messages"))
        .expect("forwarded");
    assert_eq!(forwarded.method, "POST");
    assert_eq!(forwarded.uri, "/v1/messages?beta=true");
    // The gateway's key went exactly where the caller had put the token.
    assert_eq!(forwarded.auth, vec!["x-api-key=upstream-secret-key"]);
    assert_eq!(forwarded.version.as_deref(), Some("2023-06-01"));
    let forwarded_body: Value = serde_json::from_slice(&forwarded.body).unwrap();
    assert_eq!(
        forwarded_body,
        json!({"model": "glm-5.4", "max_tokens": 16, "stream": true, "messages": []})
    );

    // The token works in the bearer place too, for any path of the gateway.
    let listed = client
        .get(hub.url(&format!("/api/v1/relay/claude/{source_id}/v1/models")))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .expect("relay GET");
    assert_eq!(listed.status(), 200);
    let list: Value = listed.json().await.expect("models json");
    assert_eq!(list["data"][0]["id"], "glm-5.4");
    let bearer = seen(&log)
        .into_iter()
        .rev()
        .find(|r| r.uri == "/v1/models")
        .expect("listed");
    assert_eq!(
        bearer.auth,
        vec!["authorization=Bearer upstream-secret-key"]
    );

    // What the gateway refuses comes back as it came.
    let missing = client
        .post(hub.url(&format!(
            "/api/v1/relay/claude/{source_id}/v1/messages/count_tokens"
        )))
        .header("authorization", format!("Bearer {token}"))
        .body("{}")
        .send()
        .await
        .expect("relay count_tokens");
    assert_eq!(missing.status(), 404);

    // Refusals: no token, an unknown token, a relay the token is not for,
    // and a body over the limit.
    let refusal = |response: reqwest::Response| async move {
        let status = response.status().as_u16();
        let body: Value = response.json().await.expect("an error body");
        (status, body)
    };
    let (code, body) = refusal(
        client
            .get(hub.url(&format!("/api/v1/relay/claude/{source_id}/v1/models")))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        (code, body["error"]["reasonCode"].as_str()),
        (401, Some("no-token"))
    );
    let (code, body) = refusal(
        client
            .get(hub.url(&format!("/api/v1/relay/claude/{source_id}/v1/models")))
            .header("authorization", "Bearer not-a-token")
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        (code, body["error"]["reasonCode"].as_str()),
        (401, Some("token-unknown"))
    );
    let (code, body) = refusal(
        client
            .post(hub.url(&format!("/api/v1/relay/dsh/{source_id}/v1/messages")))
            .header("authorization", format!("Bearer {token}"))
            .body("{}")
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        (code, body["error"]["reasonCode"].as_str()),
        (404, Some("gateway-unknown"))
    );
    let (code, body) = refusal(
        client
            .post(hub.url(&format!("/api/v1/relay/claude/{source_id}/v1/messages")))
            .header("authorization", format!("Bearer {token}"))
            .header("origin", "https://evil.test")
            .body("{}")
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        (code, body["error"]["reasonCode"].as_str()),
        (403, Some("origin-refused"))
    );
    let (code, body) = refusal(
        client
            .post(hub.url(&format!("/api/v1/relay/claude/{source_id}/v1/messages")))
            .header("authorization", format!("Bearer {token}"))
            .body(vec![b'x'; 32 * 1024 * 1024 + 1])
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        (code, body["error"]["reasonCode"].as_str()),
        (413, Some("body-too-large"))
    );

    // A caller that stops sending mid-body (connection broke, or the CLI
    // aborted) is the caller going away, not a malformed request for a
    // gateway to refuse: it must be recorded as a cancellation, never
    // `bad-request`.
    {
        use tokio::io::AsyncWriteExt;
        let addr = hub.http_base.trim_start_matches("http://").to_string();
        let mut raw = tokio::net::TcpStream::connect(&addr)
            .await
            .expect("raw connection");
        let head = format!(
            "POST /api/v1/relay/claude/{source_id}/v1/messages HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nx-api-key: {token}\r\nContent-Length: 4000\r\nConnection: close\r\n\r\n{{\"model\":\"glm-5.4\","
        );
        raw.write_all(head.as_bytes()).await.expect("partial body");
        // Half-close: the server sees the body end before Content-Length.
        raw.shutdown().await.expect("shutdown");
        let mut answer = Vec::new();
        use tokio::io::AsyncReadExt;
        let _ = raw.read_to_end(&mut answer).await;
    }

    // Every call is on record — with neither a key nor a token in it. A
    // record is written once its answer has gone out, so the last refusals
    // land a moment after their responses: read until all are there. (The
    // gateway's 404 to count_tokens is an optional miss — recorded "ok" with
    // reasonCode `optional-miss`, not a gateway error.)
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    let (calls, rows) = loop {
        let calls = client
            .get(hub.url("/api/v1/model-catalog/calls"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .expect("GET calls");
        let calls: Value = calls.json().await.expect("calls json");
        let rows = calls["calls"].as_array().unwrap().clone();
        let outcomes: Vec<&str> = rows
            .iter()
            .map(|row| row["end"].as_str().unwrap())
            .collect();
        let complete = ["ok", "refused"]
            .iter()
            .all(|wanted| outcomes.contains(wanted));
        if complete || tokio::time::Instant::now() > deadline {
            assert!(complete, "every outcome is on record: {outcomes:?}");
            break (calls, rows);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    // The broken-body call lands a moment after its connection closed.
    let broken_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let broken_row = loop {
        let calls: Value = client
            .get(hub.url("/api/v1/model-catalog/calls"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .expect("GET calls")
            .json()
            .await
            .expect("calls json");
        if let Some(row) = calls["calls"]
            .as_array()
            .and_then(|rows| {
                rows.iter()
                    .find(|row| row["reasonCode"] == "client-body-read-failed")
            })
            .cloned()
        {
            break row;
        }
        assert!(
            tokio::time::Instant::now() < broken_deadline,
            "a body read that broke is on record as client-body-read-failed"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    assert_eq!(broken_row["end"], "cancelled");
    assert_eq!(broken_row["gateway"], format!("claude:{source_id}"));
    assert!(
        !rows.iter().any(|row| row["reasonCode"] == "bad-request"),
        "a broken body is not a bad request"
    );
    // An answered call says when the gateway's first byte came — not later
    // than the call itself; one refused before any gateway was asked does not.
    let answered = rows
        .iter()
        .filter(|row| row["end"] == "ok" && row["bytesOut"].as_i64().unwrap_or(0) > 0)
        .collect::<Vec<_>>();
    assert!(
        !answered.is_empty(),
        "an answered call is on record: {rows:?}"
    );
    for row in &answered {
        let first = row["firstByteMs"]
            .as_i64()
            .unwrap_or_else(|| panic!("an answered call says when its first byte came: {row}"));
        assert!(first <= row["ms"].as_i64().unwrap(), "{row}");
    }
    // An answer with no body (count_tokens' 404) had no byte to time.
    assert!(
        rows.iter()
            .filter(|row| row["end"] == "ok" && row["bytesOut"].as_i64() == Some(0))
            .all(|row| row["firstByteMs"].is_null()),
        "an empty answer has no first byte: {rows:?}"
    );
    for row in rows.iter().filter(|row| row["end"] == "refused") {
        assert!(
            row["firstByteMs"].is_null(),
            "a refused call got no byte: {row}"
        );
    }
    let count_tokens = rows
        .iter()
        .find(|row| row["reasonCode"] == "optional-miss")
        .expect("the count_tokens 404 is recorded as an optional miss");
    assert_eq!(count_tokens["end"], "ok");
    assert_eq!(count_tokens["status"], 404);
    assert_eq!(calls["retainedDays"], 7);
    let ok = rows
        .iter()
        .find(|row| row["end"] == "ok" && row["model"] == "glm-5.4")
        .expect("the streamed call");
    assert_eq!(ok["sessionId"], session_id);
    assert_eq!(ok["caller"], HOME);
    assert_eq!(ok["gateway"], format!("claude:{source_id}"));
    assert_eq!(ok["model"], "glm-5.4");
    assert_eq!(ok["status"], 200);
    assert!(ok["bytesOut"].as_i64().unwrap() > 100);
    let text = serde_json::to_string(&calls).unwrap();
    assert!(
        !text.contains(&token) && !text.contains(GATEWAY_KEY),
        "never a key or a token in the record"
    );

    // The pickers list the machine's gateway's models, with the gateway.
    let models = client
        .get(hub.url(&format!("/api/v1/models?agent=claude&machine={HOME}")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET models");
    let models: Value = models.json().await.expect("models");
    assert_eq!(models["source"], "catalog");
    let glm: &Value = models["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|model| model["id"] == format!("{source_id}:glm-5.4"))
        .expect("the session's model");
    assert_eq!(glm["available"], true);
    assert_eq!(glm["sourceId"], source_id);

    // A pick of a gateway nobody holds a key for is refused with the reason.
    let refused_pick = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/model")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"model": "src_deadbeef:glm-5.4"}))
        .send()
        .await
        .expect("POST model");
    assert_eq!(refused_pick.status(), 409);
    let body: Value = refused_pick.json().await.expect("refusal");
    assert_eq!(body["error"]["code"], "model_unavailable");
    assert_eq!(body["reasonCode"], "no-key");

    // A model of the machine's gateway, with an effort, is stored as picked.
    let picked = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/model")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"model": format!("{source_id}:glm-5.3-flash"), "effort": "high"}))
        .send()
        .await
        .expect("POST model");
    assert_eq!(picked.status(), 200, "{:?}", picked.text().await);
    let session = client
        .get(hub.url(&format!("/api/v1/sessions/{session_id}")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET session");
    let session: Value = session.json::<Value>().await.expect("session")["session"].clone();
    assert_eq!(session["model"], format!("{source_id}:glm-5.3-flash"));
    assert_eq!(session["metadata"]["modelSourceId"], source_id);
    assert_eq!(session["metadata"]["modelReasoningEffort"], "high");

    // An archived session's tokens are withdrawn.
    let archived = client
        .patch(hub.url(&format!("/api/v1/sessions/{session_id}")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"status": "archived"}))
        .send()
        .await
        .expect("PATCH session");
    assert!(archived.status().is_success());
    let (code, body) = refusal(
        client
            .get(hub.url(&format!("/api/v1/relay/claude/{source_id}/v1/models")))
            .header("authorization", format!("Bearer {token}"))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        (code, body["error"]["reasonCode"].as_str()),
        (401, Some("token-unknown"))
    );

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn a_gateway_the_hub_has_no_key_for_is_refused_by_the_relay() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let (gateway, _log) = spawn_gateway().await;
    let mut config = test_config(None);
    // No secret: nothing the runner hands up can be sealed, so the hub
    // holds no key and the session reaches its gateway itself.
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let mut runner = connect_runner_with_setup(&hub, &gateway).await;
    // The catalog's sources come of the runner's setup, read after its hello
    // and stored a moment later: wait for them, not for the machine (which is
    // listed first) — on a busy runner of CI the two were two seconds apart.
    let catalog = wait_for_sources(&client, &hub).await;
    let source_id = catalog["catalog"]["sources"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(catalog["catalog"]["sources"][0]["hasKey"], false);

    let session_id = create_session(&client, &hub, "claude", "glm-5.4").await;
    let prompt = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "hello"}))
        .send()
        .await
        .expect("POST /prompt");
    assert_eq!(prompt.status(), 202);
    let command = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the prompt reaches the runner");
    let stated = &command["params"]["session"];
    assert_eq!(stated["modelLaunch"]["claude"]["sourceId"], source_id);
    assert_eq!(
        stated["modelLaunch"]["claude"]["keyHere"], true,
        "the machine holds the key: direct"
    );
    assert!(
        stated.get("relay").is_none(),
        "nothing goes through the hub"
    );

    hub.abort();
    db.cleanup().await;
}

/// A gateway no machine on this hub holds a key for — its catalog was
/// brought over from another hub, where the machine holding its key still is
/// — can have its key handed to the hub by hand: the hub keeps it sealed,
/// never reads it back, and any machine's sessions reach the gateway through
/// the relay. Forgetting the key takes that away.
#[tokio::test]
async fn a_key_handed_to_the_hub_by_hand_lets_a_machine_reach_a_gateway_nobody_holds_a_key_for() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let (gateway, log) = spawn_gateway().await;
    store_gateway_nobody_holds_a_key_for(&db, &gateway).await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    const SOURCE: &str = "src_office";

    // A machine of this hub, with nothing set up for the gateway.
    let mut runner =
        connect_runner_with_claude(&hub, HOME, json!({"status": "unconfigured"})).await;
    let catalog = status(&client, &hub).await;
    let source = catalog["catalog"]["sources"]
        .as_array()
        .expect("sources")
        .iter()
        .find(|source| source["id"] == SOURCE)
        .expect("the imported gateway");
    assert_eq!(source["hasKey"], false);

    // Its model cannot be picked: nobody here holds a key.
    let session_id = create_session(&client, &hub, "claude", "glm-5.4").await;
    let (refused_status, refused_text) = pick_model(&client, &hub, &session_id, "glm-5.4").await;
    assert_eq!(refused_status, 409, "nobody holds a key: {refused_text}");
    assert!(refused_text.contains("no-key"), "{refused_text}");

    // The key is handed to the hub — by the owner only, and never an empty one.
    let key_path = format!("/api/v1/model-catalog/sources/{SOURCE}/key");
    let stranger = client
        .put(hub.url(&key_path))
        .json(&json!({"key": GATEWAY_KEY}))
        .send()
        .await
        .expect("PUT key");
    assert_eq!(stranger.status(), 401);
    let bad = client
        .put(hub.url(&key_path))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"key": "  "}))
        .send()
        .await
        .expect("PUT key");
    assert_eq!(
        bad.status(),
        400,
        "an empty key is refused: {}",
        bad.text().await.unwrap()
    );
    let put = client
        .put(hub.url(&key_path))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"key": GATEWAY_KEY}))
        .send()
        .await
        .expect("PUT key");
    let put_status = put.status();
    let put_text = put.text().await.expect("PUT key body");
    assert!(put_status.is_success(), "{put_text}");
    assert_eq!(
        serde_json::from_str::<Value>(&put_text).unwrap(),
        json!({"ok": true, "sourceId": SOURCE, "hadKey": false, "hasKey": true})
    );
    assert!(
        !put_text.contains(GATEWAY_KEY),
        "never the key in the answer"
    );
    let catalog = status(&client, &hub).await;
    let source = catalog["catalog"]["sources"]
        .as_array()
        .expect("sources")
        .iter()
        .find(|source| source["id"] == SOURCE)
        .expect("the gateway");
    assert_eq!(source["hasKey"], true);
    assert!(source.get("apiKey").is_none(), "never a key on the page");
    assert!(
        !serde_json::to_string(&catalog)
            .unwrap()
            .contains(GATEWAY_KEY),
        "never the key anywhere on the page"
    );
    let runtime = connect_fake_runtime(&hub).await;
    bind_serving_runtime(&client, &hub, SOURCE).await;
    runtime.wait_route(SOURCE).await;

    // The model can be picked, and the prompt states a relay grant: the hub
    // holds the key, so the session reaches the gateway through it.
    let (picked_status, picked_text) = pick_model(&client, &hub, &session_id, "glm-5.4").await;
    assert_eq!(picked_status, 200, "{picked_text}");
    let prompt = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "hello"}))
        .send()
        .await
        .expect("POST /prompt");
    assert_eq!(prompt.status(), 202);
    let command = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the prompt reaches the runner");
    let stated = &command["params"]["session"];
    assert_eq!(stated["modelLaunch"]["claude"]["sourceId"], SOURCE);
    assert_eq!(stated["modelLaunch"]["claude"]["keyHere"], false);
    let relay = &stated["relay"];
    let token = relay["token"].as_str().expect("a relay token").to_string();
    assert_eq!(relay["sources"], json!([format!("claude:{SOURCE}")]));
    assert!(!serde_json::to_string(stated).unwrap().contains(GATEWAY_KEY));
    let call = client
        .post(hub.url(&format!(
            "/api/v1/relay/claude/{SOURCE}/v1/messages?beta=true"
        )))
        .header("x-api-key", &token)
        .header("anthropic-version", "2023-06-01")
        .body(
            json!({"model": "glm-5.4", "max_tokens": 16, "stream": true, "messages": []})
                .to_string(),
        )
        .send()
        .await
        .expect("relay call");
    assert_eq!(call.status(), 200, "through the hub, with its key");
    let text = call.text().await.expect("the stream");
    assert!(text.contains("message_stop"), "{text}");
    let forwarded = seen(&log)
        .into_iter()
        .rev()
        .find(|r| r.uri.starts_with("/v1/messages"))
        .expect("forwarded");
    assert_eq!(forwarded.auth, vec![format!("x-api-key={GATEWAY_KEY}")]);

    // The key is forgotten: the gateway is out of reach again from this hub.
    let forgotten = client
        .delete(hub.url(&key_path))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("DELETE key");
    let forgotten_status = forgotten.status();
    let forgotten_text = forgotten.text().await.expect("DELETE key body");
    assert!(forgotten_status.is_success(), "{forgotten_text}");
    assert_eq!(
        serde_json::from_str::<Value>(&forgotten_text).unwrap(),
        json!({"ok": true, "sourceId": SOURCE, "hadKey": true, "hasKey": false})
    );
    let catalog = status(&client, &hub).await;
    let source = catalog["catalog"]["sources"]
        .as_array()
        .expect("sources")
        .iter()
        .find(|source| source["id"] == SOURCE)
        .expect("the gateway");
    assert_eq!(source["hasKey"], false);
    let session_id = create_session(&client, &hub, "claude", "glm-5.4").await;
    let refused = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/model")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"model": "glm-5.4"}))
        .send()
        .await
        .expect("POST model");
    assert_eq!(refused.status(), 409, "refused again");

    hub.abort();
    db.cleanup().await;
}

/// A hub without a secret cannot seal a key: handing one is refused in words,
/// and nothing is kept.
#[tokio::test]
async fn a_key_handed_to_a_hub_without_a_secret_is_refused() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let (gateway, _log) = spawn_gateway().await;
    store_gateway_nobody_holds_a_key_for(&db, &gateway).await;
    let mut config = test_config(None);
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let _runner = connect_runner_with_claude(&hub, HOME, json!({"status": "unconfigured"})).await;
    let put = client
        .put(hub.url("/api/v1/model-catalog/sources/src_office/key"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"key": GATEWAY_KEY}))
        .send()
        .await
        .expect("PUT key");
    let put_status = put.status();
    let put_text = put.text().await.expect("PUT key body");
    assert_eq!(put_status, 409, "{put_text}");
    assert!(put_text.contains("no-secret"), "{put_text}");
    let catalog = status(&client, &hub).await;
    let source = catalog["catalog"]["sources"]
        .as_array()
        .expect("sources")
        .iter()
        .find(|source| source["id"] == "src_office")
        .expect("the gateway");
    assert_eq!(source["hasKey"], false);

    hub.abort();
    db.cleanup().await;
}

/// The importer writes the catalog's tables beside the hub (the old hub's
/// catalog is brought over while both run): the hub takes what was stored
/// since its own last write, and its own writes stay the newest.
#[tokio::test]
async fn a_catalog_stored_by_another_writer_is_taken_by_the_hub() {
    use berry_hub::model_catalog::ModelCatalog;
    use berry_hub::model_keys::KeyCipher;
    use berry_protocol::{CatalogSourceClaude, ModelCatalogSource};
    use berry_store::{CatalogSourceRow, CatalogState};
    use common::TempDb;

    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let cipher = Arc::new(KeyCipher::from_secret(Some("test-secret")));
    let catalog = ModelCatalog::new(db.store.clone(), cipher, None).unwrap();
    catalog.load_from_store().await.unwrap();
    assert!(catalog.snapshot().await.sources.is_empty());
    assert!(
        !catalog.reload_if_stored_newer().await.unwrap(),
        "nothing stored"
    );

    // What the importer does: rows, then a revision with a stamp past the stored one.
    let source = ModelCatalogSource {
        id: "src_aaaaaaaa".into(),
        name: "home".into(),
        base_url: "https://gw.example.com".into(),
        claude: Some(CatalogSourceClaude::default()),
        ..Default::default()
    };
    let stamp = db.store.next_catalog_stamp().await.unwrap();
    db.store
        .upsert_catalog_sources(&[CatalogSourceRow {
            source: source.clone(),
            api_key_enc: None,
            created_at: stamp,
            updated_at: stamp,
        }])
        .await
        .unwrap();
    db.store
        .save_catalog_state(&CatalogState {
            revision: 16887,
            updated_at: stamp,
            disabled: false,
            ..Default::default()
        })
        .await
        .unwrap();

    // The hub does not know until it looks.
    assert!(catalog.snapshot().await.sources.is_empty());
    assert!(
        catalog.reload_if_stored_newer().await.unwrap(),
        "a newer catalog is stored"
    );
    let snap = catalog.snapshot().await;
    assert_eq!(snap.sources.len(), 1);
    assert_eq!(snap.sources[0].source, source);
    assert_eq!(snap.revision, 16887);
    assert!(
        !catalog.reload_if_stored_newer().await.unwrap(),
        "nothing newer since"
    );

    // The hub's own change lands past the stored stamp: its memory leads the
    // store again, and the old revision is the floor.
    catalog
        .add_model("src_aaaaaaaa", "glm-5.4", Some("GLM 5.4"), None)
        .await
        .unwrap();
    let snap = catalog.snapshot().await;
    assert_eq!(snap.revision, 16888);
    assert!(
        snap.updated_at > stamp,
        "the hub's stamp is past the importer's"
    );
    let stored = db.store.catalog_state().await.unwrap().unwrap();
    assert_eq!(stored.updated_at, snap.updated_at);
    assert!(!catalog.reload_if_stored_newer().await.unwrap());

    // A later import is still seen after the hub's own write.
    let stamp = db.store.next_catalog_stamp().await.unwrap();
    db.store
        .save_catalog_state(&CatalogState {
            revision: 16889,
            updated_at: stamp,
            disabled: false,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(catalog.reload_if_stored_newer().await.unwrap());
    assert_eq!(catalog.snapshot().await.revision, 16889);

    // Switching the catalog off follows the same rule.
    catalog.disable().await.unwrap();
    let snap = catalog.snapshot().await;
    assert!(snap.disabled);
    assert!(snap.updated_at > stamp);
    assert!(!catalog.reload_if_stored_newer().await.unwrap());

    db.cleanup().await;
}

/// A catalog whose keys do not open under the configured secret must not
/// take the hub down: it is reported as broken, nothing can be changed in
/// it, and sessions go on without it.
#[tokio::test]
async fn a_catalog_that_cannot_be_read_is_reported_not_fatal() {
    use berry_hub::model_catalog::{ModelCatalog, plan::Purpose};
    use berry_hub::model_catalog_http;
    use berry_hub::model_keys::KeyCipher;
    use berry_protocol::ModelCatalogSource;
    use berry_store::{CatalogSourceRow, CatalogState};
    use common::TempDb;

    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    // Sealed under one secret...
    let sealing = KeyCipher::from_secret(Some("the-right-secret"));
    let sealed = sealing.seal(b"upstream-key").unwrap();
    let now = 1_700_000_000_000;
    db.store
        .upsert_catalog_sources(&[CatalogSourceRow {
            source: ModelCatalogSource {
                id: "src_aaaaaaaa".into(),
                name: "home".into(),
                base_url: "https://gw.example.com".into(),
                ..Default::default()
            },
            api_key_enc: Some(sealed),
            created_at: now,
            updated_at: now,
        }])
        .await
        .unwrap();
    db.store
        .save_catalog_state(&CatalogState {
            revision: 5,
            updated_at: now,
            disabled: false,
            ..Default::default()
        })
        .await
        .unwrap();

    // ...and read under another.
    let catalog = ModelCatalog::new(
        db.store.clone(),
        Arc::new(KeyCipher::from_secret(Some("another-secret"))),
        None,
    )
    .unwrap();
    catalog.load_from_store().await.expect("the hub starts");
    let snap = catalog.snapshot().await;
    let reason = snap.broken.clone().expect("broken");
    assert!(
        reason.contains("src_aaaaaaaa") && reason.contains("BERRY_SECRET_KEY"),
        "{reason}"
    );
    assert!(snap.sources.is_empty());
    let status = catalog.status(&[], &std::collections::HashSet::new()).await;
    assert_eq!(status.broken.as_deref(), Some(reason.as_str()));
    assert!(status.catalog.is_none());
    assert_eq!(status.disabled, Some(false));

    // Nothing can be changed in it, and a session gets no plan.
    let err = catalog
        .add_model("src_aaaaaaaa", "glm-5.4", None, None)
        .await
        .expect_err("refused");
    assert!(
        matches!(err, berry_hub::model_catalog::CatalogError::Unavailable(_)),
        "{err}"
    );
    let session = db
        .store
        .create_session(berry_store::NewSession {
            id: Some("11111111-1111-4111-8111-111111111111".into()),
            namespace: Some("default".into()),
            machine_id: Some("mac".into()),
            agent: Some("claude".into()),
            model: Some("glm-5.4".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    let (_, plan) = catalog
        .plan_for(&session, Purpose::Spawn, Some("glm-5.4"), None)
        .await;
    assert!(plan.launch.is_none(), "{plan:?}");

    // Nothing newer is stored: no look again.
    assert!(!catalog.reload_if_stored_newer().await.unwrap());
    // A later write is looked at again; it stays broken under this secret,
    // and the next look waits for the write after that.
    let stamp = db.store.next_catalog_stamp().await.unwrap();
    db.store
        .save_catalog_state(&CatalogState {
            revision: 6,
            updated_at: stamp,
            disabled: false,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(catalog.reload_if_stored_newer().await.unwrap());
    let snap = catalog.snapshot().await;
    assert_eq!(snap.revision, 6);
    assert!(snap.broken.is_some());
    assert!(!catalog.reload_if_stored_newer().await.unwrap());
    let _ = model_catalog_http::router();
    db.cleanup().await;
}

/// The settings page over the Rust hub: a machine never read is listed and
/// said so, a machine's gateways are probed for it once the hub holds a key,
/// and what cannot be done is refused in the page's own words.
#[tokio::test]
async fn a_machine_read_is_probed_at_once_and_the_others_for_what_it_brought() {
    const OTHER: &str = "99999999-8888-4777-8666-555555555555";
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let (first, _log) = spawn_gateway().await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let machine_of = |catalog: &Value, id: &str| {
        catalog["machines"]
            .as_array()
            .expect("machines")
            .iter()
            .find(|machine| machine["machineId"] == id)
            .cloned()
            .expect("the machine is listed")
    };

    // Read on its hello; probed at once on the machine itself (it holds its
    // gateway's key: direct), with the key the hub gained.
    let mut home = connect_runner_with_setup(&hub, &first).await;
    let first_id = wait_for_gateway(&client, &hub).await;
    answer_probes(&mut home, 1).await;
    let probe = wait_reachable(&client, &hub, HOME, &first_id).await;
    let first_checked = probe["checkedAt"].as_i64().expect("checked at");

    // Well within the ten minutes a probe is trusted, the page asks for this
    // machine to be probed again: it is, not found "not due".
    tokio::time::sleep(Duration::from_millis(5)).await;
    let request = client
        .post(hub.url(&format!("/api/v1/model-catalog/machines/{HOME}/probe")))
        .bearer_auth(CLIENT_TOKEN)
        .send();
    let (again, ()) = tokio::join!(request, answer_probes(&mut home, 1));
    let again = again.expect("probe");
    assert_eq!(again.status(), 200);
    let again: Value = again.json().await.expect("status");
    let again_checked = machine_of(&again, HOME)["reachability"][&first_id]["checkedAt"]
        .as_i64()
        .expect("checked at");
    assert!(
        again_checked > first_checked,
        "{again_checked} is not newer than {first_checked}: the machine was not probed again"
    );

    // A second machine comes with another gateway. Its read gains the hub
    // that gateway's key — and the first machine, probed a moment ago, is
    // asked about that gateway too, with the hub's key.
    let (second, _log) = spawn_gateway().await;
    let mut other = connect_runner_as(&hub, OTHER, &second).await;
    // Each machine is asked about the gateway it holds itself: HOME its own,
    // OTHER the second one. (The other gateway is the hub's to probe.)
    let ((), ()) = tokio::join!(answer_probes(&mut home, 1), answer_probes(&mut other, 1));
    let second_id = wait_for_second_gateway(&client, &hub).await;
    assert_ne!(second_id, first_id);
    wait_reachable(&client, &hub, HOME, &second_id).await;

    // The new machine itself: about both gateways.
    wait_reachable(&client, &hub, OTHER, &first_id).await;
    wait_reachable(&client, &hub, OTHER, &second_id).await;
}

#[tokio::test]
async fn the_settings_page_sees_what_a_machine_can_reach_and_is_refused_in_words() {
    use berry_store::MachineRegistration;
    const AWAY: &str = "22222222-3333-4444-8555-666666666666";
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let (gateway, _log) = spawn_gateway().await;
    db.store
        .register_machine(MachineRegistration {
            id: AWAY.into(),
            namespace: None,
            name: Some("Away".into()),
            runner_version: None,
            created_at: None,
        })
        .await
        .unwrap();
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let machine_of = |catalog: &Value, id: &str| {
        catalog["machines"]
            .as_array()
            .expect("machines")
            .iter()
            .find(|machine| machine["machineId"] == id)
            .cloned()
            .expect("the machine is listed")
    };

    // A machine the hub knows but never read: listed, by name, and said so.
    let catalog = status(&client, &hub).await;
    let away = machine_of(&catalog, AWAY);
    assert_eq!(away["name"], "Away");
    assert_eq!(away["online"], false);
    assert_eq!(away["collectedAt"], Value::Null);
    assert_eq!(
        away["claude"]["status"], "old-runner",
        "a runner that cannot be read"
    );
    assert_eq!(away["holds"]["claude"], Value::Null);

    let mut runner = connect_runner_with_setup(&hub, &gateway).await;
    let source_id = wait_for_gateway(&client, &hub).await;
    // The machine holds this gateway's key, so the hub asks the machine
    // itself to try it (a gateway a machine holds is probed there).
    answer_probes(&mut runner, 1).await;

    // Probed on its own once the hub held the key: the gateway is reachable
    // for Claude Code from this machine, and the page says so.
    let mut probe = Value::Null;
    for _ in 0..150 {
        let catalog = status(&client, &hub).await;
        let home = machine_of(&catalog, HOME);
        if let Some(view) = home["reachability"][&source_id].as_object()
            && !view.is_empty()
        {
            probe = Value::Object(view.clone());
            break;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert_eq!(
        (
            probe["claude"]["state"].as_str(),
            probe["claude"]["reasonCode"].as_str()
        ),
        (Some("reachable"), Some("ok")),
        "{probe}"
    );
    assert!(probe["checkedAt"].is_i64());
    assert_eq!(
        probe["dsh"]["state"], "skipped",
        "the gateway serves no dsh"
    );

    // The page's own asks: to probe again, and to discover.
    let request = client
        .post(hub.url(&format!("/api/v1/model-catalog/machines/{HOME}/probe")))
        .bearer_auth(CLIENT_TOKEN)
        .send();
    let (again, ()) = tokio::join!(request, answer_probes(&mut runner, 1));
    let again = again.expect("probe");
    assert_eq!(again.status(), 200);
    let again: Value = again.json().await.expect("status");
    assert_eq!(
        machine_of(&again, HOME)["reachability"][&source_id]["claude"]["state"],
        "reachable"
    );
    // Model discovery is gone: the old discover endpoint is not served
    // (2.2-W1-08 / P10) and the gateway's undeclared models never join.
    let found = client
        .post(hub.url(&format!(
            "/api/v1/model-catalog/sources/{source_id}/discover"
        )))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("discover");
    assert_eq!(found.status(), 404, "discovery endpoint is removed");
    let after = status(&client, &hub).await;
    assert!(
        after["catalog"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .all(|model| model["model"] != "glm-5.3-flash"),
        "undeclared models never join from a gateway listing"
    );

    // Refusals, in the page's words with what it shows beside: a gateway a
    // machine holds a key for, and a model a machine still uses.
    let refusal = |response: reqwest::Response| async move {
        let status = response.status().as_u16();
        let body: Value = response.json().await.expect("an error body");
        (status, body)
    };
    let (code, body) = refusal(
        client
            .delete(hub.url(&format!("/api/v1/model-catalog/sources/{source_id}")))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(code, 409);
    assert_eq!(body["error"]["code"], "gateway-in-use");
    assert_eq!(body["machines"], json!([HOME]), "{body}");
    assert_eq!(body["error"]["machines"], json!([HOME]));

    let catalog = status(&client, &hub).await;
    let seat = catalog["catalog"]["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|model| model["model"] == "glm-5.4")
        .cloned()
        .expect("the seat's model");
    assert_eq!(seat["origin"], "machine");
    let (code, body) = refusal(
        client
            .delete(hub.url(&format!(
                "/api/v1/model-catalog/models/{}",
                seat["id"].as_str().unwrap()
            )))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        (code, body["error"]["code"].as_str()),
        (409, Some("model-in-use"))
    );
    assert_eq!(body["machines"], json!([HOME]), "{body}");

    // A model added by hand, unticked, then added again: the same row, shown
    // again.
    let add = |body: Value| {
        let client = client.clone();
        let url = hub.url("/api/v1/model-catalog/models");
        async move {
            let response = client
                .post(url)
                .bearer_auth(CLIENT_TOKEN)
                .json(&body)
                .send()
                .await
                .expect("add model");
            assert_eq!(response.status(), 200);
            response.json::<Value>().await.expect("status")
        }
    };
    let first = add(json!({"sourceId": source_id, "model": "gpt-x", "name": "GPT X"})).await;
    let row_of = |catalog: &Value| {
        catalog["catalog"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|model| model["model"] == "gpt-x")
            .cloned()
            .expect("the added model")
    };
    let first_row = row_of(&first);
    assert_eq!(first_row["shownInPicker"], true);
    let id = first_row["id"].as_str().unwrap().to_string();
    let unticked = client
        .patch(hub.url(&format!("/api/v1/model-catalog/models/{id}")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"shownInPicker": false}))
        .send()
        .await
        .expect("untick");
    assert_eq!(unticked.status(), 200);
    let again = add(json!({"sourceId": source_id, "model": "gpt-x"})).await;
    let again_row = row_of(&again);
    assert_eq!(again_row["id"], id, "{again_row}");
    assert_eq!(again_row["shownInPicker"], true);
    assert_eq!(again_row["name"], "GPT X", "what was said before stays");

    // A machine that is away can be forgotten: not listed until it is back.
    let forgotten = client
        .delete(hub.url(&format!("/api/v1/model-catalog/machines/{AWAY}")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("forget");
    assert_eq!(forgotten.status(), 200);
    let catalog = status(&client, &hub).await;
    assert!(
        !catalog["machines"]
            .as_array()
            .unwrap()
            .iter()
            .any(|machine| machine["machineId"] == AWAY),
        "{catalog}"
    );
    // ...and it stays forgotten across a reload of the catalog.
    assert_forgotten_is_stored(&db, AWAY).await;
    let catalog = status(&client, &hub).await;
    assert!(
        !catalog["machines"]
            .as_array()
            .unwrap()
            .iter()
            .any(|machine| machine["machineId"] == AWAY)
    );

    db.cleanup().await;
}

/// What was forgotten is in the store, not only in the hub's memory: a hub
/// that loads the catalog anew lists the machine no more than the first.
async fn assert_forgotten_is_stored(db: &common::TempDb, machine_id: &str) {
    let catalog = berry_hub::model_catalog::ModelCatalog::new(
        db.store.clone(),
        Arc::new(berry_hub::model_keys::KeyCipher::from_secret(Some(
            "test-secret",
        ))),
        None,
    )
    .unwrap();
    catalog.load_from_store().await.unwrap();
    let forgotten = catalog.snapshot().await.forgotten.clone();
    assert!(forgotten.iter().any(|id| id == machine_id), "{forgotten:?}");
}

/// A minimal OpenAI Responses gateway for the Track 3-A2/3-C source tests:
/// records what it saw (method/path implicit, auth, header names, body) and
/// answers with one `response.completed` SSE event.
#[derive(Debug, Clone)]
struct ResponsesSeen {
    authorization: Option<String>,
    headers: Vec<String>,
    body: Vec<u8>,
}

async fn spawn_responses_gateway() -> (String, Arc<Mutex<Vec<ResponsesSeen>>>) {
    let seen: Arc<Mutex<Vec<ResponsesSeen>>> = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new()
        .route(
            "/v1/responses",
            any(
                |State(seen): State<Arc<Mutex<Vec<ResponsesSeen>>>>,
                 headers: HeaderMap,
                 body: Bytes| async move {
                    seen.lock().unwrap().push(ResponsesSeen {
                        authorization: headers
                            .get("authorization")
                            .and_then(|value| value.to_str().ok())
                            .map(str::to_string),
                        headers: headers
                            .keys()
                            .map(|name| name.as_str().to_string())
                            .collect(),
                        body: body.to_vec(),
                    });
                    let event = "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_test\",\"status\":\"completed\",\"usage\":{\"input_tokens\":11,\"output_tokens\":7,\"total_tokens\":18}}}\n\n";
                    Response::builder()
                        .status(200)
                        .header("content-type", "text/event-stream")
                        .header("x-berry-leak", "should-not-reach-caller")
                        .body(Body::from(event))
                        .unwrap()
                },
            ),
        )
        .with_state(seen.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind responses gateway");
    let addr = listener.local_addr().expect("responses gateway addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://0.0.0.0:{}", addr.port()), seen)
}

/// Track 3-A2/3-C: an owner-created Codex source is live in the picker and
/// its launch plan, reachable through the relay with the hub's sealed key;
/// disabling it withdraws it from the picker and refuses its existing token;
/// re-enabling and readdressing it clears the sealed key.
#[tokio::test]
async fn a_created_codex_source_is_live_and_disable_and_readdress_take_effect() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let (gateway, seen) = spawn_responses_gateway().await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let runtime = connect_fake_runtime(&hub).await;
    // Let this runtime's initial collection probe settle before a source
    // with a key exists, so probe traffic does not mix with call traffic.
    tokio::time::sleep(Duration::from_millis(150)).await;
    let create_path = "/api/v1/model-catalog/sources";
    let body = json!({
        "name": "responses-engine",
        "baseUrl": format!("{gateway}/v1"),
        "servingRuntimeId": RUNTIME,
        "codex": {"protocol": "openai-responses"},
        "models": ["gpt-6.3-astra"],
        "key": GATEWAY_KEY,
    });
    let anon = client
        .post(hub.url(create_path))
        .json(&body)
        .send()
        .await
        .expect("POST source");
    assert_eq!(anon.status(), 401);
    let created = client
        .post(hub.url(create_path))
        .bearer_auth(CLIENT_TOKEN)
        .json(&body)
        .send()
        .await
        .expect("POST source");
    let created_status = created.status();
    let created_text = created.text().await.expect("create body");
    assert!(created_status.is_success(), "{created_text}");
    assert!(
        !created_text.contains(GATEWAY_KEY),
        "never the key in the answer"
    );
    let catalog: Value = serde_json::from_str(&created_text).expect("catalog json");
    let source = catalog["catalog"]["sources"]
        .as_array()
        .expect("sources")
        .iter()
        .find(|source| source["name"] == "responses-engine")
        .expect("the created source");
    let source_id = source["id"].as_str().expect("source id").to_string();
    assert!(source_id.starts_with("src_"), "{source_id}");
    assert_eq!(source["hasKey"], true);
    assert_eq!(source["codex"]["protocol"], "openai-responses");
    assert!(source["claude"].is_null());
    let model_row = catalog["catalog"]["models"]
        .as_array()
        .expect("models")
        .iter()
        .find(|model| model["sourceId"] == source_id.as_str())
        .expect("the created model");
    assert_eq!(model_row["model"], "gpt-6.3-astra");
    assert_eq!(model_row["agents"], json!(["codex"]));
    assert_eq!(model_row["shownInPicker"], true);
    runtime.wait_route(&source_id).await;

    // Codex picker: the ticked model is offered as `src:model` and available.
    let picker: Value = client
        .get(hub.url(&format!("/api/v1/models?agent=codex&machine={HOME}")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET models")
        .json()
        .await
        .expect("models json");
    let row = picker["models"]
        .as_array()
        .expect("models")
        .iter()
        .find(|model| model["id"] == format!("{source_id}:gpt-6.3-astra"))
        .expect("the codex picker row");
    assert_eq!(row["group"], "codex");

    // Session plan: a Codex relay launch with no key anywhere in it.
    let mut runner = connect_runner(&hub, HOME).await;
    let session_id = create_session(
        &client,
        &hub,
        "codex",
        &format!("{source_id}:gpt-6.3-astra"),
    )
    .await;
    let prompt = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "hello"}))
        .send()
        .await
        .expect("POST /prompt");
    assert_eq!(prompt.status(), 202);
    let command = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the prompt reaches the runner");
    let stated = &command["params"]["session"];
    let launch = &stated["modelLaunch"]["codex"];
    assert_eq!(launch["sourceId"], source_id.as_str());
    assert_eq!(launch["model"], "gpt-6.3-astra");
    assert_eq!(launch["providerId"], format!("berry-{}", &source_id[4..]));
    assert_eq!(launch["keyHere"], false);
    let relay = &stated["relay"];
    let token = relay["token"].as_str().expect("relay token").to_string();
    assert_eq!(relay["sources"], json!([format!("codex:{source_id}")]));
    assert!(!serde_json::to_string(stated).unwrap().contains(GATEWAY_KEY));

    // Relay call: the gateway sees the real key and no x-berry-* header; its
    // answer drops x-berry-* headers before reaching the caller.
    let call = client
        .post(hub.url(&format!("/api/v1/relay/codex/{source_id}/responses")))
        .bearer_auth(&token)
        .header("x-berry-relay-injected", "evil")
        .header("x-berry-custom", "leak")
        .json(&json!({"model": "gpt-6.3-astra", "input": []}))
        .send()
        .await
        .expect("relay call");
    assert_eq!(call.status(), 200);
    assert!(
        call.headers().get("x-berry-leak").is_none(),
        "gateway x-berry-* headers must not reach the caller"
    );
    let call_body = call.text().await.expect("relay answer");
    assert!(call_body.contains("response.completed"), "{call_body}");
    {
        let requests = seen.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(
            requests[0].authorization.as_deref(),
            Some(format!("Bearer {GATEWAY_KEY}").as_str())
        );
        assert!(
            requests[0]
                .headers
                .iter()
                .all(|name| !name.starts_with("x-berry-")),
            "{:?}",
            requests[0].headers
        );
        assert!(String::from_utf8_lossy(&requests[0].body).contains("gpt-6.3-astra"));
    }

    // Disable: out of the picker, and the already-minted token is refused.
    let patched: Value = client
        .patch(hub.url(&format!("/api/v1/model-catalog/sources/{source_id}")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"disabled": true}))
        .send()
        .await
        .expect("PATCH disabled")
        .json()
        .await
        .expect("status json");
    assert_eq!(
        patched["catalog"]["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|source| source["id"] == source_id.as_str())
            .unwrap()["disabled"],
        true
    );
    let picker: Value = client
        .get(hub.url(&format!("/api/v1/models?agent=codex&machine={HOME}")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        picker["models"]
            .as_array()
            .unwrap()
            .iter()
            .all(|model| model["id"] != format!("{source_id}:gpt-6.3-astra")),
        "a disabled gateway leaves the picker: {picker}"
    );
    let refused = client
        .post(hub.url(&format!("/api/v1/relay/codex/{source_id}/responses")))
        .bearer_auth(&token)
        .json(&json!({"model": "gpt-6.3-astra", "input": []}))
        .send()
        .await
        .expect("relay while disabled");
    assert_eq!(refused.status(), 403);
    let refused_body: Value = refused.json().await.unwrap();
    let code = refused_body["error"]["code"]
        .as_str()
        .or_else(|| refused_body["error"]["reasonCode"].as_str());
    assert_eq!(code, Some("gateway-disabled"), "{refused_body}");
    assert_eq!(seen.lock().unwrap().len(), 1, "the gateway was not called");

    // Re-enable and readdress: the sealed key is cleared, and the relay says so.
    let readdressed: Value = client
        .patch(hub.url(&format!("/api/v1/model-catalog/sources/{source_id}")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"disabled": false, "baseUrl": format!("{gateway}/v2")}))
        .send()
        .await
        .expect("PATCH baseUrl")
        .json()
        .await
        .expect("status json");
    let source = readdressed["catalog"]["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|source| source["id"] == source_id.as_str())
        .unwrap();
    assert_eq!(source["hasKey"], false);
    assert!(
        !source["disabled"].as_bool().unwrap_or(false),
        "re-enabled source: {source}"
    );
    assert_eq!(source["baseUrl"], format!("{gateway}/v2"));
    let after = client
        .post(hub.url(&format!("/api/v1/relay/codex/{source_id}/responses")))
        .bearer_auth(&token)
        .json(&json!({"model": "gpt-6.3-astra", "input": []}))
        .send()
        .await
        .expect("relay after readdress");
    assert_eq!(after.status(), 503);
    let after_body: Value = after.json().await.unwrap();
    let code = after_body["error"]["code"]
        .as_str()
        .or_else(|| after_body["error"]["reasonCode"].as_str());
    assert_eq!(code, Some("gateway-no-key"), "{after_body}");
    assert_eq!(seen.lock().unwrap().len(), 1);
}

/// Helper: connect a runner that says it relays model calls for the hub.
async fn connect_relay_runner(hub: &Hub, machine: &str) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    send_json(
        &mut ws,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": machine,
                "runnerVersion": "test-runner-0.1.0",
                "capabilities": {"agents": ["codex"]},
                "relaysModelCalls": true
            }
        }),
    )
    .await;
    let resp = recv_response(&mut ws, "h1", WAIT)
        .await
        .expect("runner.hello response");
    assert!(resp.get("error").is_none(), "runner.hello failed: {resp}");
    ws
}

/// Track 3-C: an upstream error body's infrastructure details (GCP project
/// id, Vertex hostname) are scrubbed before the caller sees them.
#[tokio::test]
async fn an_upstream_error_body_is_scrubbed_before_the_caller_sees_it() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let app = Router::new().route(
        "/v1/responses",
        any(|| async {
            (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error": {
                        "type": "invalid_request_error",
                        "message": "HTTP request failed at https://aiplatform.googleapis.com/v1/projects/oppo-gcp-prod-159055/locations/global/chat: 400"
                    }
                })),
            )
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind error gateway");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let gateway = format!("http://0.0.0.0:{}", addr.port());
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let runtime = connect_fake_runtime(&hub).await;
    let created: Value = client
        .post(hub.url("/api/v1/model-catalog/sources"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "name": "leaky-engine",
            "baseUrl": format!("{gateway}/v1"),
            "servingRuntimeId": RUNTIME,
            "codex": {"protocol": "openai-responses"},
            "models": ["gpt-6.3-astra"],
            "key": GATEWAY_KEY,
        }))
        .send()
        .await
        .expect("create source")
        .json()
        .await
        .expect("status json");
    let source_id = created["catalog"]["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|source| source["name"] == "leaky-engine")
        .and_then(|source| source["id"].as_str())
        .expect("source id")
        .to_string();
    runtime.wait_route(&source_id).await;
    let mut runner = connect_runner(&hub, HOME).await;
    let session_id = create_session(
        &client,
        &hub,
        "codex",
        &format!("{source_id}:gpt-6.3-astra"),
    )
    .await;
    let prompt = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "hello"}))
        .send()
        .await
        .expect("POST /prompt");
    assert_eq!(prompt.status(), 202);
    let command = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt command");
    let token = command["params"]["session"]["relay"]["token"]
        .as_str()
        .expect("relay token")
        .to_string();
    let call = client
        .post(hub.url(&format!("/api/v1/relay/codex/{source_id}/responses")))
        .bearer_auth(&token)
        .json(&json!({"model": "gpt-6.3-astra", "input": []}))
        .send()
        .await
        .expect("relay call");
    assert_eq!(call.status(), 400);
    let body = call.text().await.expect("error body");
    assert!(!body.contains("oppo-gcp-prod-159055"), "{body}");
    assert!(!body.contains("aiplatform.googleapis.com"), "{body}");
    assert!(body.contains("projects/[redacted]"), "{body}");
    assert!(body.contains("[upstream-gateway]"), "{body}");
}

/// Track 3-C: a call timed out waiting for the first byte is answered 504
/// and not resent — the gateway already has it.
#[tokio::test]
async fn a_timed_out_call_is_not_resent_through_a_machine() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = hits.clone();
    let app = Router::new().route(
        "/v1/responses",
        any(move || {
            let counter = counter.clone();
            async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(400)).await;
                Response::builder()
                    .status(200)
                    .header("content-type", "text/event-stream")
                    .body(Body::from(
                        "event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n",
                    ))
                    .unwrap()
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind slow gateway");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let gateway = format!("http://0.0.0.0:{}", addr.port());
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    config.relay_first_byte_timeout_ms = 120;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let runtime = connect_fake_runtime(&hub).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    let created: Value = client
        .post(hub.url("/api/v1/model-catalog/sources"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "name": "slow-engine",
            "baseUrl": format!("{gateway}/v1"),
            "servingRuntimeId": RUNTIME,
            "codex": {"protocol": "openai-responses"},
            "models": ["gpt-6.3-astra"],
            "key": GATEWAY_KEY,
        }))
        .send()
        .await
        .expect("create source")
        .json()
        .await
        .expect("status json");
    let source_id = created["catalog"]["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|source| source["name"] == "slow-engine")
        .and_then(|source| source["id"].as_str())
        .expect("source id")
        .to_string();
    runtime.wait_route(&source_id).await;
    let mut runner = connect_relay_runner(&hub, HOME).await;
    let session_id = create_session(
        &client,
        &hub,
        "codex",
        &format!("{source_id}:gpt-6.3-astra"),
    )
    .await;
    let prompt = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "hello"}))
        .send()
        .await
        .expect("POST /prompt");
    assert_eq!(prompt.status(), 202);
    let command = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt command");
    let token = command["params"]["session"]["relay"]["token"]
        .as_str()
        .expect("relay token")
        .to_string();
    let call = client
        .post(hub.url(&format!("/api/v1/relay/codex/{source_id}/responses")))
        .bearer_auth(&token)
        .json(&json!({"model": "gpt-6.3-astra", "input": []}))
        .send()
        .await
        .expect("relay call");
    assert_eq!(call.status(), 504);
    let body: Value = call.json().await.expect("timeout body");
    let code = body["error"]["code"]
        .as_str()
        .or_else(|| body["error"]["reasonCode"].as_str());
    assert_eq!(code, Some("gateway-first-byte-timeout"), "{body}");
    // The gap to the 120 ms timeout: the session's machine got no relay_open
    // frame at all (the call went to the serving runtime once, not resent).
    if let Some(frame) = recv_json(&mut runner, Duration::from_millis(250)).await {
        assert_ne!(
            frame["method"], "hub.relay_open",
            "a sent call must not be handed to a machine: {frame}"
        );
    }
    assert_eq!(
        hits.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "the gateway must see exactly one request"
    );
}

async fn usage_gateway(
    State((hits, failing)): State<(
        Arc<std::sync::atomic::AtomicUsize>,
        Arc<std::sync::atomic::AtomicBool>,
    )>,
    _body: Bytes,
) -> Response {
    hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    if failing.load(std::sync::atomic::Ordering::SeqCst) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error": {"type": "server_error", "message": "boom"}})),
        )
            .into_response();
    }
    let event = "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_u\",\"status\":\"completed\",\"usage\":{\"input_tokens\":1000,\"output_tokens\":100}}}\n\n";
    Response::builder()
        .status(200)
        .header("content-type", "text/event-stream")
        .body(Body::from(event))
        .unwrap()
}

async fn poll_usage_calls(client: &reqwest::Client, hub: &Hub, expected: i64) {
    let mut last = Value::Null;
    for _ in 0..80 {
        let usage: Value = client
            .get(hub.url("/api/v1/model-catalog/usage?days=1"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .expect("GET usage")
            .json()
            .await
            .expect("usage json");
        let calls: i64 = usage["rows"]
            .as_array()
            .map(|rows| {
                rows.iter()
                    .filter_map(|row| row["calls"].as_i64())
                    .sum::<i64>()
            })
            .unwrap_or(0);
        if calls >= expected {
            return;
        }
        last = usage.clone();
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    let calls_json: Value = client
        .get(hub.url("/api/v1/model-catalog/calls"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    panic!("usage never reached {expected} calls; usage={last} calls={calls_json}");
}

/// Track 3-D: usage read from the provider stream lands on the audit row and
/// the daily aggregate, cost comes from the price table, a hard budget
/// refuses further calls with 429 + Retry-After, and the circuit breaker
/// opens after provider failures and closes after a successful half-open
/// probe.
#[tokio::test]
async fn usage_cost_budgets_and_the_provider_breaker_work_end_to_end() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let failing = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let app = Router::new()
        .route("/v1/responses", any(usage_gateway))
        .with_state((hits.clone(), failing.clone()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind usage gateway");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let gateway = format!("http://0.0.0.0:{}", addr.port());
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    config.relay_model_prices_json = Some(
        r#"{"gpt-6.3-astra":{"inputUsdPerMillion":1.0,"outputUsdPerMillion":10.0}}"#.to_string(),
    );
    config.relay_breaker_failures = 1;
    config.relay_breaker_cooldown_ms = 1_000;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let runtime = connect_fake_runtime(&hub).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    let created: Value = client
        .post(hub.url("/api/v1/model-catalog/sources"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "name": "usage-engine",
            "baseUrl": format!("{gateway}/v1"),
            "servingRuntimeId": RUNTIME,
            "codex": {"protocol": "openai-responses"},
            "models": ["gpt-6.3-astra"],
            "key": GATEWAY_KEY,
        }))
        .send()
        .await
        .expect("create source")
        .json()
        .await
        .expect("status json");
    let source_id = created["catalog"]["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|source| source["name"] == "usage-engine")
        .and_then(|source| source["id"].as_str())
        .expect("source id")
        .to_string();
    runtime.wait_route(&source_id).await;
    let mut runner = connect_runner(&hub, HOME).await;
    let session_id = create_session(
        &client,
        &hub,
        "codex",
        &format!("{source_id}:gpt-6.3-astra"),
    )
    .await;
    let prompt = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "hello"}))
        .send()
        .await
        .expect("POST /prompt");
    assert_eq!(prompt.status(), 202);
    let command = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt command");
    let token = command["params"]["session"]["relay"]["token"]
        .as_str()
        .expect("relay token")
        .to_string();
    let relay_url = hub.url(&format!("/api/v1/relay/codex/{source_id}/responses"));
    let call = |body: Value| {
        client
            .post(relay_url.clone())
            .bearer_auth(&token)
            .json(&body)
            .send()
    };

    // First call: usage + cost recorded (1000*1 micro + 100*10 micro = 2000).
    let first = call(json!({"model": "gpt-6.3-astra", "input": []}))
        .await
        .expect("call 1");
    assert_eq!(first.status(), 200);
    let _ = first.text().await.unwrap();
    poll_usage_calls(&client, &hub, 1).await;
    let usage: Value = client
        .get(hub.url("/api/v1/model-catalog/usage?days=1"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let row = usage["rows"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["sourceId"] == source_id.as_str())
        .expect("usage row");
    assert_eq!(row["calls"], 1);
    assert_eq!(row["inputTokens"], 1000);
    assert_eq!(row["outputTokens"], 100);
    assert_eq!(row["costUsdMicros"], 2000);
    let calls: Value = client
        .get(hub.url("/api/v1/model-catalog/calls"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let audit = calls["calls"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["status"] == 200 && row["inputTokens"].as_i64() == Some(1000))
        .expect("audit row with usage");
    assert_eq!(audit["outputTokens"], 100);
    assert_eq!(audit["costUsdMicros"], 2000);
    assert_eq!(audit["usageSource"], "provider");

    // Budget validation + upsert (hard cap 2500 micro; 2000 spent).
    let bad = client
        .put(hub.url("/api/v1/model-catalog/budgets"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "scopeKind": "model", "scopeId": "gpt-6.3-astra", "windowKind": "day",
            "softUsdMicros": 3000, "hardUsdMicros": 2000
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), 400);
    let budgets: Value = client
        .put(hub.url("/api/v1/model-catalog/budgets"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "scopeKind": "model", "scopeId": "gpt-6.3-astra", "windowKind": "day",
            "hardUsdMicros": 2500
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let budget_id = budgets["budgets"][0]["id"].as_str().unwrap().to_string();
    assert_eq!(budgets["budgets"][0]["hardUsdMicros"], 2500);

    // Second call fits (spent 2000 < 2500) and adds another 2000.
    let second = call(json!({"model": "gpt-6.3-astra", "input": []}))
        .await
        .expect("call 2");
    assert_eq!(second.status(), 200);
    let _ = second.text().await.unwrap();
    poll_usage_calls(&client, &hub, 2).await;
    // Third call is refused before reaching the gateway.
    let third = call(json!({"model": "gpt-6.3-astra", "input": []}))
        .await
        .expect("call 3");
    assert_eq!(third.status(), 429);
    assert!(third.headers().get("retry-after").is_some());
    let third_body: Value = third.json().await.unwrap();
    let code = third_body["error"]["code"]
        .as_str()
        .or_else(|| third_body["error"]["reasonCode"].as_str());
    assert_eq!(code, Some("budget-exceeded"), "{third_body}");
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);

    // Lift the budget: calls go through again.
    let deleted: Value = client
        .delete(hub.url(&format!("/api/v1/model-catalog/budgets/{budget_id}")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(deleted["deleted"], true);
    let fourth = call(json!({"model": "gpt-6.3-astra", "input": []}))
        .await
        .expect("call 4");
    assert_eq!(fourth.status(), 200);
    let _ = fourth.text().await.unwrap();
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 3);

    // Breaker: a 500 opens it (threshold 1), the next call is refused without
    // touching the gateway; after the cooldown a half-open success closes it.
    failing.store(true, std::sync::atomic::Ordering::SeqCst);
    let failed = call(json!({"model": "gpt-6.3-astra", "input": []}))
        .await
        .expect("call 5");
    assert_eq!(failed.status(), 500);
    let _ = failed.text().await.unwrap();
    let refused = call(json!({"model": "gpt-6.3-astra", "input": []}))
        .await
        .expect("call 6");
    assert_eq!(refused.status(), 503);
    let refused_body: Value = refused.json().await.unwrap();
    let code = refused_body["error"]["code"]
        .as_str()
        .or_else(|| refused_body["error"]["reasonCode"].as_str());
    assert_eq!(code, Some("gateway-circuit-open"), "{refused_body}");
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 4);
    let health: Value = client
        .get(hub.url("/api/v1/model-catalog/health"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let source_health = health["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|source| source["sourceId"] == source_id.as_str())
        .expect("source health");
    assert_eq!(source_health["state"], "open");
    assert_eq!(source_health["consecutiveFailures"], 1);
    failing.store(false, std::sync::atomic::Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(1_050)).await;
    let probe = call(json!({"model": "gpt-6.3-astra", "input": []}))
        .await
        .expect("call 7");
    assert_eq!(probe.status(), 200);
    let _ = probe.text().await.unwrap();
    let after = call(json!({"model": "gpt-6.3-astra", "input": []}))
        .await
        .expect("call 8");
    assert_eq!(after.status(), 200);
    let _ = after.text().await.unwrap();
    let health: Value = client
        .get(hub.url("/api/v1/model-catalog/health"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let source_health = health["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|source| source["sourceId"] == source_id.as_str())
        .expect("source health");
    assert_eq!(source_health["state"], "closed");
    assert_eq!(source_health["consecutiveFailures"], 0);
}

/// A cleared sealed key must not come back after the hub reloads the catalog
/// from MySQL: DELETE /key and readdressing (which clears the key) both flip
/// `hasKey` inside the source record, so the upsert COALESCE kept the old
/// ciphertext unless the explicit key write also runs.
#[tokio::test]
async fn clearing_a_source_key_survives_a_catalog_reload() {
    use berry_hub::model_catalog::ModelCatalog;
    use berry_hub::model_keys::KeyCipher;
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let created: Value = client
        .post(hub.url("/api/v1/model-catalog/sources"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "name": "key-clear",
            "baseUrl": "http://0.0.0.0:91",
            "claude": {"authEnvName": "ANTHROPIC_AUTH_TOKEN"},
            "models": ["m1"],
            "key": GATEWAY_KEY
        }))
        .send()
        .await
        .expect("create source")
        .json()
        .await
        .expect("status json");
    let source_id = created["catalog"]["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|source| source["name"] == "key-clear")
        .and_then(|source| source["id"].as_str())
        .expect("source id")
        .to_string();
    let encrypted_before: usize = {
        let catalog = ModelCatalog::new(
            db.store.clone(),
            Arc::new(KeyCipher::from_secret(Some("test-secret"))),
            None,
        )
        .unwrap();
        catalog.load_from_store().await.unwrap();
        catalog.snapshot().await.sources[0]
            .sealed_key
            .as_ref()
            .map(|key| key.len())
            .unwrap_or(0)
    };
    assert!(encrypted_before > 0, "the key was sealed in MySQL");

    // 1) DELETE /key: the source row is rewritten (hasKey false) and the key
    //    must be cleared in MySQL too.
    let deleted = client
        .delete(hub.url(&format!("/api/v1/model-catalog/sources/{source_id}/key")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("DELETE key");
    assert_eq!(deleted.status(), 200);
    let fresh = ModelCatalog::new(
        db.store.clone(),
        Arc::new(KeyCipher::from_secret(Some("test-secret"))),
        None,
    )
    .unwrap();
    fresh
        .load_from_store()
        .await
        .expect("reload after DELETE key");
    let snap = fresh.snapshot().await;
    let source = snap
        .sources
        .iter()
        .find(|entry| entry.source.id == source_id)
        .expect("source after reload");
    assert!(!source.source.has_key, "hasKey must be false after reload");
    assert!(
        source.sealed_key.is_none(),
        "the cleared sealed key must not come back after reload"
    );

    // 2) Readdressing a keyed source clears its key; reload must not restore it.
    let created2: Value = client
        .post(hub.url("/api/v1/model-catalog/sources"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "name": "key-readdress",
            "baseUrl": "http://0.0.0.0:92",
            "claude": {"authEnvName": "ANTHROPIC_AUTH_TOKEN"},
            "models": ["m2"],
            "key": GATEWAY_KEY
        }))
        .send()
        .await
        .expect("create source 2")
        .json()
        .await
        .expect("status json 2");
    let source2 = created2["catalog"]["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|source| source["name"] == "key-readdress")
        .and_then(|source| source["id"].as_str())
        .expect("source id 2")
        .to_string();
    let patched = client
        .patch(hub.url(&format!("/api/v1/model-catalog/sources/{source2}")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"baseUrl": "http://0.0.0.0:93"}))
        .send()
        .await
        .expect("PATCH readdress");
    assert_eq!(patched.status(), 200);
    let fresh2 = ModelCatalog::new(
        db.store.clone(),
        Arc::new(KeyCipher::from_secret(Some("test-secret"))),
        None,
    )
    .unwrap();
    fresh2
        .load_from_store()
        .await
        .expect("reload after readdress");
    let snap2 = fresh2.snapshot().await;
    let source2 = snap2
        .sources
        .iter()
        .find(|entry| entry.source.id == source2)
        .expect("source 2 after reload");
    assert!(
        !source2.source.has_key && source2.sealed_key.is_none(),
        "readdress clears the key and the clear survives reload"
    );
    db.cleanup().await;
}

/// A fake upstream gateway whose status is switched by the test and whose
/// hits are counted: used by the failover tests.
#[derive(Clone)]
struct SwitchableGateway {
    hits: Arc<std::sync::atomic::AtomicUsize>,
    status: Arc<std::sync::atomic::AtomicU16>,
}

async fn switchable_respond(
    State(state): State<SwitchableGateway>,
    headers: HeaderMap,
) -> Response {
    use std::sync::atomic::Ordering;
    // The catalog's own reachability probe is not a relay call; keep it out
    // of the counters (and quick).
    if headers
        .get("user-agent")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|agent| agent.contains("berry-bot-model-probe"))
    {
        return Json(json!({"data": []})).into_response();
    }
    state.hits.fetch_add(1, Ordering::SeqCst);
    let status = state.status.load(Ordering::SeqCst);
    if status != 200 {
        return (
            StatusCode::from_u16(status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE),
            Json(json!({"error": {"message": "switchable gateway failing", "status": status}})),
        )
            .into_response();
    }
    let event = "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_f\",\"status\":\"completed\",\"usage\":{\"input_tokens\":10,\"output_tokens\":5}}}\n\n";
    Response::builder()
        .status(200)
        .header("content-type", "text/event-stream")
        .body(Body::from(event))
        .unwrap()
}

async fn spawn_switchable_gateway(
    status: u16,
) -> (
    String,
    Arc<std::sync::atomic::AtomicUsize>,
    Arc<std::sync::atomic::AtomicU16>,
) {
    use std::sync::atomic::{AtomicU16, AtomicUsize};
    let hits = Arc::new(AtomicUsize::new(0));
    let status = Arc::new(AtomicU16::new(status));
    let app = Router::new()
        .route("/v1/responses", any(switchable_respond))
        .with_state(SwitchableGateway {
            hits: hits.clone(),
            status: status.clone(),
        });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind switchable gateway");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://0.0.0.0:{}", addr.port()), hits, status)
}

async fn create_engine_source(
    client: &reqwest::Client,
    hub: &Hub,
    name: &str,
    gateway: &str,
    backup_source_id: Option<&str>,
) -> String {
    let mut body = json!({
        "name": name,
        "baseUrl": format!("{gateway}/v1"),
        "servingRuntimeId": RUNTIME,
        "codex": {"protocol": "openai-responses"},
        "models": ["gpt-6.3-astra"],
        "key": GATEWAY_KEY,
    });
    if let Some(backup) = backup_source_id {
        body["backupSourceId"] = json!(backup);
    }
    let resp = client
        .post(hub.url("/api/v1/model-catalog/sources"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&body)
        .send()
        .await
        .expect("create source");
    let status = resp.status();
    let created: Value = resp.json().await.expect("source json");
    assert_eq!(status, 200, "create source failed: {created}");
    created["source"]["id"]
        .as_str()
        .or_else(|| {
            created["catalog"]["sources"]
                .as_array()
                .and_then(|sources| {
                    sources
                        .iter()
                        .find(|source| source["name"] == name)
                        .and_then(|source| source["id"].as_str())
                })
        })
        .expect("source id")
        .to_string()
}

async fn create_session_with_relay_token(
    client: &reqwest::Client,
    hub: &Hub,
    runner: &mut Ws,
    model: &str,
) -> (String, String) {
    let session_id = create_session(client, hub, "codex", model).await;
    let prompt = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "hello"}))
        .send()
        .await
        .expect("POST /prompt");
    assert_eq!(prompt.status(), 202);
    let command = recv_until_method(runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt command");
    let token = command["params"]["session"]["relay"]["token"]
        .as_str()
        .expect("relay token")
        .to_string();
    (session_id, token)
}

async fn source_health(client: &reqwest::Client, hub: &Hub, source_id: &str) -> Value {
    let health: Value = client
        .get(hub.url("/api/v1/model-catalog/health"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET health")
        .json()
        .await
        .expect("health json");
    health["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|source| source["sourceId"] == source_id)
        .cloned()
        .unwrap_or(Value::Null)
}

async fn usage_calls_for(client: &reqwest::Client, hub: &Hub, source_id: &str) -> (i64, i64) {
    let usage: Value = client
        .get(hub.url("/api/v1/model-catalog/usage?days=1"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET usage")
        .json()
        .await
        .expect("usage json");
    let rows = usage["rows"].as_array().cloned().unwrap_or_default();
    let total: i64 = rows.iter().filter_map(|row| row["calls"].as_i64()).sum();
    let matching: i64 = rows
        .iter()
        .filter(|row| row["sourceId"] == source_id)
        .filter_map(|row| row["calls"].as_i64())
        .sum();
    (matching, total)
}

/// `2.2-W1-04`: a primary gateway answering 429/503 fails over to its backup
/// gateway (the runtime receives the backup's `x-berry-source-id`), the
/// breaker opens and skips the primary while cooling down, one logical call
/// is audited/billed once on the gateway that answered, and the primary is
/// used again once its half-open probe succeeds.
#[tokio::test]
async fn a_primary_failing_429_or_503_fails_over_to_its_backup_and_fails_back() {
    use std::sync::atomic::Ordering;
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let (backup_gateway, backup_hits, _) = spawn_switchable_gateway(200).await;
    let (primary_gateway, primary_hits, primary_status) = spawn_switchable_gateway(503).await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    config.relay_breaker_failures = 2;
    config.relay_breaker_cooldown_ms = 1_000;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let runtime = connect_fake_runtime(&hub).await;
    let backup_id =
        create_engine_source(&client, &hub, "backup-engine", &backup_gateway, None).await;
    let primary_id = create_engine_source(
        &client,
        &hub,
        "primary-engine",
        &primary_gateway,
        Some(&backup_id),
    )
    .await;
    runtime.wait_route(&backup_id).await;
    runtime.wait_route(&primary_id).await;
    let status_json: Value = status(&client, &hub).await;
    let listed_primary = status_json["catalog"]["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|source| source["id"] == primary_id.as_str())
        .expect("primary listed");
    assert_eq!(listed_primary["backupSourceId"], backup_id.as_str());

    let mut runner = connect_runner(&hub, HOME).await;
    let (_session_id, token) = create_session_with_relay_token(
        &client,
        &hub,
        &mut runner,
        &format!("{primary_id}:gpt-6.3-astra"),
    )
    .await;
    let relay_url = hub.url(&format!("/api/v1/relay/codex/{primary_id}/responses"));
    let call = || {
        client
            .post(relay_url.clone())
            .bearer_auth(&token)
            .json(&json!({"model": "gpt-6.3-astra", "input": []}))
            .send()
    };

    // 1) 503 from the primary is answered by the backup.
    let first = call().await.expect("call 1");
    assert_eq!(first.status(), 200);
    let _ = first.text().await.unwrap();
    assert_eq!(primary_hits.load(Ordering::SeqCst), 1);
    assert_eq!(backup_hits.load(Ordering::SeqCst), 1);
    assert_eq!(
        source_health(&client, &hub, &primary_id).await["consecutiveFailures"],
        1
    );

    // 2) 429 from the primary also fails over; the threshold (2) opens it.
    primary_status.store(429, Ordering::SeqCst);
    let second = call().await.expect("call 2");
    assert_eq!(second.status(), 200);
    let _ = second.text().await.unwrap();
    assert_eq!(primary_hits.load(Ordering::SeqCst), 2);
    assert_eq!(backup_hits.load(Ordering::SeqCst), 2);
    let health_primary = source_health(&client, &hub, &primary_id).await;
    assert_eq!(health_primary["state"], "open");
    let health_backup = source_health(&client, &hub, &backup_id).await;
    assert_eq!(health_backup["state"], "closed");

    // 3) An open primary is skipped without being touched.
    let third = call().await.expect("call 3");
    assert_eq!(third.status(), 200);
    let _ = third.text().await.unwrap();
    assert_eq!(primary_hits.load(Ordering::SeqCst), 2);
    assert_eq!(backup_hits.load(Ordering::SeqCst), 3);

    // One call was made per logical request, billed once, on the gateway
    // that actually answered (the backup); the failing primary is not billed.
    poll_usage_calls(&client, &hub, 3).await;
    let (backup_calls, total_calls) = usage_calls_for(&client, &hub, &backup_id).await;
    assert_eq!(backup_calls, 3);
    assert_eq!(total_calls, 3, "no duplicate billing for failed primaries");
    let (primary_calls, _) = usage_calls_for(&client, &hub, &primary_id).await;
    assert_eq!(primary_calls, 0);
    let calls: Value = client
        .get(hub.url("/api/v1/model-catalog/calls"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rows = calls["calls"].as_array().unwrap();
    assert_eq!(rows.len(), 3, "one audit row per logical call: {rows:?}");
    assert!(rows.iter().all(|row| row["status"] == 200));

    // 4) After the cooldown the primary half-open probe succeeds and calls
    // fail back to it.
    primary_status.store(200, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(1_150)).await;
    let fourth = call().await.expect("call 4");
    assert_eq!(fourth.status(), 200);
    let _ = fourth.text().await.unwrap();
    assert_eq!(primary_hits.load(Ordering::SeqCst), 3);
    assert_eq!(backup_hits.load(Ordering::SeqCst), 3);
    let health_primary = source_health(&client, &hub, &primary_id).await;
    assert_eq!(health_primary["state"], "closed");
    assert_eq!(health_primary["consecutiveFailures"], 0);

    let fifth = call().await.expect("call 5");
    assert_eq!(fifth.status(), 200);
    let _ = fifth.text().await.unwrap();
    assert_eq!(primary_hits.load(Ordering::SeqCst), 4);
    assert_eq!(
        backup_hits.load(Ordering::SeqCst),
        3,
        "traffic stays on the recovered primary"
    );
    // Across the whole failover sequence every logical call still has exactly
    // one audit row and one billing row on the gateway that answered it.
    poll_usage_calls(&client, &hub, 5).await;
    let (backup_calls, total_calls) = usage_calls_for(&client, &hub, &backup_id).await;
    let (primary_calls, _) = usage_calls_for(&client, &hub, &primary_id).await;
    assert_eq!(backup_calls, 3, "backup billed for the 3 failed-over calls");
    assert_eq!(primary_calls, 2, "primary billed for the 2 recovered calls");
    assert_eq!(total_calls, 5, "one billing row per logical call");
    let calls: Value = client
        .get(hub.url("/api/v1/model-catalog/calls"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rows = calls["calls"].as_array().unwrap();
    assert_eq!(rows.len(), 5, "one audit row per logical call: {rows:?}");
    assert!(rows.iter().all(|row| row["status"] == 200));
    db.cleanup().await;
}

/// `2.2-W1-04`: a connection failure (`gateway-unreachable`) on the primary
/// fails over to the backup with its `x-berry-source-id`, and the call is
/// recorded/billed once on the backup.
#[tokio::test]
async fn a_primary_connection_failure_fails_over_to_its_backup() {
    use std::sync::atomic::Ordering;
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let (backup_gateway, backup_hits, _) = spawn_switchable_gateway(200).await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    config.relay_breaker_failures = 1;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let runtime = connect_fake_runtime(&hub).await;
    let backup_id =
        create_engine_source(&client, &hub, "backup-reachable", &backup_gateway, None).await;
    // Nothing listens on http://0.0.0.0:9: the primary's connection fails.
    let primary_id = create_engine_source(
        &client,
        &hub,
        "primary-offline",
        "http://0.0.0.0:9",
        Some(&backup_id),
    )
    .await;
    runtime.wait_route(&backup_id).await;
    runtime.wait_route(&primary_id).await;
    let mut runner = connect_runner(&hub, HOME).await;
    let (_session_id, token) = create_session_with_relay_token(
        &client,
        &hub,
        &mut runner,
        &format!("{primary_id}:gpt-6.3-astra"),
    )
    .await;
    let call = client
        .post(hub.url(&format!("/api/v1/relay/codex/{primary_id}/responses")))
        .bearer_auth(&token)
        .json(&json!({"model": "gpt-6.3-astra", "input": []}))
        .send()
        .await
        .expect("relay call");
    assert_eq!(call.status(), 200);
    let _ = call.text().await.unwrap();
    assert_eq!(backup_hits.load(Ordering::SeqCst), 1);
    assert_eq!(
        source_health(&client, &hub, &primary_id).await["state"],
        "open"
    );
    poll_usage_calls(&client, &hub, 1).await;
    let (backup_calls, total_calls) = usage_calls_for(&client, &hub, &backup_id).await;
    assert_eq!(backup_calls, 1);
    assert_eq!(total_calls, 1);
    db.cleanup().await;
}

/// `2.2-W1-04`: a backup gateway is only used when the session's relay
/// token names it; a token minted before the backup was configured never
/// reaches it, while a freshly minted token (plan includes the backup chain)
/// fails over.
#[tokio::test]
async fn a_backup_is_only_reached_when_the_session_token_names_it() {
    use std::sync::atomic::Ordering;
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let (backup_gateway, backup_hits, _) = spawn_switchable_gateway(200).await;
    let (primary_gateway, primary_hits, _primary_status) = spawn_switchable_gateway(503).await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    config.relay_breaker_failures = 100;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let runtime = connect_fake_runtime(&hub).await;
    let backup_id =
        create_engine_source(&client, &hub, "backup-later", &backup_gateway, None).await;
    let primary_id =
        create_engine_source(&client, &hub, "primary-first", &primary_gateway, None).await;
    runtime.wait_route(&backup_id).await;
    runtime.wait_route(&primary_id).await;
    let mut runner = connect_runner(&hub, HOME).await;
    let model = format!("{primary_id}:gpt-6.3-astra");
    let (_session_id, old_token) =
        create_session_with_relay_token(&client, &hub, &mut runner, &model).await;

    // Now the owner configures the backup; the old token stays bound to the
    // primary only.
    let patched: Value = client
        .patch(hub.url(&format!("/api/v1/model-catalog/sources/{primary_id}")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"backupSourceId": backup_id}))
        .send()
        .await
        .expect("PATCH backupSourceId")
        .json()
        .await
        .expect("patch json");
    assert_eq!(
        patched["catalog"]["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|source| source["id"] == primary_id.as_str())
            .unwrap()["backupSourceId"],
        backup_id.as_str()
    );
    // The fake runtime receives the new route for the primary's backup.
    runtime.wait_route(&backup_id).await;

    let relay_url = hub.url(&format!("/api/v1/relay/codex/{primary_id}/responses"));
    let old_call = client
        .post(relay_url.clone())
        .bearer_auth(&old_token)
        .json(&json!({"model": "gpt-6.3-astra", "input": []}))
        .send()
        .await
        .expect("old token call");
    assert_eq!(
        old_call.status(),
        503,
        "the unbound backup is never reached"
    );
    let _ = old_call.text().await.unwrap();
    assert_eq!(primary_hits.load(Ordering::SeqCst), 1);
    assert_eq!(backup_hits.load(Ordering::SeqCst), 0);

    // A token minted from the updated plan names both gateways and fails over.
    let (_fresh_session, fresh_token) =
        create_session_with_relay_token(&client, &hub, &mut runner, &model).await;
    let fresh_call = client
        .post(relay_url)
        .bearer_auth(&fresh_token)
        .json(&json!({"model": "gpt-6.3-astra", "input": []}))
        .send()
        .await
        .expect("fresh token call");
    assert_eq!(fresh_call.status(), 200);
    let _ = fresh_call.text().await.unwrap();
    assert_eq!(backup_hits.load(Ordering::SeqCst), 1);
    assert_eq!(primary_hits.load(Ordering::SeqCst), 2);
    db.cleanup().await;
}

/// `2.2-W1-04`: legacy records sealed under an old secret stay readable via
/// `BERRY_SECRET_KEY_PREVIOUS`; `POST /keys/rotate` re-seals all records in
/// one transaction under the active `v1||kid`, is idempotent, fails closed
/// (zero writes) on an unreadable record, audits the outcome with safe
/// fields only, and new writes use the active key.
#[tokio::test]
async fn gateway_keys_rotate_to_active_key_idempotently_and_fail_closed() {
    use berry_hub::model_keys::{KEY_FORMAT_V1, KeyCipher};
    use berry_protocol::{CatalogSourceClaude, ModelCatalogSource};
    use berry_store::{CatalogSourceRow, CatalogState};

    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let old = KeyCipher::from_secret(Some("old-secret")).with_write_v1(false);
    let old_a = old.seal(b"upstream-key-a").unwrap();
    let old_b = old.seal(b"upstream-key-b").unwrap();
    assert!(!old_a.starts_with(KEY_FORMAT_V1));
    let source = |id: &str, name: &str| ModelCatalogSource {
        id: id.to_string(),
        name: name.to_string(),
        base_url: "https://gw.example.com".to_string(),
        claude: Some(CatalogSourceClaude::default()),
        ..Default::default()
    };
    let stamp = db.store.next_catalog_stamp().await.expect("stamp");
    db.store
        .upsert_catalog_sources(&[
            CatalogSourceRow {
                source: source("src_a", "gateway a"),
                api_key_enc: Some(old_a.clone()),
                created_at: stamp,
                updated_at: stamp,
            },
            CatalogSourceRow {
                source: source("src_b", "gateway b"),
                api_key_enc: Some(old_b.clone()),
                created_at: stamp,
                updated_at: stamp,
            },
        ])
        .await
        .expect("seed sources");
    db.store
        .save_catalog_state(&CatalogState {
            revision: 7,
            updated_at: stamp,
            disabled: false,
            ..Default::default()
        })
        .await
        .expect("seed catalog state");

    let mut config = test_config(None);
    config.secret_key = Some("new-secret".to_string());
    config.secret_key_previous = vec!["old-secret".to_string()];
    config.keyring_write_v1 = true;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let cipher = hub.state.model_catalog.cipher();
    assert!(cipher.writes_v1());
    let active_kid = cipher.active_kid().expect("active kid").to_string();
    assert_eq!(cipher.key_count(), 2);

    let client = reqwest::Client::new();
    // Old records are readable under the previous secret: the catalog loads
    // intact and both gateways keep their keys.
    let listed: Value = client
        .get(hub.url("/api/v1/model-catalog"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(listed["broken"].is_null(), "{listed}");
    let sources = listed["catalog"]["sources"].as_array().expect("sources");
    assert_eq!(sources.len(), 2);
    assert!(sources.iter().all(|source| source["hasKey"] == true));

    // A record that cannot be opened aborts the whole rotation before any
    // write: the other record is untouched on disk and the failure is audited.
    let corrupt = b"this is not a sealed gateway key record".to_vec();
    db.store
        .set_catalog_source_key("src_b", Some(&corrupt))
        .await
        .expect("corrupt one record");
    let failed = client
        .post(hub.url("/api/v1/model-catalog/keys/rotate"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("rotate (failing)");
    assert_eq!(failed.status(), 503);
    let failed_text = failed.text().await.unwrap();
    assert!(!failed_text.contains("upstream-key-a"));
    assert!(!failed_text.contains("old-secret"));
    assert!(!failed_text.contains("new-secret"));
    let data = db.store.load_catalog().await.unwrap();
    let row_a = data
        .sources
        .iter()
        .find(|row| row.source.id == "src_a")
        .unwrap();
    assert_eq!(
        row_a.api_key_enc.as_deref(),
        Some(old_a.as_slice()),
        "a failed rotation writes nothing"
    );
    let audits = hub.state.store.list_hub_audit(20).await.unwrap();
    let failed_audit = audits
        .iter()
        .find(|row| row.action == "model_catalog.keys.rotate")
        .expect("failure audit");
    assert_eq!(failed_audit.detail.as_ref().unwrap()["ok"], false);

    // Restore the record: rotation re-seals both under the active kid.
    db.store
        .set_catalog_source_key("src_b", Some(&old_b))
        .await
        .unwrap();
    let rotated = client
        .post(hub.url("/api/v1/model-catalog/keys/rotate"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("rotate");
    assert_eq!(rotated.status(), 200);
    let report: Value = rotated.json().await.unwrap();
    assert_eq!(report["ok"], true);
    assert_eq!(report["total"], 2);
    assert_eq!(report["withKey"], 2);
    assert_eq!(report["rotated"], 2);
    assert_eq!(report["unchanged"], 0);
    assert_eq!(report["activeKid"], active_kid.as_str());
    let report_keys: Vec<&str> = report
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    for key in report_keys {
        assert!(
            matches!(
                key,
                "ok" | "total" | "withKey" | "rotated" | "unchanged" | "activeKid"
            ),
            "unsafe field in rotate response: {key}"
        );
    }
    let report_text = report.to_string();
    assert!(!report_text.contains("upstream-key-a"));
    assert!(!report_text.contains("old-secret"));
    assert!(!report_text.contains("new-secret"));

    let data = db.store.load_catalog().await.unwrap();
    let sealed = |id: &str| {
        data.sources
            .iter()
            .find(|row| row.source.id == id)
            .and_then(|row| row.api_key_enc.clone())
            .unwrap()
    };
    let sealed_a = sealed("src_a");
    let sealed_b = sealed("src_b");
    for (sealed, plain) in [
        (sealed_a.as_slice(), b"upstream-key-a".as_slice()),
        (sealed_b.as_slice(), b"upstream-key-b".as_slice()),
    ] {
        assert!(sealed.starts_with(KEY_FORMAT_V1));
        assert_eq!(&sealed[2..10], active_kid.as_bytes());
        assert_eq!(cipher.open(sealed).unwrap(), plain);
        assert!(old.open(sealed).is_err(), "old key can no longer open it");
    }

    // Calling rotate again is a no-op: nothing is re-sealed.
    let again = client
        .post(hub.url("/api/v1/model-catalog/keys/rotate"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("rotate again");
    assert_eq!(again.status(), 200);
    let again_report: Value = again.json().await.unwrap();
    assert_eq!(again_report["rotated"], 0);
    assert_eq!(again_report["unchanged"], 2);
    let data = db.store.load_catalog().await.unwrap();
    let row_a = data
        .sources
        .iter()
        .find(|row| row.source.id == "src_a")
        .unwrap();
    assert_eq!(row_a.api_key_enc.as_deref(), Some(sealed_a.as_slice()));

    let audits = hub.state.store.list_hub_audit(50).await.unwrap();
    let success = audits
        .iter()
        .find(|row| {
            row.action == "model_catalog.keys.rotate"
                && row
                    .detail
                    .as_ref()
                    .is_some_and(|detail| detail["ok"] == true && detail["rotated"] == 2)
        })
        .expect("success audit");
    let detail = success.detail.as_ref().unwrap();
    assert_eq!(detail["activeKid"], active_kid.as_str());
    let detail_text = detail.to_string();
    assert!(!detail_text.contains("upstream-key-a"));
    assert!(!detail_text.contains("old-secret"));
    assert!(!detail_text.contains("new-secret"));

    // New writes seal with the active key in the v1 format.
    let put = client
        .put(hub.url("/api/v1/model-catalog/sources/src_a/key"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"key": "fresh-key"}))
        .send()
        .await
        .expect("PUT key");
    assert_eq!(put.status(), 200);
    let data = db.store.load_catalog().await.unwrap();
    let sealed_fresh = data
        .sources
        .iter()
        .find(|row| row.source.id == "src_a")
        .and_then(|row| row.api_key_enc.clone())
        .unwrap();
    assert!(sealed_fresh.starts_with(KEY_FORMAT_V1));
    assert_eq!(&sealed_fresh[2..10], active_kid.as_bytes());
    assert_eq!(cipher.open(&sealed_fresh).unwrap(), b"fresh-key");
    db.cleanup().await;
}

/// `2.2-W1-04`: a source's backup selection is validated (exists, not self,
/// no loop), can be cleared, and a deleted backup leaves no dangling pointer.
#[tokio::test]
async fn backup_source_selection_validates_targets_and_deleting_it_clears_the_pointer() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let mut ids = HashMap::new();
    for name in ["alpha", "beta"] {
        let created: Value = client
            .post(hub.url("/api/v1/model-catalog/sources"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({
                "name": name,
                "baseUrl": format!("https://{name}.example.com"),
                "codex": {"protocol": "openai-responses"},
            }))
            .send()
            .await
            .expect("create source")
            .json()
            .await
            .expect("create json");
        let id = created["catalog"]["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|source| source["name"] == name)
            .and_then(|source| source["id"].as_str())
            .expect("source id")
            .to_string();
        ids.insert(name, id);
    }
    let alpha = ids["alpha"].clone();
    let beta = ids["beta"].clone();
    let patch = |source: &str, backup: Value| {
        let client = client.clone();
        let url = hub.url(&format!("/api/v1/model-catalog/sources/{source}"));
        async move {
            client
                .patch(url)
                .bearer_auth(CLIENT_TOKEN)
                .json(&json!({"backupSourceId": backup}))
                .send()
                .await
                .expect("PATCH backup")
        }
    };
    let backup_of = |status: Value, source: &str| {
        status["catalog"]["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["id"] == source)
            .and_then(|entry| entry["backupSourceId"].as_str().map(str::to_string))
    };

    // Unknown, self and loop are refused with 400.
    let bad = patch(&alpha, json!("src_missing")).await;
    assert_eq!(bad.status(), 400);
    let self_ref = patch(&alpha, json!(alpha)).await;
    assert_eq!(self_ref.status(), 400);
    let linked: Value = patch(&alpha, json!(beta)).await.json().await.unwrap();
    assert_eq!(backup_of(linked, &alpha).as_deref(), Some(beta.as_str()));
    let looped = patch(&beta, json!(alpha)).await;
    assert_eq!(looped.status(), 400, "a backup loop is refused");
    let listed: Value = status(&client, &hub).await;
    assert_eq!(backup_of(listed, &beta), None);

    // Clearing with null works, and so does an empty string.
    let cleared: Value = patch(&alpha, Value::Null).await.json().await.unwrap();
    assert_eq!(backup_of(cleared, &alpha), None);
    let _: Value = patch(&alpha, json!(beta)).await.json().await.unwrap();
    let cleared: Value = patch(&alpha, json!("")).await.json().await.unwrap();
    assert_eq!(backup_of(cleared, &alpha), None);
    // Set it again and delete the backup: the pointer is dropped.
    let _: Value = patch(&alpha, json!(beta)).await.json().await.unwrap();
    let deleted = client
        .delete(hub.url(&format!("/api/v1/model-catalog/sources/{beta}")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("DELETE backup");
    assert_eq!(deleted.status(), 200);
    let listed: Value = status(&client, &hub).await;
    assert_eq!(backup_of(listed, &alpha), None);
    let stored = db.store.load_catalog().await.unwrap();
    let stored_alpha = stored
        .sources
        .iter()
        .find(|row| row.source.id == alpha)
        .unwrap();
    assert_eq!(
        stored_alpha.source.backup_source_id, None,
        "the cleared pointer is persisted"
    );
    db.cleanup().await;
}
