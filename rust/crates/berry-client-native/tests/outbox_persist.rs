//! Outbox persistence tests (M3 B9d): SQLite `outbox` table round-trip across
//! reopen, `MemoryStorage` outbox storage, and `BerryClient` restoring /
//! persisting the outbox across a restart against a fake hub.

#![cfg(not(target_arch = "wasm32"))]

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{Path, State};
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use berry_client_kernel::*;
use berry_client_native::*;
use serde_json::{Value, json};

fn temp_db_path(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let mut path = std::env::temp_dir();
    path.push(format!(
        "berry_client_outbox_{label}_{}_{nanos}.sqlite3",
        std::process::id()
    ));
    path
}

fn cleanup(path: &PathBuf) {
    let _ = std::fs::remove_file(path);
    for suffix in ["-wal", "-shm"] {
        let mut sidecar = path.clone().into_os_string();
        sidecar.push(suffix);
        let _ = std::fs::remove_file(PathBuf::from(sidecar));
    }
}

fn entry(session_id: &str, client_message_id: &str, prompt: &str, created_at: i64) -> OutboxEntry {
    OutboxEntry {
        session_id: session_id.to_string(),
        prompt: prompt.to_string(),
        client_message_id: client_message_id.to_string(),
        command_id: None,
        created_at,
        attempts: 1,
        last_error: Some("runner unavailable: no online runner for machine m1".to_string()),
        attachments: Vec::new(),
    }
}

// ---------------------------------------------------------------------------
// Storage-level tests
// ---------------------------------------------------------------------------

#[test]
fn sqlite_outbox_roundtrip_with_unicode_and_large_text_across_reopen() {
    let path = temp_db_path("sqlite_outbox");
    let large_prompt = format!("大文本 🚀 {}", "很长的中文内容 ABC 123 ".repeat(8_000));
    let first = OutboxEntry {
        session_id: "sess_a".to_string(),
        prompt: "第一条：你好，世界！".to_string(),
        client_message_id: "cm_first".to_string(),
        command_id: Some("cmd_42".to_string()),
        created_at: 1_000,
        attempts: 2,
        last_error: Some("runner unavailable：无在线 runner".to_string()),
        attachments: Vec::new(),
    };
    let second = OutboxEntry {
        session_id: "sess_b".to_string(),
        prompt: large_prompt.clone(),
        client_message_id: "cm_second".to_string(),
        command_id: None,
        created_at: 2_000,
        attempts: 0,
        last_error: None,
        attachments: Vec::new(),
    };
    let entries = vec![first.clone(), second.clone()];

    {
        let storage = SqliteStorage::open(&path).expect("open file db");
        assert!(storage.load_outbox().is_empty(), "fresh db has no outbox");

        storage.save_outbox(&entries);
        assert_eq!(storage.load_outbox(), entries);

        // Saving replaces the whole outbox snapshot.
        storage.save_outbox(std::slice::from_ref(&second));
        assert_eq!(storage.load_outbox(), vec![second.clone()]);
        storage.save_outbox(&entries);
    }

    {
        // Reopen the same file: rows survive (WAL checkpointed/readable).
        let storage = SqliteStorage::open(&path).expect("reopen file db");
        let loaded = storage.load_outbox();
        assert_eq!(loaded, entries);
        assert_eq!(loaded[0].prompt, "第一条：你好，世界！");
        assert_eq!(loaded[1].prompt, large_prompt);
        assert_eq!(loaded[1].prompt.len(), large_prompt.len());
        assert_eq!(loaded[0].command_id.as_deref(), Some("cmd_42"));
        assert_eq!(loaded[0].attempts, 2);
        assert!(loaded[0].last_error.as_deref().unwrap().contains("无在线"));

        // Insertion order is not relied upon: reads sort by created_at.
        storage.save_outbox(&[second.clone(), first.clone()]);
        let ordered = storage.load_outbox();
        assert_eq!(
            ordered
                .iter()
                .map(|entry| entry.client_message_id.as_str())
                .collect::<Vec<_>>(),
            vec!["cm_first", "cm_second"]
        );

        // Existing clear() also wipes the outbox.
        storage.clear().unwrap();
        assert!(storage.load_outbox().is_empty());
    }

    cleanup(&path);
}

