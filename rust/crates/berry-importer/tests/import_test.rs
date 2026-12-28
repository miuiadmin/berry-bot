//! Integration tests for the legacy SQLite -> MySQL importer.
//!
//! Require `BERRY_TEST_MYSQL_URL` (e.g.
//! `mysql://root:root@127.0.0.1:33307/berry_test`); when unset every test
//! skips with a note. Each test creates and drops its own temporary database
//! and temporary SQLite fixture file.

mod common;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use berry_importer::ImportReport;
use berry_importer::LegacyOptions;
use berry_importer::{
    import_legacy_sqlite_async, import_legacy_sqlite_with_async, register_legacy_machines_async,
    register_legacy_machines_with_async,
};
use berry_protocol::{
    BerryEventPayload, Channel, EventBatchKind, EventIdInput, Origin, SourceKind, StreamKind,
    ToolKind, ToolStatus, derive_event_id,
};
use berry_store::{NewMachine, NewMessage};
use common::{TempDb, base_url};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use sqlx::Row;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

const SESSION_A: &str = "11111111-1111-4111-8111-111111111111";
const SESSION_B: &str = "33333333-3333-4333-8333-333333333333";

fn alpha_metadata() -> Value {
    json!({
        "name": "Alpha Session",
        "path": "/work/alpha",
        "flavor": "claude",
        "machineId": "22222222-2222-4222-8222-222222222222",
        "claudeSessionId": "claude-native-1"
    })
}

fn beta_metadata() -> Value {
    json!({
        "name": "Beta Session",
        "path": "/work/beta",
        "flavor": "codex"
    })
}

fn content_user_alpha() -> Value {
    json!({
        "role": "user",
        "content": {"type": "text", "text": "hello alpha"},
        "meta": {"sentFrom": "web"}
    })
}

fn content_output_assistant() -> Value {
    json!({
        "role": "agent",
        "content": {
            "type": "output",
            "data": {
                "type": "assistant",
                "message": {
                    "role": "assistant",
                    "content": [
                        {"type": "text", "text": "I will read the file"},
                        {
                            "type": "tool_use",
                            "id": "tu-read-1",
                            "name": "Read",
                            "input": {"file_path": "/work/alpha/a.txt"}
                        }
                    ]
                }
            }
        },
        "meta": {"sentFrom": "cli"}
    })
}

fn content_output_tool_result() -> Value {
    json!({
        "role": "agent",
        "content": {
            "type": "output",
            "data": {
                "type": "user",
                "message": {
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": "tu-read-1",
                        "content": [{"type": "text", "text": "contents of a.txt"}],
                        "is_error": false
                    }]
                }
            }
        }
    })
}

fn content_codex_message() -> Value {
    json!({
        "role": "agent",
        "content": {
            "type": "codex",
            "data": {"type": "message", "message": "Codex fallback reply", "id": "stream-x"}
        }
    })
}

fn content_codex_reasoning() -> Value {
    json!({
        "role": "agent",
        "content": {
            "type": "codex",
            "data": {"type": "reasoning", "message": "quiet thinking", "id": "r-1"}
        }
    })
}

fn content_codex_tool_call() -> Value {
    json!({
        "role": "agent",
        "content": {
            "type": "codex",
            "data": {
                "type": "tool-call",
                "name": "Bash",
                "callId": "cx-1",
                "input": {"cmd": "ls"},
                "status": "in_progress"
            }
        }
    })
}

fn content_codex_tool_result() -> Value {
    json!({
        "role": "agent",
        "content": {
            "type": "codex",
            "data": {"type": "tool-call-result", "callId": "cx-1", "output": "ok"}
        }
    })
}

fn content_codex_plan() -> Value {
    json!({
        "role": "agent",
        "content": {
            "type": "codex",
            "data": {
                "type": "plan",
                "entries": [
                    {"content": "Do A", "status": "pending", "priority": "high"}
                ]
            }
        }
    })
}

fn content_event_message() -> Value {
    json!({
        "role": "agent",
        "content": {
            "id": "ev-1",
            "type": "event",
            "data": {"type": "message", "message": "System notice from event"}
        }
    })
}

fn content_unknown() -> Value {
    json!({"unexpected": "shape", "value": 1})
}

fn content_user_beta() -> Value {
    json!({"role": "user", "content": {"type": "text", "text": "hello beta"}})
}

fn content_output_string_assistant() -> Value {
    json!({
        "role": "agent",
        "content": {
            "type": "output",
            "data": {"type": "assistant", "message": {"content": "Beta answer"}}
        }
    })
}

fn content_event_compact() -> Value {
    json!({
        "role": "agent",
        "content": {
            "id": "evb-1",
            "type": "event",
            "data": {"type": "compact-summary", "summary": "Beta summary"}
        }
    })
}

fn expected_event_id(session_id: &str, key: &str, event_type: &str) -> String {
    derive_event_id(&EventIdInput {
        session_id,
        agent: None,
        native_session_id: None,
        native_turn_id: None,
        native_item_id: Some(key),
        event_type,
        revision: None,
    })
}

