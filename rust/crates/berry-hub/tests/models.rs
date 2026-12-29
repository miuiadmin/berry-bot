//! Model catalog REST tests (`GET /api/v1/models`).
//!
//! Hub integration tests use a temporary MySQL database and are skipped when
//! `BERRY_TEST_MYSQL_URL` is unset. Pure catalog loading/validation logic is
//! covered by unit tests in `src/catalog.rs`.

mod common;

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::UNIX_EPOCH;

use common::*;
use reqwest::Client;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

static FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

fn write_temp_catalog(name: &str, content: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "berry-hub-models-test-{}-{}-{}-{name}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
        FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::write(&path, content).expect("write temp catalog");
    path
}

async fn get_json(client: &Client, hub: &Hub, path: &str, bearer: Option<&str>) -> (u16, Value) {
    let mut req = client.get(hub.url(path));
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    let resp = req.send().await.expect("GET request");
    let status = resp.status().as_u16();
    let value = resp.json().await.expect("JSON response body");
    (status, value)
}

fn model_ids(value: &Value) -> Vec<&str> {
    value["models"]
        .as_array()
        .expect("models array")
        .iter()
        .map(|model| model["id"].as_str().expect("model id"))
        .collect()
}

#[tokio::test]
async fn models_require_client_auth() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping models_require_client_auth: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    for token in [None, Some("wrong-token"), Some(RUNNER_TOKEN)] {
        let (status, value) = get_json(&client, &hub, "/api/v1/models", token).await;
        assert_eq!(status, 401, "token {token:?}: {value}");
        assert_eq!(value["error"]["code"], "unauthorized");
    }

    // Admin token and a logged-in user token are both accepted.
    let (status, value) = get_json(&client, &hub, "/api/v1/models", Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "{value}");

    let user = db
        .store
        .create_user("ns-a", "alice", "not-used-hash")
        .await
        .expect("create user");
    db.store
        .create_auth_token(
            "user",
            &user.id,
            Some("ns-a"),
            &sha256_hex("alice-token"),
            "client",
            None,
        )
        .await
        .expect("create user token");
    let (status, value) = get_json(&client, &hub, "/api/v1/models", Some("alice-token")).await;
    assert_eq!(status, 200, "{value}");
    assert_eq!(value["source"], "builtin");
}

