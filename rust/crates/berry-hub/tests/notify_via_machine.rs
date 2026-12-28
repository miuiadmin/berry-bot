//! A Telegram notification the hub cannot send itself goes through a machine
//! (MySQL + in-process hub + a fake runner that answers `hub.relay_open`): the
//! Bot API is unreachable from the hub's host, and an online machine makes the
//! call for the hub — the path a push to FCM takes.

mod common;

use std::time::Duration;

use base64::Engine;
use berry_hub::{NotifyConfig, TurnEndMode};
use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, PermissionOption, PermissionRequestRecord,
    RunnerEventBatch,
};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(3);
/// Shaped like a legacy runner's machine id.
const HOME: &str = "11111111-2222-4333-8444-555555555555";
const TOKEN: &str = "123456:TESTTOKEN";

fn b64(text: &str) -> String {
    base64::engine::general_purpose::STANDARD.encode(text)
}

/// Connect a runner that says it makes calls for the hub.
async fn connect_relay_runner(hub: &Hub) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    send_json(
        &mut ws,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": HOME,
                "runnerVersion": "test-runner-0.1.0",
                "capabilities": {"agents": ["claude"], "modelSetup": true},
                "relaysModelCalls": true
            }
        }),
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
        &json!({"id": ask["id"], "result": {"claude": {"status": "unconfigured"}, "keyRefs": {}}}),
    )
    .await;
    ws
}

fn permission_event(event_id: &str, session_id: &str) -> BerryEvent {
    let mut event = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::PermissionRequested {
            request: PermissionRequestRecord {
                request_id: "perm-1".into(),
                tool_call_id: Some("call-1".into()),
                kind: Some("approval".into()),
                title: Some("Run shell command".into()),
                options: vec![PermissionOption {
                    option_id: "allow_once".into(),
                    name: "Allow once".into(),
                    kind: "allow_once".into(),
                    description: None,
                }],
                ..Default::default()
            },
        },
    );
    event.timestamp = 123;
    event
}

/// The hub with Telegram configured behind an address nothing answers on:
/// its own call is refused at once, as the Bot API is from the hub's host.
fn telegram_config() -> NotifyConfig {
    NotifyConfig {
        telegram_bot_token: Some(TOKEN.into()),
        telegram_chat_id: Some("42".into()),
        telegram_api_base: "http://0.0.0.0:9".into(),
        timeout_ms: 2000,
        turn_end: TurnEndMode::Failed,
        ..NotifyConfig::default()
    }
}

async fn open_session_and_runner(hub: &Hub, session_id: &str) -> (Client, Ws) {
    let client = Client::new();
    let session = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"sessionId": session_id, "machineId": HOME, "agent": "claude"}))
        .send()
        .await
        .expect("create session");
    assert!(
        session.status().is_success(),
        "create session: {}",
        session.status()
    );
    let runner = connect_relay_runner(hub).await;
    (client, runner)
}

#[tokio::test]
async fn a_telegram_message_the_hub_cannot_send_goes_through_a_machine() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping a_telegram_message_the_hub_cannot_send_goes_through_a_machine: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let mut config = test_config(None);
    config.notify = telegram_config();
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with telegram");
    let (_client, mut runner) = open_session_and_runner(&hub, "sess-tg-1").await;

    let params = RunnerEventBatch {
        events: vec![permission_event("evt-tg-1", "sess-tg-1")],
    };
    send_json(
        &mut runner,
        &json!({"id": "e1", "method": "runner.event", "params": serde_json::to_value(params).expect("batch")}),
    )
    .await;
    let resp = recv_response(&mut runner, "e1", WAIT)
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");

    // The hub hands the Bot API call to the machine, exactly as it would have
    // made it: the address with the token in it, and the message.
    let open = recv_until_method(&mut runner, "hub.relay_open", WAIT)
        .await
        .expect("the hub hands the Telegram call to the machine");
    let params = &open["params"];
    assert_eq!(params["method"], "POST");
    assert_eq!(
        params["url"],
        format!("http://0.0.0.0:9/bot{TOKEN}/sendMessage")
    );
    let body: Value = serde_json::from_str(params["body"].as_str().expect("the body as text"))
        .expect("the body is JSON");
    assert_eq!(body["chat_id"], 42);
    let text = body["text"].as_str().expect("text");
    assert!(
        text.contains("[permission.requested] Permission requested"),
        "text: {text}"
    );

    // The machine's answer: the head, the bytes, the end.
    let call_id = params["callId"].as_str().unwrap().to_string();
    send_json(
        &mut runner,
        &json!({"id": open["id"], "result": {"status": 200, "headers": {"content-type": "application/json"}}}),
    )
    .await;
    send_json(
        &mut runner,
        &json!({"method": "runner.relay_chunk", "params": {"callId": call_id, "data": b64(r#"{"ok":true,"result":{"message_id":7}}"#)}}),
    )
    .await;
    send_json(
        &mut runner,
        &json!({"method": "runner.relay_end", "params": {"callId": call_id}}),
    )
    .await;

    // A second event is carried the same way (the path is not a one-off).
    let params = RunnerEventBatch {
        events: vec![permission_event("evt-tg-2", "sess-tg-1")],
    };
    send_json(
        &mut runner,
        &json!({"id": "e2", "method": "runner.event", "params": serde_json::to_value(params).expect("batch")}),
    )
    .await;
    let resp = recv_response(&mut runner, "e2", WAIT)
        .await
        .expect("second runner.event response");
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");
    let open = recv_until_method(&mut runner, "hub.relay_open", WAIT)
        .await
        .expect("the second call goes through the machine too");
    assert!(
        open["params"]["url"]
            .as_str()
            .unwrap()
            .ends_with("/sendMessage")
    );

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn a_machine_that_refuses_leaves_the_hub_quiet_and_standing() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping a_machine_that_refuses_leaves_the_hub_quiet_and_standing: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let mut config = test_config(None);
    config.notify = telegram_config();
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with telegram");
    let (client, mut runner) = open_session_and_runner(&hub, "sess-tg-2").await;

    let params = RunnerEventBatch {
        events: vec![permission_event("evt-tg-3", "sess-tg-2")],
    };
    send_json(
        &mut runner,
        &json!({"id": "e1", "method": "runner.event", "params": serde_json::to_value(params).expect("batch")}),
    )
    .await;
    let resp = recv_response(&mut runner, "e1", WAIT)
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");
    let open = recv_until_method(&mut runner, "hub.relay_open", WAIT)
        .await
        .expect("the hub hands the call to the machine");

    // The Bot API's answer through the machine: refused (a chat that does not exist).
    let call_id = open["params"]["callId"].as_str().unwrap().to_string();
    send_json(
        &mut runner,
        &json!({"id": open["id"], "result": {"status": 400, "headers": {"content-type": "application/json"}}}),
    )
    .await;
    send_json(
        &mut runner,
        &json!({"method": "runner.relay_chunk", "params": {"callId": call_id, "data": b64(r#"{"ok":false,"description":"Bad Request: chat not found"}"#)}}),
    )
    .await;
    send_json(
        &mut runner,
        &json!({"method": "runner.relay_end", "params": {"callId": call_id}}),
    )
    .await;

    // Nothing else is asked of the machine, and the hub goes on serving.
    assert!(
        recv_until_method(&mut runner, "hub.relay_open", Duration::from_millis(400))
            .await
            .is_none(),
        "a refused message is not retried"
    );
    let health = client.get(hub.url("/health")).send().await.expect("health");
    assert!(health.status().is_success());

    hub.abort();
    db.cleanup().await;
}