const LEGACY_SCHEMA: &str = r#"
CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    tag TEXT,
    namespace TEXT NOT NULL DEFAULT 'default',
    machine_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    metadata TEXT,
    model TEXT,
    seq INTEGER DEFAULT 0
);
CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    local_id TEXT,
    invoked_at INTEGER,
    scheduled_at INTEGER,
    delivery_state TEXT NOT NULL DEFAULT 'queued'
);
CREATE TABLE message_epochs (
    session_id TEXT PRIMARY KEY,
    epoch INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE machines (
    id TEXT PRIMARY KEY,
    namespace TEXT NOT NULL DEFAULT 'default',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    metadata TEXT,
    metadata_version INTEGER DEFAULT 1,
    runner_state TEXT,
    runner_state_version INTEGER DEFAULT 1,
    active INTEGER DEFAULT 0,
    active_at INTEGER,
    seq INTEGER DEFAULT 0
);
"#;

const MACHINE_ALPHA: &str = "22222222-2222-4222-8222-222222222222";
const MACHINE_IDLE: &str = "44444444-4444-4444-8444-444444444444";
const MACHINE_CREATED_AT: i64 = 1_600_000_000_000;
/// Rows of the old hub, whose message ids are uuids.
const UNNAMED: &str = "c1a2b3c4-5d6e-4f70-8192-aabbccddeeff";
const PRUNED: &str = "3f2a9c1e-7b4d-4e8a-9c01-aaaaaaaaaaaa";

#[allow(clippy::too_many_arguments)]
fn insert_message(
    conn: &Connection,
    id: &str,
    session_id: &str,
    seq: i64,
    created_at: i64,
    local_id: Option<&str>,
    invoked_at: Option<i64>,
    delivery_state: &str,
    content: &Value,
) {
    conn.execute(
        "INSERT INTO messages (id, session_id, content, created_at, seq, local_id, invoked_at, scheduled_at, delivery_state) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8)",
        params![
            id,
            session_id,
            content.to_string(),
            created_at,
            seq,
            local_id,
            invoked_at,
            delivery_state
        ],
    )
    .expect("insert legacy message");
}

static SQLITE_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Temporary SQLite file with the legacy schema plus 2 sessions / 13 messages
/// spanning the three content families and one unknown shape. Removes the file
/// on drop.
struct LegacyFixture {
    path: PathBuf,
}

impl LegacyFixture {
    fn new() -> Self {
        Self::build(None)
    }

    /// The standard fixture plus more rows, written into the same file before
    /// it is closed.
    fn with_extra(extra: &str) -> Self {
        Self::build(Some(extra))
    }

    fn build(extra: Option<&str>) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "berry-importer-it-{}-{:x}-{:x}.sqlite",
            std::process::id(),
            nanos,
            SQLITE_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let conn = Connection::open(&path).expect("create legacy sqlite");
        conn.execute_batch(LEGACY_SCHEMA)
            .expect("create legacy schema");

        conn.execute(
            "INSERT INTO machines (id, namespace, created_at, updated_at, metadata) VALUES \
             (?1, 'default', ?2, ?2, ?3)",
            params![
                MACHINE_ALPHA,
                MACHINE_CREATED_AT,
                r#"{"host":"MIUIMacBook-Pro","happyCliVersion":"0.2.87","displayName":"家里"}"#
            ],
        )
        .unwrap();
        // Known to the old hub, holding no session in this fixture, and
        // never given a name: falls back to its host.
        conn.execute(
            "INSERT INTO machines (id, namespace, created_at, updated_at, metadata) VALUES \
             (?1, 'team-b', ?2, ?2, ?3)",
            params![
                MACHINE_IDLE,
                MACHINE_CREATED_AT + 500,
                r#"{"host":"office-laptop","happyCliVersion":"0.2.80"}"#
            ],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO sessions (id, tag, namespace, machine_id, created_at, updated_at, metadata, model, seq) \
             VALUES (?1, 'alpha', 'default', '22222222-2222-4222-8222-222222222222', ?2, ?3, ?4, 'glm-5.4', 5)",
            params![
                SESSION_A,
                1_720_000_000_000i64,
                1_720_000_100_000i64,
                alpha_metadata().to_string()
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sessions (id, tag, namespace, machine_id, created_at, updated_at, metadata, model, seq) \
             VALUES (?1, 'beta', 'team-b', NULL, ?2, ?3, ?4, NULL, 2)",
            params![
                SESSION_B,
                1_720_001_000_000i64,
                1_720_001_000_500i64,
                beta_metadata().to_string()
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO message_epochs (session_id, epoch) VALUES (?1, 0), (?2, 3)",
            params![SESSION_A, SESSION_B],
        )
        .unwrap();

        // Session A: 10 messages.
        insert_message(
            &conn,
            "msg-a1",
            SESSION_A,
            1,
            1_720_000_000_100,
            Some("local-a1"),
            Some(1_720_000_000_200),
            "invoked",
            &content_user_alpha(),
        );
        insert_message(
            &conn,
            "msg-a2",
            SESSION_A,
            2,
            1_720_000_001_000,
            None,
            Some(1_720_000_001_000),
            "invoked",
            &content_output_assistant(),
        );
        insert_message(
            &conn,
            "msg-a3",
            SESSION_A,
            3,
            1_720_000_002_000,
            None,
            None,
            "queued",
            &content_output_tool_result(),
        );
        insert_message(
            &conn,
            "msg-a4",
            SESSION_A,
            4,
            1_720_000_003_000,
            None,
            None,
            "queued",
            &content_codex_message(),
        );
        insert_message(
            &conn,
            "msg-a5",
            SESSION_A,
            5,
            1_720_000_004_000,
            None,
            None,
            "queued",
            &content_codex_reasoning(),
        );
        insert_message(
            &conn,
            "msg-a6",
            SESSION_A,
            6,
            1_720_000_005_000,
            None,
            None,
            "queued",
            &content_codex_tool_call(),
        );
        insert_message(
            &conn,
            "msg-a7",
            SESSION_A,
            7,
            1_720_000_006_000,
            None,
            None,
            "queued",
            &content_codex_tool_result(),
        );
        insert_message(
            &conn,
            "msg-a8",
            SESSION_A,
            8,
            1_720_000_007_000,
            None,
            None,
            "queued",
            &content_codex_plan(),
        );
        insert_message(
            &conn,
            "msg-a9",
            SESSION_A,
            9,
            1_720_000_008_000,
            None,
            None,
            "queued",
            &content_event_message(),
        );
        insert_message(
            &conn,
            "msg-a10",
            SESSION_A,
            10,
            1_720_000_009_000,
            None,
            None,
            "queued",
            &content_unknown(),
        );

        // Session B: 3 messages.
        insert_message(
            &conn,
            "msg-b1",
            SESSION_B,
            1,
            1_720_001_000_100,
            None,
            None,
            "queued",
            &content_user_beta(),
        );
        insert_message(
            &conn,
            "msg-b2",
            SESSION_B,
            2,
            1_720_001_000_200,
            None,
            None,
            "queued",
            &content_output_string_assistant(),
        );
        insert_message(
            &conn,
            "msg-b3",
            SESSION_B,
            3,
            1_720_001_000_300,
            None,
            None,
            "queued",
            &content_event_compact(),
        );

        if let Some(extra) = extra {
            conn.execute_batch(extra).expect("extra fixture rows");
        }

        drop(conn);
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for LegacyFixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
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
async fn imports_sessions_messages_and_replay_events_idempotently() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let legacy = LegacyFixture::new();

    let report = import_legacy_sqlite_async(legacy.path(), &db.url, false)
        .await
        .expect("first import");
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.sessions_created, 2);
    assert_eq!(report.sessions_existing, 0);
    assert_eq!(report.messages_total, 13);
    assert_eq!(report.messages_imported, 13);
    assert_eq!(report.messages_skipped, 0);
    assert_eq!(report.events_created, 11);
    assert_eq!(report.events_deduplicated, 0);
    assert_eq!(report.machines_total, 2);
    assert_eq!(report.machines_registered, 2);
    assert!(!report.dry_run);
    assert!(
        report
            .warnings
            .iter()
            .any(|w| w.contains("non-zero legacy message_epochs")),
        "warnings: {:?}",
        report.warnings
    );
    assert!(
        report
            .warnings
            .iter()
            .any(|w| w.contains("kind=codex") && w.contains("raw JSON fallback")),
        "warnings: {:?}",
        report.warnings
    );
    assert!(report.warnings.iter().any(|w| w.contains("kind=output")));
    assert!(report.warnings.iter().any(|w| w.contains("kind=unknown")));
    assert!(!report.warnings.iter().any(|w| w.contains("missing column")));
    assert!(
        !report
            .warnings
            .iter()
            .any(|w| w.contains("no row in the old machines table")),
        "warnings: {:?}",
        report.warnings
    );

    // --- sessions -----------------------------------------------------------
    let sa = db.store.get_session(SESSION_A).await.unwrap().unwrap();
    assert_eq!(sa.namespace, "default");
    assert_eq!(sa.tag.as_deref(), Some("alpha"));
    assert_eq!(
        sa.machine_id.as_deref(),
        Some("22222222-2222-4222-8222-222222222222")
    );
    assert_eq!(sa.created_at, 1_720_000_000_000);
    assert_eq!(sa.updated_at, 1_720_000_100_000);
    assert_eq!(sa.title.as_deref(), Some("Alpha Session"));
    assert_eq!(sa.agent.as_deref(), Some("claude"));
    assert_eq!(sa.model.as_deref(), Some("glm-5.4"));
    assert_eq!(sa.cwd.as_deref(), Some("/work/alpha"));
    assert_eq!(sa.metadata, Some(alpha_metadata()));
    assert_eq!(sa.epoch, 0);

    let sb = db.store.get_session(SESSION_B).await.unwrap().unwrap();
    assert_eq!(sb.namespace, "team-b");
    assert_eq!(sb.tag.as_deref(), Some("beta"));
    assert_eq!(sb.machine_id, None);
    assert_eq!(sb.created_at, 1_720_001_000_000);
    assert_eq!(sb.updated_at, 1_720_001_000_500);
    assert_eq!(sb.title.as_deref(), Some("Beta Session"));
    assert_eq!(sb.agent.as_deref(), Some("codex"));
    assert_eq!(sb.model, None);
    assert_eq!(sb.cwd.as_deref(), Some("/work/beta"));
    assert_eq!(sb.metadata, Some(beta_metadata()));

    // --- machines ------------------------------------------------------------
    // Imported offline — nothing is connected for them yet — so the session's
    // machine is a row the hub knows, under the name the person gave it.
    let alpha_machine = db.store.get_machine(MACHINE_ALPHA).await.unwrap().unwrap();
    assert_eq!(alpha_machine.namespace, "default");
    assert_eq!(alpha_machine.name.as_deref(), Some("家里"));
    assert_eq!(alpha_machine.runner_version.as_deref(), Some("0.2.87"));
    assert_eq!(alpha_machine.online_state, "offline");
    assert!(alpha_machine.last_seen_at.is_none());
    assert_eq!(alpha_machine.created_at, MACHINE_CREATED_AT);

    // A machine nobody named keeps the host its old runner reported.
    let idle_machine = db.store.get_machine(MACHINE_IDLE).await.unwrap().unwrap();
    assert_eq!(idle_machine.namespace, "team-b");
    assert_eq!(idle_machine.name.as_deref(), Some("office-laptop"));
    assert_eq!(idle_machine.runner_version.as_deref(), Some("0.2.80"));
    assert_eq!(idle_machine.created_at, MACHINE_CREATED_AT + 500);
    assert_eq!(count_rows(&db, "machines").await, 2);

    // --- message projections -----------------------------------------------
    let msgs_a = db.store.list_messages(SESSION_A, 500, None).await.unwrap();
    assert_eq!(msgs_a.len(), 10);
    assert_eq!(
        msgs_a.iter().map(|m| m.seq).collect::<Vec<_>>(),
        (1..=10).collect::<Vec<_>>()
    );
    assert_eq!(msgs_a[0].role.as_deref(), Some("user"));
    assert_eq!(
        msgs_a[0].content,
        json!({"type": "text", "text": "hello alpha"})
    );
    assert_eq!(msgs_a[0].local_id.as_deref(), Some("local-a1"));
    assert_eq!(msgs_a[0].created_at, 1_720_000_000_100);

    assert_eq!(msgs_a[1].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_a[1].content,
        json!({"type": "text", "text": "I will read the file"})
    );
    assert_eq!(msgs_a[1].created_at, 1_720_000_001_000);

    assert_eq!(msgs_a[2].role.as_deref(), Some("user"));
    assert_eq!(
        msgs_a[2].content,
        json!({"type": "legacy", "raw": content_output_tool_result()})
    );

    assert_eq!(msgs_a[3].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_a[3].content,
        json!({"type": "text", "text": "Codex fallback reply"})
    );

    assert_eq!(
        msgs_a[4].content,
        json!({"type": "legacy", "raw": content_codex_reasoning()})
    );
    assert_eq!(
        msgs_a[7].content,
        json!({"type": "legacy", "raw": content_codex_plan()})
    );
    assert_eq!(
        msgs_a[8].content,
        json!({"type": "text", "text": "System notice from event"})
    );
    assert_eq!(msgs_a[9].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_a[9].content,
        json!({"type": "legacy", "raw": content_unknown()})
    );

    let msgs_b = db.store.list_messages(SESSION_B, 500, None).await.unwrap();
    assert_eq!(msgs_b.len(), 3);
    assert_eq!(msgs_b[0].role.as_deref(), Some("user"));
    assert_eq!(
        msgs_b[0].content,
        json!({"type": "text", "text": "hello beta"})
    );
    assert_eq!(msgs_b[1].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_b[1].content,
        json!({"type": "text", "text": "Beta answer"})
    );
    assert_eq!(msgs_b[2].role.as_deref(), Some("system"));
    assert_eq!(
        msgs_b[2].content,
        json!({"type": "text", "text": "Beta summary"})
    );

    // --- replay events ------------------------------------------------------
    assert_eq!(db.store.count_events(SESSION_A).await.unwrap(), 9);
    assert_eq!(db.store.count_events(SESSION_B).await.unwrap(), 2);

    let page = db.store.list_events(SESSION_A, None, 500).await.unwrap();
    assert_eq!(page.kind, EventBatchKind::Events);
    assert_eq!(page.events.len(), 9);
    assert!(!page.has_more);
    assert_eq!(
        page.events
            .iter()
            .map(|e| e.seq.unwrap())
            .collect::<Vec<_>>(),
        (1..=9).collect::<Vec<_>>()
    );
    let types: Vec<&str> = page.events.iter().map(|e| e.event_type()).collect();
    assert_eq!(
        types,
        vec![
            "message.settled",
            "tool.started",
            "tool.completed",
            "message.settled",
            "thinking.settled",
            "tool.started",
            "tool.completed",
            "plan.updated",
            "message.settled",
        ]
    );
    for ev in &page.events {
        assert_eq!(ev.origin, Some(Origin::Replay));
        assert_eq!(
            ev.channel,
            match ev.event_type() {
                "plan.updated" => Channel::State,
                _ => Channel::Transcript,
            }
        );
        assert_eq!(ev.source.kind, SourceKind::Agent);
        assert_eq!(ev.source.agent.as_deref(), Some("legacy"));
        assert_eq!(ev.source.backend.as_deref(), Some("legacy-sqlite"));
        assert_eq!(ev.epoch, Some(0));
    }

    let settled = &page.events[0];
    assert_eq!(
        settled.event_id,
        expected_event_id(SESSION_A, "msg-a2", "message.settled")
    );
    assert_eq!(settled.timestamp, 1_720_000_001_000);
    assert_eq!(settled.source.native_item_id.as_deref(), Some("msg-a2"));
    match &settled.payload {
        BerryEventPayload::MessageSettled {
            stream,
            item_id,
            final_text,
            supersedes_stream_id,
        } => {
            assert_eq!(stream.stream_id, "legacy-msg-a2");
            assert_eq!(stream.kind, StreamKind::Text);
            assert_eq!(item_id.as_deref(), Some("msg-a2"));
            assert_eq!(final_text, "I will read the file");
            assert!(supersedes_stream_id.is_none());
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let tool_start = &page.events[1];
    assert_eq!(
        tool_start.event_id,
        expected_event_id(SESSION_A, "msg-a2:tu-read-1", "tool.started")
    );
    assert_eq!(tool_start.correlation_id.as_deref(), Some("tu-read-1"));
    match &tool_start.payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "tu-read-1");
            assert_eq!(tool.name.as_deref(), Some("Read"));
            assert_eq!(tool.kind, ToolKind::Read);
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(tool.input, Some(json!({"file_path": "/work/alpha/a.txt"})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let tool_done = &page.events[2];
    match &tool_done.payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "tu-read-1");
            assert_eq!(tool.status, ToolStatus::Completed);
            assert_eq!(tool.output, Some(Value::String("contents of a.txt".into())));
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let thinking = &page.events[4];
    assert_eq!(
        thinking.event_id,
        expected_event_id(SESSION_A, "msg-a5", "thinking.settled")
    );
    assert_eq!(thinking.timestamp, 1_720_000_004_000);
    match &thinking.payload {
        BerryEventPayload::ThinkingSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "legacy-msg-a5-thinking");
            assert_eq!(stream.kind, StreamKind::Reasoning);
            assert_eq!(final_text, "quiet thinking");
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let plan_ev = &page.events[7];
    assert_eq!(plan_ev.channel, Channel::State);
    match &plan_ev.payload {
        BerryEventPayload::PlanUpdated { plan } => {
            assert_eq!(plan.plan_id, "legacy-msg-a8");
            assert_eq!(plan.entries.as_ref().unwrap().len(), 1);
            assert_eq!(plan.entries.as_ref().unwrap()[0].content, "Do A");
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let page_b = db.store.list_events(SESSION_B, None, 500).await.unwrap();
    assert_eq!(page_b.events.len(), 2);
    assert_eq!(page_b.events[0].event_type(), "message.settled");
    assert_eq!(page_b.events[1].event_type(), "context.compaction.summary");
    assert_eq!(page_b.events[1].channel, Channel::State);

    // --- pagination ---------------------------------------------------------
    let mut collected = Vec::new();
    let mut cursor = None;
    let mut pages = 0;
    loop {
        let page = db.store.list_events(SESSION_A, cursor, 3).await.unwrap();
        assert_eq!(page.kind, EventBatchKind::Events);
        pages += 1;
        if page.events.is_empty() {
            break;
        }
        collected.extend(page.events);
        cursor = page.next_cursor;
        if !page.has_more {
            break;
        }
        assert!(pages < 10, "pagination did not terminate");
    }
    assert_eq!(pages, 3);
    assert_eq!(
        collected.iter().map(|e| e.seq.unwrap()).collect::<Vec<_>>(),
        (1..=9).collect::<Vec<_>>()
    );
    assert_eq!(
        collected
            .iter()
            .map(|e| e.event_id.clone())
            .collect::<Vec<_>>(),
        page.events
            .iter()
            .map(|e| e.event_id.clone())
            .collect::<Vec<_>>()
    );

    // --- second run: idempotent --------------------------------------------
    let report2 = import_legacy_sqlite_async(legacy.path(), &db.url, false)
        .await
        .expect("second import");
    assert_eq!(report2.sessions_total, 2);
    assert_eq!(report2.sessions_created, 0);
    assert_eq!(report2.sessions_existing, 2);
    assert_eq!(report2.messages_total, 13);
    assert_eq!(report2.messages_imported, 13);
    assert_eq!(report2.messages_skipped, 0);
    assert_eq!(report2.events_created, 0);
    assert_eq!(report2.events_deduplicated, 11);
    assert_eq!(report2.machines_total, 2);
    assert_eq!(report2.machines_registered, 2);
    assert!(!report2.dry_run);

    // Registering is get-or-create: no second row, nothing re-dated.
    assert_eq!(count_rows(&db, "machines").await, 2);
    assert_eq!(
        db.store
            .get_machine(MACHINE_ALPHA)
            .await
            .unwrap()
            .unwrap()
            .created_at,
        MACHINE_CREATED_AT
    );

    assert_eq!(db.store.count_events(SESSION_A).await.unwrap(), 9);
    assert_eq!(db.store.count_events(SESSION_B).await.unwrap(), 2);
    assert_eq!(
        db.store
            .list_messages(SESSION_A, 500, None)
            .await
            .unwrap()
            .len(),
        10
    );
    assert_eq!(
        db.store
            .list_messages(SESSION_B, 500, None)
            .await
            .unwrap()
            .len(),
        3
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
    assert_eq!(
        db.store
            .get_session(SESSION_A)
            .await
            .unwrap()
            .unwrap()
            .created_at,
        1_720_000_000_000
    );
    assert_eq!(
        db.store
            .get_session(SESSION_A)
            .await
            .unwrap()
            .unwrap()
            .updated_at,
        1_720_000_100_000
    );

    db.cleanup().await;
}

#[tokio::test]
async fn registering_machines_alone_leaves_sessions_and_messages_alone() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let legacy = LegacyFixture::new();

    // Dry run: counted, nothing written, MySQL never contacted.
    let dry =
        register_legacy_machines_async(legacy.path(), "mysql://root:root@127.0.0.1:1/x", true)
            .await
            .expect("dry run");
    assert!(dry.dry_run);
    assert_eq!(dry.machines_total, 2);
    assert_eq!(dry.machines_registered, 0);
    assert_eq!(dry.sessions_total, 0);
    assert!(dry.warnings.is_empty(), "warnings: {:?}", dry.warnings);

    let report = register_legacy_machines_async(legacy.path(), &db.url, false)
        .await
        .expect("register machines");
    assert_eq!(report.machines_total, 2);
    assert_eq!(report.machines_registered, 2);
    let machine = db.store.get_machine(MACHINE_ALPHA).await.unwrap().unwrap();
    assert_eq!(machine.name.as_deref(), Some("家里"));
    assert_eq!(machine.online_state, "offline");

    // The sessions that name these machines, and their messages, are not
    // brought over: that is for the import.
    assert!(db.store.list_sessions(None, 100).await.unwrap().is_empty());
    assert_eq!(count_rows(&db, "messages").await, 0);
    assert_eq!(count_rows(&db, "session_events").await, 0);
    assert_eq!(count_rows(&db, "machines").await, 2);

    // A full import afterwards brings the rest and finds the machines there.
    let full = import_legacy_sqlite_async(legacy.path(), &db.url, false)
        .await
        .expect("full import");
    assert_eq!(full.sessions_created, 2);
    assert_eq!(full.machines_registered, 2);
    assert_eq!(count_rows(&db, "machines").await, 2);

    // The CLI subcommand reports the same.
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_berry-importer"))
        .args(["legacy-machines", "--sqlite"])
        .arg(legacy.path())
        .arg("--mysql")
        .arg(&db.url)
        .output()
        .expect("run berry-importer legacy-machines");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: ImportReport =
        serde_json::from_slice(&output.stdout).expect("stdout is ImportReport JSON");
    assert_eq!(report.machines_total, 2);
    assert_eq!(report.machines_registered, 2);
    assert_eq!(report.sessions_total, 0);

    db.cleanup().await;
}

#[tokio::test]
async fn dry_run_reads_legacy_db_only_and_writes_nothing() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let legacy = LegacyFixture::new();

    let report = import_legacy_sqlite_async(legacy.path(), &db.url, true)
        .await
        .expect("dry run");
    assert!(report.dry_run);
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.messages_total, 13);
    assert_eq!(report.sessions_created, 0);
    assert_eq!(report.sessions_existing, 0);
    assert_eq!(report.messages_imported, 0);
    assert_eq!(report.messages_skipped, 0);
    assert_eq!(report.events_created, 0);
    assert_eq!(report.events_deduplicated, 0);
    assert_eq!(report.machines_total, 2);
    assert_eq!(report.machines_registered, 0);
    let states = report
        .legacy_states
        .as_ref()
        .expect("dry run reports the legacy state grouping");
    assert_eq!(states.sessions.total, 2);
    assert_eq!(states.sessions.archived, 0);
    assert_eq!(states.sessions.with_machine, 1);
    assert_eq!(states.sessions.with_read_watermark, 0);
    assert_eq!(states.sessions.pinned, 0);
    assert_eq!(states.sessions.global_pinned, 0);
    assert_eq!(states.messages.total, 13);
    let groups: Vec<(Option<&str>, bool, u64)> = states
        .messages
        .groups
        .iter()
        .map(|group| {
            (
                group.delivery_state.as_deref(),
                group.invoked_at_null,
                group.count,
            )
        })
        .collect();
    assert!(groups.contains(&(Some("invoked"), false, 2)), "{groups:?}");
    assert!(groups.contains(&(Some("queued"), true, 11)), "{groups:?}");
    assert_eq!(groups.len(), 2);
    assert_eq!(states.machines, 2);
    assert!(
        report.warnings.is_empty(),
        "warnings: {:?}",
        report.warnings
    );

    // Dry run must not contact MySQL at all: an unreachable URL still works.
    let report_bogus = import_legacy_sqlite_async(
        legacy.path(),
        "mysql://root:root@127.0.0.1:1/does_not_exist",
        true,
    )
    .await
    .expect("dry run without mysql");
    assert!(report_bogus.dry_run);
    assert_eq!(report_bogus.sessions_total, 2);
    assert_eq!(report_bogus.messages_total, 13);
    assert_eq!(report_bogus.machines_total, 2);
    assert_eq!(report_bogus.machines_registered, 0);

    // Nothing was written to the migrated database.
    assert!(db.store.list_sessions(None, 100).await.unwrap().is_empty());
    assert_eq!(count_rows(&db, "messages").await, 0);
    assert_eq!(count_rows(&db, "session_events").await, 0);
    assert_eq!(count_rows(&db, "machines").await, 0);

    db.cleanup().await;
}

#[tokio::test]
async fn the_old_hubs_pins_come_over_where_the_new_hub_keeps_them() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    // Session A pinned in both scopes on the old hub; session B not pinned.
    let legacy = LegacyFixture::with_extra(
        "ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
         ALTER TABLE sessions ADD COLUMN global_pinned INTEGER NOT NULL DEFAULT 0;
         UPDATE sessions SET pinned = 1 WHERE id = '11111111-1111-4111-8111-111111111111';
         UPDATE sessions SET global_pinned = 1 WHERE id = '11111111-1111-4111-8111-111111111111';",
    );

    let report = import_legacy_sqlite_async(legacy.path(), &db.url, false)
        .await
        .expect("import");
    let states = report.legacy_states.as_ref().expect("state grouping");
    assert_eq!(states.sessions.pinned, 1);
    assert_eq!(states.sessions.global_pinned, 1);

    let sa = db.store.get_session(SESSION_A).await.unwrap().unwrap();
    assert!(sa.pinned, "the project pin is the row's pinned column");
    let meta = sa.metadata.as_ref().expect("metadata kept");
    assert_eq!(meta.get("globalPinned"), Some(&json!(true)));
    // The rest of the session's metadata is still there untouched.
    assert_eq!(meta.get("name"), Some(&json!("Alpha Session")));

    let sb = db.store.get_session(SESSION_B).await.unwrap().unwrap();
    assert!(!sb.pinned);
    assert_eq!(sb.metadata, Some(beta_metadata()));

    // A re-run does not move pins a person may have changed on this hub since.
    db.store.set_session_pinned(SESSION_A, false).await.unwrap();
    import_legacy_sqlite_async(legacy.path(), &db.url, false)
        .await
        .expect("re-import");
    let sa = db.store.get_session(SESSION_A).await.unwrap().unwrap();
    assert!(!sa.pinned, "an existing session's pin is left alone");

    db.cleanup().await;
}

#[tokio::test]
async fn a_reimport_leaves_a_machine_whose_runner_connected_as_it_is() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let legacy = LegacyFixture::new();
    let store = &db.store;

    // The machine is imported first and the session with it...
    let first = import_legacy_sqlite_async(legacy.path(), &db.url, false)
        .await
        .expect("first import");
    assert_eq!(first.machines_registered, 2);
    assert_eq!(
        store
            .get_machine(MACHINE_ALPHA)
            .await
            .unwrap()
            .unwrap()
            .online_state,
        "offline"
    );

    // ...then a new runner connects for that machine, under the same id.
    store
        .upsert_machine(NewMachine {
            id: MACHINE_ALPHA.to_string(),
            runner_version: Some("0.1.0".to_string()),
            capabilities: Some(json!({"agents": ["claude", "dsh"]})),
            online: true,
            ..Default::default()
        })
        .await
        .expect("runner connects");

    // A re-import must not make the connected machine look offline, nor
    // replace the version its runner reported with the old one.
    let second = import_legacy_sqlite_async(legacy.path(), &db.url, false)
        .await
        .expect("second import");
    assert_eq!(second.machines_registered, 2);
    let machine = store.get_machine(MACHINE_ALPHA).await.unwrap().unwrap();
    assert_eq!(machine.online_state, "online");
    assert_eq!(machine.name.as_deref(), Some("家里"));
    assert_eq!(machine.runner_version.as_deref(), Some("0.1.0"));
    assert_eq!(machine.capabilities.as_ref().unwrap()["agents"][1], "dsh");
    assert!(machine.last_seen_at.is_some());

    db.cleanup().await;
}

#[tokio::test]
async fn machine_rows_that_cannot_be_used_are_skipped_and_said() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let long_name = "名".repeat(200);
    let legacy = LegacyFixture::with_extra(&format!(
        r#"
        INSERT INTO machines (id, namespace, created_at, updated_at, metadata)
        VALUES ('', 'default', 1, 1, '{{"host":"blank"}}');
        INSERT INTO machines (id, namespace, created_at, updated_at, metadata)
        VALUES ('{over_long}', 'default', 1, 1, '{{"host":"too-long"}}');
        INSERT INTO machines (id, namespace, created_at, updated_at, metadata)
        VALUES ('55555555-5555-5555-8555-555555555555', 'default', 0, 0, '{{"displayName":"{long_name}"}}');
        INSERT INTO sessions (id, tag, namespace, machine_id, created_at, updated_at, metadata, model, seq)
        VALUES ('66666666-6666-4666-8666-666666666666', 'orphan', 'default',
                '77777777-7777-4777-8777-777777777777', 1_720_000_000_000, 1_720_000_000_000,
                '{{"name":"Orphan Session","flavor":"claude"}}', NULL, 0);
        "#,
        over_long = "m".repeat(65)
    ));

    let report = import_legacy_sqlite_async(legacy.path(), &db.url, false)
        .await
        .expect("import");
    assert_eq!(report.machines_total, 5);
    // The two standard machines plus the one with the long name.
    assert_eq!(report.machines_registered, 3);
    assert_eq!(count_rows(&db, "machines").await, 3);
    assert!(
        report
            .warnings
            .iter()
            .any(|w| w.contains("skipped machine row with an empty or >64-char id (0 chars)"))
    );
    assert!(
        report
            .warnings
            .iter()
            .any(|w| w.contains("skipped machine row with an empty or >64-char id (65 chars)"))
    );
    assert!(report.warnings.iter().any(|w| {
        w.contains("machine 55555555-5555-5555-8555-555555555555: `name` exceeded 191 chars")
    }));
    // A session naming a machine the old hub had no row for is kept, and
    // the report says why the hub will show it as `no_machine`.
    assert!(
        report.warnings.iter().any(
            |w| w.contains("1 session(s) name a machine with no row in the old machines table")
        )
    );

    let named = db
        .store
        .get_machine("55555555-5555-5555-8555-555555555555")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(named.name.as_deref().map(|n| n.chars().count()), Some(191));
    // `created_at` of 0 is not a time the old hub ever stamped: the row is
    // dated now instead of the epoch.
    assert!(named.created_at > 1_600_000_000_000);
    let orphan = db
        .store
        .get_session("66666666-6666-4666-8666-666666666666")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        orphan.machine_id.as_deref(),
        Some("77777777-7777-4777-8777-777777777777")
    );

    db.cleanup().await;
}

