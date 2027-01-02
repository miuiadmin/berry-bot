//! A gateway the hub itself cannot reach is called through a machine
//! (MySQL + in-process hub + a fake runner that answers `hub.relay_open`):
//! the call handed over with the key where the token was, the gateway's
//! answer carried back, the record naming the machine, a caller that goes
//! away, a machine that goes away, and a runner that cannot make calls.

mod common;

use std::time::Duration;

use base64::Engine;
use common::*;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(3);
/// Shaped like a legacy runner's machine id.
const HOME: &str = "11111111-2222-4333-8444-555555555555";
const KEY: &str = "upstream-secret-key";
/// A gateway only the machine reaches, on the office network. For the test
/// it is this host's "any" address, where nothing listens on the discard
/// port: not a loopback gateway (one the machine would call by itself), and
/// the hub's own call to it is refused at once.
const OFFICE: &str = "http://0.0.0.0:9";

fn b64(text: &str) -> String {
    base64::engine::general_purpose::STANDARD.encode(text)
}

/// Connect a runner whose own settings hold no gateway, saying in its hello
/// whether it makes calls for the hub (the gateway with the hub-held key is
/// seeded separately, so the machine does not hold it and the call is relayed).
async fn connect_runner(hub: &Hub, relays: bool) -> Ws {
    connect_runner_with(hub, relays, json!({})).await
}

/// As [`connect_runner`], with more said in the runner's capabilities.
async fn connect_runner_with(hub: &Hub, relays: bool, more: Value) -> Ws {
    connect_runner_as(hub, HOME, relays, more).await
}

/// Connect a runner of another machine id (for a pinned source the caller is
/// not the pinned machine).
async fn connect_runner_as(hub: &Hub, machine_id: &str, relays: bool, more: Value) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    let mut hello = json!({
        "machineId": machine_id,
        "runnerVersion": "test-runner-0.1.0",
        "capabilities": {"agents": ["claude"], "modelSetup": true}
    });
    for (name, value) in more.as_object().expect("capabilities are an object") {
        hello["capabilities"][name] = value.clone();
    }
    if relays {
        hello["relaysModelCalls"] = json!(true);
    }
    send_json(
        &mut ws,
        &json!({"id": "h1", "method": "runner.hello", "params": hello}),
    )
    .await;
    let resp = recv_response(&mut ws, "h1", WAIT)
        .await
        .expect("runner.hello response");
    assert!(resp.get("error").is_none(), "runner.hello failed: {resp}");
    let mut ask = None;
    for _ in 0..5 {
        let frame = recv_json(&mut ws, WAIT).await.expect("a frame after hello");
        if frame["method"] == "hub.collect" {
            ask = Some(frame);
            break;
        }
    }
    let ask = ask.expect("the hub asks hub.collect");
    send_json(
        &mut ws,
        &json!({
            "id": ask["id"],
            "result": {
                "claude": {"status": "unconfigured"},
                "keyRefs": {}
            }
        }),
    )
    .await;
    ws
}

/// Connect the parallel `/ws/v1/runner-relay` socket of a runner whose
/// control hello advertised `separateRelayWs` (`2.2-W1-04`).
async fn connect_relay_ws(hub: &Hub, machine_id: &str) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner-relay"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner relay ws");
    send_json(
        &mut ws,
        &json!({
            "id": "rh1",
            "method": "runner.hello",
            "params": {
                "machineId": machine_id,
                "runnerVersion": "test-runner-0.2.0",
                "capabilities": {"agents": ["claude"], "separateRelayWs": true}
            }
        }),
    )
    .await;
    let resp = recv_response(&mut ws, "rh1", WAIT)
        .await
        .expect("relay hello response");
    assert!(resp.get("error").is_none(), "relay hello failed: {resp}");
    assert_eq!(resp["result"]["capabilities"]["separateRelayWs"], true);
    ws
}

