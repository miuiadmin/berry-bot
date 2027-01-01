//! A session's tool records are kept as rows of their own
//! (`session_tool_records`), not as a facet of its state row: what a tool
//! event writes, what a snapshot reads, and where the records are made anew.
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, ToolCallRecord};
use berry_store::NewSession;
use common::TempDb;
use serde_json::{Value, json};
use sqlx::Row;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

async fn session(store: &berry_store::Store, id: &str) {
    store
        .create_session(NewSession {
            id: Some(id.to_string()),
            namespace: Some("ns-a".to_string()),
            ..Default::default()
        })
        .await
        .expect("create session");
}

fn event(id: &str, payload: BerryEventPayload) -> BerryEvent {
    let mut event = BerryEvent::new(id, "s-tools", Channel::State, payload);
    event.turn_id = Some("turn_1".into());
    event
}

fn turn_started() -> BerryEvent {
    event(
        "turn-started",
        BerryEventPayload::TurnStarted {
            trigger: Some("user_prompt".into()),
            started_modes: None,
            model: None,
            attempt: None,
        },
    )
}

fn turn_ended() -> BerryEvent {
    event(
        "turn-ended",
        BerryEventPayload::TurnEnded {
            outcome: "completed".into(),
            stop_reason: None,
            num_turns: None,
            duration_ms: None,
            error: None,

            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        },
    )
}

fn started(call_id: &str, command: &str) -> BerryEvent {
    event(
        &format!("{call_id}-started"),
        BerryEventPayload::ToolStarted {
            tool: ToolCallRecord {
                call_id: call_id.to_string(),
                name: Some("Bash".into()),
                input: Some(json!({"command": command})),
                ..Default::default()
            },
        },
    )
}

fn completed(call_id: &str, output: &str) -> BerryEvent {
    event(
        &format!("{call_id}-completed"),
        BerryEventPayload::ToolCompleted {
            tool: ToolCallRecord {
                call_id: call_id.to_string(),
                output: Some(json!({"output": output})),
                ..Default::default()
            },
        },
    )
}

async fn append_all(store: &berry_store::Store, id: &str, events: &[BerryEvent]) {
    for event in events {
        store
            .append_event(id, event.clone())
            .await
            .expect("append event");
    }
}

/// What the hub reads of a session's tool records, as JSON.
async fn kept_tools(store: &berry_store::Store, id: &str) -> Value {
    let state = store
        .get_session_state(id)
        .await
        .expect("read state")
        .expect("the session has a state");
    json!(state.tools)
}

fn call_ids(tools: &Value) -> Vec<&str> {
    tools
        .as_array()
        .expect("tools are an array")
        .iter()
        .map(|tool| tool["callId"].as_str().expect("call id"))
        .collect()
}

#[tokio::test]
async fn what_the_store_keeps_is_what_the_projection_holds_in_memory() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    session(store, "s-tools").await;

    // Two calls in one turn, one of them never completing; a second turn with
    // more calls than the projection keeps, and a late end for a call that
    // was already dropped.
    let mut events = vec![
        turn_started(),
        started("a", "ls"),
        started("b", "cat notes"),
        completed("b", "notes"),
        turn_ended(),
        turn_started(),
    ];
    for n in 0..205 {
        events.push(started(&format!("c{n:03}"), "true"));
    }
    events.push(completed("a", "late"));
    append_all(store, "s-tools", &events).await;

    let folded = berry_store::SessionStateProjection::rebuild_from_events(&events);
    let kept = kept_tools(store, "s-tools").await;
    assert_eq!(
        kept,
        json!(folded.tools),
        "the rows say what folding the same events in memory says"
    );
    let ids = call_ids(&kept);
    assert_eq!(ids.len(), 200, "the newest 200 calls are kept");
    assert_eq!(ids[0], "c006", "in the order the calls were first seen");
    assert_eq!(
        ids[199], "a",
        "a late end brings a dropped call back as the newest"
    );
}