#[test]
fn memory_storage_roundtrips_outbox() {
    let storage = MemoryStorage::new();
    assert!(storage.load_outbox().is_empty());
    let entries = vec![
        entry("sess_m", "cm_m1", "你好 memory", 10),
        entry("sess_m", "cm_m2", "第二条", 20),
    ];
    storage.save_outbox(&entries);
    assert_eq!(storage.load_outbox(), entries);
    storage.clear().unwrap();
    assert!(storage.load_outbox().is_empty());
}

#[test]
fn custom_storage_without_outbox_overrides_uses_defaults() {
    // Default trait methods keep third-party/binding storages compiling: the
    // outbox defaults to empty and saves are a no-op.
    #[derive(Default)]
    struct MinimalStorage;
    impl ClientStorage for MinimalStorage {
        fn load_state(&self) -> Result<Option<ClientState>, ClientError> {
            Ok(None)
        }
        fn save_state(&self, _state: &ClientState) -> Result<(), ClientError> {
            Ok(())
        }
        fn load_session(&self, _session_id: &str) -> Result<Option<SessionState>, ClientError> {
            Ok(None)
        }
        fn save_session(&self, _session: &SessionState) -> Result<(), ClientError> {
            Ok(())
        }
        fn delete_session(&self, _session_id: &str) -> Result<(), ClientError> {
            Ok(())
        }
    }

    let storage = MinimalStorage;
    assert!(storage.load_outbox().is_empty());
    storage.save_outbox(&[entry("s", "cm", "p", 1)]);
    assert!(storage.load_outbox().is_empty());
}

// ---------------------------------------------------------------------------
// BerryClient + SqliteStorage end-to-end (fake hub)
// ---------------------------------------------------------------------------

#[derive(Default)]
struct PromptHubState {
    fail: AtomicBool,
    requests: Mutex<Vec<(String, Value)>>,
}

async fn prompt(
    State(state): State<Arc<PromptHubState>>,
    Path(_id): Path<String>,
    uri: Uri,
    body: String,
) -> Response {
    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    state
        .requests
        .lock()
        .unwrap()
        .push((uri.to_string(), parsed));
    if state.fail.load(Ordering::SeqCst) {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "error": {
                    "code": "runner_unavailable",
                    "message": "no online runner for machine m1"
                }
            })),
        )
            .into_response();
    }
    (
        StatusCode::ACCEPTED,
        Json(json!({"commandId": "cmd_ok", "state": "dispatched"})),
    )
        .into_response()
}

async fn spawn_prompt_hub() -> (String, Arc<PromptHubState>, tokio::task::JoinHandle<()>) {
    let state = Arc::new(PromptHubState::default());
    let app = Router::new()
        .route("/api/v1/sessions/{id}/prompt", post(prompt))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind fake hub");
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), state, handle)
}

fn config(base: &str) -> BerryClientConfig {
    BerryClientConfig::new(
        base.to_string(),
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    )
    .with_client_version("0.1.0-test")
}

