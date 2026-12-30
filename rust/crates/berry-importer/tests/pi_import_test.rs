//! Integration tests for the Pi local session importer (K-05 third slice:
//! Parity K-05).
//!
//! Require `BERRY_TEST_MYSQL_URL` (e.g.
//! `mysql://root:root@127.0.0.1:33307/berry_test`); when unset every test
//! skips with a note. Each test creates and drops its own temporary database
//! and temporary Pi sessions root (`*.jsonl` files under project buckets).

mod common;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use berry_importer::ImportReport;
use berry_importer::claude_transcript::parse_timestamp_value;
use berry_importer::import_pi_transcripts_async;
use berry_importer::pi_transcript::{PI_AGENT, PI_BACKEND};
use berry_protocol::{
    BerryEventPayload, Channel, EventBatchKind, EventIdInput, Origin, SourceKind, StreamKind,
    ToolKind, ToolStatus, derive_event_id,
};
use common::{TempDb, base_url};
use serde_json::{Value, json};
use sqlx::Row;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

const SESSION_A: &str = "pi-alpha-11111111";
const SESSION_B: &str = "pi-beta-22222222";

fn ts(seconds: u32) -> String {
    format!("2026-08-04T01:00:{seconds:02}.000Z")
}

fn ts_b(seconds: u32) -> String {
    format!("2026-08-05T02:00:{seconds:02}.000Z")
}

fn iso_ms(value: &str) -> i64 {
    parse_timestamp_value(&json!(value)).expect("parse iso timestamp")
}

fn ts_ms(seconds: u32) -> i64 {
    iso_ms(&ts(seconds))
}

fn ts_b_ms(seconds: u32) -> i64 {
    iso_ms(&ts_b(seconds))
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

/// Temporary Pi sessions root directory. Removed on drop.
struct TempPiRoot {
    path: PathBuf,
}

impl TempPiRoot {
    fn new() -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|dur| dur.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "berry-importer-pi-it-{}-{:x}-{:x}",
            std::process::id(),
            nanos,
            ROOT_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).expect("create temp pi root");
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

impl Drop for TempPiRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn jsonl(rows: &[Value], trailing: &str) -> String {
    let mut content = rows
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    content.push('\n');
    content.push_str(trailing);
    content
}

/// Alpha session:
/// * header + model_change + thinking_level_change + session_info;
/// * user text, an abandoned branch (off the active leaf ancestry),
/// * assistant thinking/text/toolCall + usage,
/// * toolResult success + failing bash toolResult,
/// * streaming-free assistant text, a zero-usage assistant turn,
/// * bashExecution success, visible custom_message, compaction,
/// * a label entry on the active path and malformed/blank trailing lines.
fn alpha_jsonl() -> String {
    let rows = vec![
        json!({"type":"session","version":3,"id":SESSION_A,
               "timestamp":ts(0),"cwd":"/work/alpha"}),
        json!({"type":"model_change","id":"ma0","parentId":null,
               "timestamp":ts(0),"provider":"newapi","modelId":"gpt-5.6"}),
        json!({"type":"thinking_level_change","id":"ta0","parentId":"ma0",
               "timestamp":ts(0),"thinkingLevel":"high"}),
        json!({"type":"message","id":"ua1","parentId":"ta0","timestamp":ts(1),
               "message":{"role":"user","content":[{"type":"text","text":"hello pi alpha"}]}}),
        json!({"type":"message","id":"ob1","parentId":"ua1","timestamp":ts(1),
               "message":{"role":"assistant","content":[{"type":"text","text":"old branch"}]}}),
        json!({"type":"message","id":"aa1","parentId":"ua1","timestamp":ts(2),
               "message":{"role":"assistant","model":"gpt-5.6","content":[
                   {"type":"thinking","thinking":"alpha thinking"},
                   {"type":"text","text":"alpha answer"},
                   {"type":"toolCall","id":"call-read-1","name":"read",
                    "arguments":{"path":"a.txt"}}
               ],"usage":{"input":100,"output":20,"cacheRead":50,"cacheWrite":10,
                          "totalTokens":180}}}),
        json!({"type":"message","id":"tr1","parentId":"aa1","timestamp":ts(3),
               "message":{"role":"toolResult","toolCallId":"call-read-1","toolName":"read",
                          "content":[{"type":"text","text":"contents of a.txt"}],
                          "isError":false}}),
        json!({"type":"message","id":"aa2","parentId":"tr1","timestamp":ts(4),
               "message":{"role":"assistant","model":"gpt-5.6","content":[
                   {"type":"toolCall","id":"call-bash-1","name":"bash",
                    "arguments":{"command":"false"}}
               ],"usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,
                          "totalTokens":0}}}),
        json!({"type":"message","id":"tr2","parentId":"aa2","timestamp":ts(5),
               "message":{"role":"toolResult","toolCallId":"call-bash-1","toolName":"bash",
                          "content":[{"type":"text","text":"command failed"}],
                          "isError":true}}),
        json!({"type":"message","id":"aa3","parentId":"tr2","timestamp":ts(6),
        "message":{"role":"assistant","model":"gpt-5.6","content":[
            {"type":"text","text":"All done"}
        ]}}),
        json!({"type":"bashExecution","id":"bash1","parentId":"aa3","timestamp":ts(7),
               "command":"ls","output":"a.txt","exitCode":0}),
        json!({"type":"custom_message","id":"cm1","parentId":"bash1","timestamp":ts(8),
               "display":true,"customType":"notice","content":"visible note"}),
        json!({"type":"compaction","id":"cp1","parentId":"cm1","timestamp":ts(9),
               "summary":"alpha compaction"}),
        json!({"type":"session_info","id":"si1","parentId":"cp1","timestamp":ts(10),
               "name":"Alpha Pi session"}),
        json!({"type":"label","id":"lb1","parentId":"si1","timestamp":ts(11),
               "label":"x"}),
    ];
    jsonl(&rows, "{broken\n\n")
}