#[tokio::test]
async fn a_machine_that_went_by_another_id_is_taken_for_the_newer_one() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    const OLDER: &str = "99999999-9999-4999-8999-999999999999";
    const ON_OLDER: &str = "88888888-8888-4888-8888-888888888888";
    let legacy = LegacyFixture::with_extra(&format!(
        r#"
        INSERT INTO machines (id, namespace, created_at, updated_at, metadata)
        VALUES ('{OLDER}', 'default', 1_600_000_000_000, 1_600_000_000_000, '{{"host":"older-mac"}}');
        INSERT INTO sessions (id, tag, namespace, machine_id, created_at, updated_at, metadata, model, seq)
        VALUES ('{ON_OLDER}', 'older', 'default', '{OLDER}', 1_720_000_000_000, 1_720_000_000_000,
                '{{"name":"On the older id","flavor":"claude"}}', NULL, 0);
        "#
    ));
    // The newer id is the one a runner answers for.
    db.store
        .upsert_machine(NewMachine {
            id: MACHINE_ALPHA.to_string(),
            runner_version: Some("0.1.0".to_string()),
            online: true,
            ..Default::default()
        })
        .await
        .expect("runner connects");
    let options = LegacyOptions {
        machine_aliases: vec![format!("{OLDER}={MACHINE_ALPHA}")],
        ..Default::default()
    };

    let report = import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &options)
        .await
        .expect("import");
    // The two standard machines; the older id gets no row.
    assert_eq!(report.machines_registered, 2);
    assert!(db.store.get_machine(OLDER).await.unwrap().is_none());
    assert_eq!(
        count_rows(&db, "machines").await,
        2,
        "an online machine is not registered twice"
    );
    let session = db.store.get_session(ON_OLDER).await.unwrap().unwrap();
    assert_eq!(session.machine_id.as_deref(), Some(MACHINE_ALPHA));
    assert!(
        report
            .warnings
            .iter()
            .any(|w| w.contains(&format!("machine {OLDER} is taken for {MACHINE_ALPHA}")))
    );
    // The machine its session now names has a row: nothing is said of a
    // session naming an unknown machine.
    assert!(
        !report
            .warnings
            .iter()
            .any(|w| w.contains("name a machine with no row"))
    );
    // The online machine is as the runner left it.
    let newer = db.store.get_machine(MACHINE_ALPHA).await.unwrap().unwrap();
    assert_eq!(newer.online_state, "online");
    assert_eq!(newer.runner_version.as_deref(), Some("0.1.0"));

    // Registering machines alone honours it too, and a re-import moves
    // nothing that was moved before.
    let again = register_legacy_machines_with_async(legacy.path(), &db.url, false, &options)
        .await
        .expect("register machines");
    assert_eq!(again.machines_registered, 2);
    let reimport = import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &options)
        .await
        .expect("re-import");
    assert_eq!(reimport.machines_registered, 2);
    assert!(db.store.get_machine(OLDER).await.unwrap().is_none());

    // An alias that cannot be read is refused before anything is touched,
    // in a dry run as well.
    // (The command line splits a comma-separated list; the library is
    // handed the pairs.)
    let refused = [
        vec!["only-one-side"],
        vec!["=new"],
        vec!["old="],
        vec!["a=b", "a=c"],
        vec!["a=a"],
    ];
    for bad in refused {
        let options = LegacyOptions {
            machine_aliases: bad.iter().map(|pair| pair.to_string()).collect(),
            ..Default::default()
        };
        let err = import_legacy_sqlite_with_async(legacy.path(), &db.url, true, &options)
            .await
            .expect_err(&bad.join(","));
        assert!(
            err.to_string().contains("invalid import options"),
            "{bad:?}: {err}"
        );
        let err = register_legacy_machines_with_async(legacy.path(), &db.url, false, &options)
            .await
            .expect_err(&bad.join(","));
        assert!(
            err.to_string().contains("invalid import options"),
            "{bad:?}: {err}"
        );
    }
    assert_eq!(count_rows(&db, "machines").await, 2);
    db.cleanup().await;
}

