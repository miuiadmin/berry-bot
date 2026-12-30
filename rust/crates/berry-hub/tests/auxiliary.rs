//! Integration tests for the auxiliary routes (G-10..G-15):
//! bootstrap / features / hub settings / audit / agent directory / bind /
//! maintenance / activity / telemetry.
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, RunnerEventBatch};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

async fn json_response(resp: reqwest::Response) -> (u16, Value) {
    let status = resp.status().as_u16();
    let value = resp.json().await.expect("JSON response body");
    (status, value)
}

async fn register_user(
    client: &Client,
    hub: &Hub,
    username: &str,
    password: &str,
    namespace: &str,
) {
    let resp = client
        .post(hub.url("/api/v1/auth/register"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"username": username, "password": password, "namespace": namespace}))
        .send()
        .await
        .expect("register request");
    let (status, body) = json_response(resp).await;
    assert_eq!(status, 201, "register {username}: {body}");
}

async fn login_token(client: &Client, hub: &Hub, username: &str, password: &str) -> String {
    let resp = client
        .post(hub.url("/api/v1/auth/login"))
        .json(&json!({"username": username, "password": password}))
        .send()
        .await
        .expect("login request");
    let (status, body) = json_response(resp).await;
    assert_eq!(status, 200, "login {username}: {body}");
    body["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string()
}

fn unique_temp_dir(tag: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("berry-aux-{tag}-{}-{nanos}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

async fn put_settings(
    client: &Client,
    url: &str,
    bearer: Option<&str>,
    payload: Value,
) -> (u16, Value) {
    let mut req = client.put(url).json(&payload);
    if let Some(t) = bearer {
        req = req.bearer_auth(t);
    }
    json_response(req.send().await.expect("put settings")).await
}

async fn post_telemetry(
    client: &Client,
    url: &str,
    bearer: Option<&str>,
    payload: Value,
) -> (u16, Value) {
    let mut req = client.post(url).json(&payload);
    if let Some(t) = bearer {
        req = req.bearer_auth(t);
    }
    json_response(req.send().await.expect("telemetry post")).await
}

#[tokio::test]
async fn bootstrap_features_hub_settings_and_audit() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let mut config = test_config(None);
    config.public_url = Some("https://hub.example.com".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = Client::new();
    let now = now_ms();

    // --- bootstrap: unauthenticated, no secrets ---------------------------
    let resp = client
        .get(hub.url("/api/v1/bootstrap"))
        .send()
        .await
        .expect("bootstrap");
    let (status, body) = json_response(resp).await;
    assert_eq!(status, 200, "bootstrap: {body}");
    assert_eq!(body["hubVersion"], "test-0.1.0");
    assert_eq!(body["protocolVersion"], 1);
    assert_eq!(body["apiVersion"], 1);
    assert_eq!(body["needsBootstrap"], true);
    assert_eq!(body["loginMethods"], json!(["password", "adminToken"]));
    assert_eq!(body["settings"]["registrationEnabled"], true);
    assert_eq!(body["settings"]["telemetryEnabled"], true);
    assert!(body["settings"]["siteName"].is_null());
    let features = body["features"].as_array().expect("features array");
    let feature = |name: &str| {
        features
            .iter()
            .find(|f| f["name"] == name)
            .and_then(|f| f["enabled"].as_bool())
    };
    assert_eq!(feature("files"), Some(true));
    assert_eq!(feature("terminal"), Some(true));
    assert_eq!(feature("directory"), Some(false));
    assert_eq!(feature("notifications"), Some(false));
    assert_eq!(feature("git"), Some(false));
    let raw = serde_json::to_string(&body).unwrap();
    assert!(!raw.contains(RUNNER_TOKEN), "bootstrap leaked runner token");
    assert!(!raw.contains(CLIENT_TOKEN), "bootstrap leaked client token");

    // --- features ----------------------------------------------------------
    let (status, _) = json_response(
        client
            .get(hub.url("/api/v1/features"))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 401);

    register_user(&client, &hub, "alice", "password-123", "ns-a").await;
    let alice = login_token(&client, &hub, "alice", "password-123").await;
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/features"))
            .bearer_auth(&alice)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "features: {body}");
    assert!(body["features"].as_array().unwrap().len() > 5);

    // --- hub settings: permissions + validation ---------------------------
    let settings_url = hub.url("/api/v1/hub/settings");
    assert_eq!(
        put_settings(&client, &settings_url, None, json!({"siteName": "x"}))
            .await
            .0,
        401
    );
    assert_eq!(
        put_settings(
            &client,
            &settings_url,
            Some(&alice),
            json!({"siteName": "x"})
        )
        .await
        .0,
        403
    );
    assert_eq!(
        put_settings(&client, &settings_url, Some(CLIENT_TOKEN), json!({}))
            .await
            .0,
        400
    );
    let (status, body) = put_settings(
        &client,
        &settings_url,
        Some(CLIENT_TOKEN),
        json!({"bogusKey": 1}),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "unknown_setting");
    let (status, body) = put_settings(
        &client,
        &settings_url,
        Some(CLIENT_TOKEN),
        json!({"siteName": ""}),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_setting");
    let (status, body) = put_settings(
        &client,
        &settings_url,
        Some(CLIENT_TOKEN),
        json!({"registrationEnabled": "yes"}),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_setting");
    let (status, body) = put_settings(
        &client,
        &settings_url,
        Some(CLIENT_TOKEN),
        json!({"featureFlags": {"bad key": true}}),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_setting");
    let mut too_many = serde_json::Map::new();
    for i in 0..33 {
        too_many.insert(format!("flag{i}"), Value::Bool(true));
    }
    let (status, body) = put_settings(
        &client,
        &settings_url,
        Some(CLIENT_TOKEN),
        json!({"featureFlags": Value::Object(too_many)}),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_setting");
    let long_model = "m".repeat(192);
    let (status, body) = put_settings(
        &client,
        &settings_url,
        Some(CLIENT_TOKEN),
        json!({"defaultModel": long_model}),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_setting");

    // Valid multi-key update.
    let (status, body) = put_settings(
        &client,
        &settings_url,
        Some(CLIENT_TOKEN),
        json!({
            "siteName": "  Berry Hub  ",
            "defaultModel": "glm-5.4",
            "telemetryEnabled": false,
            "featureFlags": {"betaUi": true}
        }),
    )
    .await;
    assert_eq!(status, 200, "put settings: {body}");
    assert_eq!(body["restricted"], false);
    assert_eq!(body["settings"]["siteName"], "Berry Hub");
    assert_eq!(body["settings"]["defaultModel"], "glm-5.4");
    assert_eq!(body["settings"]["telemetryEnabled"], false);
    assert_eq!(body["settings"]["featureFlags"]["betaUi"], true);
    assert!(body["updatedAt"].as_i64().unwrap() >= now);

    // Admin GET sees full settings; user GET sees the public subset.
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/hub/settings"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["restricted"], false);
    assert_eq!(body["settings"]["siteName"], "Berry Hub");
    assert_eq!(body["settings"]["featureFlags"]["betaUi"], true);
    assert!(body["updatedAt"].as_i64().is_some());

    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/hub/settings"))
            .bearer_auth(&alice)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["restricted"], true);
    assert_eq!(body["settings"]["siteName"], "Berry Hub");
    assert_eq!(body["settings"]["defaultModel"], "glm-5.4");
    assert_eq!(body["settings"]["telemetryEnabled"], false);
    assert_eq!(body["settings"]["featureFlags"], json!({}));
    assert!(body["updatedAt"].is_null());

    // Bootstrap reflects public settings.
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/bootstrap"))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["settings"]["siteName"], "Berry Hub");
    assert_eq!(body["settings"]["telemetryEnabled"], false);
    assert_eq!(body["settings"]["defaultModel"], "glm-5.4");
    let features = body["features"].as_array().unwrap();
    let telemetry = features.iter().find(|f| f["name"] == "telemetry").unwrap();
    assert_eq!(telemetry["enabled"], false);
    assert_eq!(body["needsBootstrap"], false);

    // --- audit -------------------------------------------------------------
    assert_eq!(
        json_response(
            client
                .get(hub.url("/api/v1/hub/audit"))
                .bearer_auth(&alice)
                .send()
                .await
                .unwrap()
        )
        .await
        .0,
        403
    );
    assert_eq!(
        json_response(
            client
                .get(hub.url("/api/v1/hub/audit"))
                .send()
                .await
                .unwrap()
        )
        .await
        .0,
        401
    );
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/hub/audit?limit=5"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let entries = body["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["action"], "hub.settings.update");
    assert_eq!(entries[0]["actor"], "admin");
    assert_eq!(
        entries[0]["target"],
        "defaultModel,featureFlags,siteName,telemetryEnabled"
    );
    assert_eq!(entries[0]["detail"]["changes"]["siteName"], "  Berry Hub  ");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn registration_setting_disabled_keeps_first_user_bootstrap() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // Disable registration before any user exists.
    let (status, body) = json_response(
        client
            .put(hub.url("/api/v1/hub/settings"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"registrationEnabled": false}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["settings"]["registrationEnabled"], false);

    // Anonymous bootstrap still creates the very first user.
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/auth/register"))
            .json(&json!({"username": "first", "password": "password-123"}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 201, "first user: {body}");
    assert_eq!(body["user"]["username"], "first");

    // Any later anonymous registration is refused.
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/auth/register"))
            .json(&json!({"username": "second", "password": "password-123"}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(body["error"]["code"], "forbidden");

    // Admin registration is unaffected by registrationEnabled.
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/auth/register"))
            .bearer_auth(CLIENT_TOKEN)
            .json(
                &json!({"username": "adminmade", "password": "password-123", "namespace": "ns-x"}),
            )
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 201, "admin register: {body}");

    // Bootstrap reports needsBootstrap=false after the first user.
    let (_, body) = json_response(
        client
            .get(hub.url("/api/v1/bootstrap"))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(body["needsBootstrap"], false);

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn agent_directory_roots_escape_checks_and_truncation() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let root = unique_temp_dir("root");
    let outside = unique_temp_dir("outside");
    std::fs::create_dir_all(root.join("sub")).unwrap();
    std::fs::write(root.join("b.txt"), b"hello").unwrap();
    std::fs::write(root.join(".hidden"), b"h").unwrap();
    std::fs::write(root.join("sub").join("inner.txt"), b"inner").unwrap();
    std::fs::write(outside.join("secret.txt"), b"secret").unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(root.join("sub"), root.join("inside-link")).unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("escape")).unwrap();
    }
    let client = Client::new();

    // Hub 1: no roots configured → disabled (admin), forbidden (user), 401
    // without auth.
    let disabled_hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    assert_eq!(
        json_response(
            client
                .get(disabled_hub.url("/api/v1/agent/directory"))
                .send()
                .await
                .unwrap()
        )
        .await
        .0,
        401
    );
    let (status, body) = json_response(
        client
            .get(disabled_hub.url("/api/v1/agent/directory"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(body["error"]["code"], "directory_disabled");
    disabled_hub.abort();

    // Hub 2: root configured.
    let mut config = test_config(None);
    config.directory_roots = vec![root.clone()];
    config.directory_max_entries = 100;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start directory hub");

    // User token is forbidden (admin-only).
    register_user(&client, &hub, "duser", "password-123", "ns-a").await;
    let user = login_token(&client, &hub, "duser", "password-123").await;
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/agent/directory"))
            .bearer_auth(&user)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(body["error"]["code"], "forbidden");

    // Default path = first configured root; directories first, then name.
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/agent/directory"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let canon_root = std::fs::canonicalize(&root).unwrap();
    assert_eq!(body["path"], canon_root.to_string_lossy().as_ref());
    assert!(
        body["parent"].is_null(),
        "root parent must be hidden: {body}"
    );
    assert_eq!(body["truncated"], false);
    let entries = body["entries"].as_array().unwrap();
    let names: Vec<&str> = entries
        .iter()
        .map(|e| e["name"].as_str().unwrap())
        .collect();
    #[cfg(unix)]
    let expected = vec!["inside-link", "sub", ".hidden", "b.txt"];
    #[cfg(not(unix))]
    let expected = vec!["sub", ".hidden", "b.txt"];
    assert_eq!(names, expected, "entries: {entries:?}");
    let find = |name: &str| entries.iter().find(|e| e["name"] == name).unwrap();
    assert_eq!(find("sub")["isDir"], true);
    assert_eq!(find("sub")["isSymlink"], false);
    assert!(find("sub")["size"].is_null());
    assert_eq!(find("b.txt")["isDir"], false);
    assert_eq!(find("b.txt")["hidden"], false);
    assert_eq!(find("b.txt")["size"], 5);
    assert_eq!(find(".hidden")["hidden"], true);
    #[cfg(unix)]
    {
        assert_eq!(find("inside-link")["isDir"], true);
        assert_eq!(find("inside-link")["isSymlink"], true);
        assert!(
            !names.contains(&"escape"),
            "external symlink must be omitted: {names:?}"
        );
    }

    // includeHidden=false omits dotfiles.
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/agent/directory?includeHidden=false"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    let names: Vec<&str> = body["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["name"].as_str().unwrap())
        .collect();
    assert!(!names.contains(&".hidden"), "{names:?}");
    assert!(names.contains(&"b.txt"));

    // Subdirectory listing + parent points back to root.
    let sub_url = hub.url(&format!(
        "/api/v1/agent/directory?path={}",
        canon_root.join("sub").display()
    ));
    let (status, body) = json_response(
        client
            .get(sub_url)
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        body["parent"],
        canon_root.to_string_lossy().as_ref(),
        "parent: {body}"
    );
    let entries = body["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["name"], "inner.txt");

    // Escape attempts: `..`, external symlink, relative path, file path.
    let outside_url = hub.url(&format!(
        "/api/v1/agent/directory?path={}",
        root.join("..").join(outside.file_name().unwrap()).display()
    ));
    let (status, body) = json_response(
        client
            .get(outside_url)
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 403, ".. escape: {body}");
    assert_eq!(body["error"]["code"], "directory_forbidden");

    #[cfg(unix)]
    {
        let escape_url = hub.url(&format!(
            "/api/v1/agent/directory?path={}",
            root.join("escape").display()
        ));
        let (status, body) = json_response(
            client
                .get(escape_url)
                .bearer_auth(CLIENT_TOKEN)
                .send()
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, 403, "symlink escape: {body}");
        assert_eq!(body["error"]["code"], "directory_forbidden");
    }

    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/agent/directory?path=relative/path"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_path");

    let missing_url = hub.url(&format!(
        "/api/v1/agent/directory?path={}",
        root.join("missing-dir").display()
    ));
    let (status, body) = json_response(
        client
            .get(missing_url)
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], "directory_not_found");

    let file_url = hub.url(&format!(
        "/api/v1/agent/directory?path={}",
        root.join("b.txt").display()
    ));
    let (status, body) = json_response(
        client
            .get(file_url)
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "not_a_directory");

    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/agent/directory?machineId=m-1"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 501, "{body}");
    assert_eq!(body["error"]["code"], "machine_directory_unsupported");

    hub.abort();

    // Hub 3: truncation with maxEntries=2.
    let mut config = test_config(None);
    config.directory_roots = vec![root.clone()];
    config.directory_max_entries = 2;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start truncating hub");
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/agent/directory"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["entries"].as_array().unwrap().len(), 2);
    assert_eq!(body["truncated"], true);
    assert_eq!(body["maxEntries"], 2);
    hub.abort();

    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&outside);
    db.cleanup().await;
}

#[tokio::test]
async fn bind_codes_issue_redeem_repeat_expire_and_isolation() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let mut config = test_config(None);
    config.public_url = Some("https://hub.example.com/".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start bind hub");
    let client = Client::new();

    register_user(&client, &hub, "alice", "password-123", "ns-a").await;
    let alice = login_token(&client, &hub, "alice", "password-123").await;
    register_user(&client, &hub, "bob", "password-123", "ns-a").await;
    let bob = login_token(&client, &hub, "bob", "password-123").await;

    // Admin static token cannot create a bind code; unauthenticated cannot.
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/bind/codes"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(body["error"]["code"], "forbidden");
    assert_eq!(
        json_response(
            client
                .post(hub.url("/api/v1/bind/codes"))
                .send()
                .await
                .unwrap()
        )
        .await
        .0,
        401
    );

    // User creates a code.
    let (status, created) = json_response(
        client
            .post(hub.url("/api/v1/bind/codes"))
            .bearer_auth(&alice)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 201, "{created}");
    let code = created["code"].as_str().unwrap().to_string();
    assert_eq!(code.len(), 8, "{code}");
    assert!(created["expiresAt"].as_i64().unwrap() > now_ms());
    let bind_uri = created["bindUri"].as_str().unwrap();
    assert!(
        bind_uri.starts_with("berry://bind?hub=https%3A%2F%2Fhub.example.com&code="),
        "bindUri: {bind_uri}"
    );
    assert!(
        bind_uri.ends_with(&code),
        "bindUri must include code: {bind_uri}"
    );

    // Status: creator and admin can read; another user gets 404.
    let admin = CLIENT_TOKEN.to_string();
    for bearer in [&alice, &admin] {
        let (status, body) = json_response(
            client
                .get(hub.url(&format!("/api/v1/bind/codes/{code}")))
                .bearer_auth(bearer)
                .send()
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["status"], "valid");
        assert!(body["usedAt"].is_null());
    }
    let (status, body) = json_response(
        client
            .get(hub.url(&format!("/api/v1/bind/codes/{code}")))
            .bearer_auth(&bob)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], "bind_code_not_found");

    // Redeem (lowercase input is normalized).
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/bind/complete"))
            .json(&json!({"code": code.to_lowercase()}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "complete: {body}");
    let new_token = body["accessToken"].as_str().unwrap().to_string();
    assert!(!new_token.is_empty());
    assert_eq!(body["user"]["username"], "alice");
    assert_eq!(body["namespace"], "ns-a");
    assert!(body["expiresAt"].as_i64().unwrap() > now_ms());

    // The new token authenticates as alice.
    let (status, me) = json_response(
        client
            .get(hub.url("/api/v1/auth/me"))
            .bearer_auth(&new_token)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{me}");
    assert_eq!(me["user"]["username"], "alice");
    assert_eq!(me["namespace"], "ns-a");

    // Single use: second redeem → 409 bind_code_used; status reports used.
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/bind/complete"))
            .json(&json!({"code": code}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], "bind_code_used");
    let (status, body) = json_response(
        client
            .get(hub.url(&format!("/api/v1/bind/codes/{code}")))
            .bearer_auth(&alice)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["status"], "used");
    assert!(body["usedAt"].as_i64().is_some());

    // Unknown / malformed codes.
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/bind/complete"))
            .json(&json!({"code": "AAAAAAAA"}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], "bind_code_not_found");
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/bind/complete"))
            .json(&json!({"code": "x"}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], "bind_code_not_found");

    // Namespace isolation: a code created by a ns-b user redeems into ns-b.
    register_user(&client, &hub, "carol", "password-123", "ns-b").await;
    let carol = login_token(&client, &hub, "carol", "password-123").await;
    let (status, created) = json_response(
        client
            .post(hub.url("/api/v1/bind/codes"))
            .bearer_auth(&carol)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 201, "{created}");
    let code_b = created["code"].as_str().unwrap().to_string();
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/bind/complete"))
            .json(&json!({"code": code_b}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["user"]["username"], "carol");
    assert_eq!(body["namespace"], "ns-b");

    hub.abort();

    // Hub with a tiny TTL: code expires → 400 bind_code_expired.
    let mut config = test_config(None);
    config.bind_code_ttl_ms = 20;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start ttl hub");
    register_user(&client, &hub, "dave", "password-123", "ns-a").await;
    let dave = login_token(&client, &hub, "dave", "password-123").await;
    let (status, created) = json_response(
        client
            .post(hub.url("/api/v1/bind/codes"))
            .bearer_auth(&dave)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 201, "{created}");
    let short_code = created["code"].as_str().unwrap().to_string();
    tokio::time::sleep(Duration::from_millis(60)).await;
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/bind/complete"))
            .json(&json!({"code": short_code}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "bind_code_expired");
    let (status, body) = json_response(
        client
            .get(hub.url(&format!("/api/v1/bind/codes/{short_code}")))
            .bearer_auth(&dave)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["status"], "expired");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn activity_observations_hooks_filters_and_isolation() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    register_user(&client, &hub, "alice", "password-123", "ns-a").await;
    let alice = login_token(&client, &hub, "alice", "password-123").await;
    register_user(&client, &hub, "bob", "password-123", "ns-b").await;
    let bob = login_token(&client, &hub, "bob", "password-123").await;

    // Create one session per namespace.
    let req = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(&alice)
        .json(&json!({"sessionId": "s-a1", "tag": "alpha"}));
    let (status, body) = json_response(req.send().await.unwrap()).await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/sessions"))
            .bearer_auth(&bob)
            .json(&json!({"sessionId": "s-b1", "tag": "beta"}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");

    // session.created observation recorded for ns-a.
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/activity?sessionId=s-a1&kind=session.created"))
            .bearer_auth(&alice)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let items = body["items"].as_array().unwrap();
    assert_eq!(items.len(), 1, "{body}");
    assert_eq!(items[0]["kind"], "session.created");
    assert_eq!(items[0]["namespace"], "ns-a");
    assert_eq!(items[0]["sessionId"], "s-a1");
    assert_eq!(items[0]["summary"], "alpha");

    // Namespace isolation: bob (ns-b) cannot see ns-a activity; alice cannot
    // see ns-b; admin sees all and may filter by namespace.
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/activity?sessionId=s-a1"))
            .bearer_auth(&bob)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    assert!(body["items"].as_array().unwrap().is_empty(), "{body}");
    let (_, body) = json_response(
        client
            .get(hub.url("/api/v1/activity?sessionId=s-b1"))
            .bearer_auth(&alice)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert!(body["items"].as_array().unwrap().is_empty(), "{body}");
    // User query namespace is ignored (pinned to own namespace).
    let (_, body) = json_response(
        client
            .get(hub.url("/api/v1/activity?namespace=ns-b"))
            .bearer_auth(&alice)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(body["items"][0]["namespace"], "ns-a");
    assert!(
        body["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|i| i["namespace"] == "ns-a")
    );
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/activity?namespace=ns-b"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let items = body["items"].as_array().unwrap();
    assert!(!items.is_empty());
    assert!(items.iter().all(|i| i["namespace"] == "ns-b"));
    assert_eq!(items[0]["sessionId"], "s-b1");
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/activity?namespace=bad%20ns"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_namespace");

    // Session-scoped observations: authorized in namespace, 404 across.
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/sessions/s-a1/observations"))
            .bearer_auth(&alice)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert!(!body["items"].as_array().unwrap().is_empty());
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/sessions/s-a1/observations"))
            .bearer_auth(&bob)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], "session_not_found");
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/sessions/nope/observations"))
            .bearer_auth(&alice)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 404, "{body}");

    // Runner hooks: machine.online + turn.started/turn.ended observations.
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/sessions"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"sessionId": "s-aux", "machineId": "m-aux"}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let mut runner = connect_runner(&hub, "m-aux").await;
    let mut started = BerryEvent::new(
        "evt_turn_start",
        "s-aux",
        Channel::Control,
        BerryEventPayload::TurnStarted {
            trigger: None,
            started_modes: None,
            model: None,
            attempt: None,
        },
    );
    started.turn_id = Some("turn-1".to_string());
    started.timestamp = now_ms();
    let mut ended = BerryEvent::new(
        "evt_turn_end",
        "s-aux",
        Channel::Control,
        BerryEventPayload::TurnEnded {
            outcome: "completed".to_string(),
            stop_reason: None,
            num_turns: None,
            duration_ms: None,
            error: None,

            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        },
    );
    ended.turn_id = Some("turn-1".to_string());
    ended.timestamp = now_ms();
    let params = serde_json::to_value(RunnerEventBatch {
        events: vec![started, ended],
    })
    .unwrap();
    send_json(
        &mut runner,
        &json!({"id": "ev-batch", "method": "runner.event", "params": params}),
    )
    .await;
    let resp = recv_response(&mut runner, "ev-batch", Duration::from_secs(2))
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "runner.event: {resp}");
    assert_eq!(resp["result"]["accepted"], 2);

    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/activity?machineId=m-aux&kind=machine.online"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["items"].as_array().unwrap().len(), 1);
    assert_eq!(body["items"][0]["machineId"], "m-aux");
    assert_eq!(body["items"][0]["namespace"], "default");

    let (_, body) = json_response(
        client
            .get(hub.url("/api/v1/activity?sessionId=s-aux&kind=turn.started"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(body["items"].as_array().unwrap().len(), 1, "{body}");
    assert_eq!(body["items"][0]["summary"], "turn-1");
    assert_eq!(body["items"][0]["payload"]["turnId"], "turn-1");
    let (_, body) = json_response(
        client
            .get(hub.url("/api/v1/activity?sessionId=s-aux&kind=turn.ended"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(body["items"].as_array().unwrap().len(), 1, "{body}");
    assert_eq!(body["items"][0]["kind"], "turn.ended");
    runner.close(None).await.ok();

    // Pagination + filters via direct store inserts.
    for i in 0..3 {
        db.store
            .insert_observation(berry_store::NewObservation {
                namespace: "ns-a".to_string(),
                session_id: Some("s-a1".to_string()),
                machine_id: None,
                kind: "custom".to_string(),
                summary: Some(format!("c{i}")),
                payload: None,
            })
            .await
            .unwrap();
    }
    let (status, first) = json_response(
        client
            .get(hub.url("/api/v1/activity?kind=custom&limit=2"))
            .bearer_auth(&alice)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{first}");
    let page1 = first["items"].as_array().unwrap();
    assert_eq!(page1.len(), 2, "{first}");
    assert_eq!(page1[0]["summary"], "c2");
    let cursor = first["nextCursor"]
        .as_str()
        .expect("nextCursor")
        .to_string();
    let (status, second) = json_response(
        client
            .get(hub.url(&format!(
                "/api/v1/activity?kind=custom&limit=2&before={cursor}"
            )))
            .bearer_auth(&alice)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{second}");
    let page2 = second["items"].as_array().unwrap();
    assert_eq!(page2.len(), 1, "{second}");
    assert_eq!(page2[0]["summary"], "c0");
    assert!(second["nextCursor"].is_null(), "{second}");

    // `since` is a strict created_at lower bound: a future timestamp yields
    // nothing, zero yields every row.
    let (_, body) = json_response(
        client
            .get(hub.url(&format!(
                "/api/v1/activity?kind=custom&since={}",
                now_ms() + 60_000
            )))
            .bearer_auth(&alice)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert!(body["items"].as_array().unwrap().is_empty(), "{body}");
    let (_, body) = json_response(
        client
            .get(hub.url("/api/v1/activity?kind=custom&since=0"))
            .bearer_auth(&alice)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(body["items"].as_array().unwrap().len(), 3, "{body}");

    // Invalid query types.
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/activity?since=abc"))
            .bearer_auth(&alice)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_query");
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/activity?before=abc"))
            .bearer_auth(&alice)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 400, "{body}");

    assert_eq!(
        json_response(
            client
                .get(hub.url("/api/v1/activity"))
                .send()
                .await
                .unwrap()
        )
        .await
        .0,
        401
    );

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn maintenance_prune_and_status() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let config = test_config(None);
    let blob_dir = config.blob_dir.clone();
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start maintenance hub");
    let client = Client::new();

    register_user(&client, &hub, "alice", "password-123", "ns-a").await;
    let alice = login_token(&client, &hub, "alice", "password-123").await;

    // Permissions.
    assert_eq!(
        json_response(
            client
                .post(hub.url("/api/v1/maintenance/prune"))
                .bearer_auth(&alice)
                .json(&json!({}))
                .send()
                .await
                .unwrap()
        )
        .await
        .0,
        403
    );
    assert_eq!(
        json_response(
            client
                .post(hub.url("/api/v1/maintenance/prune"))
                .json(&json!({}))
                .send()
                .await
                .unwrap()
        )
        .await
        .0,
        401
    );
    assert_eq!(
        json_response(
            client
                .get(hub.url("/api/v1/maintenance/status"))
                .bearer_auth(&alice)
                .send()
                .await
                .unwrap()
        )
        .await
        .0,
        403
    );
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/maintenance/prune"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"olderThanMs": 1000, "days": 1}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_request");

    // A destructive request refuses fields it does not know: a typo must
    // never silently run the default prune.
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/maintenance/prune"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"days": 1, "dryRun": true}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_request");

    // Seed data: a referenced blob (via upload), an orphan blob, a tmp file,
    // an orphan upload dir and an active chunked upload.
    let upload = client
        .post(hub.url("/api/v1/files?filename=keep.txt"))
        .bearer_auth(CLIENT_TOKEN)
        .header("content-type", "text/plain")
        .body("hello")
        .send()
        .await
        .unwrap();
    let (status, file) = json_response(upload).await;
    assert_eq!(status, 201, "{file}");
    let referenced_sha = file["sha256"].as_str().unwrap().to_string();
    let referenced_path = blob_dir.join(&referenced_sha[..2]).join(&referenced_sha);
    assert!(referenced_path.exists(), "uploaded blob should exist");

    let orphan_sha = "a".repeat(64);
    let orphan_path = blob_dir.join("aa").join(&orphan_sha);
    std::fs::create_dir_all(orphan_path.parent().unwrap()).unwrap();
    std::fs::write(&orphan_path, b"orphan-bytes").unwrap();
    let tmp_dir = blob_dir.join("tmp");
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let tmp_file = tmp_dir.join("junk.tmp");
    std::fs::write(&tmp_file, b"tmp").unwrap();
    let orphan_upload_dir = blob_dir.join("uploads").join("upl_orphan");
    std::fs::create_dir_all(&orphan_upload_dir).unwrap();
    std::fs::write(orphan_upload_dir.join("0.part"), b"part").unwrap();

    // Active chunked upload (no chunks yet).
    let (status, init) = json_response(
        client
            .post(hub.url("/api/v1/files/uploads"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"filename": "part.bin", "size": 10}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 201, "{init}");
    let upload_id = init["uploadId"].as_str().unwrap().to_string();
    let active_upload_dir = blob_dir.join("uploads").join(&upload_id);
    std::fs::create_dir_all(&active_upload_dir).unwrap();
    std::fs::write(active_upload_dir.join("0.part"), b"chunk").unwrap();

    // Status before prune.
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/maintenance/status"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["files"], 1);
    assert_eq!(body["fileUploads"], 1);
    assert_eq!(body["blobFiles"], 2, "{body}");
    assert_eq!(body["blobBytes"], 17, "{body}");

    // Sleep so file mtimes / updated_at are strictly before the cutoff.
    tokio::time::sleep(Duration::from_millis(15)).await;
    let before_prune = now_ms();

    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/maintenance/prune"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"olderThanMs": 0}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "prune: {body}");
    let after_prune = now_ms();
    let cutoff = body["cutoffMs"].as_i64().unwrap();
    assert!(
        cutoff >= before_prune && cutoff <= after_prune,
        "cutoff {cutoff} should be between {before_prune} and {after_prune}"
    );
    assert_eq!(body["expiredUploads"], 1, "{body}");
    assert_eq!(body["expiredUploadDirs"], 1, "{body}");
    assert_eq!(body["orphanBlobs"], 1, "{body}");
    assert_eq!(body["orphanUploadDirs"], 1, "{body}");
    assert_eq!(body["tmpFiles"], 1, "{body}");

    // Referenced blob and completed file row survive; orphans are gone.
    assert!(referenced_path.exists(), "referenced blob must be kept");
    assert!(!orphan_path.exists(), "orphan blob must be removed");
    assert!(!tmp_file.exists(), "stale tmp file must be removed");
    assert!(
        !orphan_upload_dir.exists(),
        "orphan upload dir must be removed"
    );
    assert!(
        !active_upload_dir.exists(),
        "expired upload dir must be removed"
    );

    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/maintenance/status"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["files"], 1);
    assert_eq!(body["fileUploads"], 0);
    assert_eq!(body["blobFiles"], 1);
    assert_eq!(body["blobBytes"], 5);

    // Prune writes an audit entry.
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/hub/audit?limit=10"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let entries = body["entries"].as_array().unwrap();
    assert!(
        entries
            .iter()
            .any(|e| e["action"] == "maintenance.prune" && e["target"] == "prune"),
        "{entries:?}"
    );

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn telemetry_ingest_summary_events_and_validation() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let mut config = test_config(None);
    config.telemetry_max_batch = 2;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start telemetry hub");
    let client = Client::new();

    register_user(&client, &hub, "alice", "password-123", "ns-a").await;
    let alice = login_token(&client, &hub, "alice", "password-123").await;
    register_user(&client, &hub, "bob", "password-123", "ns-b").await;
    let bob = login_token(&client, &hub, "bob", "password-123").await;

    let base = 1_700_000_000_000_i64;

    // Auth + batch validation.
    let telemetry_url = hub.url("/api/v1/telemetry/events");
    assert_eq!(
        post_telemetry(&client, &telemetry_url, None, json!({"events": []}))
            .await
            .0,
        401
    );
    let (status, body) =
        post_telemetry(&client, &telemetry_url, Some(&alice), json!({"events": []})).await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_request");
    let (status, body) = post_telemetry(
        &client,
        &telemetry_url,
        Some(&alice),
        json!({"events": [
            {"type": "perf", "name": "a"},
            {"type": "perf", "name": "b"},
            {"type": "perf", "name": "c"}
        ]}),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "too_many_events");
    for bad in [
        json!({"events": [{"type": "bad type", "name": "a"}]}),
        json!({"events": [{"type": "perf", "name": ""}]}),
        json!({"events": [{"type": "perf", "name": "has space"}]}),
        json!({"events": [{"type": "perf", "name": "a", "ts": -1}]}),
        json!({"events": [{"type": "perf", "name": "a", "ts": now_ms() + 600_000}]}),
        json!({"events": [{"type": "perf", "name": "a", "attributes": [1, 2]}]}),
        json!({"events": [{"type": "perf", "name": "a", "attributes": {"big": "x".repeat(5000)}}]}),
    ] {
        let (status, body) =
            post_telemetry(&client, &telemetry_url, Some(&alice), bad.clone()).await;
        assert_eq!(status, 400, "{bad} -> {body}");
        assert_eq!(body["error"]["code"], "invalid_event", "{bad} -> {body}");
    }
    // User cannot post to another namespace.
    let (status, body) = post_telemetry(
        &client,
        &format!("{telemetry_url}?namespace=ns-b"),
        Some(&alice),
        json!({"events": [{"type": "perf", "name": "a"}]}),
    )
    .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(body["error"]["code"], "namespace_forbidden");

    // Valid ingest for alice (ns-a) and bob (ns-b).
    let (status, body) = post_telemetry(
        &client,
        &telemetry_url,
        Some(&alice),
        json!({"events": [
            {"type": "perf", "name": "session_open_ms", "value": 10.0, "ts": base, "attributes": {"platform": "ios"}},
            {"type": "perf", "name": "session_open_ms", "value": 30.0, "ts": base + 10}
        ]}),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["accepted"], 2);
    let (status, body) = post_telemetry(
        &client,
        &telemetry_url,
        Some(&bob),
        json!({"events": [{"type": "perf", "name": "session_open_ms", "value": 100.0, "ts": base + 1000}]}),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    let (status, body) = post_telemetry(
        &client,
        &format!("{telemetry_url}?namespace=ns-a"),
        Some(CLIENT_TOKEN),
        json!({"events": [{"type": "audit", "name": "login", "ts": base + 20}]}),
    )
    .await;
    assert_eq!(status, 202, "{body}");

    // Summary is admin-only.
    assert_eq!(
        json_response(
            client
                .get(hub.url("/api/v1/telemetry/summary"))
                .bearer_auth(&alice)
                .send()
                .await
                .unwrap()
        )
        .await
        .0,
        403
    );
    assert_eq!(
        json_response(
            client
                .get(hub.url("/api/v1/telemetry/summary"))
                .send()
                .await
                .unwrap()
        )
        .await
        .0,
        401
    );
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/telemetry/summary"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["total"], 4, "{body}");
    assert_eq!(body["byType"].as_array().unwrap().len(), 2);
    let perf = body["byType"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["key"] == "perf")
        .unwrap();
    assert_eq!(perf["count"], 3);
    assert_eq!(perf["sum"], 140.0);
    assert_eq!(perf["min"], 10.0);
    assert_eq!(perf["max"], 100.0);
    let by_name = body["byName"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["key"] == "session_open_ms")
        .unwrap();
    assert_eq!(by_name["count"], 3);
    let audit = body["byType"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["key"] == "audit")
        .unwrap();
    assert_eq!(audit["count"], 1);
    assert!(audit["sum"].is_null());

    // Namespace + time window filters.
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/telemetry/summary?namespace=ns-b"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["total"], 1);
    assert_eq!(body["byType"][0]["sum"], 100.0);
    let (status, body) = json_response(
        client
            .get(hub.url(&format!(
                "/api/v1/telemetry/summary?from={base}&to={}",
                base + 5
            )))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["total"], 1, "{body}");
    assert_eq!(body["from"], base);
    assert_eq!(body["to"], base + 5);
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/telemetry/summary?from=10&to=1"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_query");
    let (status, body) = json_response(
        client
            .get(hub.url("/api/v1/telemetry/summary?from=abc"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_query");

    // Events list is admin-only + filterable.
    assert_eq!(
        json_response(
            client
                .get(hub.url("/api/v1/telemetry/events"))
                .bearer_auth(&alice)
                .send()
                .await
                .unwrap()
        )
        .await
        .0,
        403
    );
    let (status, body) = json_response(
        client
            .get(hub.url(
                "/api/v1/telemetry/events?namespace=ns-a&type=perf&name=session_open_ms&limit=10",
            ))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let events = body["events"].as_array().unwrap();
    assert_eq!(events.len(), 2, "{body}");
    assert!(events.iter().all(|e| e["type"] == "perf"));
    assert!(events.iter().all(|e| e["namespace"] == "ns-a"));
    assert!(
        events.iter().any(|e| e["attributes"]["platform"] == "ios"),
        "{events:?}"
    );
    // Other namespace rows are absent from ns-a filtering.
    assert!(events.iter().all(|e| e["namespace"] != "ns-b"));

    hub.abort();
    db.cleanup().await;
}
