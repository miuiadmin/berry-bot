//! Contract test for `GET /metrics`: the notice outbox gauge must read the
//! real `notice_outbox.state` column (a seeded pending row reports 1), and
//! scrape errors must not silently turn into zero.

mod common;

use common::*;
use reqwest::Client;

#[tokio::test]
async fn metrics_reports_pending_notice_outbox_state() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    db.store
        .enqueue_notice_outbox(
            "notice-metrics-1",
            "notice-metrics-1:sinks:all",
            None,
            "model.quota_exhausted",
            "sinks",
            "all",
            Some(r#"{"code":"model.quota_exhausted"}"#),
            1_000,
        )
        .await
        .expect("enqueue pending notice outbox row");

    // Keep the outbox worker off so the seeded pending row stays pending for
    // the gauge assertion instead of racing the worker tick.
    let mut config = test_config(None);
    config.notice_planner = false;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = Client::new();
    // One list call records the store's SQL operation histogram before scraping.
    let listed = client
        .get(hub.url("/api/v1/sessions?limit=5"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert!(listed.status().is_success());
    let response = client
        .get(hub.url("/metrics"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body = response.text().await.unwrap();
    let value = body
        .lines()
        .find(|line| line.starts_with("berry_hub_notice_outbox_pending "))
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("<missing>");
    assert_eq!(
        value, "1",
        "pending notice_outbox gauge must count state='pending' rows"
    );
    assert!(body.contains("berry_hub_build_info{build=\""));
    // The scrape itself is a request; the next scrape must expose its
    // normalized route in the duration histogram family.
    let second = client
        .get(hub.url("/metrics"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(second.contains("berry_hub_http_request_duration_seconds_bucket{route=\"/metrics\""));
    assert!(second.contains("berry_hub_http_request_duration_seconds_count{route=\"/metrics\""));
    assert!(
        second.contains(
            "berry_hub_sql_query_duration_seconds_bucket{query=\"sessions.list\",le=\"+Inf\"}"
        ),
        "store SQL histogram must be exposed with bounded query labels"
    );

    // A tool-scoped token must still be refused with 403.
    let tool_tok = "tok-metrics-tool-token-0001";
    db.store
        .create_auth_token(
            "session-tools",
            "sess-metrics",
            Some("default"),
            &berry_hub::auth::sha256_hex(tool_tok),
            "session-tools",
            None,
        )
        .await
        .expect("mint session-tools token");
    let refused = client
        .get(hub.url("/metrics"))
        .bearer_auth(tool_tok)
        .send()
        .await
        .unwrap();
    assert!(
        matches!(refused.status().as_u16(), 401 | 403),
        "tool token must be refused by /metrics, got {}",
        refused.status().as_u16()
    );
}