#[tokio::test]
async fn what_became_of_a_prompt_comes_across_with_it() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let legacy = LegacyFixture::new();
    let report =
        import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
            .await
            .expect("import");
    assert_eq!(report.messages_tombstoned, 0);
    assert_eq!(report.sessions_absent, 0);

    let store = &db.store;
    // `msg-a1` the old hub's agent took, and its row says so.
    let taken = store
        .get_message(SESSION_A, "msg-a1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(taken.invoked_at, Some(1_720_000_000_200));
    assert_eq!(taken.delivery_state, "invoked");
    assert_eq!(taken.local_id.as_deref(), Some("local-a1"));

    // A prompt the old hub still held reads `queued` with nothing taken.
    let conn = Connection::open(legacy.path()).unwrap();
    insert_message(
        &conn,
        "msg-q",
        SESSION_A,
        11,
        1_720_000_000_300,
        Some("local-q"),
        None,
        "queued",
        &content_user_alpha(),
    );
    // A user row of the old hub with no local id, which it never stamped.
    insert_message(
        &conn,
        UNNAMED,
        SESSION_A,
        12,
        1_720_000_000_400,
        None,
        None,
        "queued",
        &content_user_alpha(),
    );
    drop(conn);
    import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
        .await
        .expect("re-import");
    let waiting = store
        .get_message(SESSION_A, "msg-q")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(waiting.invoked_at, None);
    assert_eq!(waiting.delivery_state, "queued");

    // A user row with no local id is nothing the old hub holds for anyone: it
    // is not a prompt to wait for here either.
    let unnamed = store
        .get_message(SESSION_A, UNNAMED)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(unnamed.invoked_at, Some(1_720_000_000_400));
    assert_eq!(unnamed.delivery_state, "invoked");

    // A later import that finds the old hub took the held prompt says so too.
    let conn = Connection::open(legacy.path()).unwrap();
    conn.execute(
        "UPDATE messages SET invoked_at = 1720000009000, delivery_state = 'invoked' WHERE id = 'msg-q'",
        [],
    )
    .unwrap();
    drop(conn);
    import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
        .await
        .expect("re-import");
    let taken = store
        .get_message(SESSION_A, "msg-q")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(taken.invoked_at, Some(1_720_000_009_000));
    assert_eq!(taken.delivery_state, "invoked");
    // And what this hub knows was taken is not put back to `queued` by a
    // source that still says otherwise of it.
    let unnamed = store
        .get_message(SESSION_A, UNNAMED)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(unnamed.invoked_at, Some(1_720_000_000_400));
    assert_eq!(unnamed.delivery_state, "invoked");
    db.cleanup().await;
}

