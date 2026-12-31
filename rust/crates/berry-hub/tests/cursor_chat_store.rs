//! `2.1-W1-05` / `RC-M9`: `GET /api/v1/sessions/{id}/cursor-chat-store` —
//! routing, auth, legacy error codes and the machine probe request. The
//! runner-side probe itself is unit-tested in `berry-runner/src/cursor_store.rs`.
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use std::time::Duration;

use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(2);

async fn json_response(resp: reqwest::Response) -> (u16, Value) {
    let status = resp.status().as_u16();
    let value = resp.json().await.expect("JSON response body");
    (status, value)
}

async fn create_session(client: &Client, hub: &Hub, body: Value) -> Value {
    let resp = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&body)
        .send()
        .await
        .expect("create session request");
    let (status, body) = json_response(resp).await;
    assert_eq!(status, 200, "create session: {body}");
    body
}

async fn get_status(client: &Client, hub: &Hub, session_id: &str, token: &str) -> (u16, Value) {
    json_response(
        client
            .get(hub.url(&format!("/api/v1/sessions/{session_id}/cursor-chat-store")))
            .bearer_auth(token)
            .send()
            .await
            .expect("cursor store request"),
    )
    .await
}

async fn connect_local_runner(hub: &Hub, machine_id: &str) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    send_json(
        &mut ws,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": machine_id,
                "runnerVersion": "test-runner-0.1.0",
                "capabilities": {
                    "test": true,
                    "localReads": true,
                    "agents": ["claude", "cursor"]
                },
                "namespace": "default"
            }
        }),
    )
    .await;
    let resp = recv_response(&mut ws, "h1", WAIT)
        .await
        .expect("runner.hello response");
    assert!(resp.is_null() || resp.get("error").is_none(), "{resp:?}");
    ws
}

#[tokio::test]
async fn cursor_chat_store_asks_the_machines_runner_and_returns_its_probe() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    create_session(
        &client,
        &hub,
        json!({
            "sessionId": "s-cur",
            "machineId": "m-cur",
            "agent": "cursor",
            "cwd": "/ws/proj",
            "metadata": {"cursorSessionId": "cid-1", "path": "/ws/proj"}
        }),
    )
    .await;
    let mut runner = connect_local_runner(&hub, "m-cur").await;

    let base = hub.http_base.clone();
    let getting = tokio::spawn(async move {
        let resp = Client::new()
            .get(format!("{base}/api/v1/sessions/s-cur/cursor-chat-store"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .expect("cursor store request");
        json_response(resp).await
    });

    let frame = recv_json(&mut runner, WAIT).await.expect("hub.local");
    assert_eq!(frame["method"], "hub.local", "{frame}");
    assert_eq!(frame["params"]["op"], "cursorChatStore", "{frame}");
    assert_eq!(frame["params"]["sessionId"], "s-cur", "{frame}");
    assert_eq!(frame["params"]["cwd"], "/ws/proj", "{frame}");
    assert_eq!(frame["params"]["nativeSessionId"], "cid-1", "{frame}");
    assert_eq!(frame["params"]["agent"], "cursor", "{frame}");
    send_json(
        &mut runner,
        &json!({
            "id": frame["id"],
            "result": {"cursorStore": {"onDisk": true, "store": "acp"}}
        }),
    )
    .await;

    let (status, body) = getting.await.expect("join get");
    assert_eq!(status, 200, "{body}");
    assert_eq!(body, json!({"onDisk": true, "store": "acp"}));
}

#[tokio::test]
async fn cursor_chat_store_fails_honestly_without_a_probe() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let _runner = connect_local_runner(&hub, "m-cur").await;

    // A non-cursor session: legacy 409 resume_unavailable.
    create_session(
        &client,
        &hub,
        json!({"sessionId": "s-other", "machineId": "m-cur", "agent": "claude"}),
    )
    .await;
    let (status, body) = get_status(&client, &hub, "s-other", CLIENT_TOKEN).await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], "resume_unavailable", "{body}");

    // A cursor session with no Cursor resume metadata: same.
    create_session(
        &client,
        &hub,
        json!({"sessionId": "s-bare", "machineId": "m-cur", "agent": "cursor"}),
    )
    .await;
    let (status, body) = get_status(&client, &hub, "s-bare", CLIENT_TOKEN).await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], "resume_unavailable", "{body}");

    // A cursor session whose machine has no runner: 409 runner_unavailable.
    create_session(
        &client,
        &hub,
        json!({
            "sessionId": "s-offline",
            "machineId": "m-offline",
            "agent": "cursor",
            "cwd": "/ws/proj",
            "metadata": {"cursorSessionId": "cid-1"}
        }),
    )
    .await;
    let (status, body) = get_status(&client, &hub, "s-offline", CLIENT_TOKEN).await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], "runner_unavailable", "{body}");

    // A runner that predates hub.local: 501 method_not_found, not a fake false.
    let _old_runner = connect_runner(&hub, "m-old").await;
    create_session(
        &client,
        &hub,
        json!({
            "sessionId": "s-old",
            "machineId": "m-old",
            "agent": "cursor",
            "cwd": "/ws/proj",
            "metadata": {"cursorSessionId": "cid-1"}
        }),
    )
    .await;
    let (status, body) = get_status(&client, &hub, "s-old", CLIENT_TOKEN).await;
    assert_eq!(status, 501, "{body}");
    assert_eq!(body["error"]["code"], "method_not_found", "{body}");

    // Another namespace cannot read the session at all.
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/auth/register"))
            .bearer_auth(CLIENT_TOKEN)
            .json(
                &json!({"username": "cur-user", "password": "password-123", "namespace": "other"}),
            )
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 201, "{body}");
    let (_, login) = json_response(
        client
            .post(hub.url("/api/v1/auth/login"))
            .json(&json!({"username": "cur-user", "password": "password-123"}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    let token = login["accessToken"].as_str().expect("accessToken");
    let (status, body) = get_status(&client, &hub, "s-cur", token).await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], "session_not_found", "{body}");
}
