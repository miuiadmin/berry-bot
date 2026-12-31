//! Unified write fence (`2.1-W2-03` / `RC-M2`): `(expectedEpoch,
//! expectedLastSeq)` optimistic lock on delete / rewind / clear / fork /
//! message delete+truncate, gate serialization, and side-state settlement.
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_store::{KIND_REPEAT, NewMessage, NewSessionTask};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const T: i64 = 1_700_000_000_000;

async fn json_response(resp: reqwest::Response) -> (u16, Value) {
    let status = resp.status().as_u16();
    let value = resp.json().await.unwrap_or(Value::Null);
    (status, value)
}

async fn create_session(client: &Client, hub: &Hub, sid: &str) {
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/sessions"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"sessionId": sid, "machineId": "m1", "agent": "claude"}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "create {sid}: {body}");
}

#[tokio::test]
async fn optimistic_fence_guards_rewind_fork_truncate_clear_and_delete() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    create_session(&client, &hub, "s-fence").await;

    // Rewind: stale expectation -> 409 with authoritative state, nothing moved.
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/sessions/s-fence/rewind"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"toSeq": 0, "expectedEpoch": 0, "expectedLastSeq": 9}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], "session_changed", "{body}");
    assert_eq!(body["epoch"], 0, "{body}");
    assert_eq!(body["lastSeq"], 0, "{body}");
    assert_eq!(
        db.store
            .get_session("s-fence")
            .await
            .unwrap()
            .unwrap()
            .epoch,
        0
    );

    // Matching expectation succeeds and advances the epoch.
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/sessions/s-fence/rewind"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"toSeq": 0, "expectedEpoch": 0, "expectedLastSeq": 0}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["session"]["epoch"], 1, "{body}");

    // Fork: the old epoch is stale now; the new one forks.
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/sessions/s-fence/fork"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"newId": "s-fork-a", "expectedEpoch": 0, "expectedLastSeq": 0}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], "session_changed", "{body}");
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/sessions/s-fence/fork"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"newId": "s-fork-b", "expectedEpoch": 1, "expectedLastSeq": 0}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["session"]["id"], "s-fork-b", "{body}");

    // Seed one message so truncate/delete have rows to act on.
    db.store
        .insert_message(NewMessage {
            id: "m-fence".into(),
            session_id: "s-fence".into(),
            seq: 1,
            local_id: None,
            role: Some("assistant".into()),
            content: json!({"type": "text", "text": "hello"}),
            created_at: T + 1,
        })
        .await
        .unwrap();

    // Truncate: stale lastSeq -> 409, nothing deleted.
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/sessions/s-fence/messages/truncate"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"fromSeq": 0, "expectedEpoch": 1, "expectedLastSeq": 4}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], "session_changed", "{body}");
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/sessions/s-fence/messages/truncate"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"fromSeq": 0, "expectedEpoch": 1, "expectedLastSeq": 0}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deletedCount"], 1, "{body}");

    // Clear: stale query expectation -> 409; matching clears and bumps epoch.
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/sessions/s-fence/clear?expectedEpoch=0&expectedLastSeq=0"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], "session_changed", "{body}");
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/sessions/s-fence/clear?expectedEpoch=1&expectedLastSeq=0"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["session"]["epoch"], 2, "{body}");

    // Delete: archive, then a stale query expectation is refused and the
    // session survives; the matching expectation deletes it.
    let (status, body) = json_response(
        client
            .patch(hub.url("/api/v1/sessions/s-fence"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"status": "archived"}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = json_response(
        client
            .delete(hub.url("/api/v1/sessions/s-fence?expectedEpoch=0&expectedLastSeq=0"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], "session_changed", "{body}");
    assert!(db.store.get_session("s-fence").await.unwrap().is_some());
    let (status, _) = json_response(
        client
            .delete(hub.url("/api/v1/sessions/s-fence?expectedEpoch=2&expectedLastSeq=0"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 204);
    assert!(db.store.get_session("s-fence").await.unwrap().is_none());

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn concurrent_rewinds_on_the_same_expectation_serialize() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    create_session(&client, &hub, "s-race").await;

    let fire = |n: u32| {
        let client = client.clone();
        let url = hub.url("/api/v1/sessions/s-race/rewind");
        async move {
            let resp = client
                .post(url)
                .bearer_auth(CLIENT_TOKEN)
                .json(&json!({"toSeq": 0, "expectedEpoch": 0, "expectedLastSeq": 0}))
                .send()
                .await
                .expect("rewind request");
            let status = resp.status().as_u16();
            let body: Value = resp.json().await.unwrap_or(Value::Null);
            (n, status, body)
        }
    };
    let (a, b) = tokio::join!(fire(1), fire(2));
    let mut statuses = vec![a, b];
    statuses.sort_by_key(|(n, _, _)| *n);
    let ok = statuses.iter().filter(|(_, s, _)| *s == 200).count();
    let conflict = statuses
        .iter()
        .filter(|(_, s, b)| *s == 409 && b["error"]["code"] == "session_changed")
        .count();
    assert_eq!(ok, 1, "{statuses:?}");
    assert_eq!(conflict, 1, "{statuses:?}");
    assert_eq!(
        db.store.get_session("s-race").await.unwrap().unwrap().epoch,
        1
    );

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn message_delete_fence_settles_native_session_checkpoint_resume_and_tasks() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    create_session(&client, &hub, "s-settle").await;

    db.store
        .insert_message(NewMessage {
            id: "m-del".into(),
            session_id: "s-settle".into(),
            seq: 1,
            local_id: None,
            role: Some("assistant".into()),
            content: json!({"type": "text", "text": "first to go"}),
            created_at: T + 1,
        })
        .await
        .unwrap();
    db.store
        .insert_message(NewMessage {
            id: "m-keep".into(),
            session_id: "s-settle".into(),
            seq: 2,
            local_id: None,
            role: Some("assistant".into()),
            content: json!({"type": "text", "text": "kept line"}),
            created_at: T + 2,
        })
        .await
        .unwrap();
    sqlx::query(
        "UPDATE sessions SET native_session_id = 'native-1', native_session_agent = 'claude', \
         metadata = JSON_SET(COALESCE(metadata, JSON_OBJECT()), '$.claudeSessionId', 'native-1') \
         WHERE id = 's-settle'",
    )
    .execute(db.store.pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO session_checkpoints \
         (session_id, epoch, through_seq, content_revision, turn_json, updated_at) \
         VALUES ('s-settle', 0, 1, 0, JSON_OBJECT(), ?)",
    )
    .bind(T)
    .execute(db.store.pool())
    .await
    .unwrap();
    db.store
        .insert_runner_resume("m1", "s-settle", None, "cut prompt", &[], "sha-x", T)
        .await
        .unwrap();
    db.store
        .insert_session_task(&NewSessionTask {
            id: "task-settle".into(),
            namespace: "default".into(),
            session_id: "s-settle".into(),
            kind: KIND_REPEAT.into(),
            items: vec!["ping".into()],
            interval_ms: 60_000,
            max_runs: None,
            start_at: None,
            next_run_at: Some(T + 60_000),
            client_local_id: None,
            created_at: T,
        })
        .await
        .unwrap();

    // Stale fence -> 409 and none of the side state is touched.
    let (status, body) =
        json_response(
            client
                .delete(hub.url(
                    "/api/v1/sessions/s-settle/messages/m-del?expectedEpoch=0&expectedLastSeq=9",
                ))
                .bearer_auth(CLIENT_TOKEN)
                .send()
                .await
                .unwrap(),
        )
        .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(
        db.store
            .get_session("s-settle")
            .await
            .unwrap()
            .unwrap()
            .native_session_id
            .as_deref(),
        Some("native-1")
    );

    // Matching fence deletes and settles everything the old history left.
    let (status, body) =
        json_response(
            client
                .delete(hub.url(
                    "/api/v1/sessions/s-settle/messages/m-del?expectedEpoch=0&expectedLastSeq=0",
                ))
                .bearer_auth(CLIENT_TOKEN)
                .send()
                .await
                .unwrap(),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deletedMessageIds"], json!(["m-del"]), "{body}");

    let stored = db.store.get_session("s-settle").await.unwrap().unwrap();
    assert_eq!(stored.native_session_id, None, "native session id cleared");
    let metadata = stored.metadata.unwrap_or(Value::Null);
    assert!(
        metadata.get("claudeSessionId").is_none(),
        "native metadata key cleared: {metadata}"
    );
    assert_eq!(
        metadata["seedHistory"],
        json!([{"role": "assistant", "text": "kept line"}]),
        "seed history rebuilt from what remains: {metadata}"
    );
    let checkpoints: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM session_checkpoints WHERE session_id = 's-settle'",
    )
    .fetch_one(db.store.pool())
    .await
    .unwrap();
    assert_eq!(checkpoints, 0, "checkpoint cleared");
    assert!(
        db.store
            .list_runner_resumes("m1", "sha-x")
            .await
            .unwrap()
            .is_empty(),
        "pending resume prompts cleared"
    );
    let task = db
        .store
        .get_session_task("task-settle")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(task.state, "paused", "active scheduled task paused");
    assert!(task.next_run_at.is_none(), "{task:?}");

    hub.abort();
    db.cleanup().await;
}