#[tokio::test]
async fn a_prompt_the_old_hub_pruned_is_noted_as_taken() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let legacy = LegacyFixture::new();
    import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
        .await
        .expect("import");
    let store = &db.store;
    // The old hub keeps rows of the session from 1_720_000_000_100 on and
    // prunes only what the agent took. What it pruned still reads `queued`
    // here from the first import; this hub's own later prompt is newer than
    // everything the old hub keeps; one more is really in the queue.
    let mut rows = vec![(PRUNED, 1_719_999_000_000i64)];
    rows.push(("cm-own", 1_720_009_000_000));
    for (id, created_at) in rows {
        store
            .insert_message(NewMessage {
                id: id.to_string(),
                session_id: SESSION_A.to_string(),
                seq: 900,
                local_id: Some(id.to_string()),
                role: Some("user".to_string()),
                content: content_user_beta(),
                created_at,
            })
            .await
            .unwrap();
    }
    store
        .enqueue_prompt(SESSION_A, "cm-inqueue", "cmd-q", "prompt", None, 1)
        .await
        .unwrap();
    store
        .insert_message(NewMessage {
            id: "cm-inqueue".to_string(),
            session_id: SESSION_A.to_string(),
            seq: 901,
            local_id: Some("cm-inqueue".to_string()),
            role: Some("user".to_string()),
            content: content_user_beta(),
            created_at: 1_719_999_000_000,
        })
        .await
        .unwrap();

    // A session the old hub no longer has at all: its prompts get the same
    // look, and this hub's own prompt in it is left alone.
    {
        let conn = Connection::open(legacy.path()).unwrap();
        conn.execute_batch(&format!(
            "DELETE FROM messages WHERE session_id = '{SESSION_B}';
             DELETE FROM message_epochs WHERE session_id = '{SESSION_B}';
             DELETE FROM sessions WHERE id = '{SESSION_B}';"
        ))
        .unwrap();
        drop(conn);
    }
    for (id, created_at) in [
        (PRUNED, 1_719_998_000_000i64),
        ("cm-own-b", 1_720_009_000_000),
    ] {
        store
            .insert_message(NewMessage {
                id: id.to_string(),
                session_id: SESSION_B.to_string(),
                seq: 900,
                local_id: Some(id.to_string()),
                role: Some("user".to_string()),
                content: content_user_beta(),
                created_at,
            })
            .await
            .unwrap();
    }

    let report =
        import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
            .await
            .expect("re-import");
    assert_eq!(report.messages_pruned_taken, 2);
    assert!(report.warnings.iter().any(|w| w.contains("pruned")));

    let pruned = store.get_message(SESSION_A, PRUNED).await.unwrap().unwrap();
    assert_eq!(pruned.invoked_at, Some(1_719_999_000_000));
    assert_eq!(pruned.delivery_state, "invoked");
    let gone_session = store.get_message(SESSION_B, PRUNED).await.unwrap().unwrap();
    assert_eq!(gone_session.invoked_at, Some(1_719_998_000_000));
    assert_eq!(gone_session.delivery_state, "invoked");
    let own_b = store
        .get_message(SESSION_B, "cm-own-b")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (own_b.invoked_at, own_b.delivery_state.as_str()),
        (None, "queued")
    );
    // This hub's own prompt, a prompt really in the queue, and one the old
    // hub still holds (the fixture's `msg-a3`) say what they did.
    let own = store
        .get_message(SESSION_A, "cm-own")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (own.invoked_at, own.delivery_state.as_str()),
        (None, "queued")
    );
    let inqueue = store
        .get_message(SESSION_A, "cm-inqueue")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (inqueue.invoked_at, inqueue.delivery_state.as_str()),
        (None, "queued")
    );
    let held = store
        .get_message(SESSION_A, "msg-a3")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (held.invoked_at, held.delivery_state.as_str()),
        (None, "queued"),
        "the old hub still has it, and says it was not taken"
    );
    // Nothing else to say it of on a second pass.
    let again =
        import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
            .await
            .expect("re-import");
    assert_eq!(again.messages_pruned_taken, 0);
    db.cleanup().await;
}

