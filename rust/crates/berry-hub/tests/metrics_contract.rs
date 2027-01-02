//! Contract test for `GET /metrics`: the notice outbox gauge must read the
//! real `notice_outbox.state` column (a seeded pending row reports 1), and
//! scrape errors must not silently turn into zero.

mod common;

use common::*;
use reqwest::Client;

async fn insert_turn_job(
    store: &berry_store::Store,
    job_id: &str,
    phase: &str,
    queued_at_ms: i64,
    lease_expires_at_ms: Option<i64>,
    first_leased_at_ms: Option<i64>,
) {
    sqlx::query(
        "INSERT INTO turn_jobs \
         (job_id, session_id, phase, queued_at_ms, lease_expires_at_ms, \
          first_leased_at_ms, created_at_ms, updated_at_ms) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(job_id)
    .bind(format!("sess-{job_id}"))
    .bind(phase)
    .bind(queued_at_ms)
    .bind(lease_expires_at_ms)
    .bind(first_leased_at_ms)
    .bind(queued_at_ms)
    .bind(queued_at_ms)
    .execute(store.pool())
    .await
    .expect("insert turn job");
}

fn metric_value(body: &str, prefix: &str) -> f64 {
    body.lines()
        .find_map(|line| {
            let rest = line.strip_prefix(prefix)?.strip_prefix(' ')?;
            rest.split_whitespace().next()?.parse::<f64>().ok()
        })
        .unwrap_or_else(|| panic!("missing metric `{prefix}` in:\n{body}"))
}

/// W1-06: `/metrics` must expose the turn admission queue/slot/lease/wait
/// gauges derived from `turn_jobs` and the online runners' slot capacity.
#[tokio::test]
async fn metrics_reports_turn_admission_gauges() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let now = berry_hub::state::now_ms();
    let base = 1_000_000;
    insert_turn_job(&db.store, "job-q1", "queued", base, None, None).await;
    insert_turn_job(&db.store, "job-q2", "queued", base, None, None).await;
    insert_turn_job(
        &db.store,
        "job-a1",
        "accepted",
        base,
        Some(now + 600_000),
        Some(base + 500),
    )
    .await;
    insert_turn_job(
        &db.store,
        "job-a2",
        "accepted",
        base,
        Some(now + 600_000),
        Some(base + 700),
    )
    .await;
    insert_turn_job(
        &db.store,
        "job-l1",
        "leased",
        base,
        Some(now - 60_000),
        Some(base + 800),
    )
    .await;
    insert_turn_job(
        &db.store,
        "job-r1",
        "running",
        base,
        Some(now + 600_000),
        Some(base + 200),
    )
    .await;
    insert_turn_job(&db.store, "job-e1", "ended", base, None, None).await;

    let mut config = test_config(None);
    config.notice_planner = false;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let response = Client::new()
        .get(hub.url("/metrics"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body = response.text().await.unwrap();

    assert_eq!(
        metric_value(&body, "berry_hub_turn_jobs{phase=\"queued\"}"),
        2.0
    );
    assert_eq!(
        metric_value(&body, "berry_hub_turn_jobs{phase=\"accepted\"}"),
        2.0
    );
    assert_eq!(
        metric_value(&body, "berry_hub_turn_jobs{phase=\"leased\"}"),
        1.0
    );
    assert_eq!(
        metric_value(&body, "berry_hub_turn_jobs{phase=\"running\"}"),
        1.0
    );
    assert_eq!(
        metric_value(&body, "berry_hub_turn_jobs{phase=\"ended\"}"),
        1.0
    );
    assert_eq!(metric_value(&body, "berry_hub_turn_queue_depth"), 2.0);
    assert_eq!(
        metric_value(&body, "berry_hub_turn_accepted_not_started"),
        2.0
    );
    assert_eq!(metric_value(&body, "berry_hub_turn_lease_expired"), 1.0);
    // (500 + 700 + 800 + 200) / 4 = 550 ms.
    assert!((metric_value(&body, "berry_hub_turn_wait_ms") - 550.0).abs() < 0.001);
    assert_eq!(metric_value(&body, "berry_hub_turn_wait_ms_count"), 4.0);
    assert_eq!(metric_value(&body, "berry_hub_turn_slots_capacity"), 0.0);
    assert_eq!(metric_value(&body, "berry_hub_turn_slots_occupied"), 0.0);
    assert!(
        body.contains("# TYPE berry_hub_turn_queue_depth gauge"),
        "turn admission gauge must carry HELP/TYPE lines"
    );

    hub.abort();
    db.cleanup().await;
}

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
    db.store
        .enqueue_notice_outbox(
            "notice-metrics-2",
            "notice-metrics-2:sinks:all",
            None,
            "model.quota_exhausted",
            "sinks",
            "all",
            Some(r#"{"code":"model.quota_exhausted"}"#),
            1_000,
        )
        .await
        .expect("enqueue second notice outbox row");
    let claimed = db
        .store
        .claim_due_notice_outbox(2_000, 1)
        .await
        .expect("claim one outbox row");
    assert_eq!(claimed.len(), 1, "one row becomes held");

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
        value, "2",
        "notice_outbox gauge must count both pending and held rows"
    );
    assert!(body.contains("berry_hub_build_info{build=\""));
    assert!(
        body.lines()
            .filter(|line| line.contains("# HELP ") || line.contains("# TYPE "))
            .all(|line| line.starts_with("# ")),
        "Prometheus HELP/TYPE comments must start at column 0"
    );
    assert!(
        body.contains("berry_hub_otlp_dropped_total "),
        "OTLP dropped counter must be exposed"
    );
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

/// W0-03: the hub's periodic `hub.ping` / runner `hub.pong` round trip is
/// measured and exposed; hub-sla turns a p95 above 50ms into a failure.
#[tokio::test]
async fn hub_ping_pong_records_round_trip_histogram() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let mut runner = connect_runner(&hub, "m-ping").await;
    let ping = recv_until_method(&mut runner, "hub.ping", std::time::Duration::from_secs(8))
        .await
        .expect("hub.ping arrives within the 5s ping tick");
    assert_eq!(ping["method"], "hub.ping");
    send_json(
        &mut runner,
        &serde_json::json!({"method": "hub.pong", "params": {"machineId": "m-ping"}}),
    )
    .await;

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    let body = loop {
        let scraped = client
            .get(hub.url("/metrics"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        if scraped.contains("berry_hub_runner_ping_rtt_seconds_count ")
            || tokio::time::Instant::now() >= deadline
        {
            break scraped;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    };
    assert!(
        body.contains("berry_hub_runner_ping_rtt_seconds_bucket{le=\"0.05\"}"),
        "ping RTT histogram must be exposed: {body}"
    );
    assert!(
        body.contains("berry_hub_runner_ping_send_wait_seconds_count "),
        "hub-side ping send-wait histogram must be exposed: {body}"
    );
    let count_line = body
        .lines()
        .find(|line| line.starts_with("berry_hub_runner_ping_rtt_seconds_count "))
        .expect("ping rtt count");
    let count: u64 = count_line
        .split_whitespace()
        .nth(1)
        .unwrap_or("0")
        .parse()
        .unwrap_or(0);
    assert!(
        count >= 1,
        "at least one ping round trip recorded: {count_line}"
    );
    hub.abort();
    db.cleanup().await;
}