/// Seed the office gateway as a hub-side catalog source with no key yet: the
/// machine's own settings say unconfigured, so when the owner hands the hub
/// the key the machine does not hold it and the plan reaches it through the
/// relay. (A machine's own gateway is reached directly and carries no relay
/// token now.)
async fn seed_office_gateway(db: &common::TempDb) {
    use berry_protocol::{CatalogSourceClaude, ModelCatalogModel, ModelCatalogSource};
    use berry_store::{CatalogModelRow, CatalogSourceRow, CatalogState};

    let stamp = db.store.next_catalog_stamp().await.expect("catalog stamp");
    db.store
        .upsert_catalog_sources(&[CatalogSourceRow {
            source: ModelCatalogSource {
                id: "src_office".into(),
                name: "office gateway".into(),
                base_url: OFFICE.to_string(),
                serving_runtime_id: Some(HOME.to_string()),
                claude: Some(CatalogSourceClaude::default()),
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

/// Hand the hub the office gateway's key (owner only): it is sealed in the
/// catalog, the machine never receives it.
async fn hand_key_to_hub(client: &reqwest::Client, hub: &Hub) {
    let put = client
        .put(hub.url("/api/v1/model-catalog/sources/src_office/key"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"key": KEY}))
        .send()
        .await
        .expect("PUT key");
    let status = put.status();
    let text = put.text().await.unwrap_or_default();
    assert_eq!(status, 200, "the hub refused the key: {text}");
}

/// Wait until the catalog holds the gateway with its key, and return its id.
async fn wait_for_gateway(client: &reqwest::Client, hub: &Hub) -> String {
    for _ in 0..50 {
        let resp = client
            .get(hub.url("/api/v1/model-catalog"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .expect("GET model-catalog");
        let catalog: Value = resp.json().await.expect("catalog json");
        if let Some(source) = catalog["catalog"]["sources"]
            .as_array()
            .and_then(|sources| sources.iter().find(|source| source["hasKey"] == true))
        {
            return source["id"].as_str().unwrap().to_string();
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    panic!("the gateway never gained a key");
}

/// A session on the machine, and its relay token as stated with its prompt.
async fn session_token(client: &reqwest::Client, hub: &Hub, runner: &mut Ws) -> String {
    session_token_for(client, hub, HOME, "glm-5.4", runner).await
}

async fn session_token_for(
    client: &reqwest::Client,
    hub: &Hub,
    machine_id: &str,
    model: &str,
    runner: &mut Ws,
) -> String {
    let resp = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "machineId": machine_id,
            "agent": "claude",
            "model": model,
            "cwd": "/tmp"
        }))
        .send()
        .await
        .expect("POST /sessions");
    assert!(resp.status().is_success());
    let session_id = resp.json::<Value>().await.expect("session json")["session"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let prompt = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "hello"}))
        .send()
        .await
        .expect("POST /prompt");
    assert_eq!(
        prompt.status(),
        202,
        "prompt refused: {}",
        prompt.text().await.unwrap_or_default()
    );
    let command = recv_until_method(runner, "hub.command.prompt", WAIT)
        .await
        .expect("the prompt reaches the runner");
    command["params"]["session"]["relay"]["token"]
        .as_str()
        .expect("a relay token")
        .to_string()
}

/// The agent's call, as the hub gets it back.
async fn relay_call(
    hub_url: String,
    source: String,
    token: String,
    body: String,
) -> (u16, String, String) {
    let resp = reqwest::Client::new()
        .post(format!(
            "{hub_url}/api/v1/relay/claude/{source}/v1/messages?beta=true"
        ))
        .header("x-api-key", token)
        .header("anthropic-version", "2023-06-01")
        .body(body)
        .send()
        .await
        .expect("relay call");
    let status = resp.status().as_u16();
    let reason = resp
        .headers()
        .get("x-berry-relay-reason")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let text = resp.text().await.unwrap_or_default();
    (status, reason, text)
}

/// The newest recorded calls, newest first.
async fn calls(client: &reqwest::Client, hub: &Hub, n: usize) -> Vec<Value> {
    let resp = client
        .get(hub.url(&format!("/api/v1/model-catalog/calls?limit={n}")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET calls");
    let body: Value = resp.json().await.expect("calls json");
    body["calls"]
        .as_array()
        .or_else(|| body.as_array())
        .expect("calls")
        .clone()
}

/// Wait until `n` calls are recorded, then return them.
async fn recorded(client: &reqwest::Client, hub: &Hub, n: usize) -> Vec<Value> {
    for _ in 0..50 {
        let rows = calls(client, hub, n).await;
        if rows.len() >= n {
            return rows;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    panic!(
        "the calls were never recorded: {:?}",
        calls(client, hub, n).await
    );
}

#[tokio::test]
async fn a_gateway_the_hub_cannot_reach_is_called_through_the_session_machine() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    seed_office_gateway(&db).await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let mut runner = connect_runner(&hub, true).await;
    hand_key_to_hub(&client, &hub).await;
    let source = wait_for_gateway(&client, &hub).await;
    let token = session_token(&client, &hub, &mut runner).await;
    let body = r#"{"model":"glm-5.4","max_tokens":16,"stream":true,"messages":[]}"#.to_string();

    // The hub's own call is refused; the machine is handed the call exactly
    // as the hub would have made it, key where the token was.
    let call = tokio::spawn(relay_call(
        hub.url(""),
        source.clone(),
        token.clone(),
        body.clone(),
    ));
    let open = recv_until_method(&mut runner, "hub.relay_open", WAIT)
        .await
        .expect("the hub hands the call to the machine");
    let params = &open["params"];
    assert_eq!(params["method"], "POST");
    assert_eq!(params["url"], format!("{OFFICE}/v1/messages?beta=true"));
    assert_eq!(
        params["headers"]["x-api-key"], KEY,
        "the gateway's key where the token was"
    );
    assert_eq!(params["headers"]["anthropic-version"], "2023-06-01");
    assert!(
        params["headers"].get("host").is_none(),
        "the hop's own headers stay home"
    );
    assert_eq!(params["body"], body, "the body as it came");
    assert!(params.get("bodyB64").is_none());
    assert!(
        !open.to_string().contains(&token),
        "never the session's token"
    );

    // The machine's answer: the head, then the bytes, then the end.
    let call_id = params["callId"].as_str().unwrap().to_string();
    send_json(
        &mut runner,
        &json!({"id": open["id"], "result": {
            "status": 200,
            "headers": {"content-type": "text/event-stream", "request-id": "req_machine_1"}
        }}),
    )
    .await;
    for piece in ["event: a\n\n", "event: b\n\n"] {
        send_json(
            &mut runner,
            &json!({"method": "runner.relay_chunk", "params": {"callId": call_id, "data": b64(piece)}}),
        )
        .await;
    }
    send_json(
        &mut runner,
        &json!({"method": "runner.relay_end", "params": {"callId": call_id}}),
    )
    .await;
    let (status, _, text) = call.await.expect("the call task");
    assert_eq!(status, 200);
    assert_eq!(text, "event: a\n\nevent: b\n\n");

    // Recorded as made by the machine, for the session's machine.
    let rows = recorded(&client, &hub, 1).await;
    assert_eq!(rows[0]["end"], "ok");
    assert_eq!(rows[0]["provider"], HOME);
    assert_eq!(rows[0]["caller"], HOME);
    assert_eq!(rows[0]["gateway"], format!("claude:{source}"));
    assert_eq!(rows[0]["status"], 200);

    // Again: the hub now knows it cannot reach the gateway, and the machine
    // takes the call straight away.
    let call = tokio::spawn(relay_call(
        hub.url(""),
        source.clone(),
        token.clone(),
        body.clone(),
    ));
    let open = recv_until_method(&mut runner, "hub.relay_open", WAIT)
        .await
        .expect("the hub hands the second call to the machine");
    let call_id = open["params"]["callId"].as_str().unwrap().to_string();
    send_json(
        &mut runner,
        &json!({"id": open["id"], "result": {"status": 200, "headers": {}}}),
    )
    .await;
    send_json(
        &mut runner,
        &json!({"method": "runner.relay_chunk", "params": {"callId": call_id, "data": b64("again")}}),
    )
    .await;
    send_json(
        &mut runner,
        &json!({"method": "runner.relay_end", "params": {"callId": call_id}}),
    )
    .await;
    assert_eq!(call.await.expect("the call task").2, "again");
    assert_eq!(recorded(&client, &hub, 2).await[0]["provider"], HOME);

    // A caller that goes away before the answer is over: the machine is told
    // to drop the call.
    let base = hub.url("");
    let call = tokio::spawn(async move {
        let mut resp = reqwest::Client::new()
            .post(format!("{base}/api/v1/relay/claude/{source}/v1/messages"))
            .header("x-api-key", token)
            .body(body)
            .send()
            .await
            .expect("relay call");
        let mut read = Vec::new();
        if let Ok(Some(bytes)) = resp.chunk().await {
            read.extend_from_slice(&bytes);
        }
        read
    });
    let open = recv_until_method(&mut runner, "hub.relay_open", WAIT)
        .await
        .expect("the hub hands the third call to the machine");
    let call_id = open["params"]["callId"].as_str().unwrap().to_string();
    send_json(
        &mut runner,
        &json!({"id": open["id"], "result": {"status": 200, "headers": {}}}),
    )
    .await;
    send_json(
        &mut runner,
        &json!({"method": "runner.relay_chunk", "params": {"callId": call_id, "data": b64("one piece")}}),
    )
    .await;
    assert_eq!(call.await.expect("the call task"), b"one piece");
    let abort = recv_until_method(&mut runner, "hub.relay_abort", WAIT)
        .await
        .expect("the machine is told to drop the call");
    assert_eq!(abort["params"]["callId"], call_id);
    let rows = recorded(&client, &hub, 3).await;
    assert_eq!(rows[0]["end"], "cancelled");
    db.cleanup().await;
}

#[tokio::test]
async fn a_runner_with_separate_relay_ws_carries_relay_frames_on_the_independent_socket() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    seed_office_gateway(&db).await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let mut runner = connect_runner_with(&hub, true, json!({"separateRelayWs": true})).await;
    let mut relay = connect_relay_ws(&hub, HOME).await;
    // The relay handler answers its hello before registering the lane.
    for _ in 0..50 {
        if hub
            .state
            .relay_conns
            .read()
            .await
            .values()
            .any(|connection| connection.machine_id == HOME)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        hub.state.relay_conns.read().await.len() == 1,
        "the relay connection is registered"
    );
    hand_key_to_hub(&client, &hub).await;
    let source = wait_for_gateway(&client, &hub).await;
    let token = session_token(&client, &hub, &mut runner).await;
    let body = r#"{"model":"glm-5.4","max_tokens":16,"stream":true,"messages":[]}"#.to_string();

    let call = tokio::spawn(relay_call(
        hub.url(""),
        source.clone(),
        token.clone(),
        body.clone(),
    ));
    // All relay traffic for a `separateRelayWs` runner lands on the second
    // socket: the call, its answer pieces, and the end.
    let open = recv_until_method(&mut relay, "hub.relay_open", WAIT)
        .await
        .expect("the hub hands the call over the separate relay socket");
    let call_id = open["params"]["callId"].as_str().unwrap().to_string();
    assert_eq!(open["params"]["method"], "POST");
    send_json(
        &mut relay,
        &json!({"id": open["id"], "result": {
            "status": 200,
            "headers": {"content-type": "text/event-stream"}
        }}),
    )
    .await;
    send_json(
        &mut relay,
        &json!({"method": "runner.relay_chunk", "params": {"callId": call_id, "data": b64("event: a\n\n")}}),
    )
    .await;
    send_json(
        &mut relay,
        &json!({"method": "runner.relay_chunk", "params": {"callId": call_id, "data": b64("event: b\n\n")}}),
    )
    .await;
    send_json(
        &mut relay,
        &json!({"method": "runner.relay_end", "params": {"callId": call_id}}),
    )
    .await;
    let (status, _, text) = call.await.expect("the call task");
    assert_eq!(status, 200);
    assert_eq!(text, "event: a\n\nevent: b\n\n");

    // None of it went over the control socket: any relay frame there would
    // be a duplicate of a call the separate socket already owns.
    let mut leaked = Vec::new();
    for _ in 0..10 {
        match recv_json(&mut runner, Duration::from_millis(30)).await {
            Some(frame) => {
                if let Some(method) = frame["method"].as_str()
                    && (method.starts_with("hub.relay") || method.starts_with("runner.relay"))
                {
                    leaked.push(method.to_string());
                }
            }
            None => break,
        }
    }
    assert!(
        leaked.is_empty(),
        "relay frames stayed on the separate socket: {leaked:?}"
    );
    let rows = recorded(&client, &hub, 1).await;
    assert_eq!(rows[0]["end"], "ok");
    assert_eq!(rows[0]["provider"], HOME);
    db.cleanup().await;
}

#[tokio::test]
async fn a_runner_that_takes_bodies_packed_gets_a_large_one_as_zstd_and_a_small_one_as_it_came() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    seed_office_gateway(&db).await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let mut runner = connect_runner_with(&hub, true, json!({"relayBodyZstd": true})).await;
    hand_key_to_hub(&client, &hub).await;
    let source = wait_for_gateway(&client, &hub).await;
    let token = session_token(&client, &hub, &mut runner).await;
    // A conversation's worth of text: well past the size worth packing.
    let long: String = "a line of a long conversation.\n".repeat(2_000);
    let large = format!(
        r#"{{"model":"glm-5.4","max_tokens":16,"stream":true,"messages":[{{"role":"user","content":{long:?}}}]}}"#,
        long = long
    );
    assert!(large.len() > berry_protocol::RELAY_COMPRESS_ABOVE_BYTES);

    // The large body comes alone, packed: nothing of it in the clear.
    let call = tokio::spawn(relay_call(
        hub.url(""),
        source.clone(),
        token.clone(),
        large.clone(),
    ));
    let open = recv_until_method(&mut runner, "hub.relay_open", WAIT)
        .await
        .expect("the hub hands the call to the machine");
    let params = &open["params"];
    assert_eq!(params["url"], format!("{OFFICE}/v1/messages?beta=true"));
    assert!(params.get("body").is_none(), "not in the clear");
    assert!(params.get("bodyB64").is_none(), "not in the clear, encoded");
    let packed = params["bodyZstdB64"].as_str().expect("packed as zstd");
    let packed = base64::engine::general_purpose::STANDARD
        .decode(packed)
        .expect("base64");
    let unpacked = zstd::stream::decode_all(&packed[..]).expect("zstd");
    assert_eq!(unpacked, large.as_bytes(), "the body as it came");
    assert!(
        packed.len() * 4 < large.len(),
        "the hop carries a fraction of it: {} of {}",
        packed.len(),
        large.len()
    );
    let call_id = params["callId"].as_str().unwrap().to_string();
    send_json(
        &mut runner,
        &json!({"id": open["id"], "result": {"status": 200, "headers": {}}}),
    )
    .await;
    send_json(
        &mut runner,
        &json!({"method": "runner.relay_end", "params": {"callId": call_id}}),
    )
    .await;
    let (status, _, _) = call.await.expect("the call task");
    assert_eq!(status, 200);

    // A small body is not worth it, and goes as it came.
    let small = r#"{"model":"glm-5.4","max_tokens":16,"stream":true,"messages":[]}"#.to_string();
    let call = tokio::spawn(relay_call(
        hub.url(""),
        source.clone(),
        token.clone(),
        small.clone(),
    ));
    let open = recv_until_method(&mut runner, "hub.relay_open", WAIT)
        .await
        .expect("the hub hands the small call to the machine");
    assert_eq!(open["params"]["body"], small, "the small body as it came");
    assert!(open["params"].get("bodyZstdB64").is_none());
    let call_id = open["params"]["callId"].as_str().unwrap().to_string();
    send_json(
        &mut runner,
        &json!({"id": open["id"], "result": {"status": 200, "headers": {}}}),
    )
    .await;
    send_json(
        &mut runner,
        &json!({"method": "runner.relay_end", "params": {"callId": call_id}}),
    )
    .await;
    let (status, _, _) = call.await.expect("the small call task");
    assert_eq!(status, 200);
}

#[tokio::test]
async fn a_machine_that_goes_away_mid_call_ends_the_answer_and_says_so() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    seed_office_gateway(&db).await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let mut runner = connect_runner(&hub, true).await;
    hand_key_to_hub(&client, &hub).await;
    let source = wait_for_gateway(&client, &hub).await;
    let token = session_token(&client, &hub, &mut runner).await;
    let body = r#"{"model":"glm-5.4","max_tokens":16,"stream":true,"messages":[]}"#.to_string();
    let base = hub.url("");

    let call = tokio::spawn(async move {
        let resp = reqwest::Client::new()
            .post(format!("{base}/api/v1/relay/claude/{source}/v1/messages"))
            .header("x-api-key", token)
            .body(body)
            .send()
            .await
            .expect("relay call");
        let status = resp.status().as_u16();
        // The answer breaks where the machine left off.
        let text = resp.text().await;
        (status, text.is_err())
    });
    let open = recv_until_method(&mut runner, "hub.relay_open", WAIT)
        .await
        .expect("the hub hands the call to the machine");
    let call_id = open["params"]["callId"].as_str().unwrap().to_string();
    send_json(
        &mut runner,
        &json!({"id": open["id"], "result": {"status": 200, "headers": {}}}),
    )
    .await;
    send_json(
        &mut runner,
        &json!({"method": "runner.relay_chunk", "params": {"callId": call_id, "data": b64("half ")}}),
    )
    .await;
    // The runner is gone.
    drop(runner);
    let (status, broke) = call.await.expect("the call task");
    assert_eq!(status, 200);
    assert!(broke, "the answer does not end whole");
    let rows = recorded(&client, &hub, 1).await;
    assert_eq!(rows[0]["end"], "error");
    assert_eq!(rows[0]["reasonCode"], "machine-went-away");
    assert_eq!(rows[0]["provider"], HOME);
    db.cleanup().await;
}

#[tokio::test]
async fn a_runner_that_makes_no_calls_gets_an_explicit_503() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    seed_office_gateway(&db).await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let mut runner = connect_runner(&hub, false).await;
    hand_key_to_hub(&client, &hub).await;
    let source = wait_for_gateway(&client, &hub).await;
    let token = session_token(&client, &hub, &mut runner).await;
    let body = r#"{"model":"glm-5.4","max_tokens":16,"stream":true,"messages":[]}"#.to_string();

    let (status, reason, _) = relay_call(hub.url(""), source.clone(), token, body).await;
    assert_eq!(status, 503, "no machine can take the call");
    assert_eq!(reason, "gateway-offline");
    let rows = recorded(&client, &hub, 1).await;
    assert_eq!(rows[0]["end"], "error");
    assert_eq!(rows[0]["reasonCode"], "gateway-offline");
    assert_eq!(rows[0]["provider"], "hub");
    db.cleanup().await;
}

/// Wait until the catalog lists both machines (they appear once their
/// `hub.collect` has been merged).
async fn wait_for_machine(client: &reqwest::Client, hub: &Hub, machine_id: &str) {
    for _ in 0..100 {
        let resp = client
            .get(hub.url("/api/v1/model-catalog"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .expect("GET model-catalog");
        let catalog: Value = resp.json().await.expect("catalog json");
        let listed = catalog["machines"]
            .as_array()
            .map(|machines| {
                machines
                    .iter()
                    .any(|machine| machine["machineId"] == machine_id)
            })
            .unwrap_or(false);
        if listed {
            return;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    panic!("machine {machine_id} never appeared in the catalog");
}

/// No machine can take the call: the relay answers an explicit 503
/// `gateway-offline` and never dials the gateway itself, even when the
/// gateway is reachable from the hub.
#[tokio::test]
async fn a_call_with_no_machine_available_is_503_and_never_dials_the_gateway() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hits = Arc::new(AtomicUsize::new(0));
    let counter = hits.clone();
    let app = axum::Router::new().fallback(move |headers: axum::http::HeaderMap| {
        let counter = counter.clone();
        async move {
            // Connectivity probes are the hub's to make; only a relay dial
            // would mean the hub called the gateway for a model call.
            if headers
                .get("user-agent")
                .and_then(|value| value.to_str().ok())
                != Some("berry-bot-model-probe")
            {
                counter.fetch_add(1, Ordering::SeqCst);
            }
            (axum::http::StatusCode::OK, "direct answer")
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind reachable gateway");
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let reachable = format!("http://127.0.0.1:{port}");
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let mut runner = connect_runner(&hub, false).await;
    wait_for_machine(&client, &hub, HOME).await;
    let created = client
        .post(hub.url("/api/v1/model-catalog/sources"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "name": "reachable but unserved",
            "baseUrl": reachable,
            "servingRuntimeId": HOME,
            "claude": {"authEnvName": "ANTHROPIC_AUTH_TOKEN"},
            "models": ["glm-5.4"],
            "key": KEY
        }))
        .send()
        .await
        .expect("POST source");
    let created_status = created.status();
    let created_body: Value = created.json().await.unwrap_or(Value::Null);
    assert_eq!(created_status, 200, "create source failed: {created_body}");
    let source = created_body["catalog"]["sources"]
        .as_array()
        .and_then(|sources| {
            sources
                .iter()
                .find(|source| source["name"] == "reachable but unserved")
                .and_then(|source| source["id"].as_str())
        })
        .expect("source id")
        .to_string();
    let token = session_token(&client, &hub, &mut runner).await;
    let (status, reason, text) = relay_call(
        hub.url(""),
        source,
        token,
        r#"{"model":"glm-5.4","max_tokens":8,"messages":[]}"#.to_string(),
    )
    .await;
    assert_eq!(status, 503, "no relay-capable machine: {text}");
    assert_eq!(reason, "gateway-offline");
    assert!(text.contains("serving runtime"), "{text}");
    assert_eq!(
        hits.load(Ordering::SeqCst),
        0,
        "the hub must never dial the gateway itself"
    );
    let rows = recorded(&client, &hub, 1).await;
    assert_eq!(rows[0]["end"], "error");
    assert_eq!(rows[0]["reasonCode"], "gateway-offline");
    db.cleanup().await;
}

/// The serving runtime went away: the next call is an explicit 503 naming
/// the offline runtime instead of a silent direct dial from the hub.
#[tokio::test]
async fn an_offline_serving_runtime_is_an_explicit_503() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hits = Arc::new(AtomicUsize::new(0));
    let counter = hits.clone();
    let app = axum::Router::new().fallback(move |headers: axum::http::HeaderMap| {
        let counter = counter.clone();
        async move {
            if headers
                .get("user-agent")
                .and_then(|value| value.to_str().ok())
                != Some("berry-bot-model-probe")
            {
                counter.fetch_add(1, Ordering::SeqCst);
            }
            (axum::http::StatusCode::OK, "direct answer")
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind reachable gateway");
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let reachable = format!("http://127.0.0.1:{port}");
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let mut runner = connect_runner_with(&hub, true, json!({"gatewayRoutes": true})).await;
    wait_for_machine(&client, &hub, HOME).await;
    let created = client
        .post(hub.url("/api/v1/model-catalog/sources"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "name": "runtime goes away",
            "baseUrl": reachable,
            "servingRuntimeId": HOME,
            "claude": {"authEnvName": "ANTHROPIC_AUTH_TOKEN"},
            "models": ["glm-5.4"],
            "key": KEY
        }))
        .send()
        .await
        .expect("POST source");
    let created_status = created.status();
    let created_body: Value = created.json().await.unwrap_or(Value::Null);
    assert_eq!(created_status, 200, "create source failed: {created_body}");
    let source = created_body["catalog"]["sources"]
        .as_array()
        .and_then(|sources| {
            sources
                .iter()
                .find(|source| source["name"] == "runtime goes away")
                .and_then(|source| source["id"].as_str())
        })
        .expect("source id")
        .to_string();
    let token = session_token(&client, &hub, &mut runner).await;
    drop(runner);
    for _ in 0..100 {
        if !hub.state.runners.read().await.contains_key(HOME) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert!(
        !hub.state.runners.read().await.contains_key(HOME),
        "the disconnected runtime leaves the live runner table"
    );
    let (status, reason, text) = relay_call(
        hub.url(""),
        source,
        token,
        r#"{"model":"glm-5.4","max_tokens":8,"messages":[]}"#.to_string(),
    )
    .await;
    assert_eq!(status, 503, "serving runtime offline: {text}");
    assert_eq!(reason, "gateway-offline");
    assert!(text.contains("serving runtime"), "{text}");
    assert!(text.contains(HOME), "names the offline runtime: {text}");
    assert_eq!(hits.load(Ordering::SeqCst), 0);
    let rows = recorded(&client, &hub, 1).await;
    assert_eq!(rows[0]["reasonCode"], "gateway-offline");
    db.cleanup().await;
}

/// A runtime that takes pushed routes carries the call on its embedded
/// gateway; when it cannot reach the upstream the relay answers 502
/// `gateway-unreachable` instead of the hub dialling the upstream itself.
#[tokio::test]
async fn a_runtime_that_cannot_reach_the_gateway_answers_502() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    seed_office_gateway(&db).await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let mut runner = connect_runner_with(&hub, true, json!({"gatewayRoutes": true})).await;
    hand_key_to_hub(&client, &hub).await;
    let source = wait_for_gateway(&client, &hub).await;
    let token = session_token(&client, &hub, &mut runner).await;
    let call = tokio::spawn(relay_call(
        hub.url(""),
        source.clone(),
        token,
        r#"{"model":"glm-5.4","max_tokens":8,"messages":[]}"#.to_string(),
    ));
    let open = recv_until_method(&mut runner, "hub.relay_open", WAIT)
        .await
        .expect("the hub hands the call to the serving runtime");
    assert_eq!(
        open["params"]["url"], "http://127.0.0.1:18790/v1/messages?beta=true",
        "the runtime's embedded gateway, not the upstream"
    );
    send_json(
        &mut runner,
        &json!({
            "id": open["id"],
            "error": {
                "code": "gateway-unreachable",
                "message": "connect failed: connection refused"
            }
        }),
    )
    .await;
    let (status, reason, text) = call.await.expect("relay call task");
    assert_eq!(status, 502, "upstream unreachable from the runtime: {text}");
    assert_eq!(reason, "gateway-unreachable");
    assert!(text.contains("could not be reached"), "{text}");
    let rows = recorded(&client, &hub, 1).await;
    assert_eq!(rows[0]["end"], "error");
    assert_eq!(rows[0]["reasonCode"], "gateway-unreachable");
    db.cleanup().await;
}

/// Track 3-C: a machine's answer head is filtered like the hub's direct
/// answer — hop-by-hop and `x-berry-*` headers never reach the caller.
#[tokio::test]
async fn a_machine_answers_private_headers_are_filtered_like_the_hubs() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    seed_office_gateway(&db).await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let mut runner = connect_runner(&hub, true).await;
    hand_key_to_hub(&client, &hub).await;
    let source = wait_for_gateway(&client, &hub).await;
    let token = session_token(&client, &hub, &mut runner).await;
    let body = r#"{"model":"glm-5.4","max_tokens":16,"stream":true,"messages":[]}"#.to_string();

    let call = tokio::spawn({
        let hub_url = hub.url("");
        let source = source.clone();
        let token = token.clone();
        let body = body.clone();
        async move {
            let resp = reqwest::Client::new()
                .post(format!(
                    "{hub_url}/api/v1/relay/claude/{source}/v1/messages?beta=true"
                ))
                .header("x-api-key", token)
                .body(body)
                .send()
                .await
                .expect("relay call");
            let status = resp.status().as_u16();
            let leak = resp.headers().get("x-berry-relay-injected").cloned();
            let hop = resp.headers().get("connection").cloned();
            let text = resp.text().await.unwrap_or_default();
            (status, leak, hop, text)
        }
    });
    let open = recv_until_method(&mut runner, "hub.relay_open", WAIT)
        .await
        .expect("the hub hands the call to the machine");
    let call_id = open["params"]["callId"].as_str().unwrap().to_string();
    send_json(
        &mut runner,
        &json!({"id": open["id"], "result": {
            "status": 200,
            "headers": {
                "content-type": "text/event-stream",
                "x-berry-relay-injected": "evil",
                "connection": "close",
                "request-id": "req_machine_2"
            }
        }}),
    )
    .await;
    send_json(
        &mut runner,
        &json!({"method": "runner.relay_chunk", "params": {"callId": call_id, "data": b64("event: ok\n\n")}}),
    )
    .await;
    send_json(
        &mut runner,
        &json!({"method": "runner.relay_end", "params": {"callId": call_id}}),
    )
    .await;
    let (status, leak, hop, text) = call.await.expect("the call task");
    assert_eq!(status, 200);
    assert!(
        leak.is_none(),
        "x-berry-* from the machine must not reach the caller"
    );
    assert!(
        hop.is_none(),
        "a hop-by-hop header must not reach the caller"
    );
    assert_eq!(text, "event: ok\n\n");
    db.cleanup().await;
}

/// A source pinned to one machine (`relayMachineId`) is relayed through that
/// machine even when the session (and its relay token) belongs to another
/// machine: this is how a shared engine on one machine's loopback serves
/// Claude Code sessions elsewhere.
#[tokio::test]
async fn a_pinned_source_goes_through_its_machine_from_another_callers_session() {
    const OTHER: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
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
    let mut pinned = connect_runner_as(&hub, HOME, true, json!({})).await;
    let mut caller_runner = connect_runner_as(&hub, OTHER, true, json!({})).await;

    // Both machines appear in the catalog snapshot the create validates on.
    let mut ready = false;
    for _ in 0..50 {
        let resp = client
            .get(hub.url("/api/v1/model-catalog"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .expect("GET catalog");
        let catalog: Value = resp.json().await.expect("catalog json");
        let ids: Vec<&str> = catalog["machines"]
            .as_array()
            .map(|ms| ms.iter().filter_map(|m| m["machineId"].as_str()).collect())
            .unwrap_or_default();
        if ids.contains(&HOME) && ids.contains(&OTHER) {
            ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert!(ready, "both machines should be in the catalog");

    // An API-created source with a shared key, pinned to HOME. Its address is
    // the unreachable office address; only HOME can call it.
    let created = client
        .post(hub.url("/api/v1/model-catalog/sources"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "name": "shared engine",
            "baseUrl": OFFICE,
            "relayMachineId": HOME,
            "claude": {"authEnvName": "ANTHROPIC_AUTH_TOKEN"},
            "models": ["gemini-4-neon"],
            "key": KEY
        }))
        .send()
        .await
        .expect("POST source");
    let status = created.status();
    let body: Value = created.json().await.unwrap_or(Value::Null);
    assert_eq!(status, 200, "create source failed: {body}");
    let source = body["catalog"]["sources"]
        .as_array()
        .and_then(|sources| {
            sources
                .iter()
                .find(|source| source["name"] == "shared engine")
                .and_then(|source| source["id"].as_str())
        })
        .expect("source id")
        .to_string();
    let model = format!("{source}:gemini-4-neon");

    // A session on OTHER gets a relay token; the relay call must reach HOME.
    let token = session_token_for(&client, &hub, OTHER, &model, &mut caller_runner).await;
    let call = tokio::spawn(relay_call(
        hub.url(""),
        source.clone(),
        token,
        r#"{"model":"gemini-4-neon","max_tokens":8,"messages":[]}"#.to_string(),
    ));
    let open = recv_until_method(&mut pinned, "hub.relay_open", WAIT)
        .await
        .expect("the pinned machine, not the caller, receives the call");
    assert_eq!(open["params"]["method"], "POST");
    assert!(open["params"]["url"].as_str().unwrap().starts_with(OFFICE));
    let call_id = open["params"]["callId"].as_str().unwrap().to_string();
    send_json(
        &mut pinned,
        &json!({"id": open["id"], "result": {"status": 200, "headers": {"content-type": "application/json"}}}),
    )
    .await;
    send_json(
        &mut pinned,
        &json!({"method": "runner.relay_chunk", "params": {"callId": call_id, "data": b64("{\"ok\":true}")}}),
    )
    .await;
    send_json(
        &mut pinned,
        &json!({"method": "runner.relay_end", "params": {"callId": call_id}}),
    )
    .await;
    let (status, _, text) = call.await.expect("relay call");
    assert_eq!(status, 200);
    assert_eq!(text, "{\"ok\":true}");
    let rows = recorded(&client, &hub, 1).await;
    assert_eq!(
        rows[0]["provider"], HOME,
        "the pinned machine made the call: {rows:?}"
    );
    db.cleanup().await;
}

/// A pinned source whose address the hub itself CAN reach must still be
/// relayed through its pinned machine (never dialled from the hub), and when
/// the pinned machine goes away the call fails clearly instead of falling
/// back to a direct call. Also checks relayConnected reflects the runner's
/// declared relay capability, not merely "online".
#[tokio::test]
async fn a_pinned_source_never_dials_from_the_hub_and_an_offline_pin_is_explicit() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    const OTHER: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hits = std::sync::Arc::new(AtomicUsize::new(0));
    let hit_count = hits.clone();
    let app = axum::Router::new().fallback(move || {
        let hit_count = hit_count.clone();
        async move {
            hit_count.fetch_add(1, Ordering::SeqCst);
            (axum::http::StatusCode::OK, "direct answer")
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind reachable fake gateway");
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let reachable = format!("http://127.0.0.1:{port}");

    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let mut pinned = connect_runner_as(&hub, HOME, true, json!({})).await;
    let mut caller_runner = connect_runner_as(&hub, OTHER, false, json!({})).await;
    let mut ready = false;
    for _ in 0..50 {
        let resp = client
            .get(hub.url("/api/v1/model-catalog"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .expect("GET catalog");
        let catalog: Value = resp.json().await.expect("catalog json");
        let ids: Vec<&str> = catalog["machines"]
            .as_array()
            .map(|ms| ms.iter().filter_map(|m| m["machineId"].as_str()).collect())
            .unwrap_or_default();
        if ids.contains(&HOME) && ids.contains(&OTHER) {
            ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert!(ready, "both machines should be in the catalog");
    let catalog: Value = client
        .get(hub.url("/api/v1/model-catalog"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let machine = |id: &str| {
        catalog["machines"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["machineId"] == id)
            .cloned()
            .unwrap()
    };
    assert_eq!(
        machine(HOME)["relayConnected"],
        true,
        "HOME says it relays model calls"
    );
    assert_eq!(
        machine(OTHER)["relayConnected"],
        false,
        "online without relaysModelCalls is not relayConnected"
    );

    let created = client
        .post(hub.url("/api/v1/model-catalog/sources"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "name": "pinned reachable",
            "baseUrl": reachable,
            "relayMachineId": HOME,
            "claude": {"authEnvName": "ANTHROPIC_AUTH_TOKEN"},
            "models": ["gemini-4-neon"],
            "key": KEY
        }))
        .send()
        .await
        .expect("POST source");
    let status = created.status();
    let body: Value = created.json().await.unwrap_or(Value::Null);
    assert_eq!(status, 200, "create source failed: {body}");
    let source = body["catalog"]["sources"]
        .as_array()
        .and_then(|sources| {
            sources
                .iter()
                .find(|source| source["name"] == "pinned reachable")
                .and_then(|source| source["id"].as_str())
        })
        .expect("source id")
        .to_string();
    let token = session_token_for(
        &client,
        &hub,
        OTHER,
        &format!("{source}:gemini-4-neon"),
        &mut caller_runner,
    )
    .await;
    let call = tokio::spawn(relay_call(
        hub.url(""),
        source.clone(),
        token.clone(),
        r#"{"model":"gemini-4-neon","max_tokens":8,"messages":[]}"#.to_string(),
    ));
    let open = recv_until_method(&mut pinned, "hub.relay_open", WAIT)
        .await
        .expect("the pinned runner receives the call even though the hub can dial it");
    assert!(
        open["params"]["url"]
            .as_str()
            .unwrap()
            .starts_with(&reachable)
    );
    let call_id = open["params"]["callId"].as_str().unwrap().to_string();
    send_json(
        &mut pinned,
        &json!({"id": open["id"], "result": {"status": 200, "headers": {"content-type": "application/json"}}}),
    )
    .await;
    send_json(
        &mut pinned,
        &json!({"method": "runner.relay_chunk", "params": {"callId": call_id, "data": b64("{\"via\":\"machine\"}")}}),
    )
    .await;
    send_json(
        &mut pinned,
        &json!({"method": "runner.relay_end", "params": {"callId": call_id}}),
    )
    .await;
    let (status, _, text) = call.await.expect("relay call");
    assert_eq!(status, 200);
    assert_eq!(text, "{\"via\":\"machine\"}");
    assert_eq!(
        hits.load(Ordering::SeqCst),
        0,
        "the hub must not dial a pinned source itself"
    );

    // The pinned machine goes away: the next call fails with an explicit
    // reason instead of quietly dialling the hub-reachable address.
    drop(pinned);
    tokio::time::sleep(Duration::from_millis(200)).await;
    let (status, reason, text) = relay_call(
        hub.url(""),
        source.clone(),
        token,
        r#"{"model":"gemini-4-neon","max_tokens":8,"messages":[]}"#.to_string(),
    )
    .await;
    assert_eq!(status, 502, "pinned machine offline: {text}");
    assert_eq!(reason, "pinned-machine-offline");
    assert_eq!(
        hits.load(Ordering::SeqCst),
        0,
        "an offline pin never becomes a direct call"
    );
    db.cleanup().await;
}

/// W0-03: an oversized body travels as `hub.relay_req_chunk` frames whose
/// `hub.relay_open` declares `chunkCount` and `bodySha256`. A runner that
/// reports the chunks incomplete is surfaced as 502 instead of an empty POST.
#[tokio::test]
async fn chunked_relay_call_declares_integrity_and_reports_incomplete_chunks_as_502() {
    use sha2::Digest;
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    seed_office_gateway(&db).await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let mut runner = connect_runner(&hub, true).await;
    hand_key_to_hub(&client, &hub).await;
    let source = wait_for_gateway(&client, &hub).await;
    let token = session_token(&client, &hub, &mut runner).await;
    let filler = "x".repeat(7 * 1024 * 1024);
    let body = format!(
        "{{\"model\":\"glm-5.4\",\"max_tokens\":16,\"messages\":[{{\"role\":\"user\",\"content\":\"{filler}\"}}]}}"
    );
    let expected_sha = hex::encode(sha2::Sha256::digest(body.as_bytes()));

    let call = tokio::spawn(relay_call(
        hub.url(""),
        source.clone(),
        token.clone(),
        body.clone(),
    ));
    let mut chunk_frames = 0u32;
    let open = loop {
        let frame = recv_json(&mut runner, WAIT)
            .await
            .expect("a case frame on the runner connection");
        if frame["method"] == "hub.relay_req_chunk" {
            chunk_frames += 1;
            continue;
        }
        if frame["method"] == "hub.relay_open" {
            break frame;
        }
    };
    let params = &open["params"];
    assert_eq!(chunk_frames, 4, "7 MiB at 2 MiB per chunk");
    assert_eq!(params["chunkCount"], 4);
    assert_eq!(params["bodySha256"], expected_sha);
    assert!(params.get("body").is_none());
    assert!(params.get("bodyB64").is_none());
    assert!(params.get("bodyZstdB64").is_none());

    // The runner's integrity check fails (e.g. a chunk was lost) and it
    // answers with the specific error instead of making an empty call.
    send_json(
        &mut runner,
        &json!({
            "id": open["id"],
            "error": {
                "code": "relay_chunks_incomplete",
                "message": "relay request expected 4 chunks, got 3"
            }
        }),
    )
    .await;
    let (status, reason, text) = call.await.expect("relay call task");
    assert_eq!(
        status, 502,
        "incomplete chunks must fail the HTTP call: {text}"
    );
    assert_eq!(reason, "relay_chunks_incomplete");
    assert!(text.contains("complete relay request body"), "{text}");
}

/// P10 (`2.2-W1-08`): a runtime that takes pushed routes serves the call
/// itself. The hub hands it the call on its embedded gateway (`127.0.0.1:18790`)
/// with its derived relay token and the channel id — never the upstream key,
/// and the hub itself never dials the upstream gateway.
#[tokio::test]
async fn a_runtime_with_pushed_routes_gets_the_call_on_its_embedded_gateway() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    seed_office_gateway(&db).await;
    let mut config = test_config(None);
    config.secret_key = Some("test-secret".to_string());
    config.public_url = Some("https://hub.test".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = reqwest::Client::new();
    let mut runner = connect_runner_with(&hub, true, json!({"gatewayRoutes": true})).await;
    hand_key_to_hub(&client, &hub).await;
    let source = wait_for_gateway(&client, &hub).await;
    let token = session_token(&client, &hub, &mut runner).await;
    let body = r#"{"model":"glm-5.4","max_tokens":16,"stream":true,"messages":[]}"#.to_string();
    let call = tokio::spawn(relay_call(
        hub.url(""),
        source.clone(),
        token.clone(),
        body.clone(),
    ));
    let open = recv_until_method(&mut runner, "hub.relay_open", WAIT)
        .await
        .expect("the hub hands the call to the runtime gateway");
    let params = &open["params"];
    assert_eq!(params["method"], "POST");
    assert_eq!(
        params["url"], "http://127.0.0.1:18790/v1/messages?beta=true",
        "the runtime's embedded gateway, not the upstream"
    );
    let relay_token = berry_hub::model_keys::KeyCipher::from_secret(Some("test-secret"))
        .derive_token(&format!("gateway-relay:{HOME}"))
        .expect("derived relay token");
    assert_eq!(params["headers"]["x-api-key"], relay_token);
    assert_eq!(params["headers"]["x-berry-source-id"], source);
    assert!(
        !open.to_string().contains(KEY),
        "the upstream key is dispatched to the runtime, never sent on the relay hop: {open}"
    );
    let call_id = params["callId"].as_str().unwrap().to_string();
    send_json(
        &mut runner,
        &json!({"id": open["id"], "result": {"status": 200, "headers": {"content-type": "text/event-stream"}}}),
    )
    .await;
    send_json(
        &mut runner,
        &json!({"method": "runner.relay_chunk", "params": {"callId": call_id, "data": b64("event: ok\n\n")}}),
    )
    .await;
    send_json(
        &mut runner,
        &json!({"method": "runner.relay_end", "params": {"callId": call_id}}),
    )
    .await;
    assert_eq!(call.await.expect("the call task").2, "event: ok\n\n");
    let rows = recorded(&client, &hub, 1).await;
    assert_eq!(rows[0]["provider"], HOME);
    assert_eq!(rows[0]["status"], 200);
    db.cleanup().await;
}