#[tokio::test]
async fn an_existing_only_import_brings_back_nothing_deleted_here() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let legacy = LegacyFixture::new();
    // On a hub that has none of it yet, existing-only brings nothing in and
    // says how many sessions it left alone.
    let report = import_legacy_sqlite_with_async(
        legacy.path(),
        &db.url,
        false,
        &LegacyOptions {
            existing_only: true,
            ..Default::default()
        },
    )
    .await
    .expect("existing-only import onto nothing");
    assert_eq!(report.sessions_absent, 2);
    assert_eq!(report.sessions_created, 0);
    import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
        .await
        .expect("import");
    let store = &db.store;
    assert!(store.get_session(SESSION_B).await.unwrap().is_some());

    // Deleted on this hub after the old hub stopped being the record.
    store.delete_session_cascade(SESSION_B).await.unwrap();
    store.delete_message(SESSION_A, "msg-a1").await.unwrap();
    // A prompt this hub sent itself, of which the old hub knows nothing.
    store
        .insert_message(NewMessage {
            id: "cm-own".to_string(),
            session_id: SESSION_A.to_string(),
            seq: 999,
            local_id: Some("cm-own".to_string()),
            role: Some("user".to_string()),
            content: content_user_beta(),
            created_at: 1_720_009_000_000,
        })
        .await
        .unwrap();
    store
        .set_message_delivery_state(SESSION_A, "cm-own", "dispatched")
        .await
        .unwrap();

    let report = import_legacy_sqlite_with_async(
        legacy.path(),
        &db.url,
        false,
        &LegacyOptions {
            existing_only: true,
            ..Default::default()
        },
    )
    .await
    .expect("existing-only import");
    assert!(store.get_session(SESSION_B).await.unwrap().is_none());
    assert!(
        store
            .get_message(SESSION_A, "msg-a1")
            .await
            .unwrap()
            .is_none()
    );
    // The session was deleted here, which is the stronger fact: it is not
    // merely absent.
    assert_eq!(report.sessions_tombstoned, 1);
    assert_eq!(report.sessions_absent, 0);
    assert_eq!(report.messages_tombstoned, 1);
    assert!(report.warnings.iter().any(|w| w.contains("existing only")));
    assert!(
        report
            .warnings
            .iter()
            .any(|w| w.contains("--bring-deleted"))
    );
    // What is here is brought up to date; what only exists here is left alone.
    let own = store
        .get_message(SESSION_A, "cm-own")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(own.delivery_state, "dispatched");
    assert!(
        store
            .get_message(SESSION_A, "msg-a2")
            .await
            .unwrap()
            .is_some()
    );

    // The old hub's other rows of the session are still brought up to date.
    let conn = Connection::open(legacy.path()).unwrap();
    conn.execute(
        "UPDATE messages SET invoked_at = 1720000009000, delivery_state = 'invoked' WHERE id = 'msg-a3'",
        [],
    )
    .unwrap();
    drop(conn);
    import_legacy_sqlite_with_async(
        legacy.path(),
        &db.url,
        false,
        &LegacyOptions {
            existing_only: true,
            ..Default::default()
        },
    )
    .await
    .expect("existing-only re-import");
    assert_eq!(
        store
            .get_message(SESSION_A, "msg-a3")
            .await
            .unwrap()
            .unwrap()
            .invoked_at,
        Some(1_720_000_009_000)
    );

    // Without the flag the message comes back — the old hub is still the
    // record for what it has — but the session stays deleted: it went with
    // everything in it, and only `bring_deleted` brings it back.
    let report =
        import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
            .await
            .expect("import");
    assert!(store.get_session(SESSION_B).await.unwrap().is_none());
    assert_eq!(report.sessions_tombstoned, 1);
    assert!(
        store
            .get_message(SESSION_A, "msg-a1")
            .await
            .unwrap()
            .is_some()
    );
    db.cleanup().await;
}

