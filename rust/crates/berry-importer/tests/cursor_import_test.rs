//! Integration tests for the Cursor local session importer (M3 K-04).
//!
//! Require `BERRY_TEST_MYSQL_URL` (e.g.
//! `mysql://root:root@127.0.0.1:33307/berry_test`); when unset every test
//! skips with a note. Each test creates and drops its own temporary database
//! and temporary Cursor data root.
//!
//! Fixtures mirror the legacy TS chat-store shape
//! (`hub/src/cursor/fixtures/buildSyntheticLegacyStore.ts`: SQLite `blobs`
//! and `meta` tables, hex or raw JSON meta record) with real conversation
//! blobs, plus a Cursor desktop `state.vscdb` (`cursorDiskKV` composerData /
//! bubbleId / agentKv rows and `ItemTable` Chat panel chatdata).

mod common;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use berry_importer::cursor_transcript::{CURSOR_AGENT, CURSOR_BACKEND};
use berry_importer::{ImportReport, import_cursor_sessions_async};
use berry_protocol::{
    BerryEventPayload, Channel, EventBatchKind, EventIdInput, Origin, SourceKind, StreamKind,
    ToolKind, ToolStatus, derive_event_id,
};
use common::{TempDb, base_url};
use rusqlite::Connection;
use serde_json::{Value, json};
use sqlx::Row;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";
const T0: i64 = 1_752_963_660_000;
const SESSION_A: &str = "11111111-1111-4111-8111-111111111111";
const SESSION_B: &str = "22222222-2222-4222-8222-222222222222";

static ROOT_COUNTER: AtomicU64 = AtomicU64::new(0);

fn expected_event_id(session_id: &str, item: &str, event_type: &str) -> String {
    derive_event_id(&EventIdInput {
        session_id,
        agent: None,
        native_session_id: None,
        native_turn_id: None,
        native_item_id: Some(item),
        event_type,
        revision: None,
    })
}

struct TempCursorRoot {
    path: PathBuf,
}

impl TempCursorRoot {
    fn new() -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|dur| dur.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "berry-importer-cursor-it-{}-{:x}-{:x}",
            std::process::id(),
            nanos,
            ROOT_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).expect("create temp cursor root");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn write(&self, relative: &str, content: &str) -> PathBuf {
        let full = self.path.join(relative);
        if let Some(parent) = full.parent() {
            std::fs::create_dir_all(parent).expect("create fixture parent dirs");
        }
        std::fs::write(&full, content).expect("write fixture file");
        full
    }
}

impl Drop for TempCursorRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn proto_varint(mut value: u64) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let mut byte = (value & 0x7f) as u8;
        value >>= 7;
        if value != 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if value == 0 {
            break;
        }
    }
    out
}

fn proto_tag(field: u32, wire: u8) -> Vec<u8> {
    proto_varint(((field as u64) << 3) | wire as u64)
}

fn proto_bytes_field(field: u32, bytes: &[u8]) -> Vec<u8> {
    let mut out = proto_tag(field, 2);
    out.extend(proto_varint(bytes.len() as u64));
    out.extend_from_slice(bytes);
    out
}

fn proto_varint_field(field: u32, value: u64) -> Vec<u8> {
    let mut out = proto_tag(field, 0);
    out.extend(proto_varint(value));
    out
}

fn json_bytes(value: &Value) -> Vec<u8> {
    serde_json::to_vec(value).expect("serialize fixture json")
}

fn write_legacy_store(
    db_path: &Path,
    meta_key: &str,
    meta_value: &str,
    blobs: &[(String, Vec<u8>)],
) {
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent).expect("create store dirs");
    }
    let conn = Connection::open(db_path).expect("open fixture store");
    conn.execute_batch(
        "CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB);\n\
         CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);",
    )
    .expect("create chat store schema");
    conn.execute(
        "INSERT INTO meta (key, value) VALUES (?1, ?2)",
        rusqlite::params![meta_key, meta_value],
    )
    .expect("insert meta row");
    for (id, data) in blobs {
        conn.execute(
            "INSERT INTO blobs (id, data) VALUES (?1, ?2)",
            rusqlite::params![id, rusqlite::types::Value::Blob(data.clone())],
        )
        .expect("insert blob row");
    }
}

fn write_state_db(db_path: &Path, kv: &[(String, Vec<u8>)], items: &[(String, Vec<u8>)]) {
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent).expect("create state db dirs");
    }
    let conn = Connection::open(db_path).expect("open fixture state db");
    conn.execute_batch(
        "CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);\n\
         CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);",
    )
    .expect("create state db schema");
    for (key, data) in kv {
        conn.execute(
            "INSERT INTO cursorDiskKV (key, value) VALUES (?1, ?2)",
            rusqlite::params![key, rusqlite::types::Value::Blob(data.clone())],
        )
        .expect("insert cursorDiskKV row");
    }
    for (key, data) in items {
        conn.execute(
            "INSERT INTO ItemTable (key, value) VALUES (?1, ?2)",
            rusqlite::params![key, rusqlite::types::Value::Blob(data.clone())],
        )
        .expect("insert ItemTable row");
    }
}

