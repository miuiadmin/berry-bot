//! The (epoch, seq) timeline endpoint (M7.4): messages, tool calls, tool
//! results and thinking blocks in one journal order, paged by one cursor.

mod common;

use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, RunnerEventBatch, StreamRef, ToolCallRecord, ToolStatus,
};
use berry_store::NewMessage;
use common::*;
use reqwest::Client;
use serde_json::{Value, json};
use std::time::Duration;

async fn create_session(client: &Client, hub: &Hub) -> String {
    let created: Value = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": "m-timeline", "agent": "mock"}))
        .send()
        .await
        .expect("POST /sessions")
        .json()
        .await
        .expect("session json");
    created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string()
}

async fn append(db: &TempDb, session: &str, event: BerryEvent) -> i64 {
    let outcome = db
        .store
        .append_event(session, event)
        .await
        .expect("append event");
    outcome.event.seq.expect("hub seq assigned")
}

async fn timeline(client: &Client, hub: &Hub, session: &str, query: &str) -> Value {
    let resp = client
        .get(hub.url(&format!("/api/v1/sessions/{session}/timeline{query}")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET timeline");
    assert_eq!(resp.status(), 200, "timeline status");
    resp.json().await.expect("timeline json")
}

fn event(
    session: &str,
    id: &str,
    channel: Channel,
    turn_id: Option<&str>,
    timestamp: i64,
    payload: BerryEventPayload,
) -> BerryEvent {
    let mut event = BerryEvent::new(id, session, channel, payload);
    event.turn_id = turn_id.map(str::to_string);
    event.timestamp = timestamp;
    event
}

#[tokio::test]
async fn one_cursor_pages_messages_tools_and_thinking_by_journal_seq() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let sid = create_session(&client, &hub).await;
    let t0: i64 = 1_790_000_000_000;

    // The user prompt row; its place is the turn.started event that took it.
    db.store
        .insert_message_next_seq(NewMessage {
            id: "cm-1".into(),
            session_id: sid.clone(),
            seq: 0,
            local_id: Some("cm-1".into()),
            role: Some("user".into()),
            content: json!({"type": "text", "text": "问题"}),
            created_at: t0,
        })
        .await
        .expect("project prompt");

    let s_start = append(
        &db,
        &sid,
        event(
            &sid,
            "evt-start",
            Channel::State,
            Some("turn_1"),
            t0 + 10,
            BerryEventPayload::TurnStarted {
                trigger: Some("user_prompt".into()),
                started_modes: None,
                model: None,
                attempt: None,
            },
        ),
    )
    .await;
    assert_eq!(s_start, 1);
    db.store
        .set_message_event_seq(&sid, "cm-1", s_start)
        .await
        .expect("place prompt");

    let s_think = append(
        &db,
        &sid,
        event(
            &sid,
            "evt-think",
            Channel::Transcript,
            Some("turn_1"),
            t0 + 20,
            BerryEventPayload::ThinkingSettled {
                stream: StreamRef::reasoning("th-1"),
                item_id: None,
                final_text: "想了想".into(),
                supersedes_stream_id: None,
            },
        ),
    )
    .await;
    assert_eq!(s_think, 2);

    let s_tool_start = append(
        &db,
        &sid,
        event(
            &sid,
            "evt-tool-start",
            Channel::Transcript,
            Some("turn_1"),
            t0 + 30,
            BerryEventPayload::ToolStarted {
                tool: ToolCallRecord {
                    call_id: "call-1".into(),
                    name: Some("Read".into()),
                    status: ToolStatus::Pending,
                    ..Default::default()
                },
            },
        ),
    )
    .await;
    assert_eq!(s_tool_start, 3);

    let s_tool_end = append(
        &db,
        &sid,
        event(
            &sid,
            "evt-tool-end",
            Channel::Transcript,
            Some("turn_1"),
            t0 + 40,
            BerryEventPayload::ToolCompleted {
                tool: ToolCallRecord {
                    call_id: "call-1".into(),
                    name: Some("Read".into()),
                    status: ToolStatus::Completed,
                    output: Some(json!({"text": "ok"})),
                    ..Default::default()
                },
            },
        ),
    )
    .await;
    assert_eq!(s_tool_end, 4);

    let s_answer = append(
        &db,
        &sid,
        event(
            &sid,
            "evt-answer",
            Channel::Transcript,
            Some("turn_1"),
            t0 + 50,
            BerryEventPayload::MessageSettled {
                stream: StreamRef::text("a-1"),
                item_id: None,
                final_text: "答案是 42".into(),
                supersedes_stream_id: None,
            },
        ),
    )
    .await;
    assert_eq!(s_answer, 5);
    db.store
        .insert_message_next_seq(NewMessage {
            id: "a-1".into(),
            session_id: sid.clone(),
            seq: 0,
            local_id: None,
            role: Some("assistant".into()),
            content: json!({"type": "text", "text": "答案是 42"}),
            created_at: t0 + 50,
        })
        .await
        .expect("project answer");
    db.store
        .set_message_event_seq(&sid, "a-1", s_answer)
        .await
        .expect("place answer");

    let s_end = append(
        &db,
        &sid,
        event(
            &sid,
            "evt-end",
            Channel::State,
            Some("turn_1"),
            t0 + 60,
            BerryEventPayload::TurnEnded {
                outcome: "completed".into(),
                stop_reason: Some("end_turn".into()),
                num_turns: Some(1),
                duration_ms: Some(50),
                error: None,

                error_id: None,
                error_kind: None,
                exit_code: None,
                signal: None,
            },
        ),
    )
    .await;
    assert_eq!(s_end, 6);
    assert_eq!(
        db.store.newest_message_position(&sid).await.unwrap(),
        Some((t0 + 50, s_answer))
    );

    // Newest page: two rows from the tail, with the cursor before the first.
    let tail = timeline(&client, &hub, &sid, "?limit=2").await;
    assert_eq!(tail["kind"], "timeline");
    assert_eq!(tail["epoch"], 0);
    let kinds: Vec<&str> = tail["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, vec!["toolResult", "message"]);
    assert_eq!(tail["rows"][0]["seq"], 4);
    assert_eq!(tail["rows"][0]["callId"], "call-1");
    assert_eq!(tail["rows"][0]["tool"]["output"]["text"], "ok");
    assert_eq!(tail["rows"][1]["id"], "a-1");
    assert_eq!(tail["rows"][1]["seq"], 5);
    assert_eq!(tail["nextBefore"], "0:4");
    assert_eq!(tail["hasMoreBefore"], true);
    assert_eq!(tail["hasMoreAfter"], false);
    assert!(tail["nextAfter"].is_null());
    assert_eq!(tail["head"], json!({"seq": 5, "at": t0 + 50}));
    assert_eq!(tail["lastSeq"], 6);

    // Walk older pages with the cursor until there are none left.
    let mut all: Vec<Value> = tail["rows"].as_array().unwrap().clone();
    let mut cursor = tail["nextBefore"].as_str().unwrap().to_string();
    let mut pages = 1;
    loop {
        let page = timeline(&client, &hub, &sid, &format!("?limit=2&before={cursor}")).await;
        let rows = page["rows"].as_array().unwrap().clone();
        all.extend(rows.iter().cloned());
        pages += 1;
        if page["hasMoreBefore"] == false {
            break;
        }
        cursor = page["nextBefore"]
            .as_str()
            .expect("next before")
            .to_string();
        assert!(pages < 10, "too many pages");
    }
    all.sort_by_key(|row| row["seq"].as_i64().unwrap());
    let kinds: Vec<&str> = all
        .iter()
        .map(|row| row["kind"].as_str().unwrap())
        .collect();
    assert_eq!(
        kinds,
        vec!["message", "reasoning", "toolCall", "toolResult", "message"]
    );
    let seqs: Vec<i64> = all.iter().map(|row| row["seq"].as_i64().unwrap()).collect();
    assert_eq!(seqs, vec![1, 2, 3, 4, 5]);
    assert_eq!(all[0]["id"], "cm-1");
    assert_eq!(all[0]["role"], "user");
    assert_eq!(all[1]["id"], "th-1");
    assert_eq!(all[1]["streamId"], "th-1");
    assert_eq!(all[1]["text"], "想了想");
    assert_eq!(all[2]["callId"], "call-1");
    assert_eq!(all[2]["tool"]["name"], "Read");

    // Forward catch-up pages with `after`.
    let first = timeline(&client, &hub, &sid, "?limit=2&after=0:0").await;
    assert_eq!(
        first["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["seq"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        vec![1, 2]
    );
    assert_eq!(first["nextAfter"], "0:2");
    assert_eq!(first["hasMoreAfter"], true);
    let second = timeline(&client, &hub, &sid, "?limit=2&after=0:2").await;
    assert_eq!(
        second["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["seq"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        vec![3, 4]
    );
    assert_eq!(second["nextAfter"], "0:4");
    assert_eq!(second["hasMoreAfter"], true);
    let third = timeline(&client, &hub, &sid, "?limit=2&after=0:4").await;
    assert_eq!(
        third["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["seq"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        vec![5]
    );
    assert_eq!(third["nextAfter"], "0:5");
    assert_eq!(third["hasMoreAfter"], false);

    // A cursor from another epoch asks for a snapshot; bad cursors are 400.
    let stale = timeline(&client, &hub, &sid, "?before=9:0").await;
    assert_eq!(stale["kind"], "snapshot_required");
    assert_eq!(stale["reason"], "epoch_changed");
    let rejected = client
        .get(hub.url(&format!("/api/v1/sessions/{sid}/timeline?before=oops")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(rejected.status(), 400);

    db.cleanup().await;
}

fn kept_notice(id: &str, session: &str, at: i64, message: &str, kept: bool) -> BerryEvent {
    event(
        session,
        id,
        Channel::Transcript,
        Some("turn_1"),
        at,
        BerryEventPayload::Notice {
            severity: Some(if kept { "warning" } else { "info" }.into()),
            title: None,
            description: None,
            message: Some(message.into()),
            code: None,
            source: Some("runner".into()),
            data: None,
            in_transcript: kept.then_some(true),
        },
    )
}

/// A line the runner keeps in the conversation (a turn still open and silent, a
/// turn that ended without a text reply) is a row of the timeline, under the id
/// a client gives the same line live; a passing notice is not a row.
#[tokio::test]
async fn a_line_the_runner_kept_is_a_row_of_the_timeline_and_a_passing_notice_is_not() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let sid = create_session(&client, &hub).await;

    let line = "Claude has sent nothing for 3 minutes and the turn is still open.";
    append(
        &db,
        &sid,
        event(
            &sid,
            "evt-start",
            Channel::State,
            Some("turn_1"),
            1_000,
            BerryEventPayload::TurnStarted {
                trigger: None,
                started_modes: None,
                model: None,
                attempt: None,
            },
        ),
    )
    .await;
    let kept = append(&db, &sid, kept_notice("evt-kept", &sid, 2_000, line, true)).await;
    append(
        &db,
        &sid,
        kept_notice("evt-passing", &sid, 2_500, "still at it", false),
    )
    .await;

    let page = timeline(&client, &hub, &sid, "?limit=10").await;
    let epoch = page["epoch"].as_i64().expect("epoch");
    let rows = page["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 1, "{page}");
    assert_eq!(rows[0]["kind"], "notice");
    assert_eq!(rows[0]["id"], format!("notice:{epoch}:{kept}"));
    assert_eq!(rows[0]["seq"], kept);
    assert_eq!(rows[0]["at"], 2_000);
    assert_eq!(rows[0]["severity"], "warning");
    assert_eq!(rows[0]["message"], line);

    // Paged by the journal seq like every other row.
    let older = timeline(
        &client,
        &hub,
        &sid,
        &format!("?limit=10&before={epoch}:{}", kept + 1),
    )
    .await;
    let rows = older["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 1, "{older}");
    assert_eq!(rows[0]["id"], format!("notice:{epoch}:{kept}"));

    db.cleanup().await;
}

#[tokio::test]
async fn a_message_without_an_event_seq_is_placed_by_its_timestamp() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let sid = create_session(&client, &hub).await;

    append(
        &db,
        &sid,
        event(
            &sid,
            "evt-start",
            Channel::State,
            Some("turn_1"),
            2_000,
            BerryEventPayload::TurnStarted {
                trigger: None,
                started_modes: None,
                model: None,
                attempt: None,
            },
        ),
    )
    .await;
    // A row projected before migration 0024 (or by the previous hub): no
    // event_seq. It sits at the latest event at or before its timestamp.
    db.store
        .insert_message_next_seq(NewMessage {
            id: "legacy-1".into(),
            session_id: sid.clone(),
            seq: 0,
            local_id: None,
            role: Some("user".into()),
            content: json!({"type": "text", "text": "旧行"}),
            created_at: 2_500,
        })
        .await
        .expect("project legacy row");

    let page = timeline(&client, &hub, &sid, "?limit=10").await;
    let rows = page["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 1, "{page}");
    assert_eq!(rows[0]["kind"], "message");
    assert_eq!(rows[0]["id"], "legacy-1");
    assert_eq!(rows[0]["seq"], 1);

    db.cleanup().await;
}

async fn runner_event(runner: &mut Ws, id: &str, events: Vec<BerryEvent>) {
    let params = serde_json::to_value(RunnerEventBatch { events }).expect("batch");
    send_json(
        runner,
        &json!({"id": id, "method": "runner.event", "params": params}),
    )
    .await;
    let resp = recv_response(runner, id, Duration::from_secs(3))
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");
}

async fn event_seq_named(client: &Client, hub: &Hub, session: &str, name: &str) -> i64 {
    let page: Value = client
        .get(hub.url(&format!("/api/v1/sessions/{session}/events?limit=500")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET events")
        .json()
        .await
        .expect("events json");
    page["events"]
        .as_array()
        .expect("events")
        .iter()
        .find(|ev| ev["eventId"] == name)
        .unwrap_or_else(|| panic!("event {name} missing: {page}"))["seq"]
        .as_i64()
        .expect("event seq")
}

async fn row_with_id(client: &Client, hub: &Hub, session: &str, id: &str) -> Value {
    for _ in 0..60 {
        let page = timeline(client, hub, session, "?limit=100").await;
        if let Some(row) = page["rows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == id)
        {
            return row.clone();
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    panic!("row {id} never appeared on the timeline");
}

/// Wait until row `id` sits at `seq` (the hub applies turn events just after
/// it answers the runner's `runner.event` request).
async fn row_with_seq(client: &Client, hub: &Hub, session: &str, id: &str, seq: i64) -> Value {
    let mut last = Value::Null;
    for _ in 0..60 {
        let page = timeline(client, hub, session, "?limit=100").await;
        if let Some(row) = page["rows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == id)
        {
            last = row.clone();
            if row["seq"] == seq {
                return row.clone();
            }
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    panic!("row {id} never reached seq {seq}: {last}");
}

/// The hub's own message paths place rows on the timeline: a prompt taken by
/// a turn gets the turn.started seq, a queued prompt gets its prompt.queued
/// seq and moves to its next turn.started when dispatched, and a settled
/// answer gets its message.settled seq.
#[tokio::test]
async fn prompts_and_answers_are_placed_by_the_events_that_own_them() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let created: Value = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": "m-wire", "agent": "mock"}))
        .send()
        .await
        .expect("POST /sessions")
        .json()
        .await
        .expect("session json");
    let sid = created["session"]["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m-wire").await;

    // Direct prompt: dispatched; the row waits for the turn that takes it.
    let prompt: Value = client
        .post(hub.url(&format!("/api/v1/sessions/{sid}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "第一句", "clientMessageId": "cm-wire", "commandId": "cmd-wire"}))
        .send()
        .await
        .expect("POST prompt")
        .json()
        .await
        .expect("prompt json");
    assert_eq!(prompt["state"], "dispatched", "{prompt}");
    let command = recv_until_method(&mut runner, "hub.command.prompt", Duration::from_secs(3))
        .await
        .expect("hub.command.prompt");
    let turn_id = command["params"]["turnId"]
        .as_str()
        .expect("hub turn id")
        .to_string();

    let t0: i64 = 1_790_100_000_000;
    let mut started = event(
        &sid,
        "evt-wire-start",
        Channel::State,
        Some(&turn_id),
        t0,
        BerryEventPayload::TurnStarted {
            trigger: Some("user_prompt".into()),
            started_modes: None,
            model: None,
            attempt: None,
        },
    );
    started.session_id = sid.clone();
    runner_event(&mut runner, "start-1", vec![started]).await;
    let start_seq = event_seq_named(&client, &hub, &sid, "evt-wire-start").await;
    let row = row_with_seq(&client, &hub, &sid, "cm-wire", start_seq).await;
    assert_eq!(
        row["seq"], start_seq,
        "prompt sits at its turn.started: {row}"
    );

    // A second prompt while that turn runs: queued, placed at its enqueue.
    let queued: Value = client
        .post(hub.url(&format!("/api/v1/sessions/{sid}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "排队句", "clientMessageId": "cm-wire2", "commandId": "cmd-wire2"}))
        .send()
        .await
        .expect("POST prompt 2")
        .json()
        .await
        .expect("prompt 2 json");
    assert_eq!(queued["state"], "queued", "{queued}");
    let queued_row = row_with_id(&client, &hub, &sid, "cm-wire2").await;
    let queued_seq = queued_row["seq"].as_i64().expect("queued seq");
    let page: Value = client
        .get(hub.url(&format!("/api/v1/sessions/{sid}/events?limit=500")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET events")
        .json()
        .await
        .expect("events json");
    let consumed = page["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|ev| ev["payload"]["type"] == "prompt.queued")
        .expect("prompt.queued event");
    assert_eq!(
        consumed["seq"], queued_seq,
        "queued prompt at its prompt.queued"
    );

    // The answer settles at its own message.settled seq.
    let mut settled = event(
        &sid,
        "evt-wire-answer",
        Channel::Transcript,
        Some(&turn_id),
        t0 + 5,
        BerryEventPayload::MessageSettled {
            stream: StreamRef::text("s-wire"),
            item_id: None,
            final_text: "答".into(),
            supersedes_stream_id: None,
        },
    );
    settled.session_id = sid.clone();
    runner_event(&mut runner, "answer-1", vec![settled]).await;
    let answer_seq = event_seq_named(&client, &hub, &sid, "evt-wire-answer").await;
    let answer_row = row_with_seq(&client, &hub, &sid, "s-wire", answer_seq).await;
    assert_eq!(answer_row["role"], "assistant");
    assert_eq!(
        answer_row["seq"], answer_seq,
        "answer at its message.settled"
    );

    // Turn 1 ends: the queued prompt is dispatched and, when its turn starts,
    // moves from its prompt.queued seq to its own turn.started seq.
    let mut ended = event(
        &sid,
        "evt-wire-end",
        Channel::State,
        Some(&turn_id),
        t0 + 10,
        BerryEventPayload::TurnEnded {
            outcome: "completed".into(),
            stop_reason: Some("end_turn".into()),
            num_turns: Some(1),
            duration_ms: Some(10),
            error: None,

            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        },
    );
    ended.session_id = sid.clone();
    runner_event(&mut runner, "end-1", vec![ended]).await;
    let command2 = recv_until_method(&mut runner, "hub.command.prompt", Duration::from_secs(3))
        .await
        .expect("queued prompt dispatched");
    assert_eq!(command2["params"]["clientMessageId"], "cm-wire2");
    let turn_id2 = command2["params"]["turnId"].as_str().unwrap().to_string();
    let mut started2 = event(
        &sid,
        "evt-wire-start2",
        Channel::State,
        Some(&turn_id2),
        t0 + 20,
        BerryEventPayload::TurnStarted {
            trigger: Some("queued_prompt".into()),
            started_modes: None,
            model: None,
            attempt: None,
        },
    );
    started2.session_id = sid.clone();
    runner_event(&mut runner, "start-2", vec![started2]).await;
    let start2_seq = event_seq_named(&client, &hub, &sid, "evt-wire-start2").await;
    assert!(start2_seq > queued_seq);
    let moved = row_with_seq(&client, &hub, &sid, "cm-wire2", start2_seq).await;
    assert_eq!(
        moved["seq"], start2_seq,
        "dispatched prompt moved to its turn: {moved}"
    );

    db.cleanup().await;
}

/// A conversation with a couple of hundred streaming deltas: the page at its
/// tail still brings the tool call and thinking block of that stretch, and a
/// page cut before the answer brings them without the answer.
#[tokio::test]
async fn a_long_session_page_carries_the_calls_and_thinking_of_its_stretch() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let sid = create_session(&client, &hub).await;
    let t0: i64 = 1_790_200_000_000;

    db.store
        .insert_message_next_seq(NewMessage {
            id: "cm-long".into(),
            session_id: sid.clone(),
            seq: 0,
            local_id: Some("cm-long".into()),
            role: Some("user".into()),
            content: json!({"type": "text", "text": "长问题"}),
            created_at: t0,
        })
        .await
        .expect("project prompt");
    let s_start = append(
        &db,
        &sid,
        event(
            &sid,
            "evt-long-start",
            Channel::State,
            Some("turn_1"),
            t0 + 1,
            BerryEventPayload::TurnStarted {
                trigger: Some("user_prompt".into()),
                started_modes: None,
                model: None,
                attempt: None,
            },
        ),
    )
    .await;
    db.store
        .set_message_event_seq(&sid, "cm-long", s_start)
        .await
        .expect("place prompt");

    let deltas: Vec<BerryEvent> = (0..210)
        .map(|i| {
            event(
                &sid,
                &format!("evt-long-d{i}"),
                Channel::Transcript,
                Some("turn_1"),
                t0 + 2 + i,
                BerryEventPayload::MessageDelta {
                    stream: StreamRef::text("a-long"),
                    offset: i as u64,
                    delta: "x".into(),
                    revision: Some(1),
                },
            )
        })
        .collect();
    let outcomes = db.store.append_events(&sid, deltas).await.expect("deltas");
    assert_eq!(outcomes.len(), 210);

    let s_think = append(
        &db,
        &sid,
        event(
            &sid,
            "evt-long-think",
            Channel::Transcript,
            Some("turn_1"),
            t0 + 300,
            BerryEventPayload::ThinkingSettled {
                stream: StreamRef::reasoning("th-long"),
                item_id: None,
                final_text: "想了想".into(),
                supersedes_stream_id: None,
            },
        ),
    )
    .await;
    let tool = ToolCallRecord {
        call_id: "call-long".into(),
        name: Some("Read".into()),
        status: ToolStatus::Completed,
        output: Some(json!({"text": "ok"})),
        ..Default::default()
    };
    let s_call = append(
        &db,
        &sid,
        event(
            &sid,
            "evt-long-tool",
            Channel::Transcript,
            Some("turn_1"),
            t0 + 301,
            BerryEventPayload::ToolStarted {
                tool: ToolCallRecord {
                    status: ToolStatus::Pending,
                    ..tool.clone()
                },
            },
        ),
    )
    .await;
    let s_result = append(
        &db,
        &sid,
        event(
            &sid,
            "evt-long-tool-done",
            Channel::Transcript,
            Some("turn_1"),
            t0 + 302,
            BerryEventPayload::ToolCompleted { tool },
        ),
    )
    .await;
    let s_answer = append(
        &db,
        &sid,
        event(
            &sid,
            "evt-long-answer",
            Channel::Transcript,
            Some("turn_1"),
            t0 + 303,
            BerryEventPayload::MessageSettled {
                stream: StreamRef::text("a-long"),
                item_id: None,
                final_text: "答案".into(),
                supersedes_stream_id: None,
            },
        ),
    )
    .await;
    db.store
        .insert_message_next_seq(NewMessage {
            id: "a-long".into(),
            session_id: sid.clone(),
            seq: 0,
            local_id: None,
            role: Some("assistant".into()),
            content: json!({"type": "text", "text": "答案"}),
            created_at: t0 + 303,
        })
        .await
        .expect("project answer");
    db.store
        .set_message_event_seq(&sid, "a-long", s_answer)
        .await
        .expect("place answer");
    assert_eq!(s_think, s_start + 211);
    assert_eq!(s_call, s_think + 1);
    assert_eq!(s_result, s_call + 1);

    let tail = timeline(&client, &hub, &sid, "?limit=20").await;
    let rows = tail["rows"].as_array().unwrap();
    let kinds: Vec<&str> = rows
        .iter()
        .map(|row| row["kind"].as_str().unwrap())
        .collect();
    assert_eq!(
        kinds,
        vec!["message", "reasoning", "toolCall", "toolResult", "message"],
        "{tail}"
    );
    assert_eq!(rows[0]["id"], "cm-long");
    assert_eq!(rows[1]["seq"], s_think);
    assert_eq!(rows[2]["seq"], s_call);
    assert_eq!(rows[2]["callId"], "call-long");
    assert_eq!(rows[3]["seq"], s_result);
    assert_eq!(rows[4]["seq"], s_answer);

    // Cut before the answer: its stretch's calls and thinking block are the
    // page's rows, even though more than 200 events lie between them and the
    // newest message.
    let older = timeline(
        &client,
        &hub,
        &sid,
        &format!("?limit=3&before=0:{s_answer}"),
    )
    .await;
    let rows = older["rows"].as_array().unwrap();
    let kinds: Vec<&str> = rows
        .iter()
        .map(|row| row["kind"].as_str().unwrap())
        .collect();
    assert_eq!(
        kinds,
        vec!["reasoning", "toolCall", "toolResult"],
        "{older}"
    );
    assert_eq!(older["hasMoreBefore"], true);

    db.cleanup().await;
}