/// A session a person deleted on this hub is not brought back by the next
/// import, in whichever mode it runs; `bring_deleted` is the one way to get
/// it back, and it forgets the tombstone so later imports go on updating it.
#[tokio::test]
async fn a_session_deleted_here_stays_deleted_however_the_old_database_is_imported() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let legacy = LegacyFixture::new();
    let store = &db.store;
    import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
        .await
        .expect("import");
    store.delete_session_cascade(SESSION_B).await.unwrap();
    assert_eq!(
        store.list_deleted_session_ids().await.unwrap(),
        [SESSION_B.to_string()].into_iter().collect()
    );

    // The mode that creates what is absent creates everything but that.
    let report =
        import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
            .await
            .expect("import");
    assert!(store.get_session(SESSION_B).await.unwrap().is_none());
    assert_eq!(report.sessions_tombstoned, 1);
    assert_eq!(report.sessions_created, 0);
    assert_eq!(report.sessions_existing, 1);
    assert!(report.warnings.iter().any(|w| w.contains("stay deleted")));

    // Back on purpose.
    let report = import_legacy_sqlite_with_async(
        legacy.path(),
        &db.url,
        false,
        &LegacyOptions {
            bring_deleted: true,
            ..Default::default()
        },
    )
    .await
    .expect("import bringing the session back");
    assert!(store.get_session(SESSION_B).await.unwrap().is_some());
    assert_eq!(report.sessions_created, 1);
    assert_eq!(report.sessions_tombstoned, 0);
    assert!(store.list_deleted_session_ids().await.unwrap().is_empty());

    // And it is one of the sessions from then on.
    let report =
        import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
            .await
            .expect("import");
    assert_eq!(report.sessions_existing, 2);
    assert_eq!(report.sessions_tombstoned, 0);
    assert!(store.get_session(SESSION_B).await.unwrap().is_some());

    db.cleanup().await;
}