#[tokio::test]
async fn builtin_catalog_is_served_and_agent_filtered() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping builtin_catalog_is_served_and_agent_filtered: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    let (status, value) = get_json(&client, &hub, "/api/v1/models", Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "{value}");
    assert_eq!(value["source"], "builtin");
    assert!(
        value["updatedAt"].is_null(),
        "builtin catalog has no updatedAt: {value}"
    );

    let models = value["models"].as_array().expect("models array");
    assert!(
        (5..=15).contains(&models.len()),
        "builtin catalog size = {}",
        models.len()
    );
    let ids = model_ids(&value);
    let mut sorted = ids.clone();
    sorted.sort_unstable();
    sorted.dedup();
    assert_eq!(
        sorted.len(),
        ids.len(),
        "builtin ids must be unique: {ids:?}"
    );
    assert_eq!(
        ids.first().copied(),
        Some("opus"),
        "catalog order preserved"
    );
    assert!(ids.contains(&"gpt-5.4"), "codex model present");
    assert!(!ids.contains(&"gpt-5.5"), "D6: polluted gpt-5.5 removed");
    assert!(ids.contains(&"gpt-5.2"), "generic model present");
    assert!(ids.contains(&"gemini-2.5-pro"), "gemini model present");

    // Field shape is camelCase and the Claude alias entries carry metadata.
    let opus = &models[0];
    assert_eq!(opus["name"], "Opus");
    assert_eq!(opus["provider"], "anthropic");
    assert_eq!(opus["contextWindow"], 1_000_000);
    assert_eq!(opus["agents"], json!(["claude"]));
    assert_eq!(
        opus["reasoningEffortOptions"],
        json!(["low", "medium", "high", "xhigh", "max"])
    );
    assert_eq!(opus["defaultReasoningEffort"], "max");
    assert_eq!(opus["supportsVision"], true);

    // agent=claude: claude-specific models plus generic (agents null) models.
    let (status, value) = get_json(
        &client,
        &hub,
        "/api/v1/models?agent=claude",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{value}");
    let ids = model_ids(&value);
    assert!(ids.contains(&"opus"));
    assert!(ids.contains(&"gpt-5.2"), "generic model included: {ids:?}");
    assert!(
        !ids.contains(&"gpt-5.4"),
        "codex-only model excluded: {ids:?}"
    );
    assert!(
        !ids.contains(&"gemini-2.5-pro"),
        "gemini-only model excluded: {ids:?}"
    );

    // agent=codex: codex-specific + generic.
    let (status, value) = get_json(
        &client,
        &hub,
        "/api/v1/models?agent=codex",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{value}");
    let ids = model_ids(&value);
    assert!(ids.contains(&"gpt-5.4"));
    assert!(ids.contains(&"gpt-5.2"));
    assert!(!ids.contains(&"opus"));

    // Unknown agent -> 200 with an empty models list.
    let (status, value) = get_json(
        &client,
        &hub,
        "/api/v1/models?agent=unknown-agent",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{value}");
    assert_eq!(value["models"], json!([]));
    assert_eq!(value["source"], "builtin");

    // Blank agent acts like no filter.
    let (status, value) = get_json(
        &client,
        &hub,
        "/api/v1/models?agent=%20",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{value}");
    assert_eq!(value["models"].as_array().unwrap().len(), models.len());
}

#[tokio::test]
async fn file_catalog_is_served_with_source_mtime_and_agent_filter() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping file_catalog_is_served_with_source_mtime_and_agent_filter: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let path = write_temp_catalog(
        "catalog.json",
        &json!({
            "models": [
                {
                    "id": "alpha",
                    "name": "Alpha",
                    "provider": "acme",
                    "group": "g1",
                    "description": "first",
                    "contextWindow": 128000,
                    "maxOutputTokens": 8192,
                    "reasoningEffortOptions": ["low", "high"],
                    "defaultReasoningEffort": "high",
                    "supportsVision": false,
                    "agents": ["claude"],
                    "tags": ["test"],
                    "deprecated": false
                },
                {"id": "universal", "name": "Universal"},
                {"id": "beta", "agents": ["codex"]}
            ]
        })
        .to_string(),
    );
    let expected_mtime = std::fs::metadata(&path)
        .expect("metadata")
        .modified()
        .expect("mtime")
        .duration_since(UNIX_EPOCH)
        .expect("mtime after epoch")
        .as_millis() as i64;

    let hub = Hub::start_with_catalog(db.store.clone(), Some(path.clone())).await;
    let client = Client::new();

    let (status, value) = get_json(&client, &hub, "/api/v1/models", Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "{value}");
    assert_eq!(value["source"], format!("file:{}", path.display()));
    assert_eq!(value["updatedAt"], expected_mtime);
    assert_eq!(model_ids(&value), vec!["alpha", "universal", "beta"]);

    let alpha = &value["models"][0];
    assert_eq!(alpha["name"], "Alpha");
    assert_eq!(alpha["provider"], "acme");
    assert_eq!(alpha["group"], "g1");
    assert_eq!(alpha["description"], "first");
    assert_eq!(alpha["contextWindow"], 128_000);
    assert_eq!(alpha["maxOutputTokens"], 8_192);
    assert_eq!(alpha["reasoningEffortOptions"], json!(["low", "high"]));
    assert_eq!(alpha["defaultReasoningEffort"], "high");
    assert_eq!(alpha["supportsVision"], false);
    assert_eq!(alpha["agents"], json!(["claude"]));
    assert_eq!(alpha["tags"], json!(["test"]));
    assert_eq!(alpha["deprecated"], false);

    // universal has no agents -> generic; missing optionals decode to defaults.
    let universal = &value["models"][1];
    assert!(universal.get("agents").is_none_or(Value::is_null));
    assert_eq!(universal["reasoningEffortOptions"], json!([]));
    assert_eq!(universal["tags"], json!([]));
    assert!(universal["name"].is_string());
    assert!(universal["provider"].is_null());

    let (status, value) = get_json(
        &client,
        &hub,
        "/api/v1/models?agent=claude",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{value}");
    assert_eq!(model_ids(&value), vec!["alpha", "universal"]);

    let (status, value) = get_json(
        &client,
        &hub,
        "/api/v1/models?agent=codex",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{value}");
    assert_eq!(model_ids(&value), vec!["universal", "beta"]);

    let (status, value) = get_json(
        &client,
        &hub,
        "/api/v1/models?agent=gemini",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{value}");
    assert_eq!(model_ids(&value), Vec::<&str>::new());

    let _ = std::fs::remove_file(&path);
}

#[tokio::test]
async fn invalid_catalog_file_fails_startup() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping invalid_catalog_file_fails_startup: BERRY_TEST_MYSQL_URL is not set");
        return;
    };

    // Bad JSON fails when building AppState / starting the hub.
    let bad = write_temp_catalog("bad.json", "{not-json");
    let err = match Hub::start_with_config(db.store.clone(), test_config(Some(bad.clone()))).await {
        Ok(hub) => {
            hub.abort();
            panic!("invalid JSON catalog must fail startup");
        }
        Err(err) => err,
    };
    assert!(err.contains("invalid JSON"), "{err}");
    let _ = std::fs::remove_file(&bad);

    // Missing file fails startup.
    let missing = std::env::temp_dir().join(format!(
        "berry-hub-models-missing-{}-{}.json",
        std::process::id(),
        FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let err = match Hub::start_with_config(db.store.clone(), test_config(Some(missing))).await {
        Ok(hub) => {
            hub.abort();
            panic!("missing catalog file must fail startup");
        }
        Err(err) => err,
    };
    assert!(err.contains("failed to read"), "{err}");

    // Duplicate ids are rejected.
    let dup = write_temp_catalog("dup.json", r#"[{"id":"same"},{"id":" same "}]"#);
    let err = match Hub::start_with_config(db.store.clone(), test_config(Some(dup.clone()))).await {
        Ok(hub) => {
            hub.abort();
            panic!("duplicate model ids must fail startup");
        }
        Err(err) => err,
    };
    assert!(err.contains("duplicate model id `same`"), "{err}");
    let _ = std::fs::remove_file(&dup);

    // Empty model id is rejected.
    let blank = write_temp_catalog("blank.json", r#"[{"id":"   "}]"#);
    let err = match Hub::start_with_config(db.store.clone(), test_config(Some(blank.clone()))).await
    {
        Ok(hub) => {
            hub.abort();
            panic!("blank model id must fail startup");
        }
        Err(err) => err,
    };
    assert!(err.contains("empty id"), "{err}");
    let _ = std::fs::remove_file(&blank);
}
