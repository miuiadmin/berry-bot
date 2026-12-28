//! An archived session takes no more prompts: what waited in its queue is
//! cancelled with it, each row saying so — and so the session can be deleted
//! (it was refused `session_busy` for as long as the queue stood). Deleting
//! tells the machine's runner to forget the session it kept for this one.
//!
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, RunnerEventBatch};
use common::*;
use std::time::Duration;

const WAIT: Duration = Duration::from_secs(2);
use reqwest::Client;
use serde_json::{Value, json};

#[tokio::test]
async fn archiving_cancels_what_waited_and_the_session_can_be_deleted() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m1", "agent": "dsh"}),
        "post",
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let id = body["session"]["id"].as_str().unwrap().to_string();

    // A runner of the machine is online and runs prompt A; B and C wait
    // behind its turn.
    let mut runner = connect_runner(&hub, "m1").await;
    let (status, body) = post(
        &client,
        &hub,
        &format!("/api/v1/sessions/{id}/prompt"),
        json!({"prompt": "a prompt", "commandId": "cmd-cm-a", "clientMessageId": "cm-a"}),
        "post",
    )
    .await;
    assert_eq!(status, 202, "prompt cm-a: {body}");
    assert!(
        recv_until_method(&mut runner, "hub.command.prompt", WAIT)
            .await
            .is_some(),
        "the runner is asked for prompt A"
    );
    let started = {
        let mut event = BerryEvent::new(
            "evt-start-1",
            &id,
            Channel::State,
            BerryEventPayload::TurnStarted {
                trigger: Some("user_prompt".into()),
                started_modes: None,
                model: None,
                attempt: None,
            },
        );
        event.turn_id = Some("turn_1".to_string());
        event.timestamp = 1_700_000_000_000;
        event
    };
    let batch = serde_json::to_value(RunnerEventBatch {
        events: vec![started],
    })
    .expect("batch");
    send_json(
        &mut runner,
        &json!({"id": "e-start-1", "method": "runner.event", "params": batch}),
    )
    .await;
    let answer = recv_response(&mut runner, "e-start-1", WAIT)
        .await
        .expect("runner.event answered");
    assert!(
        answer.get("error").is_none(),
        "runner.event error: {answer}"
    );

    for client_message_id in ["cm-b", "cm-c"] {
        let (status, body) = post(
            &client,
            &hub,
            &format!("/api/v1/sessions/{id}/prompt"),
            json!({"prompt": "a prompt", "commandId": format!("cmd-{client_message_id}"), "clientMessageId": client_message_id}),
            "post",
        )
        .await;
        assert_eq!(status, 202, "prompt {client_message_id}: {body}");
        assert_eq!(
            body["state"],
            json!("queued"),
            "prompt {client_message_id}: {body}"
        );
    }
    // A queue standing in the session keeps it from being deleted.
    let (status, _) = post(
        &client,
        &hub,
        &format!("/api/v1/sessions/{id}"),
        json!({"status": "archived"}),
        "patch",
    )
    .await;
    assert_eq!(status, 200);

    let rows = messages(&client, &hub, &id).await;
    for client_message_id in ["cm-b", "cm-c"] {
        let row = rows
            .iter()
            .find(|row| {
                ["id", "clientMessageId", "localId"]
                    .iter()
                    .any(|key| row[*key] == client_message_id)
            })
            .unwrap_or_else(|| panic!("prompt {client_message_id} is no row: {rows:?}"));
        assert_eq!(
            row["deliveryState"],
            json!("cancelled"),
            "prompt {client_message_id}: {row}"
        );
    }
    assert_eq!(
        db.store.count_queued_prompts(&id).await.unwrap(),
        0,
        "nothing is left waiting in an archived session"
    );

    // So it can be deleted, and is gone.
    let (status, _) = post(
        &client,
        &hub,
        &format!("/api/v1/sessions/{id}"),
        Value::Null,
        "delete",
    )
    .await;
    assert_eq!(status, 204);
    let resp = client
        .get(hub.url(&format!("/api/v1/sessions/{id}")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET session");
    assert_eq!(resp.status().as_u16(), 404);
    db.cleanup().await;
}

/// One request of the few kinds this test makes, answered with its status
/// and JSON body (an empty body reads as null).
async fn post(client: &Client, hub: &Hub, path: &str, body: Value, verb: &str) -> (u16, Value) {
    let request = match verb {
        "post" => client.post(hub.url(path)),
        "patch" => client.patch(hub.url(path)),
        "delete" => client.delete(hub.url(path)),
        other => panic!("no request of kind {other}"),
    };
    let request = if body.is_null() {
        request
    } else {
        request.json(&body)
    };
    let resp = request
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("request sent");
    let status = resp.status().as_u16();
    let text = resp.text().await.expect("response body");
    let value = if text.trim().is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&text).unwrap_or_else(|err| panic!("not JSON: {text} ({err})"))
    };
    (status, value)
}

async fn messages(client: &Client, hub: &Hub, session_id: &str) -> Vec<Value> {
    let resp = client
        .get(hub.url(&format!("/api/v1/sessions/{session_id}/messages")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET messages");
    assert_eq!(resp.status().as_u16(), 200);
    let body: Value = resp.json().await.expect("messages JSON");
    body["messages"].as_array().cloned().unwrap_or_default()
}
