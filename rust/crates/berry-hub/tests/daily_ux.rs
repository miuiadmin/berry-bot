//! Daily UX parity integration tests: title auto/manual lock (B-07), pin
//! (B-10), read state/unread (B-09), archive filters/delete (B-08), message
//! delete/truncate (B-04).
//!
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use std::time::Duration;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, RunnerEventBatch, StreamRef};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(2);

fn delta(event_id: &str, session_id: &str, text: &str) -> BerryEvent {
    BerryEvent::new(
        event_id,
        session_id,
        Channel::Transcript,
        BerryEventPayload::MessageDelta {
            stream: StreamRef::text("s1"),
            offset: 0,
            delta: text.to_string(),
            revision: None,
        },
    )
}

fn notice(event_id: &str, session_id: &str, text: &str) -> BerryEvent {
    BerryEvent::new(
        event_id,
        session_id,
        Channel::Transcript,
        BerryEventPayload::Notice {
            severity: None,
            title: None,
            description: None,
            message: Some(text.to_string()),
            code: None,
            source: None,
            data: None,
            in_transcript: None,
        },
    )
}

fn event_frame(id: &str, events: Vec<BerryEvent>) -> Value {
    let params = serde_json::to_value(RunnerEventBatch { events }).expect("batch");
    json!({"id": id, "method": "runner.event", "params": params})
}

async fn json_response(resp: reqwest::Response) -> (u16, Value) {
    let status = resp.status().as_u16();
    let value = resp.json().await.expect("JSON response body");
    (status, value)
}

async fn request_json(
    client: &Client,
    method: reqwest::Method,
    url: String,
    body: Option<Value>,
    bearer: Option<&str>,
) -> (u16, Value) {
    let mut req = client.request(method, url);
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    if let Some(body) = body {
        req = req.json(&body);
    }
    json_response(req.send().await.expect("request")).await
}

async fn get_json(client: &Client, hub: &Hub, path: &str, bearer: Option<&str>) -> (u16, Value) {
    request_json(client, reqwest::Method::GET, hub.url(path), None, bearer).await
}

async fn post_json(
    client: &Client,
    hub: &Hub,
    path: &str,
    body: Value,
    bearer: Option<&str>,
) -> (u16, Value) {
    request_json(
        client,
        reqwest::Method::POST,
        hub.url(path),
        Some(body),
        bearer,
    )
    .await
}

async fn put_json(
    client: &Client,
    hub: &Hub,
    path: &str,
    body: Value,
    bearer: Option<&str>,
) -> (u16, Value) {
    request_json(
        client,
        reqwest::Method::PUT,
        hub.url(path),
        Some(body),
        bearer,
    )
    .await
}

async fn patch_json(
    client: &Client,
    hub: &Hub,
    path: &str,
    body: Value,
    bearer: Option<&str>,
) -> (u16, Value) {
    request_json(
        client,
        reqwest::Method::PATCH,
        hub.url(path),
        Some(body),
        bearer,
    )
    .await
}

async fn delete_json(client: &Client, hub: &Hub, path: &str, bearer: Option<&str>) -> (u16, Value) {
    let mut req = client.delete(hub.url(path));
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    let resp = req.send().await.expect("delete request");
    let status = resp.status().as_u16();
    let text = resp.text().await.expect("delete body");
    let value = if text.trim().is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&text).expect("delete JSON body")
    };
    (status, value)
}

async fn create_session(client: &Client, hub: &Hub, body: Value, bearer: &str) -> Value {
    let (status, resp) = post_json(client, hub, "/api/v1/sessions", body, Some(bearer)).await;
    assert_eq!(status, 200, "create session: {resp}");
    resp["session"].clone()
}