/// Legacy chats + ACP chat store fixture (files_total = 2, 5 messages,
/// 8 replay events). Returns `(store_a_path, store_b_path)`.
fn write_chat_store_fixtures(root: &TempCursorRoot) -> (PathBuf, PathBuf) {
    let mut root_a = Vec::new();
    for id in [
        "p-system",
        "p-context",
        "p-user-1",
        "p-asst-1",
        "p-tool-1",
        "p-asst-2",
        "p-tool-2",
        "p-asst-3",
        "p-bad-json",
        "p-missing",
    ] {
        root_a.extend(proto_bytes_field(1, id.as_bytes()));
    }
    root_a.extend(proto_bytes_field(8, b"turn-1"));
    root_a.extend(proto_bytes_field(9, b"/work/legacy-root"));
    root_a.extend(proto_varint_field(26, T0 as u64));

    let mut turn = Vec::new();
    for step in [
        "step-user-1",
        "step-assistant-1",
        "step-tool-read",
        "step-assistant-2",
        "step-tool-term",
        "step-assistant-3",
    ] {
        turn.extend(proto_bytes_field(4, step.as_bytes()));
    }

    let mut step_tool_read = proto_bytes_field(57, b"call-read-1");
    step_tool_read.extend(proto_varint_field(59, (T0 + 2000) as u64));
    step_tool_read.extend(proto_varint_field(60, (T0 + 3000) as u64));
    let mut step_tool_term = proto_bytes_field(57, b"call-term-1");
    step_tool_term.extend(proto_varint_field(59, (T0 + 4000) as u64));
    step_tool_term.extend(proto_varint_field(60, (T0 + 5000) as u64));

    let blobs_a = vec![
        ("root-a".to_string(), root_a),
        ("turn-1".to_string(), turn),
        (
            "step-user-1".to_string(),
            proto_varint_field(25, (T0 + 1000) as u64),
        ),
        (
            "step-assistant-1".to_string(),
            proto_varint_field(2, (T0 + 2000) as u64),
        ),
        ("step-tool-read".to_string(), step_tool_read),
        (
            "step-assistant-2".to_string(),
            proto_varint_field(2, (T0 + 4000) as u64),
        ),
        ("step-tool-term".to_string(), step_tool_term),
        (
            "step-assistant-3".to_string(),
            proto_varint_field(2, (T0 + 6000) as u64),
        ),
        (
            "p-system".to_string(),
            json_bytes(&json!({"role": "system", "content": "You are Cursor."})),
        ),
        (
            "p-context".to_string(),
            json_bytes(&json!({
                "role": "user",
                "content": "<user_info>workspace metadata</user_info>"
            })),
        ),
        (
            "p-user-1".to_string(),
            json_bytes(&json!({
                "id": "msg-u1",
                "role": "user",
                "content": [{"type": "text", "text": "<user_query>Read the file</user_query>"}]
            })),
        ),
        (
            "p-asst-1".to_string(),
            json_bytes(&json!({
                "id": "msg-a1",
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": "checking the file"},
                    {"type": "text", "text": "Let me read it."},
                    {"type": "tool-call", "toolCallId": "call-read-1",
                     "toolName": "ReadFile", "args": {"path": "/work/legacy/a.txt"}}
                ]
            })),
        ),
        (
            "p-tool-1".to_string(),
            json_bytes(&json!({
                "role": "tool",
                "content": [{
                    "toolCallId": "call-read-1",
                    "toolName": "ReadFile",
                    "result": "file body",
                    "providerOptions": {"cursor": {"highLevelToolCallResult": {
                        "output": {"success": {"file": {}}}
                    }}}
                }]
            })),
        ),
        (
            "p-asst-2".to_string(),
            json_bytes(&json!({
                "id": "msg-a2",
                "role": "assistant",
                "content": [{
                    "type": "tool-call", "toolCallId": "call-term-1",
                    "toolName": "run_terminal_cmd", "args": {"command": "false"}
                }]
            })),
        ),
        (
            "p-tool-2".to_string(),
            json_bytes(&json!({
                "role": "tool",
                "content": [{
                    "toolCallId": "call-term-1",
                    "toolName": "run_terminal_cmd",
                    "result": "command failed",
                    "providerOptions": {"cursor": {"highLevelToolCallResult": {
                        "output": {"failure": {"error": "exit code 1"}}
                    }}}
                }]
            })),
        ),
        (
            "p-asst-3".to_string(),
            json_bytes(&json!({
                "id": "msg-a3",
                "role": "assistant",
                "content": [{"type": "text", "text": "All done"}]
            })),
        ),
        ("p-bad-json".to_string(), b"{not json".to_vec()),
    ];

    let store_a = root
        .path()
        .join("chats")
        .join("wsh-legacy")
        .join(SESSION_A)
        .join("store.db");
    let meta_a = json!({
        "agentId": "agent-legacy-1",
        "latestRootBlobId": "root-a",
        "name": "Legacy audit",
        "mode": "agent",
        "createdAt": T0,
        "lastUsedModel": "claude-sonnet-4-5"
    })
    .to_string();
    let hex_meta = hex::encode(meta_a.as_bytes());
    write_legacy_store(&store_a, "record", &hex_meta, &blobs_a);
    root.write(
        &format!("chats/wsh-legacy/{SESSION_A}/meta.json"),
        &json!({
            "schemaVersion": 1,
            "cwd": "/work/legacy",
            "createdAtMs": T0,
            "updatedAtMs": T0 + 10_000
        })
        .to_string(),
    );

    let store_b = root
        .path()
        .join("acp-sessions")
        .join(SESSION_B)
        .join("store.db");
    let mut root_b = Vec::new();
    root_b.extend(proto_bytes_field(1, b"pb-user"));
    root_b.extend(proto_bytes_field(1, b"pb-asst"));
    root_b.extend(proto_varint_field(26, (T0 + 20_000) as u64));
    let blobs_b = vec![
        ("root-b".to_string(), root_b),
        (
            "pb-user".to_string(),
            json_bytes(&json!({
                "id": "msg-bu1",
                "role": "user",
                "content": [{"type": "text", "text": "<user_query>ACP question</user_query>"}]
            })),
        ),
        (
            "pb-asst".to_string(),
            json_bytes(&json!({
                "id": "msg-ba1",
                "role": "assistant",
                "content": [{"type": "text", "text": "ACP answer"}]
            })),
        ),
    ];
    let meta_b = json!({
        "agentId": "agent-acp",
        "latestRootBlobId": "root-b",
        "name": "Meta name B",
        "createdAt": T0 + 20_000,
        "lastUsedModel": "gpt-5.3-codex"
    })
    .to_string();
    write_legacy_store(&store_b, "0", &meta_b, &blobs_b);
    root.write(
        &format!("acp-sessions/{SESSION_B}/meta.json"),
        &json!({
            "schemaVersion": 1,
            "cwd": "/work/acp",
            "title": "ACP sidebar title",
            "createdAtMs": T0 + 20_000,
            "updatedAtMs": T0 + 23_000
        })
        .to_string(),
    );
    (store_a, store_b)
}

