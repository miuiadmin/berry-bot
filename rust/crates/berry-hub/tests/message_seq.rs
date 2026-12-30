//! Projected-message seq ordering tests at the hub level (W2-1).
//!
//! Direct prompts, queued prompts and runner `message.settled` projections all
//! share one per-session monotonically increasing `messages.seq`. These tests
//! cover multi-turn direct prompts, queued-prompt re-sequencing at dispatch,
//! legacy imported seq interop, `before`/`after` pagination and catch-up.
//!
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use std::time::Duration;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, RunnerEventBatch, StreamRef};
use berry_store::NewMessage;
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(2);

fn turn_started(event_id: &str, session_id: &str, turn_id: &str) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::TurnStarted {
            trigger: Some("user_prompt".into()),
            started_modes: None,
            model: None,
            attempt: None,
        },
    );
    ev.turn_id = Some(turn_id.to_string());
    ev.timestamp = 1_700_000_000_000;
    ev
}

fn turn_ended(event_id: &str, session_id: &str, turn_id: &str, outcome: &str) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::TurnEnded {
            outcome: outcome.to_string(),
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
    ev.turn_id = Some(turn_id.to_string());
    ev.timestamp = 1_700_000_000_100;
    ev
}

fn message_settled(
    event_id: &str,
    session_id: &str,
    item_id: &str,
    final_text: &str,
) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        session_id,
        Channel::Transcript,
        BerryEventPayload::MessageSettled {
            stream: StreamRef::text(format!("stream-{item_id}")),
            item_id: Some(item_id.to_string()),
            final_text: final_text.to_string(),
            supersedes_stream_id: None,
        },
    );
    ev.timestamp = 1_700_000_000_050;
    ev
}

fn event_frame(id: &str, events: Vec<BerryEvent>) -> Value {
    let params = serde_json::to_value(RunnerEventBatch { events }).expect("batch");
    json!({"id": id, "method": "runner.event", "params": params})
}

async fn post_json(
    client: &Client,
    hub: &Hub,
    path: &str,
    body: Value,
    bearer: Option<&str>,
) -> (u16, Value) {
    let mut req = client.post(hub.url(path)).json(&body);
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    let resp = req.send().await.expect("POST request");
    let status = resp.status().as_u16();
    let value: Value = resp.json().await.expect("POST JSON response");
    (status, value)
}

async fn get_json(client: &Client, hub: &Hub, path: &str, bearer: Option<&str>) -> (u16, Value) {
    let mut req = client.get(hub.url(path));
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    let resp = req.send().await.expect("GET request");
    let status = resp.status().as_u16();
    let value: Value = resp.json().await.expect("GET JSON response");
    (status, value)
}