/// Beta session: simplest conversation (user string + assistant text + usage)
/// with the title falling back to the first user text.
fn beta_jsonl() -> String {
    let rows = vec![
        json!({"type":"session","version":3,"id":SESSION_B,
               "timestamp":ts_b(0),"cwd":"/work/beta"}),
        json!({"type":"message","id":"ub1","parentId":null,"timestamp":ts_b(1),
               "message":{"role":"user","content":"hello pi beta"}}),
        json!({"type":"message","id":"ab1","parentId":"ub1","timestamp":ts_b(2),
               "message":{"role":"assistant","model":"glm-5.3","content":[
                   {"type":"text","text":"Beta answer"}
               ],"usage":{"input":40,"output":8,"totalTokens":50}}}),
    ];
    jsonl(&rows, "")
}

struct Fixture {
    root: TempPiRoot,
    alpha_path: PathBuf,
    beta_path: PathBuf,
}

fn write_fixtures() -> Fixture {
    let root = TempPiRoot::new();
    let alpha_path = root.write(
        "--work-alpha--/2026-08-04T01-00-00-000Z_alpha.jsonl",
        &alpha_jsonl(),
    );
    let beta_path = root.write(
        "--work-beta--/2026-08-05T02-00-00-000Z_beta.jsonl",
        &beta_jsonl(),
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

const EXPECTED_EVENT_TYPES_A: [&str; 12] = [
    "thinking.settled",
    "message.settled",
    "tool.started",
    "usage.updated",
    "tool.completed",
    "tool.started",
    "tool.failed",
    "message.settled",
    "tool.started",
    "tool.completed",
    "message.settled",
    "context.compaction.summary",
];

const EXPECTED_NATIVE_ITEMS_A: [&str; 12] = [
    "aa1:0",
    "aa1:1",
    "call-read-1",
    "aa1:usage",
    "call-read-1",
    "call-bash-1",
    "call-bash-1",
    "aa3:0",
    "pi-bash-bash1",
    "pi-bash-bash1",
    "cm1:custom_message",
    "cp1:compaction",
];

fn expected_timestamps_a() -> Vec<i64> {
    let t0 = ts_ms(0);
    [2, 2, 2, 2, 3, 4, 5, 6, 7, 7, 8, 9]
        .into_iter()
        .map(|seconds| t0 + seconds * 1000)
        .collect()
}

#[tokio::test]
async fn imports_pi_sessions_into_sessions_messages_and_replay_events_idempotently() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let fixture = write_fixtures();

    let report = import_pi_transcripts_async(fixture.root.path(), &db.url, false)
        .await
        .expect("first pi import");
    assert_eq!(report.files_total, Some(2));
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.sessions_created, 2);
    assert_eq!(report.sessions_existing, 0);
    assert_eq!(report.messages_total, 6);
    assert_eq!(report.messages_imported, 6);
    assert_eq!(report.messages_skipped, 0);
    assert_eq!(report.events_created, 14);
    assert_eq!(report.events_deduplicated, 0);
    assert!(!report.dry_run);
    let warnings = report.warnings.join("\n");
    assert!(
        warnings.contains("1 malformed or non-JSON line(s) skipped (first at line 16)"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("skipped 1 Pi entries not on the active leaf branch"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("ignored 1 non-conversation entry(s) (types: label=1)"),
        "warnings: {warnings}"
    );
    assert!(
        warnings.contains("skipped 1 assistant usage record(s) with zero usage"),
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
    assert_eq!(sa.agent.as_deref(), Some(PI_AGENT));
    assert_eq!(sa.cwd.as_deref(), Some("/work/alpha"));
    assert_eq!(sa.model.as_deref(), Some("gpt-5.6"));
    assert_eq!(sa.title.as_deref(), Some("Alpha Pi session"));
    assert_eq!(sa.created_at, ts_ms(0));
    assert_eq!(sa.updated_at, ts_ms(11));
    assert_eq!(sa.epoch, 0);
    assert_eq!(sa.tag, None);
    assert_eq!(sa.machine_id, None);
    assert_eq!(
        sa.metadata,
        Some(json!({
            "flavor": "pi",
            "source": PI_BACKEND,
            "piSessionId": SESSION_A,
            "file": fixture.alpha_path.display().to_string(),
            "thinkingLevel": "high",
            "leafEntryId": "lb1",
        }))
    );

    let sb = db
        .store
        .get_session(SESSION_B)
        .await
        .unwrap()
        .expect("session B exists");
    assert_eq!(sb.namespace, "default");
    assert_eq!(sb.agent.as_deref(), Some("pi"));
    assert_eq!(sb.cwd.as_deref(), Some("/work/beta"));
    assert_eq!(sb.model.as_deref(), Some("glm-5.3"));
    assert_eq!(sb.title.as_deref(), Some("hello pi beta"));
    assert_eq!(sb.created_at, ts_b_ms(0));
    assert_eq!(sb.updated_at, ts_b_ms(2));
    assert_eq!(sb.epoch, 0);
    assert_eq!(sb.tag, None);
    assert_eq!(sb.machine_id, None);
    assert_eq!(
        sb.metadata,
        Some(json!({
            "flavor": "pi",
            "source": PI_BACKEND,
            "piSessionId": SESSION_B,
            "file": fixture.beta_path.display().to_string(),
            "leafEntryId": "ab1",
        }))
    );

    // --- message projections ------------------------------------------------
    let msgs_a = db.store.list_messages(SESSION_A, 500, None).await.unwrap();
    assert_eq!(msgs_a.len(), 4);
    assert_eq!(
        msgs_a.iter().map(|m| m.seq).collect::<Vec<_>>(),
        vec![1, 2, 3, 4]
    );
    assert_eq!(msgs_a[0].role.as_deref(), Some("user"));
    assert_eq!(
        msgs_a[0].content,
        json!({"type": "text", "text": "hello pi alpha"})
    );
    assert_eq!(
        msgs_a[0].local_id.as_deref(),
        Some("pi:pi-alpha-11111111:ua1:user")
    );
    assert_eq!(msgs_a[0].created_at, ts_ms(1));
    assert!(msgs_a[0].id.starts_with("pim_"));
    assert_eq!(msgs_a[1].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_a[1].content,
        json!({"type": "text", "text": "alpha answer"})
    );
    assert_eq!(
        msgs_a[1].local_id.as_deref(),
        Some("pi:pi-alpha-11111111:aa1:1")
    );
    assert_eq!(msgs_a[1].created_at, ts_ms(2));
    assert_eq!(msgs_a[2].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_a[2].content,
        json!({"type": "text", "text": "All done"})
    );
    assert_eq!(
        msgs_a[2].local_id.as_deref(),
        Some("pi:pi-alpha-11111111:aa3:0")
    );
    assert_eq!(msgs_a[2].created_at, ts_ms(6));
    assert_eq!(msgs_a[3].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_a[3].content,
        json!({"type": "text", "text": "visible note"})
    );
    assert_eq!(
        msgs_a[3].local_id.as_deref(),
        Some("pi:pi-alpha-11111111:cm1:custom_message")
    );
    assert_eq!(msgs_a[3].created_at, ts_ms(8));
    assert!(
        msgs_a
            .iter()
            .all(|m| !m.content.to_string().contains("old branch")),
        "abandoned branch must not be projected"
    );

    let msgs_b = db.store.list_messages(SESSION_B, 500, None).await.unwrap();
    assert_eq!(msgs_b.len(), 2);
    assert_eq!(msgs_b.iter().map(|m| m.seq).collect::<Vec<_>>(), vec![1, 2]);
    assert_eq!(msgs_b[0].role.as_deref(), Some("user"));
    assert_eq!(
        msgs_b[0].content,
        json!({"type": "text", "text": "hello pi beta"})
    );
    assert_eq!(
        msgs_b[0].local_id.as_deref(),
        Some("pi:pi-beta-22222222:ub1:user")
    );
    assert_eq!(msgs_b[0].created_at, ts_b_ms(1));
    assert_eq!(msgs_b[1].role.as_deref(), Some("assistant"));
    assert_eq!(
        msgs_b[1].content,
        json!({"type": "text", "text": "Beta answer"})
    );
    assert_eq!(
        msgs_b[1].local_id.as_deref(),
        Some("pi:pi-beta-22222222:ab1:0")
    );
    assert_eq!(msgs_b[1].created_at, ts_b_ms(2));

    // --- replay events ------------------------------------------------------
    assert_eq!(db.store.count_events(SESSION_A).await.unwrap(), 12);
    assert_eq!(db.store.count_events(SESSION_B).await.unwrap(), 2);

    let page = db.store.list_events(SESSION_A, None, 500).await.unwrap();
    assert_eq!(page.kind, EventBatchKind::Events);
    assert_eq!(page.events.len(), 12);
    assert!(!page.has_more);
    assert_eq!(
        page.events
            .iter()
            .map(|event| event.seq.unwrap())
            .collect::<Vec<_>>(),
        (1..=12).collect::<Vec<_>>()
    );
    let types: Vec<&str> = page.events.iter().map(|e| e.event_type()).collect();
    assert_eq!(types, EXPECTED_EVENT_TYPES_A.to_vec());
    for (idx, event) in page.events.iter().enumerate() {
        assert_eq!(event.origin, Some(Origin::Replay), "event {idx}");
        assert_eq!(event.source.kind, SourceKind::Agent, "event {idx}");
        assert_eq!(event.source.agent.as_deref(), Some("pi"), "event {idx}");
        assert_eq!(
            event.source.backend.as_deref(),
            Some("pi-transcript"),
            "event {idx}"
        );
        assert_eq!(event.epoch, Some(0));
        assert_eq!(event.session_id, SESSION_A);
        assert!(event.turn_id.is_none());
        assert_eq!(
            event.source.native_item_id.as_deref(),
            Some(EXPECTED_NATIVE_ITEMS_A[idx]),
            "event {idx}"
        );
        assert_eq!(
            event.event_id,
            expected_event_id(SESSION_A, EXPECTED_NATIVE_ITEMS_A[idx], types[idx]),
            "event {idx}"
        );
    }
    assert_eq!(
        page.events.iter().map(|e| e.timestamp).collect::<Vec<_>>(),
        expected_timestamps_a()
    );
    assert_eq!(page.events[3].channel, Channel::State);
    assert_eq!(page.events[11].channel, Channel::State);
    for idx in [0, 1, 2, 4, 5, 6, 7, 8, 9, 10] {
        assert_eq!(page.events[idx].channel, Channel::Transcript, "event {idx}");
    }

    match &page.events[0].payload {
        BerryEventPayload::ThinkingSettled {
            stream,
            item_id,
            final_text,
            ..
        } => {
            assert_eq!(stream.stream_id, "legacy-pi-aa1-0-thinking");
            assert_eq!(stream.kind, StreamKind::Reasoning);
            assert_eq!(item_id.as_deref(), Some("aa1:0"));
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
            assert_eq!(stream.stream_id, "legacy-pi-aa1-1");
            assert_eq!(stream.kind, StreamKind::Text);
            assert_eq!(item_id.as_deref(), Some("aa1:1"));
            assert_eq!(final_text, "alpha answer");
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    assert_eq!(
        page.events[2].correlation_id.as_deref(),
        Some("call-read-1")
    );
    match &page.events[2].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-read-1");
            assert_eq!(tool.native_call_id.as_deref(), Some("call-read-1"));
            assert_eq!(tool.name.as_deref(), Some("read"));
            assert_eq!(tool.native_name.as_deref(), Some("read"));
            assert_eq!(tool.kind, ToolKind::Read);
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(tool.input, Some(json!({"path": "a.txt"})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[3].payload {
        BerryEventPayload::UsageUpdated { usage } => {
            assert_eq!(usage.input_tokens, 100);
            assert_eq!(usage.output_tokens, 20);
            assert_eq!(usage.thought_tokens, None);
            assert_eq!(usage.cache_read_tokens, Some(50));
            assert_eq!(usage.cache_creation_tokens, Some(10));
            assert_eq!(usage.total_tokens, Some(180));
            assert_eq!(usage.context_tokens, Some(160));
            assert_eq!(usage.context_window, None);
            assert_eq!(usage.model.as_deref(), Some("gpt-5.6"));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[4].payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "call-read-1");
            assert_eq!(tool.name.as_deref(), Some("read"));
            assert_eq!(tool.native_name.as_deref(), Some("read"));
            assert_eq!(tool.kind, ToolKind::Read);
            assert_eq!(tool.status, ToolStatus::Completed);
            assert_eq!(tool.output, Some(json!("contents of a.txt")));
            assert!(tool.error.is_none());
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    assert_eq!(
        page.events[5].correlation_id.as_deref(),
        Some("call-bash-1")
    );
    match &page.events[5].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "call-bash-1");
            assert_eq!(tool.name.as_deref(), Some("bash"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::InProgress);
            assert_eq!(tool.input, Some(json!({"command": "false"})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[6].payload {
        BerryEventPayload::ToolFailed { tool } => {
            assert_eq!(tool.call_id, "call-bash-1");
            assert_eq!(tool.name.as_deref(), Some("bash"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::Failed);
            assert_eq!(tool.output, Some(json!("command failed")));
            assert_eq!(tool.error.as_deref(), Some("command failed"));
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
            assert_eq!(stream.stream_id, "legacy-pi-aa3-0");
            assert_eq!(item_id.as_deref(), Some("aa3:0"));
            assert_eq!(final_text, "All done");
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[8].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "pi-bash-bash1");
            assert_eq!(tool.name.as_deref(), Some("bash"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.input, Some(json!({"command": "ls"})));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[9].payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "pi-bash-bash1");
            assert_eq!(tool.name.as_deref(), Some("bash"));
            assert_eq!(tool.kind, ToolKind::Execute);
            assert_eq!(tool.status, ToolStatus::Completed);
            assert_eq!(tool.output, Some(json!("a.txt")));
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[10].payload {
        BerryEventPayload::MessageSettled {
            stream,
            item_id,
            final_text,
            ..
        } => {
            assert_eq!(stream.stream_id, "legacy-pi-cm1-custom_message");
            assert_eq!(item_id.as_deref(), Some("cm1:custom_message"));
            assert_eq!(final_text, "visible note");
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page.events[11].payload {
        BerryEventPayload::CompactionSummary {
            compaction_id,
            summary,
            ..
        } => {
            assert_eq!(compaction_id.as_deref(), Some("cp1:compaction"));
            assert_eq!(summary, "alpha compaction");
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    // --- session B events ---------------------------------------------------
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
            .map(|event| event.event_type())
            .collect::<Vec<_>>(),
        vec!["message.settled", "usage.updated"]
    );
    assert_eq!(
        page_b
            .events
            .iter()
            .map(|event| event.timestamp)
            .collect::<Vec<_>>(),
        vec![ts_b_ms(2), ts_b_ms(2)]
    );
    assert_eq!(page_b.events[0].channel, Channel::Transcript);
    assert_eq!(page_b.events[1].channel, Channel::State);
    for event in &page_b.events {
        assert_eq!(event.origin, Some(Origin::Replay));
        assert_eq!(event.source.kind, SourceKind::Agent);
        assert_eq!(event.source.agent.as_deref(), Some("pi"));
        assert_eq!(event.source.backend.as_deref(), Some("pi-transcript"));
        assert_eq!(event.session_id, SESSION_B);
    }
    assert_eq!(
        page_b.events[0].event_id,
        expected_event_id(SESSION_B, "ab1:0", "message.settled")
    );
    assert_eq!(
        page_b.events[1].event_id,
        expected_event_id(SESSION_B, "ab1:usage", "usage.updated")
    );
    match &page_b.events[0].payload {
        BerryEventPayload::MessageSettled {
            stream, final_text, ..
        } => {
            assert_eq!(stream.stream_id, "legacy-pi-ab1-0");
            assert_eq!(final_text, "Beta answer");
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    match &page_b.events[1].payload {
        BerryEventPayload::UsageUpdated { usage } => {
            assert_eq!(usage.input_tokens, 40);
            assert_eq!(usage.output_tokens, 8);
            assert_eq!(usage.cache_read_tokens, None);
            assert_eq!(usage.cache_creation_tokens, None);
            assert_eq!(usage.total_tokens, Some(50));
            assert_eq!(usage.context_tokens, Some(40));
            assert_eq!(usage.model.as_deref(), Some("glm-5.3"));
        }
        other => panic!("unexpected payload: {other:?}"),
    }

    // --- second run: idempotent ---------------------------------------------
    let report2 = import_pi_transcripts_async(fixture.root.path(), &db.url, false)
        .await
        .expect("second pi import");
    assert_eq!(report2.files_total, Some(2));
    assert_eq!(report2.sessions_total, 2);
    assert_eq!(report2.sessions_created, 0);
    assert_eq!(report2.sessions_existing, 2);
    assert_eq!(report2.messages_total, 6);
    assert_eq!(report2.messages_imported, 6);
    assert_eq!(report2.messages_skipped, 0);
    assert_eq!(report2.events_created, 0);
    assert_eq!(report2.events_deduplicated, 14);
    assert!(!report2.dry_run);

    assert_eq!(db.store.count_events(SESSION_A).await.unwrap(), 12);
    assert_eq!(db.store.count_events(SESSION_B).await.unwrap(), 2);
    let msgs_a_after = db.store.list_messages(SESSION_A, 500, None).await.unwrap();
    assert_eq!(msgs_a_after.len(), 4);
    let msgs_b_after = db.store.list_messages(SESSION_B, 500, None).await.unwrap();
    assert_eq!(msgs_b_after.len(), 2);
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
    assert_eq!(sa_after.updated_at, ts_ms(11));
    assert_eq!(sa_after.title.as_deref(), Some("Alpha Pi session"));
    assert_eq!(sa_after.model.as_deref(), Some("gpt-5.6"));

    db.cleanup().await;
}

#[tokio::test]
async fn pi_dry_run_counts_sessions_and_writes_nothing() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let fixture = write_fixtures();

    let report = import_pi_transcripts_async(fixture.root.path(), &db.url, true)
        .await
        .expect("dry run");
    assert!(report.dry_run);
    assert_eq!(report.files_total, Some(2));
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
            .any(|w| w.contains("skipped 1 Pi entries not on the active leaf branch")),
        "warnings: {:?}",
        report.warnings
    );

    // Dry run must not contact MySQL at all: an unreachable URL still works.
    let report_bogus = import_pi_transcripts_async(
        fixture.root.path(),
        "mysql://root:root@127.0.0.1:1/does_not_exist",
        true,
    )
    .await
    .expect("dry run without mysql");
    assert!(report_bogus.dry_run);
    assert_eq!(report_bogus.files_total, Some(2));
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
fn pi_sync_facade_imports_from_plain_thread() {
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

    let report = berry_importer::import_pi_transcripts(fixture.root.path(), &db.url, false)
        .expect("sync pi import");
    assert_eq!(report.files_total, Some(2));
    assert_eq!(report.sessions_created, 2);
    assert_eq!(report.messages_imported, 6);
    assert_eq!(report.events_created, 14);
    assert_eq!(report.events_deduplicated, 0);
    assert_eq!(rt.block_on(db.store.count_events(SESSION_A)).unwrap(), 12);
    assert_eq!(rt.block_on(db.store.count_events(SESSION_B)).unwrap(), 2);
    rt.block_on(db.cleanup());
}

#[tokio::test]
async fn pi_cli_subcommand_prints_json_report_and_honors_env() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let fixture = write_fixtures();
    let exe = env!("CARGO_BIN_EXE_berry-importer");

    // Positional flags.
    let output = std::process::Command::new(exe)
        .args([
            "pi",
            "--root",
            fixture.root.path().to_str().unwrap(),
            "--mysql",
            &db.url,
        ])
        .output()
        .expect("run berry-importer pi");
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
    assert_eq!(report.messages_imported, 6);
    assert_eq!(report.events_created, 14);
    assert_eq!(report.events_deduplicated, 0);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("warning:"), "stderr: {stderr}");

    // A second CLI run is idempotent (all 14 events deduplicated).
    let output = std::process::Command::new(exe)
        .args([
            "pi",
            "--root",
            fixture.root.path().to_str().unwrap(),
            "--mysql",
            &db.url,
        ])
        .output()
        .expect("run berry-importer pi again");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: ImportReport = serde_json::from_slice(&output.stdout).expect("second report");
    assert_eq!(report.sessions_created, 0);
    assert_eq!(report.sessions_existing, 2);
    assert_eq!(report.events_created, 0);
    assert_eq!(report.events_deduplicated, 14);

    // Env overrides + dry-run needs no MySQL connection.
    let output = std::process::Command::new(exe)
        .arg("pi")
        .env("BERRY_IMPORTER_PI_ROOT", fixture.root.path())
        .env(
            "BERRY_IMPORTER_MYSQL",
            "mysql://root:root@127.0.0.1:1/invalid",
        )
        .env("BERRY_IMPORTER_DRY_RUN", "1")
        .output()
        .expect("run berry-importer pi dry-run via env");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: ImportReport = serde_json::from_slice(&output.stdout).expect("dry-run json");
    assert!(report.dry_run);
    assert_eq!(report.files_total, Some(2));
    assert_eq!(report.sessions_total, 2);
    assert_eq!(report.messages_total, 6);
    assert_eq!(report.sessions_created, 0);
    assert_eq!(report.events_created, 0);

    // No --root and no BERRY_IMPORTER_PI_ROOT: falls back to
    // $PI_CODING_AGENT_SESSION_DIR (legacy default precedence).
    let output = std::process::Command::new(exe)
        .arg("pi")
        .env_remove("BERRY_IMPORTER_PI_ROOT")
        .env_remove("PI_CODING_AGENT_DIR")
        .env("PI_CODING_AGENT_SESSION_DIR", fixture.root.path())
        .env(
            "BERRY_IMPORTER_MYSQL",
            "mysql://root:root@127.0.0.1:1/invalid",
        )
        .env("BERRY_IMPORTER_DRY_RUN", "1")
        .output()
        .expect("run berry-importer pi via PI_CODING_AGENT_SESSION_DIR");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: ImportReport =
        serde_json::from_slice(&output.stdout).expect("session-dir default json");
    assert!(report.dry_run);
    assert_eq!(report.sessions_total, 2);

    // $PI_CODING_AGENT_DIR/sessions is the next fallback.
    let agent_home = TempPiRoot::new();
    agent_home.write(
        "sessions/bucket/one.jsonl",
        &jsonl(
            &[
                json!({"type":"session","id":"agent-home-pi","timestamp":"2026-08-04T01:00:00Z"}),
                json!({"type":"message","id":"u1","parentId":null,
                       "message":{"role":"user","content":"agent home prompt"}}),
            ],
            "",
        ),
    );
    let output = std::process::Command::new(exe)
        .arg("pi")
        .env_remove("BERRY_IMPORTER_PI_ROOT")
        .env_remove("PI_CODING_AGENT_SESSION_DIR")
        .env("PI_CODING_AGENT_DIR", agent_home.path())
        .env(
            "BERRY_IMPORTER_MYSQL",
            "mysql://root:root@127.0.0.1:1/invalid",
        )
        .env("BERRY_IMPORTER_DRY_RUN", "1")
        .output()
        .expect("run berry-importer pi via PI_CODING_AGENT_DIR");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: ImportReport =
        serde_json::from_slice(&output.stdout).expect("agent-dir default json");
    assert!(report.dry_run);
    assert_eq!(report.files_total, Some(1));
    assert_eq!(report.sessions_total, 1);

    // Missing root => exit code 1 with an error on stderr.
    let output = std::process::Command::new(exe)
        .args([
            "pi",
            "--root",
            "/definitely/not/here-pi",
            "--mysql",
            &db.url,
            "--dry-run",
        ])
        .output()
        .expect("run berry-importer missing pi root");
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("error:"));

    db.cleanup().await;
}
