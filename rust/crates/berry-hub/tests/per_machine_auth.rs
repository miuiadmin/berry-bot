//! `2.2-W0-02`: per-machine runner credentials — enroll, dual/per_machine
//! gating, machine-id binding and admin revocation.

mod common;

use berry_hub::config::RunnerAuthMode;
use common::{CLIENT_TOKEN, Hub, RUNNER_TOKEN, TempDb, test_config};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

async fn enroll(hub: &Hub, auth: Option<&str>, machine_id: &str) -> (u16, Value) {
    let mut request = reqwest::Client::new()
        .post(hub.url("/api/v1/runner/auth/enroll"))
        .json(&json!({ "machineId": machine_id }));
    if let Some(token) = auth {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.expect("enroll request");
    let status = response.status().as_u16();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    (status, body)
}

async fn runner_ws_status(hub: &Hub, token: &str, machine_id: Option<&str>) -> Result<(), u16> {
    let mut request = hub
        .ws_url("/ws/v1/runner")
        .into_client_request()
        .expect("ws request");
    request.headers_mut().insert(
        "Authorization",
        HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
    );
    if let Some(machine_id) = machine_id {
        request.headers_mut().insert(
            "X-Berry-Machine-Id",
            HeaderValue::from_str(machine_id).unwrap(),
        );
    }
    match tokio_tungstenite::connect_async(request).await {
        Ok((mut ws, _)) => {
            let _ = ws.close(None).await;
            Ok(())
        }
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            Err(response.status().as_u16())
        }
        Err(_) => Err(0),
    }
}

#[tokio::test]
async fn enroll_binds_machine_and_dual_mode_accepts_both_tokens() {
    let Some(db) = TempDb::new().await else {
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let machine_id = "machine-auth-dual";

    // No token -> 401; wrong token -> 401.
    assert_eq!(enroll(&hub, None, machine_id).await.0, 401);
    assert_eq!(enroll(&hub, Some("wrong"), machine_id).await.0, 401);

    let (status, body) = enroll(&hub, Some(RUNNER_TOKEN), machine_id).await;
    assert_eq!(status, 201, "{body}");
    let token = body["token"]
        .as_str()
        .expect("plaintext token once")
        .to_string();
    assert!(token.starts_with("brm_"));
    assert_eq!(body["machineId"], machine_id);
    assert_eq!(body["namespace"], "default");

    // Stored only as hash; plaintext never persisted.
    let hash = berry_hub::auth::sha256_hex(&token);
    let stored = hub
        .state
        .store
        .find_valid_machine_token(&hash)
        .await
        .expect("lookup")
        .expect("stored");
    assert_eq!(stored.machine_id, machine_id);
    assert_ne!(stored.token_hash, token);

    // Dual mode: shared token still connects; per-machine token must present
    // the matching X-Berry-Machine-Id; wrong/missing id is 401.
    assert!(runner_ws_status(&hub, RUNNER_TOKEN, None).await.is_ok());
    assert!(
        runner_ws_status(&hub, &token, Some(machine_id))
            .await
            .is_ok()
    );
    assert_eq!(
        runner_ws_status(&hub, &token, Some("other-machine")).await,
        Err(401)
    );
    assert_eq!(runner_ws_status(&hub, &token, None).await, Err(401));

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn per_machine_mode_refuses_shared_token_and_revoke_kills_credentials() {
    let Some(db) = TempDb::new().await else {
        return;
    };
    let mut config = test_config(None);
    config.runner_auth_mode = RunnerAuthMode::PerMachine;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("hub");
    let machine_id = "machine-auth-strict";
    let (status, body) = enroll(&hub, Some(RUNNER_TOKEN), machine_id).await;
    assert_eq!(status, 201, "{body}");
    let token = body["token"].as_str().unwrap().to_string();

    // Strict mode refuses the shared token, even with a header.
    assert_eq!(
        runner_ws_status(&hub, RUNNER_TOKEN, Some(machine_id)).await,
        Err(401)
    );
    assert!(
        runner_ws_status(&hub, &token, Some(machine_id))
            .await
            .is_ok()
    );

    // Admin revoke: endpoint requires admin; then per-machine token is dead.
    let unauth = reqwest::Client::new()
        .delete(hub.url(&format!("/api/v1/machines/{machine_id}/runner-tokens")))
        .send()
        .await
        .expect("revoke unauth");
    assert_eq!(unauth.status().as_u16(), 401);

    let revoked = reqwest::Client::new()
        .delete(hub.url(&format!("/api/v1/machines/{machine_id}/runner-tokens")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("revoke");
    assert_eq!(revoked.status().as_u16(), 200);
    let report: Value = revoked.json().await.expect("report");
    assert_eq!(report["revoked"], 1);
    assert_eq!(
        runner_ws_status(&hub, &token, Some(machine_id)).await,
        Err(401)
    );

    hub.abort();
    db.cleanup().await;
}
