//! Integration tests for the Claude Code local transcript importer (K-03).
//!
//! Require `BERRY_TEST_MYSQL_URL` (e.g.
//! `mysql://root:root@127.0.0.1:33307/berry_test`); when unset every test
//! skips with a note. Each test creates and drops its own temporary database
//! and temporary transcript root directory.

mod common;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use berry_importer::ImportReport;
use berry_importer::import_claude_transcripts_async;
use berry_protocol::{
    BerryEventPayload, Channel, EventBatchKind, EventIdInput, Origin, SourceKind, StreamKind,
    ToolKind, ToolStatus, derive_event_id,
};
use common::{TempDb, base_url};
use serde_json::{Value, json};
use sqlx::Row;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

const SESSION_A: &str = "11111111-1111-4111-8111-111111111111";
const SESSION_B: &str = "22222222-2222-4222-8222-222222222222";
const T0_MS: i64 = 1_752_963_660_000;

fn ts(seconds_offset: u32) -> String {
    format!("2025-07-19T22:21:{:02}.000Z", seconds_offset)
}

fn ts_ms(seconds_offset: i64) -> i64 {
    T0_MS + seconds_offset * 1000
}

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

/// Temporary Claude `projects/` root directory. Removed on drop.
struct TempClaudeRoot {
    path: PathBuf,
}

