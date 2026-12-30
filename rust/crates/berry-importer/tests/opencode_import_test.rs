//! Integration tests for the OpenCode local session importer (K-05 second
//! slice: Parity K-05).
//!
//! Require `BERRY_TEST_MYSQL_URL` (e.g.
//! `mysql://root:root@127.0.0.1:33307/berry_test`); when unset every test
//! skips with a note. Each test creates and drops its own temporary database
//! and temporary OpenCode data root (`opencode.db`).

mod common;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use berry_importer::opencode_transcript::{OPENCODE_AGENT, OPENCODE_BACKEND};
use berry_importer::{ImportReport, import_opencode_transcripts_async};
use berry_protocol::{
    BerryEventPayload, Channel, EventBatchKind, EventIdInput, Origin, SourceKind, StreamKind,
    ToolKind, ToolStatus, derive_event_id,
};
use common::{TempDb, base_url};
use rusqlite::Connection;
use serde_json::{Value, json};
use sqlx::Row;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

const SESSION_A: &str = "ses_alpha";
const SESSION_B: &str = "ses_beta";
const T0_A: f64 = 1_700_000_000_000.0;
const T0_B: f64 = 1_700_100_000_000.0;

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

static ROOT_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Temporary OpenCode data root directory. Removed on drop.
struct TempOpencodeRoot {
    path: PathBuf,
}

impl TempOpencodeRoot {
    fn new() -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|dur| dur.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "berry-importer-opencode-it-{}-{:x}-{:x}",
            std::process::id(),
            nanos,
            ROOT_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).expect("create temp opencode root");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn db_path(&self) -> PathBuf {
        self.path.join("opencode.db")
    }
}

impl Drop for TempOpencodeRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn insert_v1_part(conn: &Connection, id: &str, message_id: &str, data: &str, time: f64) {
    conn.execute(
        "INSERT INTO part (id, message_id, data, time_created) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![id, message_id, data, time],
    )
    .expect("insert v1 part");
}

fn insert_v1_part_json(conn: &Connection, id: &str, message_id: &str, data: Value, time: f64) {
    insert_v1_part(conn, id, message_id, &data.to_string(), time);
}

