//! `2.1-W1-06` / `PR-P2`: `GET /api/v1/sessions/{id}/agent-profile` and the
//! bootstrap capability subset. Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use common::*;
use reqwest::Client;
use serde_json::{Value, json};

async fn json_response(resp: reqwest::Response) -> (u16, Value) {
    let status = resp.status().as_u16();
    let value = resp.json().await.expect("JSON response body");
    (status, value)
}

async fn create_session(client: &Client, hub: &Hub, body: Value) -> (u16, Value) {
    let resp = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&body)
        .send()
        .await
        .expect("create session request");
    json_response(resp).await
}

#[tokio::test]
async fn bootstrap_declares_only_the_capabilities_the_hub_serves() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/bootstrap"))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["clientCapabilities"]["timelineRead"], 1, "{body}");
    // Directory endpoints are not served yet: the capability stays unset
    // rather than promising routes that do not exist.
    assert!(
        body["clientCapabilities"].get("agentDirectory").is_none(),
        "{body}"
    );
}

#[tokio::test]
async fn agent_profile_reflects_runner_availability_and_steering_gates() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = create_session(
        &client,
        &hub,
        json!({"sessionId": "s-prof", "machineId": "m-prof", "agent": "claude"}),
    )
    .await;
    assert_eq!(status, 200, "{body}");

    // No runner connected yet: inactive capabilities (no model/effort/steer),
    // but the static permission modes and label are still described.
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/sessions/s-prof/agent-profile"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["contract"], 1);
    assert_eq!(body["flavor"], "claude");
    assert_eq!(body["sessionId"], "s-prof");
    assert_eq!(body["capabilities"]["active"], false);
    assert_eq!(body["capabilities"]["modelChange"], false);
    assert_eq!(body["capabilities"]["steer"], false);
    assert_eq!(body["capabilities"]["label"], "Claude");
    assert_eq!(body["capabilities"]["permissionModes"][0], "default");

    // With the machine's runner online the session is active and its
    // capabilities are offered (legacy `describeAgent` for a claude session).
    let _runner = connect_runner(&hub, "m-prof").await;
    let resp = client
        .get(hub.url("/api/v1/sessions/s-prof/agent-profile"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(
        resp.headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("private, no-store")
    );
    let (status, body) = json_response(resp).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["capabilities"]["active"], true);
    assert_eq!(body["capabilities"]["remote"], true);
    assert_eq!(body["capabilities"]["modelChange"], true);
    assert_eq!(body["capabilities"]["effort"], true);
    assert_eq!(body["capabilities"]["combinedEffort"], true);
    assert_eq!(body["capabilities"]["steer"], true);

    // agy's steer gate reads the session's metadata: stream-json cannot
    // steer; an acp session can.
    let (status, _) = create_session(
        &client,
        &hub,
        json!({"sessionId": "s-agy-old", "machineId": "m-prof", "agent": "agy",
            "metadata": {"agyProtocol": "stream-json"}}),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let (status, _) = create_session(
        &client,
        &hub,
        json!({"sessionId": "s-agy-acp", "machineId": "m-prof", "agent": "agy",
            "metadata": {"agyProtocol": "acp"}}),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    for (session_id, expected) in [("s-agy-old", false), ("s-agy-acp", true)] {
        let (_, body) = json_response(
            client
                .get(hub.url(&format!("/api/v1/sessions/{session_id}/agent-profile")))
                .bearer_auth(CLIENT_TOKEN)
                .send()
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(
            body["capabilities"]["steer"], expected,
            "{session_id}: {body}"
        );
    }
}

#[tokio::test]
async fn agent_profile_rejects_unknown_flavors_and_other_namespaces() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = create_session(
        &client,
        &hub,
        json!({"sessionId": "s-nope", "agent": "nope"}),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/sessions/s-nope/agent-profile"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "unsupported_flavor", "{body}");

    // A user of another namespace cannot see a session of the default one.
    let resp = client
        .post(hub.url("/api/v1/auth/register"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"username": "ap-user", "password": "password-123", "namespace": "other"}))
        .send()
        .await
        .unwrap();
    let (status, body) = json_response(resp).await;
    assert_eq!(status, 201, "{body}");
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/auth/login"))
            .json(&json!({"username": "ap-user", "password": "password-123"}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let token = body["accessToken"].as_str().expect("accessToken");
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/sessions/s-nope/agent-profile"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], "session_not_found", "{body}");
}