#[tokio::test]
async fn berry_client_persists_outbox_and_restores_it_after_restart() {
    let (base, hub, server) = spawn_prompt_hub().await;
    let path = temp_db_path("client_outbox");

    hub.fail.store(true, Ordering::SeqCst);
    let prompt_text = format!("持久化测试 prompt：你好，世界！ {}", "长文".repeat(5_000));

    {
        let storage = Arc::new(SqliteStorage::open(&path).expect("open sqlite storage"));
        let client = BerryClient::with_storage(config(&base), storage.clone());
        assert!(client.outbox().is_empty());

        let err = client
            .send_prompt("sess_outbox", &prompt_text, Some("cm_persist"))
            .await
            .unwrap_err();
        assert!(err.is_runner_unavailable());

        let outbox = client.outbox();
        assert_eq!(outbox.len(), 1);
        assert_eq!(outbox[0].client_message_id, "cm_persist");
        assert_eq!(outbox[0].session_id, "sess_outbox");
        assert_eq!(outbox[0].attempts, 1);

        // The failure was persisted immediately (before any retry).
        let persisted = storage.load_outbox();
        assert_eq!(persisted.len(), 1);
        assert_eq!(persisted[0], outbox[0]);
    }

    // "App restart": reopen the SQLite file and build a fresh client on it.
    let storage = Arc::new(SqliteStorage::open(&path).expect("reopen sqlite storage"));
    let client = BerryClient::with_storage(config(&base), storage.clone());
    let restored = client.outbox();
    assert_eq!(restored.len(), 1, "outbox restored on client construction");
    assert_eq!(restored[0].session_id, "sess_outbox");
    assert_eq!(restored[0].prompt, prompt_text);
    assert_eq!(restored[0].client_message_id, "cm_persist");
    assert_eq!(restored[0].attempts, 1);
    assert!(
        restored[0]
            .last_error
            .as_deref()
            .unwrap_or_default()
            .contains("runner unavailable")
    );

    // Retry while the hub is still failing: entry stays with attempts=2 and
    // the updated entry is persisted.
    let report = client.retry_outbox().await;
    assert_eq!(report.attempted, 1);
    assert!(report.delivered.is_empty());
    assert_eq!(report.failed.len(), 1);
    assert_eq!(report.failed[0].client_message_id, "cm_persist");
    assert_eq!(client.outbox().len(), 1);
    assert_eq!(client.outbox()[0].attempts, 2);
    assert_eq!(storage.load_outbox()[0].attempts, 2);

    // Hub recovers: retry_outbox delivers, clears memory and storage.
    hub.fail.store(false, Ordering::SeqCst);
    let report = client.retry_outbox().await;
    assert_eq!(report.attempted, 1);
    assert_eq!(report.delivered, vec!["cm_persist".to_string()]);
    assert!(report.failed.is_empty());
    assert!(client.outbox().is_empty());
    assert!(storage.load_outbox().is_empty());

    // Every attempt reused the same clientMessageId + prompt (idempotent).
    let requests = hub.requests.lock().unwrap().clone();
    assert_eq!(
        requests.len(),
        3,
        "initial + failed retry + successful retry"
    );
    for (uri, body) in &requests {
        assert_eq!(uri, "/api/v1/sessions/sess_outbox/prompt");
        assert_eq!(body["clientMessageId"], "cm_persist");
        assert_eq!(body["prompt"], prompt_text);
    }
    // The delivered prompt is recorded in the local timeline once.
    let view = client.session_view("sess_outbox").await.expect("view");
    assert_eq!(
        view.messages
            .iter()
            .filter(|message| message.text == prompt_text)
            .count(),
        1
    );

    // Another restart restores an empty outbox.
    let storage = Arc::new(SqliteStorage::open(&path).expect("reopen after delivery"));
    let client = BerryClient::with_storage(config(&base), storage);
    assert!(client.outbox().is_empty());
    assert!(client.session_view("sess_outbox").await.is_none());

    server.abort();
    cleanup(&path);
}

#[tokio::test]
async fn berry_client_restores_outbox_from_memory_storage() {
    let storage = Arc::new(MemoryStorage::new());
    let seeded = entry("sess_mem", "cm_mem", "恢复我", 123);
    storage.save_outbox(std::slice::from_ref(&seeded));

    let client = BerryClient::with_storage(config("http://127.0.0.1:1"), storage.clone());
    assert_eq!(client.outbox(), vec![seeded]);
}