/// Cursor desktop `User` root fixture: global `state.vscdb` with three
/// composers (bubbles, conversationState blob root, chatdata tab) and a
/// workspace `state.vscdb` enriching `composer-gamma`.
/// `files_total = 2`, `sessions = 4`, `messages = 11`, `events = 20`.
fn write_state_fixtures(root: &TempCursorRoot) -> PathBuf {
    let global_db = root.path().join("globalStorage").join("state.vscdb");
    let mut kv: Vec<(String, Vec<u8>)> = Vec::new();
    kv.push((
        "composerData:composer-alpha".to_string(),
        json_bytes(&json!({
            "composerId": "composer-alpha",
            "name": "Desktop composer",
            "createdAt": T0,
            "lastUpdatedAt": T0 + 8000,
            "modelConfig": {"modelName": "claude-sonnet-4-5"},
            "workspaceIdentifier": {"uri": {"fsPath": "/work/desktop"}}
        })),
    ));
    let bubbles: Vec<(&str, Value)> = vec![
        (
            "b1",
            json!({"type": 1, "text": "hello desktop", "createdAt": T0 + 1000}),
        ),
        (
            "b2",
            json!({
                "type": 2,
                "text": "Reading the file",
                "thinking": "desktop thinking",
                "toolFormerData": {
                    "name": "read_file",
                    "params": "{\"path\":\"/work/desktop/x.ts\"}",
                    "result": "{\"contents\":\"x\"}",
                    "status": "completed",
                    "toolCallId": "call-read-1"
                },
                "createdAt": T0 + 2000
            }),
        ),
        (
            "b3",
            json!({
                "type": 2,
                "toolFormerData": "{\"name\":\"reapply\",\"params\":\"{\\\"file\\\":\\\"x.ts\\\"}\",\"status\":\"error\",\"error\":\"permission denied\",\"toolCallId\":\"call-edit-1\"}",
                "createdAt": T0 + 3000
            }),
        ),
        (
            "b4",
            json!({
                "type": 2,
                "toolFormerData": {
                    "name": "run_terminal_cmd",
                    "params": "{\"command\":\"ls\"}",
                    "result": "a.txt",
                    "status": "completed",
                    "toolCallId": "call-term-1"
                },
                "createdAt": T0 + 4000
            }),
        ),
        (
            "b5",
            json!({
                "type": 2,
                "text": "Searching",
                "toolFormerData": {
                    "name": "grep_search",
                    "params": "{\"pattern\":\"TODO\"}",
                    "result": "x.ts:1",
                    "status": "completed",
                    "toolCallId": "call-search-1"
                },
                "createdAt": T0 + 5000
            }),
        ),
        (
            "b6",
            json!({
                "type": 2,
                "toolFormerData": {
                    "name": "web_search",
                    "params": "{\"q\":\"rust\"}",
                    "result": "docs",
                    "status": "completed",
                    "toolCallId": "call-fetch-1"
                },
                "createdAt": T0 + 5500
            }),
        ),
        (
            "b7",
            json!({
                "type": 2,
                "text": "Mystery",
                "toolFormerData": {
                    "name": "update_todos",
                    "params": "{}",
                    "result": "ok",
                    "status": "completed",
                    "toolCallId": "call-other-1"
                },
                "createdAt": T0 + 6000
            }),
        ),
        (
            "b8",
            json!({
                "type": 2,
                "text": "Done",
                "codeBlocks": [{"code": "x"}],
                "createdAt": T0 + 8000
            }),
        ),
        (
            "b9",
            json!({"type": 2, "error": "Request failed", "createdAt": T0 + 8500}),
        ),
        ("b11", json!({"type": 3, "createdAt": T0 + 8600})),
    ];
    for (bubble_id, bubble) in bubbles {
        kv.push((
            format!("bubbleId:composer-alpha:{bubble_id}"),
            json_bytes(&bubble),
        ));
    }
    kv.push((
        "bubbleId:composer-alpha:b10".to_string(),
        b"{not json".to_vec(),
    ));

    let mut root_beta = Vec::new();
    root_beta.extend(proto_bytes_field(1, b"aa02"));
    root_beta.extend(proto_bytes_field(1, b"aa03"));
    root_beta.extend(proto_varint_field(26, (T0 + 10_000) as u64));
    let root_beta_hex = hex::encode(&root_beta);
    kv.push((
        "composerData:composer-beta".to_string(),
        json_bytes(&json!({
            "composerId": "composer-beta",
            "createdAt": T0 + 10_000,
            "lastUpdatedAt": T0 + 12_000,
            "modelConfig": {"modelName": "gpt-5.5"},
            "workspaceIdentifier": {"uri": {"fsPath": "file:///work/beta%20space"}},
            "conversationState": root_beta_hex
        })),
    ));
    kv.push(("agentKv:blob:aa01".to_string(), root_beta));
    kv.push((
        "agentKv:blob:aa02".to_string(),
        json_bytes(&json!({
            "role": "user",
            "content": [{"type": "text", "text": "<user_query>Beta blob question</user_query>"}]
        })),
    ));
    kv.push((
        "agentKv:blob:aa03".to_string(),
        json_bytes(&json!({
            "id": "msg-beta-1",
            "role": "assistant",
            "content": [{"type": "text", "text": "Beta blob answer"}]
        })),
    ));

    kv.push((
        "composerData:composer-gamma".to_string(),
        json_bytes(&json!({"composerId": "composer-gamma"})),
    ));
    kv.push((
        "bubbleId:composer-gamma:g1".to_string(),
        json_bytes(&json!({"type": 1, "text": "gamma hi", "createdAt": T0 + 30_000})),
    ));
    kv.push((
        "bubbleId:composer-gamma:g2".to_string(),
        json_bytes(&json!({"type": 2, "text": "gamma reply", "createdAt": T0 + 31_000})),
    ));

    let chatdata = json!({
        "tabs": [{
            "tabId": "chat-tab-1",
            "title": "Chat tab",
            "chatHistory": [
                {"id": "chat-m1", "role": "user", "message": "hi chat", "timestamp": T0 + 20_000},
                {"id": "chat-m2", "role": "assistant", "message": "hello chat", "timestamp": T0 + 21_000}
            ]
        }]
    });
    let items = vec![(
        "workbench.panel.aichat.view.aichat.chatdata".to_string(),
        json_bytes(&chatdata),
    )];
    write_state_db(&global_db, &kv, &items);

    let ws_dir = root.path().join("workspaceStorage").join("ws-hash");
    write_state_db(
        &ws_dir.join("state.vscdb"),
        &[],
        &[(
            "composer.composerData".to_string(),
            json_bytes(&json!({
                "allComposers": [{
                    "composerId": "composer-gamma",
                    "name": "Gamma from workspace",
                    "createdAt": T0 + 30_000,
                    "lastUpdatedAt": T0 + 31_000,
                    "model": "composer-2.5"
                }]
            })),
        )],
    );
    std::fs::write(
        ws_dir.join("workspace.json"),
        json!({"folder": "file:///work/gamma-workspace"}).to_string(),
    )
    .expect("write workspace.json");
    global_db
}