impl TempClaudeRoot {
    fn new() -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|dur| dur.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "berry-importer-claude-it-{}-{:x}-{:x}",
            std::process::id(),
            nanos,
            ROOT_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).expect("create temp claude root");
        Self { path }
    }

    fn write(&self, relative: &str, content: &str) -> PathBuf {
        let full = self.path.join(relative);
        if let Some(parent) = full.parent() {
            std::fs::create_dir_all(parent).expect("create fixture parent dirs");
        }
        std::fs::write(&full, content).expect("write fixture file");
        full
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempClaudeRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// Alpha transcript: user/assistant text + thinking + tool_use/tool_result
/// (success and failure) + malformed/ignored/meta/compact/system lines.
fn alpha_jsonl() -> String {
    let lines = vec![
        json!({"type":"summary","summary":"Alpha audit","leafUuid":"leaf-alpha"}).to_string(),
        json!({
            "type":"user","sessionId":SESSION_A,"cwd":"/work/alpha","uuid":"ua-1",
            "parentUuid":null,"isSidechain":false,"timestamp":ts(0),
            "message":{"role":"user","content":"hello alpha"}
        })
        .to_string(),
        json!({
            "type":"assistant","sessionId":SESSION_A,"cwd":"/work/alpha","uuid":"ua-2",
            "parentUuid":"ua-1","isSidechain":false,"timestamp":ts(1),
            "message":{"id":"msg_a1","role":"assistant","content":[
                {"type":"thinking","thinking":"alpha thinking"},
                {"type":"text","text":"I will read the file"},
                {"type":"tool_use","id":"tu-read-1","name":"Read",
                 "input":{"file_path":"/work/alpha/a.txt"}}
            ]}
        })
        .to_string(),
        json!({
            "type":"user","sessionId":SESSION_A,"cwd":"/work/alpha","uuid":"ua-3",
            "parentUuid":"ua-2","isSidechain":false,"timestamp":ts(2),
            "message":{"role":"user","content":[{
                "type":"tool_result","tool_use_id":"tu-read-1",
                "content":[{"type":"text","text":"contents of a.txt"}],"is_error":false
            }]}
        })
        .to_string(),
        json!({
            "type":"assistant","sessionId":SESSION_A,"cwd":"/work/alpha","uuid":"ua-4",
            "parentUuid":"ua-3","isSidechain":false,"timestamp":ts(3),
            "message":{"id":"msg_a2","role":"assistant","content":[
                {"type":"tool_use","id":"tu-bash-1","name":"Bash",
                 "input":{"command":"false"}}
            ]}
        })
        .to_string(),
        json!({
            "type":"user","sessionId":SESSION_A,"cwd":"/work/alpha","uuid":"ua-5",
            "parentUuid":"ua-4","isSidechain":false,"timestamp":ts(4),
            "message":{"role":"user","content":[{
                "type":"tool_result","tool_use_id":"tu-bash-1",
                "content":"command failed","is_error":true
            }]}
        })
        .to_string(),
        json!({
            "type":"assistant","sessionId":SESSION_A,"cwd":"/work/alpha","uuid":"ua-6",
            "parentUuid":"ua-5","isSidechain":false,"timestamp":ts(5),
            "message":{"id":"msg_a3","role":"assistant","content":[
                {"type":"text","text":"All done"}
            ]}
        })
        .to_string(),
        // Tolerated noise: malformed JSON, blank line, meta/compact/system/unknown rows.
        "this is not json {".to_string(),
        json!({
            "type":"user","sessionId":SESSION_A,"uuid":"ua-meta","isMeta":true,
            "timestamp":ts(6),
            "message":{"role":"user","content":"meta prompt"}
        })
        .to_string(),
        json!({
            "type":"user","sessionId":SESSION_A,"uuid":"ua-compact","isCompactSummary":true,
            "timestamp":ts(7),
            "message":{"role":"user","content":"compacted summary"}
        })
        .to_string(),
        json!({
            "type":"system","sessionId":SESSION_A,"uuid":"ua-sys","subtype":"stop_hook_summary",
            "timestamp":ts(8)
        })
        .to_string(),
        json!({"type":"queue-operation","sessionId":SESSION_A,"operation":"enqueue"}).to_string(),
    ];
    lines.join("\n") + "\n"
}

/// Beta transcript: file stem is the session id (no inline `sessionId`); has
/// its own summary title and a skipped sidechain pair.
fn beta_jsonl() -> String {
    [
        json!({"type":"summary","summary":"Beta title","leafUuid":"leaf-beta"}).to_string(),
        json!({
            "type":"user","uuid":"ub-1","cwd":"/work/beta","timestamp":ts(6),
            "message":{"role":"user","content":"hello beta"}
        })
        .to_string(),
        json!({
            "type":"assistant","uuid":"ub-2","cwd":"/work/beta","timestamp":ts(7),
            "message":{"id":"msg_b1","role":"assistant","content":[
                {"type":"text","text":"Beta answer"}
            ]}
        })
        .to_string(),
        json!({
            "type":"assistant","uuid":"ub-side","cwd":"/work/beta","isSidechain":true,
            "timestamp":ts(8),
            "message":{"id":"msg_bs","role":"assistant","content":[
                {"type":"text","text":"sidechain reply"}
            ]}
        })
        .to_string(),
        json!({
            "type":"user","uuid":"ub-side-u","cwd":"/work/beta","isSidechain":true,
            "timestamp":ts(9),
            "message":{"role":"user","content":"sidechain prompt"}
        })
        .to_string(),
    ]
    .join("\n")
        + "\n"
}

struct Fixture {
    root: TempClaudeRoot,
    alpha_path: PathBuf,
    beta_path: PathBuf,
}

fn write_fixtures() -> Fixture {
    let root = TempClaudeRoot::new();
    let alpha_path = root.write("-Users-test-alpha/transcript-a.jsonl", &alpha_jsonl());
    let beta_path = root.write(
        &format!("-Users-test-beta/{SESSION_B}.jsonl"),
        &beta_jsonl(),
    );
    // Non-jsonl files and subagent transcripts must be ignored / counted as skipped.
    root.write("-Users-test-alpha/readme.txt", "not a transcript");
    root.write(
        &format!("-Users-test-alpha/{SESSION_A}/subagents/agent-x.jsonl"),
        &json!({
            "type":"assistant","sessionId":SESSION_A,"uuid":"sub-agent-1","isSidechain":true,
            "timestamp":ts(10),
            "message":{"role":"assistant","content":[{"type":"text","text":"subagent"}]}
        })
        .to_string(),
    );
    Fixture {
        root,
        alpha_path,
        beta_path,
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
async fn imports_claude_transcripts_into_sessions_messages_and_replay_events_idempotently() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let fixture = write_fixtures();

    let report = import_claude_transcripts_async(fixture.root.path(), &db.url, false)
        .await
        .expect("first claude import");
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
        warnings.contains("malformed or non-JSON line(s) skipped"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("isMeta row(s) and 1 isCompactSummary row(s)"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("skipped 2 sidechain row(s)"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("ignored 2 non-conversation line(s)"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("skipped 1 subagent transcript file(s) under subagents/"),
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
    assert_eq!(sa.agent.as_deref(), Some("claude"));
    assert_eq!(sa.cwd.as_deref(), Some("/work/alpha"));
    assert_eq!(sa.title.as_deref(), Some("Alpha audit"));
    assert_eq!(sa.created_at, ts_ms(0));
    assert_eq!(sa.updated_at, ts_ms(5));
    assert_eq!(sa.epoch, 0);
    assert_eq!(sa.tag, None);
    assert_eq!(sa.model, None);
    assert_eq!(sa.machine_id, None);
    assert_eq!(
        sa.metadata,
        Some(json!({
            "flavor": "claude",
            "source": "claude-transcript",
            "file": fixture.alpha_path.display().to_string(),
        }))
    );

    let sb = db
        .store
        .get_session(SESSION_B)
        .await
        .unwrap()
        .expect("session B exists (id from file stem)");
    assert_eq!(sb.namespace, "default");
    assert_eq!(sb.agent.as_deref(), Some("claude"));
    assert_eq!(sb.cwd.as_deref(), Some("/work/beta"));
    assert_eq!(sb.title.as_deref(), Some("Beta title"));
    assert_eq!(sb.created_at, ts_ms(6));
    assert_eq!(sb.updated_at, ts_ms(7));
    assert_eq!(
        sb.metadata,
        Some(json!({
            "flavor": "claude",
            "source": "claude-transcript",
            "file": fixture.beta_path.display().to_string(),
        }))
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
    assert_eq!(msgs_a[0].local_id.as_deref(), Some("claude:ua-1"));
    assert_eq!(msgs_a[0].created_at, ts_ms(0));
    assert_eq!(msgs_a[1].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_a[1].content,
        json!({"type": "text", "text": "I will read the file"})
    );
    assert_eq!(msgs_a[1].local_id.as_deref(), Some("claude:ua-2"));
    assert_eq!(msgs_a[1].created_at, ts_ms(1));
    assert_eq!(msgs_a[2].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_a[2].content,
        json!({"type": "text", "text": "All done"})
    );
    assert_eq!(msgs_a[2].local_id.as_deref(), Some("claude:ua-6"));
    assert_eq!(msgs_a[2].created_at, ts_ms(5));

    let msgs_b = db.store.list_messages(SESSION_B, 500, None).await.unwrap();
    assert_eq!(msgs_b.len(), 2);
    assert_eq!(msgs_b.iter().map(|m| m.seq).collect::<Vec<_>>(), vec![1, 2]);
    assert_eq!(msgs_b[0].role.as_deref(), Some("user"));
    assert_eq!(
        msgs_b[0].content,
        json!({"type": "text", "text": "hello beta"})
    );
    assert_eq!(msgs_b[0].local_id.as_deref(), Some("claude:ub-1"));
    assert_eq!(msgs_b[0].created_at, ts_ms(6));
    assert_eq!(msgs_b[1].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_b[1].content,
        json!({"type": "text", "text": "Beta answer"})
    );
    assert_eq!(msgs_b[1].local_id.as_deref(), Some("claude:ub-2"));
    assert_eq!(msgs_b[1].created_at, ts_ms(7));

    // --- replay events ------------------------------------------------------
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
        assert_eq!(event.source.agent.as_deref(), Some("claude"));
        assert_eq!(event.source.backend.as_deref(), Some("claude-transcript"));
        assert_eq!(event.epoch, Some(0));
        assert_eq!(event.session_id, SESSION_A);
    }
    assert_eq!(
        page.events.iter().map(|e| e.timestamp).collect::<Vec<_>>(),
        vec![
            ts_ms(1),
            ts_ms(1),
            ts_ms(1),
            ts_ms(2),
            ts_ms(3),
            ts_ms(4),
            ts_ms(5),
        ]
    );

    let settled = &page.events[0];
    assert_eq!(
        settled.event_id,
        expected_event_id(SESSION_A, "ua-2", "message.settled")
    );
    assert_eq!(settled.source.native_item_id.as_deref(), Some("ua-2"));
    match &settled.payload {
        BerryEventPayload::MessageSettled {
            stream,
            item_id,
            final_text,
            supersedes_stream_id,
        } => {
            assert_eq!(stream.stream_id, "legacy-claude-ua-2");
            assert_eq!(stream.kind, StreamKind::Text);
            assert_eq!(item_id.as_deref(), Some("ua-2"));
            assert_eq!(final_text, "I will read the file");
            assert!(supersedes_stream_id.is_none());
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let thinking = &page.events[1];
    assert_eq!(
        thinking.event_id,
        expected_event_id(SESSION_A, "ua-2", "thinking.settled")
    );
    match &thinking.payload {
        BerryEventPayload::ThinkingSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "legacy-claude-ua-2-thinking");
            assert_eq!(stream.kind, StreamKind::Reasoning);
            assert_eq!(final_text, "alpha thinking");
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let tool_start = &page.events[2];
    assert_eq!(
        tool_start.event_id,
        expected_event_id(SESSION_A, "tu-read-1", "tool.started")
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

    let tool_done = &page.events[3];
    assert_eq!(
        tool_done.event_id,
        expected_event_id(SESSION_A, "tu-read-1", "tool.completed")
    );
    assert_eq!(tool_done.correlation_id.as_deref(), Some("tu-read-1"));
    match &tool_done.payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "tu-read-1");
            assert_eq!(tool.name.as_deref(), Some("Read"));
            assert_eq!(tool.kind, ToolKind::Read);
            assert_eq!(tool.status, ToolStatus::Completed);
            assert_eq!(tool.output, Some(Value::String("contents of a.txt".into())));
            assert!(tool.error.is_none());
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let bash_start = &page.events[4];
    assert_eq!(
        bash_start.event_id,
        expected_event_id(SESSION_A, "tu-bash-1", "tool.started")
    );
    match &bash_start.payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "tu-bash-1");
            assert_eq!(tool.name.as_deref(), Some("Bash"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.input, Some(json!({"command": "false"})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let bash_failed = &page.events[5];
    assert_eq!(
        bash_failed.event_id,
        expected_event_id(SESSION_A, "tu-bash-1", "tool.failed")
    );
    match &bash_failed.payload {
        BerryEventPayload::ToolFailed { tool } => {
            assert_eq!(tool.call_id, "tu-bash-1");
            assert_eq!(tool.name.as_deref(), Some("Bash"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::Failed);
            assert_eq!(tool.error.as_deref(), Some("command failed"));
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let last = &page.events[6];
    assert_eq!(
        last.event_id,
        expected_event_id(SESSION_A, "ua-6", "message.settled")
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
    assert_eq!(page_b.events[0].timestamp, ts_ms(7));
    assert_eq!(
        page_b.events[0].event_id,
        expected_event_id(SESSION_B, "ub-2", "message.settled")
    );
    match &page_b.events[0].payload {
        BerryEventPayload::MessageSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "legacy-claude-ub-2");
            assert_eq!(final_text, "Beta answer");
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    // --- second run: idempotent --------------------------------------------
    let report2 = import_claude_transcripts_async(fixture.root.path(), &db.url, false)
        .await
        .expect("second claude import");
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
    assert_eq!(sa_after.created_at, ts_ms(0));
    assert_eq!(sa_after.updated_at, ts_ms(5));
    assert_eq!(sa_after.title.as_deref(), Some("Alpha audit"));

    db.cleanup().await;
}

#[tokio::test]
async fn claude_dry_run_counts_transcripts_and_writes_nothing() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let fixture = write_fixtures();

    let report = import_claude_transcripts_async(fixture.root.path(), &db.url, true)
        .await
        .expect("dry run");
    assert!(report.dry_run);
    assert_eq!(report.files_total, Some(2));
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.messages_total, 5);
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
            .any(|w| w.contains("malformed or non-JSON")),
        "warnings: {:?}",
        report.warnings
    );

    // Dry run must not contact MySQL at all: an unreachable URL still works.
    let report_bogus = import_claude_transcripts_async(
        fixture.root.path(),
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
fn claude_sync_facade_imports_from_plain_thread() {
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

    let report = berry_importer::import_claude_transcripts(fixture.root.path(), &db.url, false)
        .expect("sync claude import");
    assert_eq!(report.sessions_created, 2);
    assert_eq!(report.messages_imported, 5);
    assert_eq!(report.events_created, 8);
    assert_eq!(report.events_deduplicated, 0);
    assert_eq!(rt.block_on(db.store.count_events(SESSION_A)).unwrap(), 7);
    assert_eq!(rt.block_on(db.store.count_events(SESSION_B)).unwrap(), 1);
    rt.block_on(db.cleanup());
}

#[tokio::test]
async fn claude_cli_subcommand_prints_json_report_and_honors_env() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let fixture = write_fixtures();
    let exe = env!("CARGO_BIN_EXE_berry-importer");

    // Positional flags.
    let output = std::process::Command::new(exe)
        .args([
            "claude",
            "--root",
            fixture.root.path().to_str().unwrap(),
            "--mysql",
            &db.url,
        ])
        .output()
        .expect("run berry-importer claude");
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
        .arg("claude")
        .env("BERRY_IMPORTER_CLAUDE_ROOT", fixture.root.path())
        .env(
            "BERRY_IMPORTER_MYSQL",
            "mysql://root:root@127.0.0.1:1/invalid",
        )
        .env("BERRY_IMPORTER_DRY_RUN", "1")
        .output()
        .expect("run berry-importer claude dry-run via env");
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

    // Missing root => exit code 1 with an error on stderr.
    let output = std::process::Command::new(exe)
        .args([
            "claude",
            "--root",
            "/definitely/not/here-claude",
            "--mysql",
            &db.url,
            "--dry-run",
        ])
        .output()
        .expect("run berry-importer missing claude root");
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("error:"));

    db.cleanup().await;
}
