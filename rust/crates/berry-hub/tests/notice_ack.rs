//! MySQL HTTP integration tests for W5-6 `POST /api/v1/notices/{id}/ack`.
//! Verifies human client success, DB ack propagation to `notice_outbox.acked_at`,
//! fail-closed rejection of `session-tools` / `bot-tools` tokens, and input validation.

mod common;

use common::*;
use reqwest::Client;
use serde_json::Value;
use sha2::{Digest, Sha256};

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

#[tokio::test]
async fn notice_ack_requires_human_and_propagates_to_outbox() {
    let Some(db) = TempDb::new().await else {
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // Seed an outbox row for `notice-ack-1`.
    db.store
        .enqueue_notice_outbox(
            "notice-ack-1",
            "notice-ack-1:sinks:all",
            None,
            "model.quota_exhausted",
            "sinks",
            "all",
            Some(r#"{"code":"model.quota_exhausted"}"#),
            1_000,
        )
        .await
        .expect("enqueue outbox");

    // Mint a `session-tools` token and a `bot-tools` token — both must be refused (403).
    db.store
        .create_auth_token(
            "session-tools",
            "sess-1",
            Some("default"),
            &sha256_hex("tok-session-tools"),
            "session-tools",
            None,
        )
        .await
        .expect("mint session-tools token");
    db.store
        .create_auth_token(
            "bot-tools",
            "bot-1",
            Some("default"),
            &sha256_hex("tok-bot-tools"),
            "bot-tools",
            None,
        )
        .await
        .expect("mint bot-tools token");

    for tool_token in ["tok-session-tools", "tok-bot-tools"] {
        let resp = client
            .post(hub.url("/api/v1/notices/notice-ack-1/ack"))
            .bearer_auth(tool_token)
            .send()
            .await
            .expect("tool ack request");
        assert!(
            matches!(resp.status().as_u16(), 401 | 403),
            "tool token {tool_token} must be refused (401/403) by /api/v1/notices/{{id}}/ack, got {}",
            resp.status().as_u16()
        );
    }

    // Overlong notice ID (> 191 chars) is rejected with 400.
    let overlong = "x".repeat(192);
    let resp = client
        .post(hub.url(&format!("/api/v1/notices/{overlong}/ack")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("overlong ack request");
    assert_eq!(resp.status().as_u16(), 400);

    // Human admin token succeeds with 200 and marks `notice_outbox.acked_at`.
    let resp = client
        .post(hub.url("/api/v1/notices/notice-ack-1/ack"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("human ack request");
    assert_eq!(resp.status().as_u16(), 200);
    let body: Value = resp.json().await.expect("json body");
    assert_eq!(body["ok"], Value::Bool(true));
    assert_eq!(body["noticeId"], Value::String("notice-ack-1".into()));
    let acked_at = body["ackedAt"].as_i64().expect("ackedAt timestamp");
    assert!(acked_at > 0);

    // Verify DB persistence directly (the hub's live outbox worker may already
    // have processed the row, so inspect both tables deterministically).
    let outbox_acked: Option<i64> = sqlx::query_scalar(
        "SELECT acked_at FROM notice_outbox WHERE notice_id = 'notice-ack-1' LIMIT 1",
    )
    .fetch_one(db.store.pool())
    .await
    .expect("query notice_outbox.acked_at");
    assert_eq!(outbox_acked, Some(acked_at));

    let ack_table_ts: i64 =
        sqlx::query_scalar("SELECT acked_at FROM notice_acks WHERE notice_id = 'notice-ack-1'")
            .fetch_one(db.store.pool())
            .await
            .expect("query notice_acks");
    assert_eq!(ack_table_ts, acked_at);
}

#[tokio::test]
async fn notice_ack_is_scoped_to_the_notice_session_and_only_admin_marks_shared_outbox() {
    let Some(db) = TempDb::new().await else {
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    db.store
        .create_session(berry_store::NewSession {
            id: Some("sess-ack-ns-a".into()),
            namespace: Some("ns-a".into()),
            ..Default::default()
        })
        .await
        .expect("create session");
    db.store
        .enqueue_notice_outbox(
            "notice-scoped-1",
            "notice-scoped-1:webpush:",
            Some("sess-ack-ns-a"),
            "model.error",
            "webpush",
            "",
            Some(r#"{"code":"model.error"}"#),
            1_000,
        )
        .await
        .expect("enqueue outbox");

    // A valid user token in another namespace cannot acknowledge a notice
    // belonging to ns-a, by either route.
    let foreign_user = db
        .store
        .create_user("ns-b", "foreign-ack-user", "x")
        .await
        .expect("create foreign user");
    let foreign = "tok-foreign-user";
    db.store
        .create_auth_token(
            "user",
            &foreign_user.id,
            Some("ns-b"),
            &sha256_hex(foreign),
            "user",
            None,
        )
        .await
        .expect("mint foreign user token");
    for path in [
        "/api/v1/notices/notice-scoped-1/ack",
        "/api/v1/sessions/sess-ack-ns-a/notices/notice-scoped-1/ack",
    ] {
        let resp = client
            .post(hub.url(path))
            .bearer_auth(foreign)
            .send()
            .await
            .expect("foreign ack request");
        assert_eq!(resp.status().as_u16(), 404, "path {path}");
    }

    // A same-namespace user records their own ack but does not globally
    // silence the shared outbox row; an admin ack does.
    let owner_user = db
        .store
        .create_user("ns-a", "owner-ack-user", "x")
        .await
        .expect("create owner user");
    let owner = "tok-owner-user";
    db.store
        .create_auth_token(
            "user",
            &owner_user.id,
            Some("ns-a"),
            &sha256_hex(owner),
            "user",
            None,
        )
        .await
        .expect("mint owner token");
    let resp = client
        .post(hub.url("/api/v1/notices/notice-scoped-1/ack"))
        .bearer_auth(owner)
        .send()
        .await
        .expect("owner ack request");
    assert_eq!(resp.status().as_u16(), 200);
    let outbox_acked: Option<i64> = sqlx::query_scalar(
        "SELECT acked_at FROM notice_outbox WHERE notice_id = 'notice-scoped-1' LIMIT 1",
    )
    .fetch_one(db.store.pool())
    .await
    .expect("query outbox acked_at");
    assert_eq!(
        outbox_acked, None,
        "a user ack must not touch shared outbox"
    );

    // Unknown notice IDs are refused even for admin.
    let resp = client
        .post(hub.url("/api/v1/notices/notice-scoped-missing/ack"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("unknown ack request");
    assert_eq!(resp.status().as_u16(), 404);

    let resp = client
        .post(hub.url("/api/v1/sessions/sess-ack-ns-a/notices/notice-scoped-1/ack"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("admin session ack request");
    assert_eq!(resp.status().as_u16(), 200);
    let outbox_acked: Option<i64> = sqlx::query_scalar(
        "SELECT acked_at FROM notice_outbox WHERE notice_id = 'notice-scoped-1' LIMIT 1",
    )
    .fetch_one(db.store.pool())
    .await
    .expect("query outbox acked_at after admin");
    assert!(outbox_acked.is_some());
}