#[tokio::test]
async fn a_tool_event_writes_its_record_and_leaves_the_state_row_alone() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    session(store, "s-row").await;
    let pool = sqlx::MySqlPool::connect(&db.url)
        .await
        .expect("connect to the temp database");
    let row = || async {
        sqlx::query("SELECT `updated_at`, `tools` FROM session_state WHERE session_id = ?")
            .bind("s-row")
            .fetch_one(&pool)
            .await
            .expect("state row")
    };

    append_all(store, "s-row", &[turn_started()]).await;
    let before = row().await;
    let written: i64 = before.try_get("updated_at").expect("updated_at");
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;

    // A tool event: the record is written, the state row is not touched.
    append_all(store, "s-row", &[started("a", "ls")]).await;
    let after = row().await;
    assert_eq!(
        after.try_get::<i64, _>("updated_at").expect("updated_at"),
        written,
        "a tool event does not write the session's state row"
    );
    assert!(
        after
            .try_get::<Option<String>, _>("tools")
            .ok()
            .flatten()
            .is_none(),
        "tool records are no longer a column of the state row"
    );
    let tools = kept_tools(store, "s-row").await;
    assert_eq!(call_ids(&tools), ["a"]);
    assert_eq!(tools[0]["status"], "in_progress");
    assert_eq!(tools[0]["input"], json!({"command": "ls"}));

    // Its end merges into the same record, which keeps its place.
    append_all(
        store,
        "s-row",
        &[started("b", "pwd"), completed("a", "file")],
    )
    .await;
    assert_eq!(
        row()
            .await
            .try_get::<i64, _>("updated_at")
            .expect("updated_at"),
        written
    );
    let tools = kept_tools(store, "s-row").await;
    assert_eq!(call_ids(&tools), ["a", "b"]);
    assert_eq!(tools[0]["status"], "completed");
    assert_eq!(
        tools[0]["input"],
        json!({"command": "ls"}),
        "what was known is kept"
    );
    assert_eq!(tools[0]["output"], json!({"output": "file"}));
    assert_eq!(tools[1]["status"], "in_progress");

    // The row's reader sees the records too.
    let whole = store
        .get_session_state_row("s-row")
        .await
        .expect("read the row")
        .expect("the row is there");
    assert_eq!(whole.projection.tools.len(), 2);
    assert_eq!(whole.updated_at, written);
}

#[tokio::test]
async fn the_end_of_a_turn_closes_the_calls_left_open() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    session(store, "s-open").await;
    let mut end = turn_ended();
    end.timestamp = 1_700_000_000_000;
    append_all(
        store,
        "s-open",
        &[
            turn_started(),
            started("a", "sleep 9"),
            started("b", "true"),
            completed("b", ""),
            end,
        ],
    )
    .await;

    let tools = kept_tools(store, "s-open").await;
    assert_eq!(call_ids(&tools), ["a", "b"]);
    assert_eq!(
        tools[0]["status"], "cancelled",
        "a is still open when its turn ends"
    );
    assert_eq!(tools[0]["statusDetail"], "turn ended");
    assert_eq!(tools[0]["completedAt"], 1_700_000_000_000i64);
    assert_eq!(tools[1]["status"], "completed", "b was over already");
    assert!(tools[1]["statusDetail"].is_null());
}

#[tokio::test]
async fn a_fork_a_rewind_a_rebuild_and_a_deletion_carry_the_tool_records() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    session(store, "src").await;
    append_all(
        store,
        "src",
        &[
            turn_started(),
            started("a", "ls"),
            completed("a", "file"),
            started("b", "pwd"),
            completed("b", "/"),
        ],
    )
    .await;

    store
        .fork_session("src", Some("fork".into()), None, None)
        .await
        .expect("fork");
    let forked = kept_tools(store, "fork").await;
    assert_eq!(call_ids(&forked), ["a", "b"]);
    assert_eq!(forked[1]["output"], json!({"output": "/"}));

    // Back to before b was ever called.
    store.rewind_session("src", 3).await.expect("rewind");
    assert_eq!(call_ids(&kept_tools(store, "src").await), ["a"]);

    let rebuilt = store.rebuild_session_state("src").await.expect("rebuild");
    assert_eq!(call_ids(&json!(rebuilt.tools)), ["a"]);
    assert_eq!(call_ids(&kept_tools(store, "src").await), ["a"]);

    let report = store
        .delete_session_cascade("fork")
        .await
        .expect("delete the fork");
    assert_eq!(
        report.tool_records, 2,
        "its tool records go with the session"
    );
    assert!(
        store
            .get_session_state("fork")
            .await
            .expect("read state")
            .is_none(),
        "nothing is left to read"
    );
    assert_eq!(
        call_ids(&kept_tools(store, "src").await),
        ["a"],
        "the source keeps its own"
    );
}

#[tokio::test]
async fn tool_lookback_finds_started_calls_and_skips_calls_without_a_start() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    session(store, "s-tools").await;
    let session_row = store
        .get_session("s-tools")
        .await
        .expect("get session")
        .expect("session exists");
    let append = async |ev: BerryEvent| -> i64 {
        store
            .append_event("s-tools", ev)
            .await
            .expect("append")
            .event
            .seq
            .expect("seq")
    };
    let _ = append(turn_started()).await;
    let started_seq = append(started("call-a", "ls")).await;
    let completed_seq = append(completed("call-a", "done")).await;
    let orphan_seq = append(completed("call-dsh", "no start")).await;

    let rows = store
        .list_tool_call_events_before_many(
            "s-tools",
            session_row.epoch,
            &[
                ("call-a".to_string(), completed_seq),
                ("call-dsh".to_string(), orphan_seq),
            ],
            256,
        )
        .await
        .expect("lookback");
    let a = rows.get("call-a").expect("call-a lookback rows");
    assert_eq!(a.len(), 1, "{a:?}");
    assert_eq!(a[0].seq, started_seq);
    assert_eq!(a[0].event_type, "tool.started");
    assert!(
        !rows.contains_key("call-dsh"),
        "a call without tool.started is not returned: {rows:?}"
    );
}