async fn create_session(client: &Client, hub: &Hub, machine_id: &str) -> String {
    let (status, body) = post_json(
        client,
        hub,
        "/api/v1/sessions",
        json!({"machineId": machine_id}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert!(
        status == 200 || status == 201,
        "create session: {status} {body}"
    );
    body["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string()
}

async fn runner_send_event(runner: &mut Ws, id: &str, events: Vec<BerryEvent>) {
    send_json(runner, &event_frame(id, events)).await;
    let resp = recv_response(runner, id, WAIT)
        .await
        .unwrap_or_else(|| panic!("runner.event response for {id}"));
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");
}

async fn recv_event(client_ws: &mut Ws, event_type: &str) -> Value {
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for hub.event {event_type}"
        );
        let frame = recv_json(client_ws, remaining)
            .await
            .unwrap_or_else(|| panic!("connection closed while waiting for {event_type}"));
        if frame["method"] == "hub.event"
            && frame["params"]["event"]["payload"]["type"] == event_type
        {
            return frame["params"]["event"].clone();
        }
    }
}

async fn get_messages(client: &Client, hub: &Hub, session_id: &str, query: &str) -> Vec<Value> {
    let path = if query.is_empty() {
        format!("/api/v1/sessions/{session_id}/messages")
    } else {
        format!("/api/v1/sessions/{session_id}/messages?{query}")
    };
    let (status, body) = get_json(client, hub, &path, Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "GET {path}: {body}");
    body["messages"].as_array().cloned().unwrap_or_default()
}

fn ids_seqs(messages: &[Value]) -> Vec<(String, i64)> {
    messages
        .iter()
        .map(|m| {
            (
                m["id"].as_str().unwrap_or_default().to_string(),
                m["seq"].as_i64().unwrap_or(-1),
            )
        })
        .collect()
}

fn roles(messages: &[Value]) -> Vec<&str> {
    messages
        .iter()
        .map(|m| m["role"].as_str().unwrap_or_default())
        .collect()
}

async fn prompt_dispatched(
    client: &Client,
    hub: &Hub,
    session_id: &str,
    prompt: &str,
    command_id: &str,
    client_message_id: &str,
) {
    let (status, body) = post_json(
        client,
        hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({
            "prompt": prompt,
            "commandId": command_id,
            "clientMessageId": client_message_id,
        }),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "prompt {client_message_id}: {body}");
    assert_eq!(
        body["state"], "dispatched",
        "prompt {client_message_id}: {body}"
    );
}

// ---------------------------------------------------------------------------
// 1. Multi-turn direct prompts: user/assistant seq strictly increasing +
//    before/after pagination with no holes or duplicates.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn direct_prompt_turns_interleave_seqs_and_paginate_without_gaps() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping direct_prompt_turns_interleave_seqs_and_paginate_without_gaps: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session_id = create_session(&client, &hub, "m1").await;
    let mut runner = connect_runner(&hub, "m1").await;

    for i in 1..=3 {
        prompt_dispatched(
            &client,
            &hub,
            &session_id,
            &format!("question {i}"),
            &format!("cmd-{i}"),
            &format!("cm-{i}"),
        )
        .await;
        let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
            .await
            .unwrap_or_else(|| panic!("prompt {i} dispatched to runner"));
        assert_eq!(cmd["params"]["clientMessageId"], format!("cm-{i}"));
        assert_eq!(cmd["params"]["prompt"], format!("question {i}"));

        let turn_id = format!("turn_{i}");
        runner_send_event(
            &mut runner,
            &format!("evt-batch-{i}"),
            vec![
                turn_started(&format!("evt-start-{i}"), &session_id, &turn_id),
                message_settled(
                    &format!("evt-settle-{i}"),
                    &session_id,
                    &format!("item-{i}"),
                    &format!("answer {i}"),
                ),
                turn_ended(&format!("evt-end-{i}"), &session_id, &turn_id, "completed"),
            ],
        )
        .await;
        // The `runner.event` response is queued before the hub runs
        // `handle_turn_end_transitions`; the runner WS reads frames one at a
        // time, so an empty follow-up batch acts as a barrier: its response can
        // only arrive after the previous frame (and its active-turn cleanup)
        // finished.
        runner_send_event(&mut runner, &format!("evt-barrier-{i}"), vec![]).await;
    }

    let messages = get_messages(&client, &hub, &session_id, "").await;
    assert_eq!(
        ids_seqs(&messages),
        vec![
            ("cm-1".to_string(), 1),
            ("item-1".to_string(), 2),
            ("cm-2".to_string(), 3),
            ("item-2".to_string(), 4),
            ("cm-3".to_string(), 5),
            ("item-3".to_string(), 6),
        ],
        "user/assistant message seqs must interleave in send order"
    );
    assert_eq!(
        roles(&messages),
        vec![
            "user",
            "assistant",
            "user",
            "assistant",
            "user",
            "assistant"
        ]
    );

    // Backward pagination (`before` exclusive) walks the whole timeline with no
    // gaps or duplicates.
    let mut pages: Vec<Vec<(String, i64)>> = Vec::new();
    let mut before: Option<i64> = None;
    loop {
        let query = match before {
            Some(seq) => format!("limit=2&before={seq}"),
            None => "limit=2".to_string(),
        };
        let page = get_messages(&client, &hub, &session_id, &query).await;
        if page.is_empty() {
            break;
        }
        before = Some(page[0]["seq"].as_i64().expect("seq"));
        pages.push(ids_seqs(&page));
    }
    let walked: Vec<(String, i64)> = pages.into_iter().rev().flatten().collect();
    assert_eq!(
        walked,
        ids_seqs(&messages),
        "backward pages cover every row once"
    );

    // Forward catch-up via `after` and its `afterSeq` alias.
    let page = get_messages(&client, &hub, &session_id, "limit=2&after=2").await;
    assert_eq!(
        ids_seqs(&page),
        vec![("cm-2".to_string(), 3), ("item-2".to_string(), 4)]
    );
    let page = get_messages(&client, &hub, &session_id, "limit=2&afterSeq=4").await;
    assert_eq!(
        ids_seqs(&page),
        vec![("cm-3".to_string(), 5), ("item-3".to_string(), 6)]
    );
    assert!(
        get_messages(&client, &hub, &session_id, "limit=2&after=6")
            .await
            .is_empty()
    );
    assert_eq!(
        get_messages(&client, &hub, &session_id, "limit=2&after=0")
            .await
            .len(),
        2
    );

    // Both bounds: newest rows inside the open range (1, 6).
    let page = get_messages(&client, &hub, &session_id, "limit=2&after=1&before=6").await;
    assert_eq!(
        ids_seqs(&page),
        vec![("item-2".to_string(), 4), ("cm-3".to_string(), 5)]
    );

    // Malformed integer cursors -> 400 with the existing/new error codes.
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/messages?after=abc"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400, "invalid after: {body}");
    assert_eq!(body["error"]["code"], "invalid_after");
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/messages?before=abc"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400, "invalid before: {body}");
    assert_eq!(body["error"]["code"], "invalid_before");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 2. Queued prompt re-sequencing: dispatched prompt moves after the settled
//    assistant reply; remaining queued prompts stay behind it.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn queued_prompt_is_resequenced_after_settled_reply_at_dispatch() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping queued_prompt_is_resequenced_after_settled_reply_at_dispatch: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session_id = create_session(&client, &hub, "m1").await;
    let mut runner = connect_runner(&hub, "m1").await;
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    // Turn 1: direct prompt u1 dispatched.
    prompt_dispatched(
        &client,
        &hub,
        &session_id,
        "first prompt",
        "cmd-u1",
        "cm-u1",
    )
    .await;
    let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("first prompt dispatched");
    assert_eq!(cmd["params"]["clientMessageId"], "cm-u1");
    runner_send_event(
        &mut runner,
        "evt-start-1",
        vec![turn_started("evt-t1-start", &session_id, "turn_1")],
    )
    .await;
    let _ = recv_event(&mut client_ws, "turn.started").await;

    // While turn_1 is active, queue Q1.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({
            "prompt": "queued prompt",
            "commandId": "cmd-q1",
            "clientMessageId": "cm-q1",
        }),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "queued prompt: {body}");
    assert_eq!(body["state"], "queued");
    let queued = recv_event(&mut client_ws, "prompt.queued").await;
    assert_eq!(queued["payload"]["clientMessageId"], "cm-q1");

    // Before the turn settles, Q1 still sorts right after u1 (seq 2, queued).
    let before = get_messages(&client, &hub, &session_id, "").await;
    assert_eq!(
        ids_seqs(&before),
        vec![("cm-u1".to_string(), 1), ("cm-q1".to_string(), 2)]
    );
    assert_eq!(before[1]["deliveryState"], "queued");

    // Turn 1 settles: assistant reply gets seq 3, then turn.ended dispatches
    // Q1 and re-sequences its projection past the reply (seq 4).
    runner_send_event(
        &mut runner,
        "evt-turn1-done",
        vec![
            message_settled("evt-settle-1", &session_id, "item-1", "answer 1"),
            turn_ended("evt-t1-end", &session_id, "turn_1", "completed"),
        ],
    )
    .await;
    let cmd_q1 = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("queued prompt dispatched after turn_1 ended");
    assert_eq!(cmd_q1["params"]["commandId"], "cmd-q1");
    assert_eq!(cmd_q1["params"]["clientMessageId"], "cm-q1");

    let mid = get_messages(&client, &hub, &session_id, "").await;
    assert_eq!(
        ids_seqs(&mid),
        vec![
            ("cm-u1".to_string(), 1),
            ("item-1".to_string(), 3),
            ("cm-q1".to_string(), 4),
        ],
        "dispatched queued prompt must sort after the settled assistant reply"
    );
    assert_eq!(roles(&mid), vec!["user", "assistant", "user"]);
    assert_eq!(mid[2]["deliveryState"], "dispatched");

    // Turn 2 settles for Q1: its reply continues after Q1.
    runner_send_event(
        &mut runner,
        "evt-turn2-done",
        vec![
            turn_started("evt-t2-start", &session_id, "turn_2"),
            message_settled("evt-settle-2", &session_id, "item-2", "answer 2"),
            turn_ended("evt-t2-end", &session_id, "turn_2", "completed"),
        ],
    )
    .await;

    let after = get_messages(&client, &hub, &session_id, "").await;
    assert_eq!(
        ids_seqs(&after),
        vec![
            ("cm-u1".to_string(), 1),
            ("item-1".to_string(), 3),
            ("cm-q1".to_string(), 4),
            ("item-2".to_string(), 5),
        ]
    );
    assert_eq!(
        roles(&after),
        vec!["user", "assistant", "user", "assistant"]
    );

    // Pagination over the gapped seq values (2 is vacated) still visits every
    // row exactly once, in conversational order.
    let page = get_messages(&client, &hub, &session_id, "limit=2").await;
    assert_eq!(
        ids_seqs(&page),
        vec![("cm-q1".to_string(), 4), ("item-2".to_string(), 5)]
    );
    let page = get_messages(&client, &hub, &session_id, "limit=2&before=4").await;
    assert_eq!(
        ids_seqs(&page),
        vec![("cm-u1".to_string(), 1), ("item-1".to_string(), 3)]
    );
    assert!(
        get_messages(&client, &hub, &session_id, "limit=2&before=1")
            .await
            .is_empty()
    );
    let after_3 = get_messages(&client, &hub, &session_id, "after=3").await;
    assert_eq!(
        ids_seqs(&after_3),
        vec![("cm-q1".to_string(), 4), ("item-2".to_string(), 5)]
    );

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 3. Legacy imported seq (explicit) interop: new prompts continue at max + 1.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn legacy_imported_seqs_are_preserved_and_new_messages_continue_after_max() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping legacy_imported_seqs_are_preserved_and_new_messages_continue_after_max: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session_id = create_session(&client, &hub, "m1").await;

    // Simulate legacy importer rows written with explicit seq in the old
    // unified (interleaved user/assistant) sequence.
    for (id, seq, role, text) in [
        ("legacy-u1", 54712i64, "user", "旧问题一"),
        ("legacy-a1", 54713, "assistant", "旧回答一"),
        ("legacy-u2", 67150, "user", "旧问题二"),
        ("legacy-a2", 67156, "assistant", "旧回答二"),
    ] {
        db.store
            .insert_message(NewMessage {
                id: id.to_string(),
                session_id: session_id.clone(),
                seq,
                local_id: None,
                role: Some(role.to_string()),
                content: json!({"type": "text", "text": text}),
                created_at: 1_700_000_000_000 + seq,
            })
            .await
            .expect("insert legacy message");
    }

    let mut runner = connect_runner(&hub, "m1").await;
    prompt_dispatched(
        &client,
        &hub,
        &session_id,
        "new question after import",
        "cmd-new",
        "cm-new",
    )
    .await;
    let _cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("new prompt dispatched");
    runner_send_event(
        &mut runner,
        "evt-new-settle",
        vec![message_settled(
            "evt-settle-new",
            &session_id,
            "item-new",
            "new answer after import",
        )],
    )
    .await;

    let messages = get_messages(&client, &hub, &session_id, "").await;
    assert_eq!(
        ids_seqs(&messages),
        vec![
            ("legacy-u1".to_string(), 54712),
            ("legacy-a1".to_string(), 54713),
            ("legacy-u2".to_string(), 67150),
            ("legacy-a2".to_string(), 67156),
            ("cm-new".to_string(), 67157),
            ("item-new".to_string(), 67158),
        ],
        "legacy seq stays untouched; new user/assistant continue at legacy max + 1"
    );

    // Pagination tail / before / after across the legacy boundary.
    let tail = get_messages(&client, &hub, &session_id, "limit=2").await;
    assert_eq!(
        ids_seqs(&tail),
        vec![
            ("cm-new".to_string(), 67157),
            ("item-new".to_string(), 67158)
        ]
    );
    let before = get_messages(&client, &hub, &session_id, "limit=2&before=67157").await;
    assert_eq!(
        ids_seqs(&before),
        vec![
            ("legacy-u2".to_string(), 67150),
            ("legacy-a2".to_string(), 67156)
        ]
    );
    let after = get_messages(&client, &hub, &session_id, "after=67156").await;
    assert_eq!(
        ids_seqs(&after),
        vec![
            ("cm-new".to_string(), 67157),
            ("item-new".to_string(), 67158)
        ]
    );

    // All rows are also readable through the store helper unchanged.
    let all = db
        .store
        .list_messages(&session_id, 50, None)
        .await
        .expect("list_messages");
    assert_eq!(all.len(), 6);
    assert_eq!(all[0].seq, 54712);
    assert_eq!(all[5].seq, 67158);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 4. Direct prompt retry (same clientMessageId) keeps its original seq.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn reprojected_user_message_keeps_original_seq() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping reprojected_user_message_keeps_original_seq: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session_id = create_session(&client, &hub, "m1").await;
    let mut runner = connect_runner(&hub, "m1").await;

    prompt_dispatched(&client, &hub, &session_id, "hello", "cmd-1", "cm-1").await;
    let _cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt dispatched");
    runner_send_event(
        &mut runner,
        "evt-settle-1",
        vec![message_settled("evt-s1", &session_id, "item-1", "reply")],
    )
    .await;
    let messages = get_messages(&client, &hub, &session_id, "").await;
    assert_eq!(
        ids_seqs(&messages),
        vec![("cm-1".to_string(), 1), ("item-1".to_string(), 2)]
    );

    // Re-project the same clientMessageId directly through the store (what a
    // retried projection does): content updates, seq stays 1, no duplicate.
    let seq = db
        .store
        .insert_message_next_seq(NewMessage {
            id: "cm-1".to_string(),
            session_id: session_id.clone(),
            seq: 0,
            local_id: Some("cm-1".to_string()),
            role: Some("user".to_string()),
            content: json!({"type": "text", "text": "hello edited"}),
            created_at: 1_700_000_000_999,
        })
        .await
        .expect("re-project user message");
    assert_eq!(seq, 1, "re-projection keeps the original seq");

    let messages = get_messages(&client, &hub, &session_id, "").await;
    assert_eq!(
        ids_seqs(&messages),
        vec![("cm-1".to_string(), 1), ("item-1".to_string(), 2)]
    );
    assert_eq!(messages[0]["content"]["text"], "hello edited");

    hub.abort();
    db.cleanup().await;
}