async fn register_and_login(client: &Client, hub: &Hub, username: &str, namespace: &str) -> String {
    let (status, body) = post_json(
        client,
        hub,
        "/api/v1/auth/register",
        json!({"username": username, "password": "password-123", "namespace": namespace}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "register {username}: {body}");
    let (status, body) = post_json(
        client,
        hub,
        "/api/v1/auth/login",
        json!({"username": username, "password": "password-123"}),
        None,
    )
    .await;
    assert_eq!(status, 200, "login {username}: {body}");
    body["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string()
}

#[tokio::test]
async fn title_patch_lock_auto_title_and_events() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // --- manual rename + lock + broadcast event ---
    let session = create_session(
        &client,
        &hub,
        json!({"sessionId": "ux-title-1", "machineId": "m1"}),
        CLIENT_TOKEN,
    )
    .await;
    assert_eq!(session["title"], Value::Null);
    assert_eq!(session["titleLocked"], false);

    // Overlong title is rejected before anything is written.
    let too_long = "a".repeat(201);
    let (status, body) = patch_json(
        &client,
        &hub,
        "/api/v1/sessions/ux-title-1",
        json!({"title": too_long}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_title");
    let (_, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/ux-title-1",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(body["session"]["title"], Value::Null);
    assert_eq!(body["session"]["titleLocked"], false);

    // Trimmed manual title locks the session (manual PATCH does not append an
    // event; the response and GET carry the updated SessionDto).
    let (status, body) = patch_json(
        &client,
        &hub,
        "/api/v1/sessions/ux-title-1",
        json!({"title": "  手动 标题  "}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["session"]["title"], "手动 标题");
    assert_eq!(body["session"]["titleLocked"], true);

    // A runner-emitted title event cannot overwrite a locked title.
    let mut runner = connect_runner(&hub, "m1").await;
    let runner_title = BerryEvent::new(
        "evt-runner-title",
        "ux-title-1",
        Channel::State,
        BerryEventPayload::SessionTitleChanged {
            title: "Agent Title".into(),

            previous_title: None,
            actor: None,
            reason: None,
            cleared: None,
            applied: None,
            locked: None,
            rename_id: None,
        },
    );
    send_json(&mut runner, &event_frame("e-title", vec![runner_title])).await;
    let resp = recv_response(&mut runner, "e-title", WAIT)
        .await
        .expect("runner event response");
    assert_eq!(resp["result"]["accepted"], 1);
    let (_, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/ux-title-1",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(body["session"]["title"], "手动 标题");

    // --- auto title on first prompt for an untitled session ---
    let _s2 = create_session(
        &client,
        &hub,
        json!({"sessionId": "ux-title-2", "machineId": "m1"}),
        CLIENT_TOKEN,
    )
    .await;
    let long_prompt = "  Build   a feature\nplease, with a very long line that should be truncated because it exceeds sixty characters total  ";
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/ux-title-2/prompt",
        json!({"prompt": long_prompt, "clientMessageId": "cm-1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    let (_, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/ux-title-2",
        Some(CLIENT_TOKEN),
    )
    .await;
    let auto_title = body["session"]["title"]
        .as_str()
        .expect("auto title")
        .to_string();
    assert!(
        auto_title.starts_with("Build a feature please, with a very long"),
        "{auto_title}"
    );
    assert!(auto_title.ends_with('…'), "{auto_title}");
    assert_eq!(auto_title.chars().count(), 60, "{auto_title}");
    assert_eq!(body["session"]["titleLocked"], false);
    // First prompt appended a session.title.changed event.
    let (_, events) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/ux-title-2/events",
        Some(CLIENT_TOKEN),
    )
    .await;
    let title_events: Vec<&Value> = events["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["payload"]["type"] == "session.title.changed")
        .collect();
    assert_eq!(title_events.len(), 1, "{events}");
    assert_eq!(title_events[0]["payload"]["title"], auto_title);

    // Second prompt does not overwrite the title.
    let (status, _) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/ux-title-2/prompt",
        json!({"prompt": "second prompt", "clientMessageId": "cm-2"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202);
    let (_, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/ux-title-2",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(body["session"]["title"], auto_title);
    let (_, events) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/ux-title-2/events",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(
        events["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["payload"]["type"] == "session.title.changed")
            .count(),
        1,
        "{events}"
    );

    // Clearing with whitespace releases the lock and clears the title.
    let (status, body) = patch_json(
        &client,
        &hub,
        "/api/v1/sessions/ux-title-1",
        json!({"title": "   "}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["session"]["title"], Value::Null);
    assert_eq!(body["session"]["titleLocked"], false);

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn pin_archive_filters_and_role_guarded_delete() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    for id in ["pin-old", "pin-mid", "pin-new"] {
        create_session(
            &client,
            &hub,
            json!({"sessionId": id, "machineId": "m1"}),
            CLIENT_TOKEN,
        )
        .await;
    }
    for (id, ts) in [("pin-old", 1000_i64), ("pin-mid", 2000), ("pin-new", 3000)] {
        sqlx::query("UPDATE sessions SET updated_at = ? WHERE id = ?")
            .bind(ts)
            .bind(id)
            .execute(db.store.pool())
            .await
            .unwrap();
    }

    // Pin the oldest -> sorts first and exposes pinned/pinnedAt.
    let (status, body) = patch_json(
        &client,
        &hub,
        "/api/v1/sessions/pin-old",
        json!({"pinned": true}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["session"]["pinned"], true);
    assert!(body["session"]["pinnedAt"].as_i64().is_some());

    let (_, list) = get_json(&client, &hub, "/api/v1/sessions", Some(CLIENT_TOKEN)).await;
    let ids: Vec<&str> = list["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["pin-old", "pin-new", "pin-mid"]);

    let (_, only) = get_json(
        &client,
        &hub,
        "/api/v1/sessions?pinned=true",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(only["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(only["sessions"][0]["id"], "pin-old");
    let (_, only2) = get_json(
        &client,
        &hub,
        "/api/v1/sessions?pinned=1",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(only2["sessions"][0]["id"], "pin-old");
    let (_, unpinned) = get_json(
        &client,
        &hub,
        "/api/v1/sessions?pinned=false",
        Some(CLIENT_TOKEN),
    )
    .await;
    let unpinned_ids: Vec<&str> = unpinned["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap())
        .collect();
    assert_eq!(unpinned_ids, vec!["pin-new", "pin-mid"]);
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions?pinned=bogus",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_query");

    // Unpin clears pinnedAt.
    let (_, body) = patch_json(
        &client,
        &hub,
        "/api/v1/sessions/pin-old",
        json!({"pinned": false}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(body["session"]["pinned"], false);
    assert_eq!(body["session"]["pinnedAt"], Value::Null);

    // Archive pin-mid -> archived filters.
    let (status, body) = patch_json(
        &client,
        &hub,
        "/api/v1/sessions/pin-mid",
        json!({"status": "archived"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["session"]["status"], "archived");

    let (_, all) = get_json(&client, &hub, "/api/v1/sessions", Some(CLIENT_TOKEN)).await;
    let all_ids: Vec<&str> = all["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap())
        .collect();
    assert!(all_ids.contains(&"pin-mid"));
    for q in ["archived=true", "archived=only"] {
        let (_, body) = get_json(
            &client,
            &hub,
            &format!("/api/v1/sessions?{q}"),
            Some(CLIENT_TOKEN),
        )
        .await;
        let ids: Vec<&str> = body["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["pin-mid"], "{q}: {body}");
    }
    for q in ["archived=exclude", "archived=active"] {
        let (_, body) = get_json(
            &client,
            &hub,
            &format!("/api/v1/sessions?{q}"),
            Some(CLIENT_TOKEN),
        )
        .await;
        let ids: Vec<&str> = body["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["id"].as_str().unwrap())
            .collect();
        assert!(!ids.contains(&"pin-mid"), "{q}: {body}");
        assert!(ids.contains(&"pin-new"));
    }
    let (_, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions?archived=all",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert!(
        body["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"] == "pin-mid")
    );
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions?archived=bogus",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_query");

    // Restore then archive again, then DELETE archived session.
    let (status, _) = patch_json(
        &client,
        &hub,
        "/api/v1/sessions/pin-mid",
        json!({"status": "active"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    let (status, body) = delete_json(
        &client,
        &hub,
        "/api/v1/sessions/pin-mid",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], "session_not_archived");

    let (status, _) = patch_json(
        &client,
        &hub,
        "/api/v1/sessions/pin-mid",
        json!({"status": "archived"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);

    // Archived session with a queued prompt is refused.
    create_session(
        &client,
        &hub,
        json!({"sessionId": "pin-busy", "machineId": "m1"}),
        CLIENT_TOKEN,
    )
    .await;
    let (status, body) = patch_json(
        &client,
        &hub,
        "/api/v1/sessions/pin-busy",
        json!({"status": "archived"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    db.store
        .enqueue_prompt("pin-busy", "cm-b", "cmd-b", "queued", None, 1)
        .await
        .unwrap();
    let (status, body) = delete_json(
        &client,
        &hub,
        "/api/v1/sessions/pin-busy",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], "session_busy");

    // Clean archived session deletes (204) and cascades.
    db.store
        .append_event("pin-mid", delta("evt-pm", "pin-mid", "hello"))
        .await
        .unwrap();
    let (status, _) = delete_json(
        &client,
        &hub,
        "/api/v1/sessions/pin-mid",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 204);
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/pin-mid",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], "session_not_found");
    assert_eq!(db.store.count_events("pin-mid").await.unwrap(), 0);

    // Unknown session delete -> 404.
    let (status, body) =
        delete_json(&client, &hub, "/api/v1/sessions/nope", Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], "session_not_found");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn read_state_is_per_caller_and_unread_is_derived() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let alice = register_and_login(&client, &hub, "alice-r", "ns-a").await;
    let bob = register_and_login(&client, &hub, "bob-r", "ns-b").await;

    // Sessions in two namespaces (no machine needed).
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"sessionId": "read-a", "namespace": "ns-a"}),
        Some(&alice),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"sessionId": "read-b", "namespace": "ns-b"}),
        Some(&bob),
    )
    .await;
    assert_eq!(status, 200, "{body}");

    for i in 1..=5 {
        db.store
            .append_event("read-a", notice(&format!("ra-{i}"), "read-a", "x"))
            .await
            .unwrap();
    }
    for i in 1..=2 {
        db.store
            .append_event("read-b", notice(&format!("rb-{i}"), "read-b", "x"))
            .await
            .unwrap();
    }

    // Alice list: unreadCount = lastSeq (5), lastReadSeq = 0.
    let (status, list) = get_json(&client, &hub, "/api/v1/sessions", Some(&alice)).await;
    assert_eq!(status, 200, "{list}");
    let item = &list["sessions"][0];
    assert_eq!(item["id"], "read-a");
    assert_eq!(item["unreadCount"], 5);
    assert_eq!(item["lastReadSeq"], 0);
    let (_, detail) = get_json(&client, &hub, "/api/v1/sessions/read-a", Some(&alice)).await;
    assert_eq!(detail["session"]["unreadCount"], 5);
    assert_eq!(detail["session"]["lastReadSeq"], 0);
    let (status, state) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/read-a/read-state",
        Some(&alice),
    )
    .await;
    assert_eq!(status, 200, "{state}");
    assert_eq!(state["lastReadSeq"], 0);
    assert_eq!(state["lastReadAt"], Value::Null);
    assert_eq!(state["unreadCount"], 5);

    // Mark read with default lastReadSeq = lastSeq.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/read-a/read",
        json!({}),
        Some(&alice),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["lastReadSeq"], 5);
    assert_eq!(body["unreadCount"], 0);
    assert!(body["lastReadAt"].as_i64().unwrap() > 0);
    let (_, list) = get_json(&client, &hub, "/api/v1/sessions", Some(&alice)).await;
    assert_eq!(list["sessions"][0]["unreadCount"], 0);
    assert_eq!(list["sessions"][0]["lastReadSeq"], 5);

    // A new content event increments unread again; a streaming-only delta
    // advances lastSeq but not the transcript watermark or unread count.
    db.store
        .append_event("read-a", notice("ra-6", "read-a", "x"))
        .await
        .unwrap();
    let (_, list) = get_json(&client, &hub, "/api/v1/sessions", Some(&alice)).await;
    assert_eq!(list["sessions"][0]["unreadCount"], 1);
    assert_eq!(list["sessions"][0]["lastReadSeq"], 5);
    db.store
        .append_event("read-a", delta("ra-7", "read-a", "x"))
        .await
        .unwrap();
    let (_, list) = get_json(&client, &hub, "/api/v1/sessions", Some(&alice)).await;
    assert_eq!(list["sessions"][0]["unreadCount"], 1);
    assert_eq!(list["sessions"][0]["lastSeq"], 7);

    // Explicit lastReadSeq within [0, lastSeq] is accepted; a stale lower
    // value is ignored (writes are monotonic); out of range 400.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/read-a/read",
        json!({"lastReadSeq": 3}),
        Some(&alice),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["lastReadSeq"], 5);
    assert_eq!(body["unreadCount"], 1);
    for bad in [-1_i64, 8] {
        let (status, body) = post_json(
            &client,
            &hub,
            "/api/v1/sessions/read-a/read",
            json!({"lastReadSeq": bad}),
            Some(&alice),
        )
        .await;
        assert_eq!(status, 400, "bad {bad}: {body}");
        assert_eq!(body["error"]["code"], "invalid_request");
    }
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/read-a/read",
        json!({}),
        Some(&bob),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], "session_not_found");
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/read-a/read-state",
        Some(&bob),
    )
    .await;
    assert_eq!(status, 404, "{body}");

    // Bob's own session is independent: unread 2.
    let (_, list) = get_json(&client, &hub, "/api/v1/sessions", Some(&bob)).await;
    assert_eq!(list["sessions"][0]["id"], "read-b");
    assert_eq!(list["sessions"][0]["unreadCount"], 2);
    assert_eq!(list["sessions"][0]["lastReadSeq"], 0);

    // Admin read state is independent from Alice's.
    let (_, list) = get_json(
        &client,
        &hub,
        "/api/v1/sessions?namespace=ns-a",
        Some(CLIENT_TOKEN),
    )
    .await;
    let admin_view = list["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == "read-a")
        .unwrap();
    assert_eq!(admin_view["unreadCount"], 6);
    assert_eq!(admin_view["lastReadSeq"], 0);
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/read-a/read",
        json!({"lastReadSeq": 6}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["unreadCount"], 0);
    assert_eq!(body["manualUnread"], false);
    let admin_version = body["version"].as_i64().unwrap();
    let (_, alice_state) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/read-a/read-state",
        Some(&alice),
    )
    .await;
    assert_eq!(alice_state["lastReadSeq"], 5);
    assert_eq!(alice_state["unreadCount"], 1);

    // Manual unread via PUT read-state keeps the watermark, sets the flag and
    // bumps the version; a stale expectedVersion answers 409 with readState.
    let (status, body) = put_json(
        &client,
        &hub,
        "/api/v1/sessions/read-a/read-state",
        json!({"type": "unread", "expectedVersion": admin_version}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["manualUnread"], true);
    assert_eq!(body["lastReadSeq"], 6);
    assert_eq!(body["version"].as_i64().unwrap(), admin_version + 1);
    let manual_version = body["version"].as_i64().unwrap();
    let (_, list) = get_json(
        &client,
        &hub,
        "/api/v1/sessions?namespace=ns-a",
        Some(CLIENT_TOKEN),
    )
    .await;
    let row = list["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == "read-a")
        .unwrap();
    assert_eq!(row["manualUnread"], true);
    assert_eq!(row["readStateVersion"], manual_version);
    let (status, body) = put_json(
        &client,
        &hub,
        "/api/v1/sessions/read-a/read-state",
        json!({"type": "unread", "expectedVersion": admin_version}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], "read_state_conflict");
    assert_eq!(body["readState"]["manualUnread"], true);
    assert_eq!(body["readState"]["version"], manual_version);
    // A stale automatic read is never a conflict: the newer manual flag it did
    // not see survives, and a revision past the content head clamps to it
    // (ra-7 is a streaming delta at journal seq 7; transcriptSeq is 6).
    let (status, body) = put_json(
        &client,
        &hub,
        "/api/v1/sessions/read-a/read-state",
        json!({"type": "read", "readRevision": 7, "expectedVersion": admin_version}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        body["lastReadSeq"], 6,
        "the cursor stops at the content head"
    );
    assert_eq!(
        body["manualUnread"], true,
        "a stale read cannot clear a newer manual choice"
    );
    assert_eq!(body["version"], manual_version, "no state changed, no step");
    // The read that observed the manual flag clears it and steps the version.
    let (status, body) = put_json(
        &client,
        &hub,
        "/api/v1/sessions/read-a/read-state",
        json!({"type": "read", "readRevision": 7, "expectedVersion": manual_version}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["lastReadSeq"], 6);
    assert_eq!(body["manualUnread"], false);
    assert_eq!(body["version"].as_i64().unwrap(), manual_version + 1);

    // Alice is at 5 with one unread notice (seq 6). A journal-seq revision past
    // it advances to the content head (6) and not to the delta's seq (7).
    let (status, body) = put_json(
        &client,
        &hub,
        "/api/v1/sessions/read-a/read-state",
        json!({"type": "read", "readRevision": 7}),
        Some(&alice),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["lastReadSeq"], 6);
    assert_eq!(body["unreadCount"], 0);

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn message_delete_and_truncate_remove_projection_and_search() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    create_session(
        &client,
        &hub,
        json!({"sessionId": "del-msg", "machineId": "m1"}),
        CLIENT_TOKEN,
    )
    .await;
    create_session(
        &client,
        &hub,
        json!({"sessionId": "trunc-msg", "machineId": "m1"}),
        CLIENT_TOKEN,
    )
    .await;

    let mk = |id: &str, sid: &str, seq: i64, text: &str| berry_store::NewMessage {
        id: id.to_string(),
        session_id: sid.to_string(),
        seq,
        local_id: None,
        role: Some("assistant".to_string()),
        content: json!({"type": "text", "text": text}),
        created_at: 1_700_000_000_000 + seq,
    };
    db.store
        .insert_message(mk("m1", "del-msg", 1, "zebra crossing"))
        .await
        .unwrap();
    db.store
        .insert_message(mk("m2", "del-msg", 2, "second"))
        .await
        .unwrap();
    db.store
        .insert_message(mk("t1", "trunc-msg", 1, "keep zebra one"))
        .await
        .unwrap();
    db.store
        .insert_message(mk("t2", "trunc-msg", 2, "drop two"))
        .await
        .unwrap();
    db.store
        .insert_message(mk("t3", "trunc-msg", 3, "drop three"))
        .await
        .unwrap();

    // Search sees the message before deletion.
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/del-msg/messages/search?q=zebra",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["messages"].as_array().unwrap().len(), 1);

    // DELETE a message -> projection + search row gone, idempotent 404 after.
    let (status, body) = delete_json(
        &client,
        &hub,
        "/api/v1/sessions/del-msg/messages/m1",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deletedMessageIds"], json!(["m1"]));
    assert_eq!(body["deletedCount"], 1);
    let (_, messages) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/del-msg/messages",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert!(
        messages["messages"]
            .as_array()
            .unwrap()
            .iter()
            .all(|m| m["id"] != "m1")
    );
    let (_, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/del-msg/messages/search?q=zebra",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert!(body["messages"].as_array().unwrap().is_empty(), "{body}");
    let (status, body) = delete_json(
        &client,
        &hub,
        "/api/v1/sessions/del-msg/messages/m1",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], "message_not_found");

    // Truncate from seq 2 -> removes t2/t3, keeps t1.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/trunc-msg/messages/truncate",
        json!({"fromSeq": 2}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deletedMessageIds"], json!(["t2", "t3"]));
    assert_eq!(body["deletedCount"], 2);
    let (_, messages) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/trunc-msg/messages",
        Some(CLIENT_TOKEN),
    )
    .await;
    let remaining: Vec<&str> = messages["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_str().unwrap())
        .collect();
    assert_eq!(remaining, vec!["t1"]);
    let (_, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/trunc-msg/messages/search?q=drop",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert!(body["messages"].as_array().unwrap().is_empty(), "{body}");

    // Validation: negative fromSeq -> 400; unknown session -> 404.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/trunc-msg/messages/truncate",
        json!({"fromSeq": -1}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_request");
    let (status, body) = delete_json(
        &client,
        &hub,
        "/api/v1/sessions/nope/messages/m1",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], "session_not_found");

    hub.abort();
    db.cleanup().await;
}