#[test]
fn sync_facade_imports_from_plain_thread() {
    if base_url().is_none() {
        eprintln!("{SKIP}");
        return;
    }
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let db = rt.block_on(TempDb::new()).unwrap();
    let legacy = LegacyFixture::new();

    let report =
        berry_importer::import_legacy_sqlite(legacy.path(), &db.url, false).expect("sync import");
    assert_eq!(report.sessions_created, 2);
    assert_eq!(report.messages_imported, 13);
    assert_eq!(report.events_created, 11);
    assert_eq!(report.events_deduplicated, 0);
    assert_eq!(rt.block_on(db.store.count_events(SESSION_A)).unwrap(), 9);
    assert_eq!(rt.block_on(db.store.count_events(SESSION_B)).unwrap(), 2);
    rt.block_on(db.cleanup());
}

#[tokio::test]
async fn sync_facade_rejects_nested_runtime() {
    let err = berry_importer::import_legacy_sqlite(
        Path::new("/tmp/nonexistent-berry-import.sqlite"),
        "mysql://root:root@127.0.0.1:1/x",
        true,
    )
    .unwrap_err();
    assert!(matches!(err, berry_importer::ImportError::Runtime(_)));
}

#[tokio::test]
async fn cli_binary_imports_prints_json_report_and_honors_env() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let legacy = LegacyFixture::new();
    let exe = env!("CARGO_BIN_EXE_berry-importer");

    // Positional flags.
    let output = std::process::Command::new(exe)
        .args([
            "legacy",
            "--sqlite",
            legacy.path().to_str().unwrap(),
            "--mysql",
            &db.url,
        ])
        .output()
        .expect("run berry-importer");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: ImportReport =
        serde_json::from_slice(&output.stdout).expect("stdout is ImportReport JSON");
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.sessions_created, 2);
    assert_eq!(report.messages_imported, 13);
    assert_eq!(report.events_created, 11);
    assert_eq!(report.events_deduplicated, 0);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("warning:"), "stderr: {stderr}");

    // Env overrides + dry-run needs no MySQL connection.
    let output = std::process::Command::new(exe)
        .arg("legacy")
        .env("BERRY_IMPORTER_SQLITE", legacy.path())
        .env(
            "BERRY_IMPORTER_MYSQL",
            "mysql://root:root@127.0.0.1:1/invalid",
        )
        .env("BERRY_IMPORTER_DRY_RUN", "1")
        .output()
        .expect("run berry-importer dry-run via env");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: ImportReport = serde_json::from_slice(&output.stdout).expect("dry-run json");
    assert!(report.dry_run);
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.messages_total, 13);
    assert_eq!(report.sessions_created, 0);
    assert_eq!(report.events_created, 0);

    // Missing legacy file => exit code 1 with an error on stderr.
    let output = std::process::Command::new(exe)
        .args([
            "legacy",
            "--sqlite",
            "/definitely/not/here.sqlite",
            "--mysql",
            &db.url,
            "--dry-run",
        ])
        .output()
        .expect("run berry-importer missing file");
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("error:"));

    db.cleanup().await;
}

/// A session the old hub had archived comes over archived, and an import
/// never un-archives one; a session used on this hub after the old hub
/// archived it is left as it is.
#[tokio::test]
async fn a_session_the_old_hub_archived_is_archived_here_unless_used_here() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let legacy = LegacyFixture::new();
    let archived_at = 1_720_000_100_000_i64;
    {
        let conn = Connection::open(legacy.path()).unwrap();
        let raw: String = conn
            .query_row(
                "SELECT metadata FROM sessions WHERE id = ?",
                [SESSION_B],
                |row| row.get(0),
            )
            .unwrap();
        let mut metadata: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
        metadata["lifecycleState"] = json!("archived");
        metadata["lifecycleStateSince"] = json!(archived_at);
        conn.execute(
            "UPDATE sessions SET metadata = ?1 WHERE id = ?2",
            params![metadata.to_string(), SESSION_B],
        )
        .unwrap();
    }
    let store = &db.store;

    let report =
        import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
            .await
            .expect("import");
    assert_eq!(report.sessions_archived, 1, "{report:?}");
    assert_eq!(
        store.get_session(SESSION_B).await.unwrap().unwrap().status,
        "archived"
    );
    assert_eq!(
        store.get_session(SESSION_A).await.unwrap().unwrap().status,
        "active",
        "one the old hub did not archive stays as it is"
    );
    // Again: nothing left to archive, and the archived one stays archived.
    let report =
        import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
            .await
            .expect("import");
    assert_eq!(report.sessions_archived, 0);

    // Archived by the old hub itself — its runner went away, it restarted:
    // not the owner's doing. Such a session is left as it is here.
    {
        let conn = Connection::open(legacy.path()).unwrap();
        let raw: String = conn
            .query_row(
                "SELECT metadata FROM sessions WHERE id = ?",
                [SESSION_A],
                |row| row.get(0),
            )
            .unwrap();
        let mut metadata: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
        metadata["lifecycleState"] = json!("archived");
        metadata["lifecycleStateSince"] = json!(archived_at + 3_600_000);
        metadata["archivedBy"] = json!("cli");
        metadata["archiveReason"] = json!("Hub restart");
        conn.execute(
            "UPDATE sessions SET metadata = ?1 WHERE id = ?2",
            params![metadata.to_string(), SESSION_A],
        )
        .unwrap();
    }
    let report =
        import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
            .await
            .expect("import");
    assert_eq!(report.sessions_archived, 0);
    assert_eq!(
        store.get_session(SESSION_A).await.unwrap().unwrap().status,
        "active",
        "a session the old hub archived by itself stays open here"
    );

    // Opened again here and used after the old hub archived it: the next
    // import leaves it open.
    sqlx::query("UPDATE sessions SET status = 'active' WHERE id = ?")
        .bind(SESSION_B)
        .execute(store.pool())
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO session_events (session_id, epoch, seq, event_id, event_type, channel, origin, \
         timestamp, ingested_at, payload) VALUES (?, 0, 900001, 'used-here', 'notice', 'state', \
         'live', ?, ?, '{}')",
    )
    .bind(SESSION_B)
    .bind(archived_at + 60_000)
    .bind(archived_at + 60_000)
    .execute(store.pool())
    .await
    .unwrap();
    let report =
        import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
            .await
            .expect("import");
    assert_eq!(report.sessions_archived, 0);
    assert_eq!(
        store.get_session(SESSION_B).await.unwrap().unwrap().status,
        "active"
    );

    db.cleanup().await;
}

/// The old hub also archived a session as "Session crashed" when its runner
/// went away with it open. That is its own bookkeeping, not the owner's
/// choice: the session comes over open.
#[tokio::test]
async fn a_session_the_old_hub_gave_up_on_itself_comes_over_open() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let legacy = LegacyFixture::new();
    {
        let conn = Connection::open(legacy.path()).unwrap();
        let raw: String = conn
            .query_row(
                "SELECT metadata FROM sessions WHERE id = ?",
                [SESSION_A],
                |row| row.get(0),
            )
            .unwrap();
        let mut metadata: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
        metadata["lifecycleState"] = json!("archived");
        metadata["lifecycleStateSince"] = json!(1_720_000_100_000_i64);
        metadata["archiveReason"] = json!("Session crashed");
        conn.execute(
            "UPDATE sessions SET metadata = ?1 WHERE id = ?2",
            params![metadata.to_string(), SESSION_A],
        )
        .unwrap();
    }
    let report =
        import_legacy_sqlite_with_async(legacy.path(), &db.url, false, &LegacyOptions::default())
            .await
            .expect("import");
    assert_eq!(report.sessions_archived, 0, "{report:?}");
    assert_eq!(
        db.store
            .get_session(SESSION_A)
            .await
            .unwrap()
            .unwrap()
            .status,
        "active",
        "a session the old hub gave up on by itself is left open here"
    );

    db.cleanup().await;
}