/// Write a fixture OpenCode database with two sessions:
///
/// * `ses_alpha` — v1 schema (`session`/`message`/`part`): title + directory,
///   user text, assistant reasoning/text/streaming-text/synthetic-text, a
///   completed `bash` tool, an `error` `read` tool, a still-`running` `grep`
///   tool, a `step-finish` usage part, plus malformed rows.
/// * `ses_beta` — v2 schema (`session_v2`/`session_message`): title +
///   directory + model, user/assistant text, an ignored tool item, a
///   completed compaction row and a follow-up user row. A third archived v2
///   session must be skipped.
///
/// A migrated database carries both schema generations.
fn write_fixtures() -> TempOpencodeRoot {
    let root = TempOpencodeRoot::new();
    let conn = Connection::open(root.db_path()).expect("open fixture db");
    conn.execute_batch(
        "CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, \
             time_created REAL, time_updated REAL, time_archived REAL);
         CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created REAL);
         CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT, time_created REAL);
         CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, workspace_id TEXT, \
             parent_id TEXT, fork_session_id TEXT, fork_boundary INTEGER, slug TEXT, \
             directory TEXT, path TEXT, title TEXT, version TEXT, model TEXT, \
             time_created REAL, time_updated REAL, time_archived REAL);
         CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, \
             type TEXT, data TEXT, time_created REAL);",
    )
    .expect("create fixture schema");

    // --- session A (v1) ------------------------------------------------------
    conn.execute(
        "INSERT INTO session (id, title, directory, time_created, time_updated, time_archived) \
         VALUES (?1, ?2, ?3, ?4, ?5, NULL)",
        rusqlite::params![
            SESSION_A,
            "Alpha session",
            "/work/alpha",
            T0_A,
            T0_A + 6_000.0
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO message (id, session_id, data, time_created) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![
            "m1",
            SESSION_A,
            json!({"role": "user"}).to_string(),
            T0_A + 1_000.0
        ],
    )
    .unwrap();
    insert_v1_part_json(
        &conn,
        "p1",
        "m1",
        json!({"type": "text", "text": "hello alpha"}),
        T0_A + 1_000.0,
    );
    conn.execute(
        "INSERT INTO message (id, session_id, data, time_created) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![
            "m2",
            SESSION_A,
            json!({"role": "assistant", "providerID": "anthropic", "modelID": "claude-sonnet-4"})
                .to_string(),
            T0_A + 2_000.0
        ],
    )
    .unwrap();
    insert_v1_part_json(
        &conn,
        "p3",
        "m2",
        json!({"type": "reasoning", "text": "alpha thinking",
            "time": {"start": T0_A as i64 + 2_100, "end": T0_A as i64 + 2_900}}),
        T0_A + 2_100.0,
    );
    insert_v1_part_json(
        &conn,
        "p4",
        "m2",
        json!({"type": "text", "text": "alpha answer",
            "time": {"start": T0_A as i64 + 2_150, "end": T0_A as i64 + 3_000}}),
        T0_A + 2_150.0,
    );
    insert_v1_part_json(
        &conn,
        "p5",
        "m2",
        json!({"type": "text", "text": "streaming partial"}),
        T0_A + 2_180.0,
    );
    insert_v1_part_json(
        &conn,
        "p6",
        "m2",
        json!({"type": "step-finish", "reason": "stop",
            "tokens": {"input": 100, "output": 20, "reasoning": 5,
                "cache": {"read": 50, "write": 10}}}),
        T0_A + 3_200.0,
    );
    insert_v1_part_json(
        &conn,
        "p7",
        "m2",
        json!({"type": "tool", "tool": "bash", "callID": "call-bash-1",
            "state": {"status": "completed", "input": {"command": "cat a.txt"},
                "output": "contents of a.txt", "title": "Read a.txt",
                "time": {"start": T0_A as i64 + 2_200, "end": T0_A as i64 + 2_800}}}),
        T0_A + 2_200.0,
    );
    insert_v1_part_json(
        &conn,
        "p8",
        "m2",
        json!({"type": "tool", "tool": "read", "callID": "call-read-1",
            "state": {"status": "error", "input": {"filePath": "/missing.txt"},
                "error": "ENOENT: no such file",
                "time": {"start": T0_A as i64 + 2_300, "end": T0_A as i64 + 2_400}}}),
        T0_A + 2_300.0,
    );
    conn.execute(
        "INSERT INTO message (id, session_id, data, time_created) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![
            "m3",
            SESSION_A,
            json!({"role": "assistant"}).to_string(),
            T0_A + 4_000.0
        ],
    )
    .unwrap();
    insert_v1_part_json(
        &conn,
        "p9",
        "m3",
        json!({"type": "text", "text": "synthetic note", "synthetic": true}),
        T0_A + 4_100.0,
    );
    insert_v1_part_json(
        &conn,
        "p10",
        "m3",
        json!({"type": "tool", "tool": "grep", "callID": "call-grep-1",
            "state": {"status": "running", "input": {"pattern": "foo"},
                "time": {"start": T0_A as i64 + 4_200}}}),
        T0_A + 4_200.0,
    );
    // Malformed rows (tolerated, aggregated into warnings).
    insert_v1_part(&conn, "p11", "m3", "{not json", T0_A + 4_300.0);
    conn.execute(
        "INSERT INTO message (id, session_id, data, time_created) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params!["m4", SESSION_A, "{bad json", T0_A + 5_000.0],
    )
    .unwrap();

    // --- session B (v2) ------------------------------------------------------
    conn.execute(
        "INSERT INTO session_v2 (id, directory, title, model, time_created, time_updated, time_archived) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL)",
        rusqlite::params![
            SESSION_B,
            "/work/beta",
            "Beta session",
            "openai/gpt-5.6",
            T0_B,
            T0_B + 4_000.0
        ],
    )
    .unwrap();
    for (id, seq, row_type, data, time) in [
        (
            "b-m1",
            1,
            "user",
            json!({"text": "hello beta"}),
            T0_B + 1_000.0,
        ),
        (
            "b-m2",
            2,
            "assistant",
            json!({"content": [
                {"type": "text", "text": "Beta answer"},
                {"type": "tool", "id": "tool-1", "name": "read", "state": {}, "time": {"start": T0_B as i64 + 2_000}}
            ]}),
            T0_B + 2_000.0,
        ),
        (
            "b-m3",
            3,
            "compaction",
            json!({"status": "completed", "reason": "auto", "summary": "Beta compaction"}),
            T0_B + 3_000.0,
        ),
        (
            "b-m4",
            4,
            "user",
            json!({"text": "beta follow up"}),
            T0_B + 3_500.0,
        ),
    ] {
        conn.execute(
            "INSERT INTO session_message (id, session_id, seq, type, data, time_created) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![id, SESSION_B, seq, row_type, data.to_string(), time],
        )
        .unwrap();
    }
    // Archived v2 session: must not be imported.
    conn.execute(
        "INSERT INTO session_v2 (id, directory, title, model, time_created, time_updated, time_archived) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![
            "ses_archived",
            "/work/archived",
            "Archived session",
            None::<String>,
            T0_B,
            T0_B + 5_000.0,
            T0_B + 5_500.0
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO session_message (id, session_id, seq, type, data, time_created) \
         VALUES (?1, ?2, 1, 'user', ?3, ?4)",
        rusqlite::params![
            "arch-m1",
            "ses_archived",
            json!({"text": "archived question"}).to_string(),
            T0_B + 4_500.0
        ],
    )
    .unwrap();
    drop(conn);
    root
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

const EXPECTED_EVENT_TYPES_A: [&str; 9] = [
    "thinking.settled",
    "message.settled",
    "tool.started",
    "tool.completed",
    "tool.started",
    "tool.failed",
    "usage.updated",
    "message.settled",
    "tool.started",
];

fn expected_timestamps_a() -> Vec<i64> {
    let t0 = T0_A as i64;
    vec![
        t0 + 2_900,
        t0 + 3_000,
        t0 + 2_200,
        t0 + 2_800,
        t0 + 2_300,
        t0 + 2_400,
        t0 + 3_200,
        t0 + 4_100,
        t0 + 4_200,
    ]
}

#[tokio::test]
async fn imports_opencode_sessions_into_sessions_messages_and_replay_events_idempotently() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let fixture = write_fixtures();
    let db_path = fixture.db_path();

    let report = import_opencode_transcripts_async(fixture.path(), &db.url, false)
        .await
        .expect("first opencode import");
    assert_eq!(report.files_total, Some(1));
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.sessions_created, 2);
    assert_eq!(report.sessions_existing, 0);
    assert_eq!(report.messages_total, 6);
    assert_eq!(report.messages_imported, 6);
    assert_eq!(report.messages_skipped, 0);
    assert_eq!(report.events_created, 11);
    assert_eq!(report.events_deduplicated, 0);
    assert!(!report.dry_run);
    let warnings = report.warnings.join("\n");
    assert!(
        warnings.contains("skipped 1 unfinished assistant text part(s)"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("1 tool part(s) were still pending/running"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("1 message row(s) had malformed JSON or a missing role"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("1 part row(s) had malformed JSON"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("skipped 1 archived OpenCode session(s)"),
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
    assert_eq!(sa.agent.as_deref(), Some(OPENCODE_AGENT));
    assert_eq!(sa.cwd.as_deref(), Some("/work/alpha"));
    assert_eq!(sa.model, None);
    assert_eq!(sa.title.as_deref(), Some("Alpha session"));
    assert_eq!(sa.created_at, T0_A as i64);
    assert_eq!(sa.updated_at, T0_A as i64 + 6_000);
    assert_eq!(sa.epoch, 0);
    assert_eq!(sa.tag, None);
    assert_eq!(sa.machine_id, None);
    assert_eq!(
        sa.metadata,
        Some(json!({
            "flavor": "opencode",
            "source": OPENCODE_BACKEND,
            "opencodeSessionId": SESSION_A,
            "format": "sqlite",
            "file": db_path.display().to_string(),
        }))
    );

    let sb = db
        .store
        .get_session(SESSION_B)
        .await
        .unwrap()
        .expect("session B exists");
    assert_eq!(sb.namespace, "default");
    assert_eq!(sb.agent.as_deref(), Some("opencode"));
    assert_eq!(sb.cwd.as_deref(), Some("/work/beta"));
    assert_eq!(sb.model.as_deref(), Some("openai/gpt-5.6"));
    assert_eq!(sb.title.as_deref(), Some("Beta session"));
    assert_eq!(sb.created_at, T0_B as i64);
    assert_eq!(sb.updated_at, T0_B as i64 + 4_000);
    assert_eq!(
        sb.metadata,
        Some(json!({
            "flavor": "opencode",
            "source": "opencode-transcript",
            "opencodeSessionId": SESSION_B,
            "format": "sqlite",
            "file": db_path.display().to_string(),
        }))
    );
    assert!(
        db.store
            .get_session("ses_archived")
            .await
            .unwrap()
            .is_none(),
        "archived session must not be imported"
    );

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
        json!({"type": "text", "text": "hello alpha"})
    );
    assert_eq!(
        msgs_a[0].local_id.as_deref(),
        Some("opencode:ses_alpha:m1:p1")
    );
    assert_eq!(msgs_a[0].created_at, T0_A as i64 + 1_000);
    assert!(msgs_a[0].id.starts_with("com_"));
    assert_eq!(msgs_a[1].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_a[1].content,
        json!({"type": "text", "text": "alpha answer"})
    );
    assert_eq!(
        msgs_a[1].local_id.as_deref(),
        Some("opencode:ses_alpha:m2:p4")
    );
    assert_eq!(msgs_a[1].created_at, T0_A as i64 + 2_000);
    assert_eq!(msgs_a[2].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_a[2].content,
        json!({"type": "text", "text": "synthetic note"})
    );
    assert_eq!(
        msgs_a[2].local_id.as_deref(),
        Some("opencode:ses_alpha:m3:p9")
    );
    assert_eq!(msgs_a[2].created_at, T0_A as i64 + 4_000);

    let msgs_b = db.store.list_messages(SESSION_B, 500, None).await.unwrap();
    assert_eq!(msgs_b.len(), 3);
    assert_eq!(
        msgs_b.iter().map(|m| m.seq).collect::<Vec<_>>(),
        vec![1, 2, 3]
    );
    assert_eq!(msgs_b[0].role.as_deref(), Some("user"));
    assert_eq!(
        msgs_b[0].content,
        json!({"type": "text", "text": "hello beta"})
    );
    assert_eq!(
        msgs_b[0].local_id.as_deref(),
        Some("opencode:ses_beta:b-m1:b-m1:0")
    );
    assert_eq!(msgs_b[0].created_at, T0_B as i64 + 1_000);
    assert_eq!(msgs_b[1].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_b[1].content,
        json!({"type": "text", "text": "Beta answer"})
    );
    assert_eq!(
        msgs_b[1].local_id.as_deref(),
        Some("opencode:ses_beta:b-m2:b-m2:0")
    );
    assert_eq!(msgs_b[1].created_at, T0_B as i64 + 2_000);
    assert_eq!(msgs_b[2].role.as_deref(), Some("user"));
    assert_eq!(
        msgs_b[2].content,
        json!({"type": "text", "text": "beta follow up"})
    );
    assert_eq!(
        msgs_b[2].local_id.as_deref(),
        Some("opencode:ses_beta:b-m4:b-m4:0")
    );
    assert_eq!(msgs_b[2].created_at, T0_B as i64 + 3_500);

    // --- replay events ------------------------------------------------------
    assert_eq!(db.store.count_events(SESSION_A).await.unwrap(), 9);
    assert_eq!(db.store.count_events(SESSION_B).await.unwrap(), 2);
    assert_eq!(db.store.count_events("ses_archived").await.unwrap(), 0);

    let page = db.store.list_events(SESSION_A, None, 500).await.unwrap();
    assert_eq!(page.kind, EventBatchKind::Events);
    assert_eq!(page.events.len(), 9);
    assert!(!page.has_more);
    assert_eq!(
        page.events
            .iter()
            .map(|event| event.seq.unwrap())
            .collect::<Vec<_>>(),
        vec![1, 2, 3, 4, 5, 6, 7, 8, 9]
    );
    let types: Vec<&str> = page.events.iter().map(|e| e.event_type()).collect();
    assert_eq!(types, EXPECTED_EVENT_TYPES_A.to_vec());
    for event in &page.events {
        assert_eq!(event.origin, Some(Origin::Replay));
        assert_eq!(event.source.kind, SourceKind::Agent);
        assert_eq!(event.source.agent.as_deref(), Some("opencode"));
        assert_eq!(event.source.backend.as_deref(), Some("opencode-transcript"));
        assert_eq!(event.epoch, Some(0));
        assert_eq!(event.session_id, SESSION_A);
        assert!(event.turn_id.is_none());
    }
    assert_eq!(
        page.events.iter().map(|e| e.timestamp).collect::<Vec<_>>(),
        expected_timestamps_a()
    );
    assert_eq!(page.events[0].channel, Channel::Transcript);
    assert_eq!(page.events[6].channel, Channel::State);
    assert_eq!(page.events[8].channel, Channel::Transcript);

    // event ids are derived from (session, native item, event type)
    assert_eq!(
        page.events[0].event_id,
        expected_event_id(SESSION_A, "p3", "thinking.settled")
    );
    assert_eq!(page.events[0].source.native_item_id.as_deref(), Some("p3"));
    assert_eq!(
        page.events[1].event_id,
        expected_event_id(SESSION_A, "p4", "message.settled")
    );
    assert_eq!(
        page.events[2].event_id,
        expected_event_id(SESSION_A, "call-bash-1", "tool.started")
    );
    assert_eq!(
        page.events[3].event_id,
        expected_event_id(SESSION_A, "call-bash-1", "tool.completed")
    );
    assert_eq!(
        page.events[4].event_id,
        expected_event_id(SESSION_A, "call-read-1", "tool.started")
    );
    assert_eq!(
        page.events[5].event_id,
        expected_event_id(SESSION_A, "call-read-1", "tool.failed")
    );
    assert_eq!(
        page.events[6].event_id,
        expected_event_id(SESSION_A, "p6", "usage.updated")
    );
    assert_eq!(
        page.events[7].event_id,
        expected_event_id(SESSION_A, "p9", "message.settled")
    );
    assert_eq!(
        page.events[8].event_id,
        expected_event_id(SESSION_A, "call-grep-1", "tool.started")
    );

    match &page.events[0].payload {
        BerryEventPayload::ThinkingSettled {
            stream,
            item_id,
            final_text,
            ..
        } => {
            assert_eq!(stream.stream_id, "legacy-opencode-p3-thinking");
            assert_eq!(stream.kind, StreamKind::Reasoning);
            assert_eq!(item_id.as_deref(), Some("p3"));
            assert_eq!(final_text, "alpha thinking");
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[1].payload {
        BerryEventPayload::MessageSettled {
            stream,
            item_id,
            final_text,
            ..
        } => {
            assert_eq!(stream.stream_id, "legacy-opencode-p4");
            assert_eq!(stream.kind, StreamKind::Text);
            assert_eq!(item_id.as_deref(), Some("p4"));
            assert_eq!(final_text, "alpha answer");
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    assert_eq!(
        page.events[2].correlation_id.as_deref(),
        Some("call-bash-1")
    );
    match &page.events[2].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-bash-1");
            assert_eq!(tool.native_call_id.as_deref(), Some("call-bash-1"));
            assert_eq!(tool.name.as_deref(), Some("bash"));
            assert_eq!(tool.native_name.as_deref(), Some("bash"));
            assert_eq!(tool.title.as_deref(), Some("Read a.txt"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(tool.input, Some(json!({"command": "cat a.txt"})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[3].payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "call-bash-1");
            assert_eq!(tool.name.as_deref(), Some("bash"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::Completed);
            assert_eq!(tool.output, Some(json!("contents of a.txt")));
            assert!(tool.error.is_none());
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[4].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-read-1");
            assert_eq!(tool.kind, ToolKind::Read);
            assert_eq!(tool.input, Some(json!({"filePath": "/missing.txt"})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[5].payload {
        BerryEventPayload::ToolFailed { tool } => {
            assert_eq!(tool.call_id, "call-read-1");
            assert_eq!(tool.name.as_deref(), Some("read"));
            assert_eq!(tool.kind, ToolKind::Read);
            assert_eq!(tool.status, ToolStatus::Failed);
            assert_eq!(tool.error.as_deref(), Some("ENOENT: no such file"));
            assert_eq!(tool.output, Some(json!("ENOENT: no such file")));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[6].payload {
        BerryEventPayload::UsageUpdated { usage } => {
            assert_eq!(usage.input_tokens, 100);
            assert_eq!(usage.output_tokens, 20);
            assert_eq!(usage.thought_tokens, Some(5));
            assert_eq!(usage.cache_read_tokens, Some(50));
            assert_eq!(usage.cache_creation_tokens, Some(10));
            assert_eq!(usage.total_tokens, Some(185));
            assert_eq!(usage.context_tokens, Some(160));
            assert_eq!(usage.context_window, None);
            assert_eq!(usage.model.as_deref(), Some("anthropic/claude-sonnet-4"));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[7].payload {
        BerryEventPayload::MessageSettled {
            stream,
            item_id,
            final_text,
            ..
        } => {
            assert_eq!(stream.stream_id, "legacy-opencode-p9");
            assert_eq!(item_id.as_deref(), Some("p9"));
            assert_eq!(final_text, "synthetic note");
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[8].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-grep-1");
            assert_eq!(tool.name.as_deref(), Some("grep"));
            assert_eq!(tool.kind, ToolKind::Search);
            assert_eq!(tool.status, ToolStatus::InProgress);
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    // --- session B events (v2) ----------------------------------------------
    let page_b = db.store.list_events(SESSION_B, None, 500).await.unwrap();
    assert_eq!(page_b.events.len(), 2);
    assert_eq!(
        page_b
            .events
            .iter()
            .map(|event| event.seq.unwrap())
            .collect::<Vec<_>>(),
        vec![1, 2]
    );
    assert_eq!(
        page_b
            .events
            .iter()
            .map(|e| e.event_type())
            .collect::<Vec<_>>(),
        vec!["message.settled", "context.compaction.summary"]
    );
    assert_eq!(
        page_b
            .events
            .iter()
            .map(|e| e.timestamp)
            .collect::<Vec<_>>(),
        vec![T0_B as i64 + 2_000, T0_B as i64 + 3_000]
    );
    assert_eq!(page_b.events[0].channel, Channel::Transcript);
    assert_eq!(page_b.events[1].channel, Channel::State);
    for event in &page_b.events {
        assert_eq!(event.origin, Some(Origin::Replay));
        assert_eq!(event.source.kind, SourceKind::Agent);
        assert_eq!(event.source.agent.as_deref(), Some("opencode"));
        assert_eq!(event.source.backend.as_deref(), Some("opencode-transcript"));
        assert_eq!(event.session_id, SESSION_B);
    }
    assert_eq!(
        page_b.events[0].event_id,
        expected_event_id(SESSION_B, "b-m2:0", "message.settled")
    );
    assert_eq!(
        page_b.events[1].event_id,
        expected_event_id(SESSION_B, "b-m3", "context.compaction.summary")
    );
    match &page_b.events[0].payload {
        BerryEventPayload::MessageSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "legacy-opencode-b-m2:0");
            assert_eq!(final_text, "Beta answer");
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page_b.events[1].payload {
        BerryEventPayload::CompactionSummary {
            compaction_id,
            summary,
            ..
        } => {
            assert_eq!(compaction_id.as_deref(), Some("b-m3"));
            assert_eq!(summary, "Beta compaction");
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    // --- second run: idempotent ---------------------------------------------
    let report2 = import_opencode_transcripts_async(fixture.path(), &db.url, false)
        .await
        .expect("second opencode import");
    assert_eq!(report2.files_total, Some(1));
    assert_eq!(report2.sessions_total, 2);
    assert_eq!(report2.sessions_created, 0);
    assert_eq!(report2.sessions_existing, 2);
    assert_eq!(report2.messages_total, 6);
    assert_eq!(report2.messages_imported, 6);
    assert_eq!(report2.messages_skipped, 0);
    assert_eq!(report2.events_created, 0);
    assert_eq!(report2.events_deduplicated, 11);
    assert!(!report2.dry_run);

    assert_eq!(db.store.count_events(SESSION_A).await.unwrap(), 9);
    assert_eq!(db.store.count_events(SESSION_B).await.unwrap(), 2);
    let msgs_a_after = db.store.list_messages(SESSION_A, 500, None).await.unwrap();
    assert_eq!(msgs_a_after.len(), 3);
    let msgs_b_after = db.store.list_messages(SESSION_B, 500, None).await.unwrap();
    assert_eq!(msgs_b_after.len(), 3);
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
    assert_eq!(sa_after.created_at, T0_A as i64);
    assert_eq!(sa_after.updated_at, T0_A as i64 + 6_000);
    assert_eq!(sa_after.title.as_deref(), Some("Alpha session"));

    db.cleanup().await;
}

#[tokio::test]
async fn opencode_dry_run_counts_sessions_and_writes_nothing() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let fixture = write_fixtures();

    let report = import_opencode_transcripts_async(fixture.path(), &db.url, true)
        .await
        .expect("dry run");
    assert!(report.dry_run);
    assert_eq!(report.files_total, Some(1));
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.messages_total, 6);
    assert_eq!(report.sessions_created, 0);
    assert_eq!(report.sessions_existing, 0);
    assert_eq!(report.messages_imported, 0);
    assert_eq!(report.messages_skipped, 0);
    assert_eq!(report.events_created, 0);
    assert_eq!(report.events_deduplicated, 0);
    assert!(
        report
            .warnings
            .iter()
            .any(|w| w.contains("skipped 1 archived OpenCode session(s)")),
        "warnings: {:?}",
        report.warnings
    );

    // Dry run must not contact MySQL at all: an unreachable URL still works.
    let report_bogus = import_opencode_transcripts_async(
        fixture.path(),
        "mysql://root:root@127.0.0.1:1/does_not_exist",
        true,
    )
    .await
    .expect("dry run without mysql");
    assert!(report_bogus.dry_run);
    assert_eq!(report_bogus.files_total, Some(1));
    assert_eq!(report_bogus.sessions_total, 2);
    assert_eq!(report_bogus.messages_total, 6);

    // Nothing was written to the target database.
    assert!(db.store.list_sessions(None, 100).await.unwrap().is_empty());
    assert_eq!(count_rows(&db, "sessions").await, 0);
    assert_eq!(count_rows(&db, "messages").await, 0);
    assert_eq!(count_rows(&db, "session_events").await, 0);

    db.cleanup().await;
}

#[test]
fn opencode_sync_facade_imports_from_plain_thread() {
    if base_url().is_none() {
        eprintln!("{SKIP}");
        return;
    }
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let db = rt.block_on(TempDb::new()).unwrap();
    let fixture = write_fixtures();

    let report = berry_importer::import_opencode_transcripts(fixture.path(), &db.url, false)
        .expect("sync opencode import");
    assert_eq!(report.files_total, Some(1));
    assert_eq!(report.sessions_created, 2);
    assert_eq!(report.messages_imported, 6);
    assert_eq!(report.events_created, 11);
    assert_eq!(report.events_deduplicated, 0);
    assert_eq!(rt.block_on(db.store.count_events(SESSION_A)).unwrap(), 9);
    assert_eq!(rt.block_on(db.store.count_events(SESSION_B)).unwrap(), 2);
    rt.block_on(db.cleanup());
}

#[tokio::test]
async fn opencode_cli_subcommand_prints_json_report_and_honors_env() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let fixture = write_fixtures();
    let exe = env!("CARGO_BIN_EXE_berry-importer");

    // Positional flags.
    let output = std::process::Command::new(exe)
        .args([
            "opencode",
            "--root",
            fixture.path().to_str().unwrap(),
            "--mysql",
            &db.url,
        ])
        .output()
        .expect("run berry-importer opencode");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: ImportReport =
        serde_json::from_slice(&output.stdout).expect("stdout is ImportReport JSON");
    assert_eq!(report.files_total, Some(1));
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.sessions_created, 2);
    assert_eq!(report.messages_imported, 6);
    assert_eq!(report.events_created, 11);
    assert_eq!(report.events_deduplicated, 0);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("warning:"), "stderr: {stderr}");

    // Env overrides + dry-run needs no MySQL connection.
    let output = std::process::Command::new(exe)
        .arg("opencode")
        .env("BERRY_IMPORTER_OPENCODE_ROOT", fixture.path())
        .env(
            "BERRY_IMPORTER_MYSQL",
            "mysql://root:root@127.0.0.1:1/invalid",
        )
        .env("BERRY_IMPORTER_DRY_RUN", "1")
        .output()
        .expect("run berry-importer opencode dry-run via env");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: ImportReport = serde_json::from_slice(&output.stdout).expect("dry-run json");
    assert!(report.dry_run);
    assert_eq!(report.files_total, Some(1));
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.messages_total, 6);
    assert_eq!(report.sessions_created, 0);
    assert_eq!(report.events_created, 0);

    // No --root and no BERRY_IMPORTER_OPENCODE_ROOT: falls back to the legacy
    // default ($OPENCODE_HOME here) so a dry run works without flags.
    let output = std::process::Command::new(exe)
        .arg("opencode")
        .env_remove("BERRY_IMPORTER_OPENCODE_ROOT")
        .env("OPENCODE_HOME", fixture.path())
        .env(
            "BERRY_IMPORTER_MYSQL",
            "mysql://root:root@127.0.0.1:1/invalid",
        )
        .env("BERRY_IMPORTER_DRY_RUN", "1")
        .output()
        .expect("run berry-importer opencode via OPENCODE_HOME");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: ImportReport = serde_json::from_slice(&output.stdout).expect("default-root json");
    assert!(report.dry_run);
    assert_eq!(report.sessions_total, 2);

    // Missing root => exit code 1 with an error on stderr.
    let output = std::process::Command::new(exe)
        .args([
            "opencode",
            "--root",
            "/definitely/not/here-opencode",
            "--mysql",
            &db.url,
            "--dry-run",
        ])
        .output()
        .expect("run berry-importer missing opencode root");
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("error:"));

    db.cleanup().await;
}
