//! Integration tests for the Codex local rollout transcript importer (K-05).
//!
//! Require `BERRY_TEST_MYSQL_URL` (e.g.
//! `mysql://root:root@127.0.0.1:33307/berry_test`); when unset every test
//! skips with a note. Each test creates and drops its own temporary database
//! and temporary rollout root directory.

mod common;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use berry_importer::ImportReport;
use berry_importer::claude_transcript::parse_timestamp_value;
use berry_importer::import_codex_transcripts_async;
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

fn ts_a(seconds: u32) -> String {
    format!("2026-06-27T19:27:{seconds:02}.000Z")
}

fn ts_b(seconds: u32) -> String {
    format!("2026-06-28T09:00:{seconds:02}.000Z")
}

fn ms(value: &str) -> i64 {
    parse_timestamp_value(&json!(value)).unwrap()
}

fn ts_a_ms(seconds: u32) -> i64 {
    ms(&ts_a(seconds))
}

fn ts_b_ms(seconds: u32) -> i64 {
    ms(&ts_b(seconds))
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

fn row(seconds: u32, stamp: fn(u32) -> String, value: Value) -> Value {
    let mut object = value.as_object().cloned().unwrap();
    object.insert("timestamp".to_string(), json!(stamp(seconds)));
    Value::Object(object)
}

fn row_a(seconds: u32, value: Value) -> Value {
    row(seconds, ts_a, value)
}

fn row_b(seconds: u32, value: Value) -> Value {
    row(seconds, ts_b, value)
}

static ROOT_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Temporary Codex `sessions/` root directory. Removed on drop.
struct TempCodexRoot {
    path: PathBuf,
}

impl TempCodexRoot {
    fn new() -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|dur| dur.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "berry-importer-codex-it-{}-{:x}-{:x}",
            std::process::id(),
            nanos,
            ROOT_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).expect("create temp codex root");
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

impl Drop for TempCodexRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// Alpha rollout: session_meta + turn_context + injected/mirrored messages +
/// reasoning + exec_command tool pair + apply_patch failure + token_count +
/// ignored lifecycle rows + malformed line + unknown top-level type.
fn alpha_jsonl() -> String {
    let rows = vec![
        row_a(
            0,
            json!({"type":"session_meta","payload":{
                "id":SESSION_A,"cwd":"/work/alpha",
                "originator":"codex_cli_rs","cli_version":"0.107.0","source":"cli"
            }}),
        ),
        row_a(
            0,
            json!({"type":"turn_context","payload":{
                "turn_id":"turn-a","cwd":"/work/alpha","model":"gpt-5.3-codex",
                "approval_policy":"on-request"
            }}),
        ),
        row_a(
            0,
            json!({"type":"response_item","payload":{
                "type":"message","role":"user",
                "content":[{"type":"input_text","text":"# AGENTS.md instructions for /work/alpha\n<INSTRUCTIONS>x</INSTRUCTIONS>"}]
            }}),
        ),
        row_a(
            0,
            json!({"type":"response_item","payload":{
                "type":"message","role":"user","id":"msg-u-alpha",
                "content":[{"type":"input_text","text":"hello alpha"}]
            }}),
        ),
        row_a(
            0,
            json!({"type":"event_msg","payload":{
                "type":"user_message","message":"hello alpha","images":[]
            }}),
        ),
        row_a(
            1,
            json!({"type":"response_item","payload":{
                "type":"reasoning",
                "summary":[{"type":"summary_text","text":"alpha thinking"}],
                "content":null,"encrypted_content":"x"
            }}),
        ),
        row_a(
            1,
            json!({"type":"event_msg","payload":{
                "type":"agent_message","message":"I will read the file","phase":"commentary"
            }}),
        ),
        row_a(
            1,
            json!({"type":"response_item","payload":{
                "type":"message","role":"assistant","id":"msg-a-alpha",
                "content":[{"type":"output_text","text":"I will read the file"}]
            }}),
        ),
        row_a(
            2,
            json!({"type":"response_item","payload":{
                "type":"function_call","name":"exec_command",
                "arguments":"{\"cmd\":\"cat a.txt\"}","call_id":"call-read-1"
            }}),
        ),
        row_a(
            2,
            json!({"type":"response_item","payload":{
                "type":"function_call_output","call_id":"call-read-1",
                "output":"Process exited with code 0\nOutput:\ncontents of a.txt"
            }}),
        ),
        row_a(
            3,
            json!({"type":"response_item","payload":{
                "type":"function_call","name":"apply_patch",
                "arguments":"{\"patch\":\"...\"}","call_id":"call-patch-1"
            }}),
        ),
        row_a(
            3,
            json!({"type":"response_item","payload":{
                "type":"function_call_output","call_id":"call-patch-1",
                "output":"{\"output\":\"Failed\",\"metadata\":{\"exit_code\":1}}"
            }}),
        ),
        row_a(
            4,
            json!({"type":"event_msg","payload":{
                "type":"token_count",
                "info":{
                    "last_token_usage":{
                        "input_tokens":100,"cached_input_tokens":80,"output_tokens":10,
                        "reasoning_output_tokens":4,"total_tokens":110
                    },
                    "total_token_usage":{
                        "input_tokens":500,"cached_input_tokens":400,"output_tokens":50,
                        "reasoning_output_tokens":20,"total_tokens":550
                    },
                    "model_context_window":258400
                }
            }}),
        ),
        row_a(
            4,
            json!({"type":"event_msg","payload":{
                "type":"task_started","turn_id":"turn-a","model_context_window":258400
            }}),
        ),
        row_a(
            5,
            json!({"type":"event_msg","payload":{
                "type":"task_complete","turn_id":"turn-a","last_agent_message":"All done"
            }}),
        ),
        row_a(
            5,
            json!({"type":"response_item","payload":{
                "type":"message","role":"assistant","id":"msg-a-final",
                "content":[{"type":"output_text","text":"All done"}]
            }}),
        ),
    ];
    let mut lines: Vec<String> = rows.iter().map(|v| v.to_string()).collect();
    lines.push("this is not json {".to_string());
    lines.push(row_a(5, json!({"type":"weird_top","payload":{}})).to_string());
    lines.join("\n") + "\n"
}

/// Beta rollout: session_meta + turn_context (model only) + mirrored user and
/// assistant pairs (response_item assistant arrives first) + read_file tool
/// pair + token_count with null info.
fn beta_jsonl() -> String {
    let rows = vec![
        row_b(
            6,
            json!({"type":"session_meta","payload":{
                "id":SESSION_B,"cwd":"/work/beta",
                "originator":"codex_cli_rs","cli_version":"0.107.0","source":"vscode"
            }}),
        ),
        row_b(
            7,
            json!({"type":"turn_context","payload":{
                "turn_id":"turn-b","model":"gpt-5.4"
            }}),
        ),
        row_b(
            7,
            json!({"type":"event_msg","payload":{
                "type":"user_message","message":"hello beta"
            }}),
        ),
        row_b(
            7,
            json!({"type":"response_item","payload":{
                "type":"message","role":"user","id":"msg-u-beta",
                "content":[{"type":"input_text","text":"hello beta"}]
            }}),
        ),
        row_b(
            8,
            json!({"type":"response_item","payload":{
                "type":"message","role":"assistant","id":"msg-a-beta",
                "content":[{"type":"output_text","text":"Beta answer"}]
            }}),
        ),
        row_b(
            8,
            json!({"type":"event_msg","payload":{
                "type":"agent_message","message":"Beta answer"
            }}),
        ),
        row_b(
            8,
            json!({"type":"response_item","payload":{
                "type":"function_call","name":"read_file",
                "arguments":"{\"path\":\"b.txt\"}","call_id":"call-b-1"
            }}),
        ),
        row_b(
            8,
            json!({"type":"response_item","payload":{
                "type":"function_call_output","call_id":"call-b-1","output":"b body"
            }}),
        ),
        row_b(
            9,
            json!({"type":"event_msg","payload":{"type":"token_count","info":null}}),
        ),
    ];
    rows.iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join("\n")
        + "\n"
}

struct Fixture {
    root: TempCodexRoot,
    alpha_path: PathBuf,
    beta_path: PathBuf,
}

fn write_fixtures() -> Fixture {
    let root = TempCodexRoot::new();
    let alpha_path = root.write(
        &format!("2026/06/27/rollout-2026-06-27T19-27-44-{SESSION_A}.jsonl"),
        &alpha_jsonl(),
    );
    let beta_path = root.write(
        &format!("2026/06/28/rollout-2026-06-28T09-00-00-{SESSION_B}.jsonl"),
        &beta_jsonl(),
    );
    // Non-jsonl files must be ignored by the scanner.
    root.write("2026/06/28/notes.txt", "not a transcript");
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
async fn imports_codex_transcripts_into_sessions_messages_and_replay_events_idempotently() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let fixture = write_fixtures();

    let report = import_codex_transcripts_async(fixture.root.path(), &db.url, false)
        .await
        .expect("first codex import");
    assert_eq!(report.files_total, Some(2));
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.sessions_created, 2);
    assert_eq!(report.sessions_existing, 0);
    assert_eq!(report.messages_total, 5);
    assert_eq!(report.messages_imported, 5);
    assert_eq!(report.messages_skipped, 0);
    assert_eq!(report.events_created, 11);
    assert_eq!(report.events_deduplicated, 0);
    assert!(!report.dry_run);
    let warnings = report.warnings.join("\n");
    assert!(
        warnings.contains("collapsed 2 mirrored event_msg/response_item duplicate message(s)"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("malformed or non-JSON line(s) skipped"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("ignored 1 non-conversation line(s) (types: weird_top=1)"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("skipped 1 token_count row(s) with null/empty info"),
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
    assert_eq!(sa.agent.as_deref(), Some("codex"));
    assert_eq!(sa.cwd.as_deref(), Some("/work/alpha"));
    assert_eq!(sa.model.as_deref(), Some("gpt-5.3-codex"));
    assert_eq!(sa.title.as_deref(), Some("hello alpha"));
    assert_eq!(sa.created_at, ts_a_ms(0));
    assert_eq!(sa.updated_at, ts_a_ms(5));
    assert_eq!(sa.epoch, 0);
    assert_eq!(sa.tag, None);
    assert_eq!(sa.machine_id, None);
    assert_eq!(
        sa.metadata,
        Some(json!({
            "flavor": "codex",
            "source": "codex-transcript",
            "originator": "codex_cli_rs",
            "cli_version": "0.107.0",
            "file": fixture.alpha_path.display().to_string(),
        }))
    );

    let sb = db
        .store
        .get_session(SESSION_B)
        .await
        .unwrap()
        .expect("session B exists");
    assert_eq!(sb.namespace, "default");
    assert_eq!(sb.agent.as_deref(), Some("codex"));
    assert_eq!(sb.cwd.as_deref(), Some("/work/beta"));
    assert_eq!(sb.model.as_deref(), Some("gpt-5.4"));
    assert_eq!(sb.title.as_deref(), Some("hello beta"));
    assert_eq!(sb.created_at, ts_b_ms(6));
    assert_eq!(sb.updated_at, ts_b_ms(9));
    assert_eq!(
        sb.metadata,
        Some(json!({
            "flavor": "codex",
            "source": "codex-transcript",
            "originator": "codex_cli_rs",
            "cli_version": "0.107.0",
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
    assert_eq!(msgs_a[0].local_id.as_deref(), Some("codex:line-5"));
    assert_eq!(msgs_a[0].created_at, ts_a_ms(0));
    assert_eq!(msgs_a[1].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_a[1].content,
        json!({"type": "text", "text": "I will read the file"})
    );
    assert_eq!(msgs_a[1].local_id.as_deref(), Some("codex:line-7"));
    assert_eq!(msgs_a[1].created_at, ts_a_ms(1));
    assert_eq!(msgs_a[2].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_a[2].content,
        json!({"type": "text", "text": "All done"})
    );
    assert_eq!(msgs_a[2].local_id.as_deref(), Some("codex:msg-a-final"));
    assert_eq!(msgs_a[2].created_at, ts_a_ms(5));

    let msgs_b = db.store.list_messages(SESSION_B, 500, None).await.unwrap();
    assert_eq!(msgs_b.len(), 2);
    assert_eq!(msgs_b.iter().map(|m| m.seq).collect::<Vec<_>>(), vec![1, 2]);
    assert_eq!(msgs_b[0].role.as_deref(), Some("user"));
    assert_eq!(
        msgs_b[0].content,
        json!({"type": "text", "text": "hello beta"})
    );
    assert_eq!(msgs_b[0].local_id.as_deref(), Some("codex:line-3"));
    assert_eq!(msgs_b[0].created_at, ts_b_ms(7));
    assert_eq!(msgs_b[1].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_b[1].content,
        json!({"type": "text", "text": "Beta answer"})
    );
    assert_eq!(msgs_b[1].local_id.as_deref(), Some("codex:msg-a-beta"));
    assert_eq!(msgs_b[1].created_at, ts_b_ms(8));

    // --- replay events ------------------------------------------------------
    assert_eq!(db.store.count_events(SESSION_A).await.unwrap(), 8);
    assert_eq!(db.store.count_events(SESSION_B).await.unwrap(), 3);

    let page = db.store.list_events(SESSION_A, None, 500).await.unwrap();
    assert_eq!(page.kind, EventBatchKind::Events);
    assert_eq!(page.events.len(), 8);
    assert!(!page.has_more);
    assert_eq!(
        page.events
            .iter()
            .map(|event| event.seq.unwrap())
            .collect::<Vec<_>>(),
        vec![1, 2, 3, 4, 5, 6, 7, 8]
    );
    let types: Vec<&str> = page.events.iter().map(|e| e.event_type()).collect();
    assert_eq!(
        types,
        vec![
            "thinking.settled",
            "message.settled",
            "tool.started",
            "tool.completed",
            "tool.started",
            "tool.failed",
            "usage.updated",
            "message.settled",
        ]
    );
    for event in &page.events {
        assert_eq!(event.origin, Some(Origin::Replay));
        assert_eq!(event.channel, Channel::Transcript);
        assert_eq!(event.source.kind, SourceKind::Agent);
        assert_eq!(event.source.agent.as_deref(), Some("codex"));
        assert_eq!(event.source.backend.as_deref(), Some("codex-transcript"));
        assert_eq!(event.epoch, Some(0));
        assert_eq!(event.session_id, SESSION_A);
    }
    assert_eq!(
        page.events.iter().map(|e| e.timestamp).collect::<Vec<_>>(),
        vec![
            ts_a_ms(1),
            ts_a_ms(1),
            ts_a_ms(2),
            ts_a_ms(2),
            ts_a_ms(3),
            ts_a_ms(3),
            ts_a_ms(4),
            ts_a_ms(5),
        ]
    );

    let thinking = &page.events[0];
    assert_eq!(
        thinking.event_id,
        expected_event_id(SESSION_A, "line-6", "thinking.settled")
    );
    assert_eq!(thinking.source.native_item_id.as_deref(), Some("line-6"));
    match &thinking.payload {
        BerryEventPayload::ThinkingSettled {
            stream,
            item_id,
            final_text,
            supersedes_stream_id,
        } => {
            assert_eq!(stream.stream_id, "legacy-codex-line-6-thinking");
            assert_eq!(stream.kind, StreamKind::Reasoning);
            assert_eq!(item_id.as_deref(), Some("line-6"));
            assert_eq!(final_text, "alpha thinking");
            assert!(supersedes_stream_id.is_none());
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let settled = &page.events[1];
    assert_eq!(
        settled.event_id,
        expected_event_id(SESSION_A, "line-7", "message.settled")
    );
    assert_eq!(settled.source.native_item_id.as_deref(), Some("line-7"));
    match &settled.payload {
        BerryEventPayload::MessageSettled {
            stream,
            item_id,
            final_text,
            supersedes_stream_id,
        } => {
            assert_eq!(stream.stream_id, "legacy-codex-line-7");
            assert_eq!(stream.kind, StreamKind::Text);
            assert_eq!(item_id.as_deref(), Some("line-7"));
            assert_eq!(final_text, "I will read the file");
            assert!(supersedes_stream_id.is_none());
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
            assert_eq!(tool.native_call_id.as_deref(), Some("call-read-1"));
            assert_eq!(tool.name.as_deref(), Some("exec_command"));
            assert_eq!(tool.native_name.as_deref(), Some("exec_command"));
            assert_eq!(tool.title.as_deref(), Some("exec_command"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(tool.input, Some(json!({"cmd": "cat a.txt"})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let tool_done = &page.events[3];
    assert_eq!(
        tool_done.event_id,
        expected_event_id(SESSION_A, "call-read-1", "tool.completed")
    );
    assert_eq!(tool_done.correlation_id.as_deref(), Some("call-read-1"));
    match &tool_done.payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "call-read-1");
            assert_eq!(tool.name.as_deref(), Some("exec_command"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::Completed);
            assert_eq!(
                tool.output,
                Some(json!(
                    "Process exited with code 0\nOutput:\ncontents of a.txt"
                ))
            );
            assert!(tool.error.is_none());
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let patch_start = &page.events[4];
    assert_eq!(
        patch_start.event_id,
        expected_event_id(SESSION_A, "call-patch-1", "tool.started")
    );
    match &patch_start.payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-patch-1");
            assert_eq!(tool.name.as_deref(), Some("apply_patch"));
            assert_eq!(tool.kind, ToolKind::Edit);
            assert_eq!(tool.input, Some(json!({"patch": "..."})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let failed_raw = "{\"output\":\"Failed\",\"metadata\":{\"exit_code\":1}}";
    let patch_failed = &page.events[5];
    assert_eq!(
        patch_failed.event_id,
        expected_event_id(SESSION_A, "call-patch-1", "tool.failed")
    );
    match &patch_failed.payload {
        BerryEventPayload::ToolFailed { tool } => {
            assert_eq!(tool.call_id, "call-patch-1");
            assert_eq!(tool.name.as_deref(), Some("apply_patch"));
            assert_eq!(tool.kind, ToolKind::Edit);
            assert_eq!(tool.status, ToolStatus::Failed);
            assert_eq!(tool.output, Some(json!(failed_raw)));
            assert_eq!(tool.error.as_deref(), Some(failed_raw));
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let usage_event = &page.events[6];
    assert_eq!(
        usage_event.event_id,
        expected_event_id(SESSION_A, "line-13", "usage.updated")
    );
    assert_eq!(
        usage_event.source.native_item_id.as_deref(),
        Some("line-13")
    );
    match &usage_event.payload {
        BerryEventPayload::UsageUpdated { usage } => {
            assert_eq!(usage.input_tokens, 100);
            assert_eq!(usage.output_tokens, 10);
            assert_eq!(usage.total_tokens, Some(110));
            assert_eq!(usage.thought_tokens, Some(4));
            assert_eq!(usage.cache_read_tokens, Some(80));
            assert_eq!(usage.cache_creation_tokens, None);
            assert_eq!(usage.context_tokens, Some(100));
            assert_eq!(usage.context_window, Some(258_400));
            assert_eq!(usage.model.as_deref(), Some("gpt-5.3-codex"));
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let last = &page.events[7];
    assert_eq!(
        last.event_id,
        expected_event_id(SESSION_A, "msg-a-final", "message.settled")
    );
    assert_eq!(last.source.native_item_id.as_deref(), Some("msg-a-final"));
    match &last.payload {
        BerryEventPayload::MessageSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "legacy-codex-msg-a-final");
            assert_eq!(final_text, "All done");
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    let page_b = db.store.list_events(SESSION_B, None, 500).await.unwrap();
    assert_eq!(page_b.events.len(), 3);
    assert_eq!(
        page_b
            .events
            .iter()
            .map(|event| event.seq.unwrap())
            .collect::<Vec<_>>(),
        vec![1, 2, 3]
    );
    assert_eq!(
        page_b
            .events
            .iter()
            .map(|e| e.event_type())
            .collect::<Vec<_>>(),
        vec!["message.settled", "tool.started", "tool.completed"]
    );
    assert_eq!(
        page_b
            .events
            .iter()
            .map(|e| e.timestamp)
            .collect::<Vec<_>>(),
        vec![ts_b_ms(8), ts_b_ms(8), ts_b_ms(8)]
    );
    for event in &page_b.events {
        assert_eq!(event.origin, Some(Origin::Replay));
        assert_eq!(event.source.agent.as_deref(), Some("codex"));
        assert_eq!(event.source.backend.as_deref(), Some("codex-transcript"));
        assert_eq!(event.session_id, SESSION_B);
    }
    assert_eq!(
        page_b.events[0].event_id,
        expected_event_id(SESSION_B, "msg-a-beta", "message.settled")
    );
    assert_eq!(
        page_b.events[1].event_id,
        expected_event_id(SESSION_B, "call-b-1", "tool.started")
    );
    assert_eq!(
        page_b.events[2].event_id,
        expected_event_id(SESSION_B, "call-b-1", "tool.completed")
    );
    match &page_b.events[0].payload {
        BerryEventPayload::MessageSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "legacy-codex-msg-a-beta");
            assert_eq!(final_text, "Beta answer");
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page_b.events[1].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-b-1");
            assert_eq!(tool.name.as_deref(), Some("read_file"));
            assert_eq!(tool.kind, ToolKind::Read);
            assert_eq!(tool.input, Some(json!({"path": "b.txt"})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page_b.events[2].payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "call-b-1");
            assert_eq!(tool.kind, ToolKind::Read);
            assert_eq!(tool.output, Some(json!("b body")));
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    // --- second run: idempotent --------------------------------------------
    let report2 = import_codex_transcripts_async(fixture.root.path(), &db.url, false)
        .await
        .expect("second codex import");
    assert_eq!(report2.files_total, Some(2));
    assert_eq!(report2.sessions_total, 2);
    assert_eq!(report2.sessions_created, 0);
    assert_eq!(report2.sessions_existing, 2);
    assert_eq!(report2.messages_total, 5);
    assert_eq!(report2.messages_imported, 5);
    assert_eq!(report2.messages_skipped, 0);
    assert_eq!(report2.events_created, 0);
    assert_eq!(report2.events_deduplicated, 11);
    assert!(!report2.dry_run);

    assert_eq!(db.store.count_events(SESSION_A).await.unwrap(), 8);
    assert_eq!(db.store.count_events(SESSION_B).await.unwrap(), 3);
    let msgs_a_after = db.store.list_messages(SESSION_A, 500, None).await.unwrap();
    assert_eq!(msgs_a_after.len(), 3);
    assert_eq!(msgs_a_after.len(), msgs_a.len());
    let msgs_b_after = db.store.list_messages(SESSION_B, 500, None).await.unwrap();
    assert_eq!(msgs_b_after.len(), 2);
    assert_eq!(msgs_b_after.len(), msgs_b.len());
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
    assert_eq!(sa_after.created_at, ts_a_ms(0));
    assert_eq!(sa_after.updated_at, ts_a_ms(5));
    assert_eq!(sa_after.title.as_deref(), Some("hello alpha"));

    db.cleanup().await;
}

#[tokio::test]
async fn codex_dry_run_counts_transcripts_and_writes_nothing() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let fixture = write_fixtures();

    let report = import_codex_transcripts_async(fixture.root.path(), &db.url, true)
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
    let report_bogus = import_codex_transcripts_async(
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
fn codex_sync_facade_imports_from_plain_thread() {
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

    let report = berry_importer::import_codex_transcripts(fixture.root.path(), &db.url, false)
        .expect("sync codex import");
    assert_eq!(report.sessions_created, 2);
    assert_eq!(report.messages_imported, 5);
    assert_eq!(report.events_created, 11);
    assert_eq!(report.events_deduplicated, 0);
    assert_eq!(rt.block_on(db.store.count_events(SESSION_A)).unwrap(), 8);
    assert_eq!(rt.block_on(db.store.count_events(SESSION_B)).unwrap(), 3);
    rt.block_on(db.cleanup());
}

#[tokio::test]
async fn codex_cli_subcommand_prints_json_report_and_honors_env() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let fixture = write_fixtures();
    let exe = env!("CARGO_BIN_EXE_berry-importer");

    // Positional flags.
    let output = std::process::Command::new(exe)
        .args([
            "codex",
            "--root",
            fixture.root.path().to_str().unwrap(),
            "--mysql",
            &db.url,
        ])
        .output()
        .expect("run berry-importer codex");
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
    assert_eq!(report.events_created, 11);
    assert_eq!(report.events_deduplicated, 0);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("warning:"), "stderr: {stderr}");

    // Env overrides + dry-run needs no MySQL connection.
    let output = std::process::Command::new(exe)
        .arg("codex")
        .env("BERRY_IMPORTER_CODEX_ROOT", fixture.root.path())
        .env(
            "BERRY_IMPORTER_MYSQL",
            "mysql://root:root@127.0.0.1:1/invalid",
        )
        .env("BERRY_IMPORTER_DRY_RUN", "1")
        .output()
        .expect("run berry-importer codex dry-run via env");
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
            "codex",
            "--root",
            "/definitely/not/here-codex",
            "--mysql",
            &db.url,
            "--dry-run",
        ])
        .output()
        .expect("run berry-importer missing codex root");
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("error:"));

    db.cleanup().await;
}