async fn count_rows(db: &TempDb, table: &str) -> i64 {
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT CAST(COUNT(*) AS SIGNED) AS n FROM `{table}`"
    )))
    .fetch_one(db.store.pool())
    .await
    .unwrap();
    row.try_get::<i64, _>("n").unwrap()
}

#[tokio::test]
async fn imports_cursor_chat_stores_into_sessions_messages_and_events_idempotently() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let root = TempCursorRoot::new();
    let (store_a, _store_b) = write_chat_store_fixtures(&root);

    let report = import_cursor_sessions_async(root.path(), &db.url, false)
        .await
        .expect("first cursor import");
    assert_eq!(report.files_total, Some(2));
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.sessions_created, 2);
    assert_eq!(report.sessions_existing, 0);
    assert_eq!(report.messages_total, 5);
    assert_eq!(report.messages_imported, 5);
    assert_eq!(report.messages_skipped, 0);
    assert_eq!(report.events_created, 8);
    assert_eq!(report.events_deduplicated, 0);
    assert!(!report.dry_run);
    let warnings = report.warnings.join("\n");
    assert!(
        warnings.contains("2 blob(s) were missing or failed to decode"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("ignored 1 prompt message(s) with an unsupported role"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("skipped 1 user context item(s)"),
        "warnings: {warnings}"
    );

    // --- sessions -----------------------------------------------------------
    let sa = db
        .store
        .get_session(SESSION_A)
        .await
        .unwrap()
        .expect("session A exists");
    assert_eq!(sa.namespace, "default");
    assert_eq!(sa.agent.as_deref(), Some(CURSOR_AGENT));
    assert_eq!(sa.model.as_deref(), Some("claude-sonnet-4-5"));
    assert_eq!(sa.cwd.as_deref(), Some("/work/legacy"));
    assert_eq!(sa.title.as_deref(), Some("Legacy audit"));
    assert_eq!(sa.created_at, T0);
    assert_eq!(sa.updated_at, T0 + 10_000);
    assert_eq!(sa.epoch, 0);
    assert_eq!(sa.tag, None);
    assert_eq!(sa.machine_id, None);
    assert_eq!(
        sa.metadata,
        Some(json!({
            "flavor": "cursor",
            "source": CURSOR_BACKEND,
            "store": "legacy",
            "file": store_a.display().to_string(),
            "cursorSessionId": SESSION_A,
            "workspaceHash": "wsh-legacy"
        }))
    );

    let sb = db
        .store
        .get_session(SESSION_B)
        .await
        .unwrap()
        .expect("session B exists");
    assert_eq!(sb.agent.as_deref(), Some(CURSOR_AGENT));
    assert_eq!(sb.model.as_deref(), Some("gpt-5.3-codex"));
    assert_eq!(sb.cwd.as_deref(), Some("/work/acp"));
    assert_eq!(sb.title.as_deref(), Some("ACP sidebar title"));
    assert_eq!(sb.created_at, T0 + 20_000);
    assert_eq!(sb.updated_at, T0 + 23_000);
    assert_eq!(sb.metadata.as_ref().unwrap()["store"], json!("acp"));
    assert!(sb.metadata.as_ref().unwrap().get("workspaceHash").is_none());

    // --- message projections ------------------------------------------------
    let msgs_a = db.store.list_messages(SESSION_A, 500, None).await.unwrap();
    assert_eq!(msgs_a.len(), 3);
    assert_eq!(
        msgs_a.iter().map(|m| m.seq).collect::<Vec<_>>(),
        vec![1, 2, 3]
    );
    assert_eq!(msgs_a[0].role.as_deref(), Some("user"));
    assert_eq!(
        msgs_a[0].content,
        json!({"type": "text", "text": "Read the file"})
    );
    assert_eq!(
        msgs_a[0].local_id.as_deref(),
        Some(format!("cursor:{SESSION_A}:msg-u1").as_str())
    );
    assert_eq!(msgs_a[0].created_at, T0 + 1000);
    assert_eq!(msgs_a[1].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_a[1].content,
        json!({"type": "text", "text": "Let me read it."})
    );
    assert_eq!(msgs_a[1].created_at, T0 + 2000);
    assert_eq!(msgs_a[2].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_a[2].content,
        json!({"type": "text", "text": "All done"})
    );
    assert_eq!(msgs_a[2].created_at, T0 + 6000);

    let msgs_b = db.store.list_messages(SESSION_B, 500, None).await.unwrap();
    assert_eq!(msgs_b.len(), 2);
    assert_eq!(msgs_b[0].role.as_deref(), Some("user"));
    assert_eq!(
        msgs_b[0].content,
        json!({"type": "text", "text": "ACP question"})
    );
    assert_eq!(msgs_b[1].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_b[1].content,
        json!({"type": "text", "text": "ACP answer"})
    );
    assert_eq!(msgs_b[1].created_at, T0 + 20_000);

    // --- replay events (session A) -----------------------------------------
    assert_eq!(db.store.count_events(SESSION_A).await.unwrap(), 7);
    assert_eq!(db.store.count_events(SESSION_B).await.unwrap(), 1);
    let page = db.store.list_events(SESSION_A, None, 500).await.unwrap();
    assert_eq!(page.kind, EventBatchKind::Events);
    assert_eq!(page.events.len(), 7);
    assert!(!page.has_more);
    assert_eq!(
        page.events
            .iter()
            .map(|event| event.seq.unwrap())
            .collect::<Vec<_>>(),
        vec![1, 2, 3, 4, 5, 6, 7]
    );
    let types: Vec<&str> = page.events.iter().map(|e| e.event_type()).collect();
    assert_eq!(
        types,
        vec![
            "message.settled",
            "thinking.settled",
            "tool.started",
            "tool.completed",
            "tool.started",
            "tool.failed",
            "message.settled",
        ]
    );
    for event in &page.events {
        assert_eq!(event.origin, Some(Origin::Replay));
        assert_eq!(event.channel, Channel::Transcript);
        assert_eq!(event.source.kind, SourceKind::Agent);
        assert_eq!(event.source.agent.as_deref(), Some(CURSOR_AGENT));
        assert_eq!(event.source.backend.as_deref(), Some(CURSOR_BACKEND));
        assert_eq!(event.turn_id, None);
        assert_eq!(event.epoch, Some(0));
        assert_eq!(event.session_id, SESSION_A);
    }
    assert_eq!(
        page.events.iter().map(|e| e.timestamp).collect::<Vec<_>>(),
        vec![
            T0 + 2000,
            T0 + 2000,
            T0 + 2000,
            T0 + 3000,
            T0 + 4000,
            T0 + 5000,
            T0 + 6000,
        ]
    );

    let settled = &page.events[0];
    assert_eq!(
        settled.event_id,
        expected_event_id(SESSION_A, "msg-a1", "message.settled")
    );
    assert_eq!(settled.source.native_item_id.as_deref(), Some("msg-a1"));
    match &settled.payload {
        BerryEventPayload::MessageSettled {
            stream,
            item_id,
            final_text,
            supersedes_stream_id,
        } => {
            assert_eq!(stream.stream_id, "legacy-cursor-msg-a1");
            assert_eq!(stream.kind, StreamKind::Text);
            assert_eq!(item_id.as_deref(), Some("msg-a1"));
            assert_eq!(final_text, "Let me read it.");
            assert!(supersedes_stream_id.is_none());
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    let thinking = &page.events[1];
    assert_eq!(
        thinking.event_id,
        expected_event_id(SESSION_A, "msg-a1", "thinking.settled")
    );
    match &thinking.payload {
        BerryEventPayload::ThinkingSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "legacy-cursor-msg-a1-thinking");
            assert_eq!(stream.kind, StreamKind::Reasoning);
            assert_eq!(final_text, "checking the file");
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    let tool_start = &page.events[2];
    assert_eq!(
        tool_start.event_id,
        expected_event_id(SESSION_A, "call-read-1", "tool.started")
    );
    assert_eq!(tool_start.correlation_id.as_deref(), Some("call-read-1"));
    match &tool_start.payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-read-1");
            assert_eq!(tool.name.as_deref(), Some("ReadFile"));
            assert_eq!(tool.kind, ToolKind::Read);
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(tool.input, Some(json!({"path": "/work/legacy/a.txt"})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    let tool_done = &page.events[3];
    assert_eq!(
        tool_done.event_id,
        expected_event_id(SESSION_A, "call-read-1", "tool.completed")
    );
    match &tool_done.payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "call-read-1");
            assert_eq!(tool.kind, ToolKind::Read);
            assert_eq!(tool.status, ToolStatus::Completed);
            assert_eq!(tool.output, Some(Value::String("file body".into())));
            assert!(tool.error.is_none());
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    let term_start = &page.events[4];
    assert_eq!(
        term_start.event_id,
        expected_event_id(SESSION_A, "call-term-1", "tool.started")
    );
    match &term_start.payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-term-1");
            assert_eq!(tool.name.as_deref(), Some("run_terminal_cmd"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.input, Some(json!({"command": "false"})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    let term_failed = &page.events[5];
    assert_eq!(
        term_failed.event_id,
        expected_event_id(SESSION_A, "call-term-1", "tool.failed")
    );
    match &term_failed.payload {
        BerryEventPayload::ToolFailed { tool } => {
            assert_eq!(tool.call_id, "call-term-1");
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::Failed);
            assert_eq!(tool.output, Some(json!("command failed")));
            assert_eq!(tool.error.as_deref(), Some("exit code 1"));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    let last = &page.events[6];
    assert_eq!(
        last.event_id,
        expected_event_id(SESSION_A, "msg-a3", "message.settled")
    );
    match &last.payload {
        BerryEventPayload::MessageSettled { final_text, .. } => {
            assert_eq!(final_text, "All done");
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let page_b = db.store.list_events(SESSION_B, None, 500).await.unwrap();
    assert_eq!(page_b.events.len(), 1);
    assert_eq!(page_b.events[0].event_type(), "message.settled");
    assert_eq!(page_b.events[0].timestamp, T0 + 20_000);
    assert_eq!(
        page_b.events[0].event_id,
        expected_event_id(SESSION_B, "msg-ba1", "message.settled")
    );
    match &page_b.events[0].payload {
        BerryEventPayload::MessageSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "legacy-cursor-msg-ba1");
            assert_eq!(final_text, "ACP answer");
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    // --- second run: idempotent --------------------------------------------
    let report2 = import_cursor_sessions_async(root.path(), &db.url, false)
        .await
        .expect("second cursor import");
    assert_eq!(report2.files_total, Some(2));
    assert_eq!(report2.sessions_total, 2);
    assert_eq!(report2.sessions_created, 0);
    assert_eq!(report2.sessions_existing, 2);
    assert_eq!(report2.messages_total, 5);
    assert_eq!(report2.messages_imported, 5);
    assert_eq!(report2.messages_skipped, 0);
    assert_eq!(report2.events_created, 0);
    assert_eq!(report2.events_deduplicated, 8);
    assert!(!report2.dry_run);

    assert_eq!(db.store.count_events(SESSION_A).await.unwrap(), 7);
    assert_eq!(db.store.count_events(SESSION_B).await.unwrap(), 1);
    assert_eq!(
        db.store
            .list_messages(SESSION_A, 500, None)
            .await
            .unwrap()
            .len(),
        3
    );
    assert_eq!(
        db.store
            .list_messages(SESSION_B, 500, None)
            .await
            .unwrap()
            .len(),
        2
    );
    let page_after = db.store.list_events(SESSION_A, None, 500).await.unwrap();
    assert_eq!(
        page_after
            .events
            .iter()
            .map(|e| e.event_id.clone())
            .collect::<Vec<_>>(),
        page.events
            .iter()
            .map(|e| e.event_id.clone())
            .collect::<Vec<_>>()
    );
    let sa_after = db.store.get_session(SESSION_A).await.unwrap().unwrap();
    assert_eq!(sa_after.created_at, T0);
    assert_eq!(sa_after.updated_at, T0 + 10_000);
    assert_eq!(sa_after.title.as_deref(), Some("Legacy audit"));

    db.cleanup().await;
}

#[tokio::test]
async fn imports_cursor_state_vscdb_bubbles_and_composers_into_mysql() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let root = TempCursorRoot::new();
    let global_db = write_state_fixtures(&root);

    let report = import_cursor_sessions_async(root.path(), &db.url, false)
        .await
        .expect("cursor state import");
    assert_eq!(report.files_total, Some(2));
    assert_eq!(report.sessions_total, 4);
    assert_eq!(report.sessions_created, 4);
    assert_eq!(report.sessions_existing, 0);
    assert_eq!(report.messages_total, 11);
    assert_eq!(report.messages_imported, 11);
    assert_eq!(report.messages_skipped, 0);
    assert_eq!(report.events_created, 20);
    assert_eq!(report.events_deduplicated, 0);
    let warnings = report.warnings.join("\n");
    assert!(
        warnings.contains("skipped 1 malformed bubble row(s)"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("ignored 1 bubble(s) with an unsupported or missing type"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("ignored code blocks on 1 bubble(s)"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("ignored 1 error bubble(s)"),
        "warnings: {warnings}"
    );

    // composer-alpha in MySQL.
    let alpha = db
        .store
        .get_session("composer-alpha")
        .await
        .unwrap()
        .expect("composer-alpha exists");
    assert_eq!(alpha.namespace, "default");
    assert_eq!(alpha.agent.as_deref(), Some(CURSOR_AGENT));
    assert_eq!(alpha.model.as_deref(), Some("claude-sonnet-4-5"));
    assert_eq!(alpha.cwd.as_deref(), Some("/work/desktop"));
    assert_eq!(alpha.title.as_deref(), Some("Desktop composer"));
    assert_eq!(alpha.created_at, T0);
    assert_eq!(alpha.updated_at, T0 + 8000);
    assert_eq!(
        alpha.metadata,
        Some(json!({
            "flavor": "cursor",
            "source": CURSOR_BACKEND,
            "store": "state_vscdb",
            "file": global_db.display().to_string(),
            "cursorSessionId": "composer-alpha"
        }))
    );

    let msgs = db
        .store
        .list_messages("composer-alpha", 500, None)
        .await
        .unwrap();
    assert_eq!(msgs.len(), 5);
    let texts: Vec<(String, String, i64)> = msgs
        .iter()
        .map(|m| {
            (
                m.role.clone().unwrap_or_default(),
                m.content["text"].as_str().unwrap_or_default().to_string(),
                m.created_at,
            )
        })
        .collect();
    assert_eq!(
        texts,
        vec![
            ("user".to_string(), "hello desktop".to_string(), T0 + 1000),
            (
                "assistant".to_string(),
                "Reading the file".to_string(),
                T0 + 2000
            ),
            ("assistant".to_string(), "Searching".to_string(), T0 + 5000),
            ("assistant".to_string(), "Mystery".to_string(), T0 + 6000),
            ("assistant".to_string(), "Done".to_string(), T0 + 8000),
        ]
    );
    assert_eq!(
        msgs[0].local_id.as_deref(),
        Some("cursor:composer-alpha:b1")
    );

    let page = db
        .store
        .list_events("composer-alpha", None, 500)
        .await
        .unwrap();
    assert_eq!(page.events.len(), 17);
    let types: Vec<&str> = page.events.iter().map(|e| e.event_type()).collect();
    assert_eq!(
        types,
        vec![
            "message.settled",
            "thinking.settled",
            "tool.started",
            "tool.completed",
            "tool.started",
            "tool.failed",
            "tool.started",
            "tool.completed",
            "message.settled",
            "tool.started",
            "tool.completed",
            "tool.started",
            "tool.completed",
            "message.settled",
            "tool.started",
            "tool.completed",
            "message.settled",
        ]
    );
    for event in &page.events {
        assert_eq!(event.origin, Some(Origin::Replay));
        assert_eq!(event.channel, Channel::Transcript);
        assert_eq!(event.source.kind, SourceKind::Agent);
        assert_eq!(event.source.agent.as_deref(), Some(CURSOR_AGENT));
        assert_eq!(event.source.backend.as_deref(), Some(CURSOR_BACKEND));
        assert_eq!(event.turn_id, None);
        assert_eq!(event.epoch, Some(0));
        assert_eq!(event.session_id, "composer-alpha");
    }
    assert_eq!(
        page.events[0].event_id,
        expected_event_id("composer-alpha", "b2", "message.settled")
    );
    assert_eq!(page.events[0].timestamp, T0 + 2000);
    match &page.events[0].payload {
        BerryEventPayload::MessageSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "legacy-cursor-b2");
            assert_eq!(final_text, "Reading the file");
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[1].payload {
        BerryEventPayload::ThinkingSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "legacy-cursor-b2-thinking");
            assert_eq!(stream.kind, StreamKind::Reasoning);
            assert_eq!(final_text, "desktop thinking");
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[2].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-read-1");
            assert_eq!(tool.name.as_deref(), Some("read_file"));
            assert_eq!(tool.kind, ToolKind::Read);
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(tool.input, Some(json!({"path": "/work/desktop/x.ts"})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[3].payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "call-read-1");
            assert_eq!(tool.kind, ToolKind::Read);
            assert_eq!(tool.status, ToolStatus::Completed);
            assert_eq!(tool.output, Some(json!({"contents": "x"})));
            assert!(tool.error.is_none());
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[4].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-edit-1");
            assert_eq!(tool.name.as_deref(), Some("reapply"));
            assert_eq!(tool.kind, ToolKind::Edit);
            assert_eq!(tool.input, Some(json!({"file": "x.ts"})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    assert_eq!(
        page.events[5].event_id,
        expected_event_id("composer-alpha", "call-edit-1", "tool.failed")
    );
    match &page.events[5].payload {
        BerryEventPayload::ToolFailed { tool } => {
            assert_eq!(tool.call_id, "call-edit-1");
            assert_eq!(tool.kind, ToolKind::Edit);
            assert_eq!(tool.status, ToolStatus::Failed);
            assert_eq!(tool.error.as_deref(), Some("permission denied"));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[6].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-term-1");
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.input, Some(json!({"command": "ls"})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[7].payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "call-term-1");
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.output, Some(json!("a.txt")));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[9].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-search-1");
            assert_eq!(tool.kind, ToolKind::Search);
            assert_eq!(tool.input, Some(json!({"pattern": "TODO"})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[11].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-fetch-1");
            assert_eq!(tool.kind, ToolKind::Fetch);
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[14].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-other-1");
            assert_eq!(tool.kind, ToolKind::Other);
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[16].payload {
        BerryEventPayload::MessageSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "legacy-cursor-b8");
            assert_eq!(final_text, "Done");
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    // composer-beta (conversationState blob root).
    let beta = db
        .store
        .get_session("composer-beta")
        .await
        .unwrap()
        .expect("composer-beta exists");
    assert_eq!(beta.title.as_deref(), Some("Beta blob question"));
    assert_eq!(beta.model.as_deref(), Some("gpt-5.5"));
    assert_eq!(beta.cwd.as_deref(), Some("/work/beta space"));
    assert_eq!(beta.created_at, T0 + 10_000);
    assert_eq!(beta.updated_at, T0 + 12_000);
    assert_eq!(
        db.store
            .list_messages("composer-beta", 500, None)
            .await
            .unwrap()
            .len(),
        2
    );
    let beta_events = db
        .store
        .list_events("composer-beta", None, 500)
        .await
        .unwrap();
    assert_eq!(beta_events.events.len(), 1);
    assert_eq!(
        beta_events.events[0].event_id,
        expected_event_id("composer-beta", "msg-beta-1", "message.settled")
    );
    match &beta_events.events[0].payload {
        BerryEventPayload::MessageSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "legacy-cursor-msg-beta-1");
            assert_eq!(final_text, "Beta blob answer");
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    // composer-gamma (workspace composer.composerData enrichment).
    let gamma = db
        .store
        .get_session("composer-gamma")
        .await
        .unwrap()
        .expect("composer-gamma exists");
    assert_eq!(gamma.title.as_deref(), Some("Gamma from workspace"));
    assert_eq!(gamma.model.as_deref(), Some("composer-2.5"));
    assert_eq!(gamma.cwd.as_deref(), Some("/work/gamma-workspace"));
    assert_eq!(gamma.created_at, T0 + 30_000);
    assert_eq!(gamma.updated_at, T0 + 31_000);
    assert_eq!(
        db.store
            .list_messages("composer-gamma", 500, None)
            .await
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        db.store
            .list_events("composer-gamma", None, 500)
            .await
            .unwrap()
            .events
            .len(),
        1
    );

    // Chat panel chatdata tab.
    let chat = db
        .store
        .get_session("chat-tab-1")
        .await
        .unwrap()
        .expect("chat-tab-1 exists");
    assert_eq!(chat.title.as_deref(), Some("Chat tab"));
    assert_eq!(chat.metadata.as_ref().unwrap()["store"], json!("chatdata"));
    let chat_msgs = db
        .store
        .list_messages("chat-tab-1", 500, None)
        .await
        .unwrap();
    assert_eq!(chat_msgs.len(), 2);
    assert_eq!(
        chat_msgs[1].content,
        json!({"type": "text", "text": "hello chat"})
    );
    let chat_events = db.store.list_events("chat-tab-1", None, 500).await.unwrap();
    assert_eq!(chat_events.events.len(), 1);
    assert_eq!(
        chat_events.events[0].event_id,
        expected_event_id("chat-tab-1", "chat-m2", "message.settled")
    );
    assert_eq!(chat_events.events[0].timestamp, T0 + 21_000);

    // --- second run: idempotent --------------------------------------------
    let report2 = import_cursor_sessions_async(root.path(), &db.url, false)
        .await
        .expect("second state import");
    assert_eq!(report2.files_total, Some(2));
    assert_eq!(report2.sessions_total, 4);
    assert_eq!(report2.sessions_created, 0);
    assert_eq!(report2.sessions_existing, 4);
    assert_eq!(report2.messages_total, 11);
    assert_eq!(report2.messages_imported, 11);
    assert_eq!(report2.events_created, 0);
    assert_eq!(report2.events_deduplicated, 20);

    db.cleanup().await;
}

#[tokio::test]
async fn cursor_dry_run_counts_sessions_and_writes_nothing() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let root = TempCursorRoot::new();
    write_chat_store_fixtures(&root);

    let report = import_cursor_sessions_async(root.path(), &db.url, true)
        .await
        .expect("dry run");
    assert!(report.dry_run);
    assert_eq!(report.files_total, Some(2));
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.messages_total, 5);
    assert_eq!(report.sessions_created, 0);
    assert_eq!(report.sessions_existing, 0);
    assert_eq!(report.messages_imported, 0);
    assert_eq!(report.events_created, 0);
    assert_eq!(report.events_deduplicated, 0);
    assert!(
        report
            .warnings
            .iter()
            .any(|w| w.contains("were missing or failed to decode")),
        "warnings: {:?}",
        report.warnings
    );

    // Dry run must not contact MySQL at all: an unreachable URL still works.
    let report_bogus = import_cursor_sessions_async(
        root.path(),
        "mysql://root:root@127.0.0.1:1/does_not_exist",
        true,
    )
    .await
    .expect("dry run without mysql");
    assert!(report_bogus.dry_run);
    assert_eq!(report_bogus.files_total, Some(2));
    assert_eq!(report_bogus.sessions_total, 2);
    assert_eq!(report_bogus.messages_total, 5);

    // Nothing was written to the target database.
    assert!(db.store.list_sessions(None, 100).await.unwrap().is_empty());
    assert_eq!(count_rows(&db, "sessions").await, 0);
    assert_eq!(count_rows(&db, "messages").await, 0);
    assert_eq!(count_rows(&db, "session_events").await, 0);

    db.cleanup().await;
}

#[test]
fn cursor_sync_facade_imports_from_plain_thread() {
    if base_url().is_none() {
        eprintln!("{SKIP}");
        return;
    }
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let db = rt.block_on(TempDb::new()).unwrap();
    let root = TempCursorRoot::new();
    write_chat_store_fixtures(&root);

    let report = berry_importer::import_cursor_sessions(root.path(), &db.url, false)
        .expect("sync cursor import");
    assert_eq!(report.files_total, Some(2));
    assert_eq!(report.sessions_created, 2);
    assert_eq!(report.messages_imported, 5);
    assert_eq!(report.events_created, 8);
    assert_eq!(report.events_deduplicated, 0);
    assert_eq!(rt.block_on(db.store.count_events(SESSION_A)).unwrap(), 7);
    assert_eq!(rt.block_on(db.store.count_events(SESSION_B)).unwrap(), 1);
    rt.block_on(db.cleanup());
}

#[tokio::test]
async fn cursor_cli_subcommand_prints_json_report_and_honors_env() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let root = TempCursorRoot::new();
    write_chat_store_fixtures(&root);
    let exe = env!("CARGO_BIN_EXE_berry-importer");

    // Positional flags.
    let output = std::process::Command::new(exe)
        .args([
            "cursor",
            "--store",
            root.path().to_str().unwrap(),
            "--mysql",
            &db.url,
        ])
        .output()
        .expect("run berry-importer cursor");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: ImportReport =
        serde_json::from_slice(&output.stdout).expect("stdout is ImportReport JSON");
    assert_eq!(report.files_total, Some(2));
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.sessions_created, 2);
    assert_eq!(report.messages_imported, 5);
    assert_eq!(report.events_created, 8);
    assert_eq!(report.events_deduplicated, 0);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("warning:"), "stderr: {stderr}");

    // Env overrides + dry-run needs no MySQL connection.
    let output = std::process::Command::new(exe)
        .arg("cursor")
        .env("BERRY_IMPORTER_CURSOR_ROOT", root.path())
        .env(
            "BERRY_IMPORTER_MYSQL",
            "mysql://root:root@127.0.0.1:1/invalid",
        )
        .env("BERRY_IMPORTER_DRY_RUN", "1")
        .output()
        .expect("run berry-importer cursor dry-run via env");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: ImportReport = serde_json::from_slice(&output.stdout).expect("dry-run json");
    assert!(report.dry_run);
    assert_eq!(report.files_total, Some(2));
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.messages_total, 5);
    assert_eq!(report.sessions_created, 0);
    assert_eq!(report.events_created, 0);

    // Missing store => exit code 1 with an error on stderr.
    let output = std::process::Command::new(exe)
        .args([
            "cursor",
            "--store",
            "/definitely/not/here-cursor",
            "--mysql",
            &db.url,
            "--dry-run",
        ])
        .output()
        .expect("run berry-importer missing cursor store");
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("error:"));

    // Existing but empty directory => exit code 1 ("no Cursor chat stores found").
    let empty = TempCursorRoot::new();
    let output = std::process::Command::new(exe)
        .args([
            "cursor",
            "--store",
            empty.path().to_str().unwrap(),
            "--mysql",
            &db.url,
            "--dry-run",
        ])
        .output()
        .expect("run berry-importer empty cursor store");
    assert_eq!(output.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no Cursor chat stores found"),
        "stderr: {stderr}"
    );

    db.cleanup().await;
}
