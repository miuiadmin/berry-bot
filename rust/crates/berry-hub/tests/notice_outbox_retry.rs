//! W0-01 fault-injection E2E: a P0 outbound notice whose sink returns 500 is
//! retried from the durable outbox and delivered once the sink recovers.

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::Router;
use axum::extract::State as AxumState;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use berry_hub::NotifyConfig;
use berry_protocol::{BerryEvent, BerryEventPayload, Channel};
use common::*;
use serde_json::Value;

#[derive(Clone)]
struct FlakySink {
    calls: Arc<AtomicUsize>,
}

async fn flaky_handler(AxumState(state): AxumState<FlakySink>) -> Response {
    let call = state.calls.fetch_add(1, Ordering::SeqCst);
    if call < 2 {
        (StatusCode::INTERNAL_SERVER_ERROR, "boom").into_response()
    } else {
        (StatusCode::OK, "ok").into_response()
    }
}

async fn wait_for(
    store: &berry_store::Store,
    notice_id: &str,
    pred: impl Fn(i64, &str) -> bool,
    what: &str,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let row: Option<(i64, String)> = sqlx::query_as(
            "SELECT attempts, state FROM notice_outbox \
             WHERE notice_id = ? AND channel = 'sinks'",
        )
        .bind(notice_id)
        .fetch_optional(store.pool())
        .await
        .expect("query outbox row");
        if let Some((attempts, state)) = &row
            && pred(*attempts, state)
        {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("timed out waiting for {what}: last={row:?}");
        }
        // Bring the next retry forward so the test does not wait the
        // production 5s/15s backoff between attempts.
        let _ = sqlx::query(
            "UPDATE notice_outbox SET next_attempt_at = 0 \
             WHERE notice_id = ? AND channel = 'sinks' AND state = 'pending'",
        )
        .bind(notice_id)
        .execute(store.pool())
        .await;
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test]
async fn outbox_retries_after_500_until_sink_recovers() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let calls = Arc::new(AtomicUsize::new(0));
    let app = Router::new().fallback(flaky_handler).with_state(FlakySink {
        calls: Arc::clone(&calls),
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind flaky sink");
    let addr = listener.local_addr().expect("flaky sink addr");
    let _sink = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut config = test_config(None);
    config.notify = NotifyConfig {
        webhook_url: Some(format!("http://{addr}/hook")),
        timeout_ms: 2_000,
        ..NotifyConfig::default()
    };
    let _hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let session = db
        .store
        .create_session(berry_store::NewSession {
            tag: Some("outbox-retry".into()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .expect("create session");

    // A direct notice event + its outbox rows commit in one transaction.
    let event = BerryEvent::new(
        "evt-retry-1",
        &session.id,
        Channel::Transcript,
        BerryEventPayload::Notice {
            severity: Some("error".into()),
            title: Some("Quota exhausted".into()),
            description: None,
            message: Some("gateway quota exhausted".into()),
            code: Some("agent.notify".into()),
            source: Some("agent".into()),
            data: None,
            in_transcript: Some(false),
        },
    );
    db.store
        .append_event(&session.id, event)
        .await
        .expect("append notice event");

    let notice_id = "notice:evt-retry-1";
    wait_for(
        &db.store,
        notice_id,
        |attempts, _| attempts == 1,
        "first failed attempt",
    )
    .await;
    wait_for(
        &db.store,
        notice_id,
        |attempts, _| attempts == 2,
        "second failed attempt",
    )
    .await;
    wait_for(
        &db.store,
        notice_id,
        |_, state| state == "sent",
        "delivery after recovery",
    )
    .await;

    assert!(
        calls.load(Ordering::SeqCst) >= 3,
        "webhook must have been called at least three times"
    );
    let ledger: Option<(String, i32)> = sqlx::query_as(
        "SELECT status, attempts FROM notification_deliveries \
         WHERE notice_id = ? AND sink = 'sinks'",
    )
    .bind(notice_id)
    .fetch_optional(db.store.pool())
    .await
    .expect("query delivery ledger");
    let (status, attempts) = ledger.expect("delivery ledger row");
    assert_eq!(status, "sent");
    assert!(attempts >= 3, "attempts={attempts}");
    let state: String = sqlx::query_scalar(
        "SELECT state FROM notice_outbox WHERE notice_id = ? AND channel = 'sinks'",
    )
    .bind(notice_id)
    .fetch_one(db.store.pool())
    .await
    .expect("query outbox state");
    assert_eq!(state, "sent");

    let payload: String = sqlx::query_scalar(
        "SELECT payload_json FROM notice_outbox WHERE notice_id = ? AND channel = 'sinks'",
    )
    .bind(notice_id)
    .fetch_one(db.store.pool())
    .await
    .expect("payload");
    let record: Value = serde_json::from_str(&payload).expect("payload json");
    assert_eq!(record["code"], "agent.notify");

    db.cleanup().await;
}

async fn ok_handler() -> Response {
    (StatusCode::OK, "ok").into_response()
}

/// A hub that died between claiming an outbox row (`held`) and delivering it
/// leaves the row behind; on the next start the orphaned claim is reclaimed at
/// once (even with a fresh lease) and the notice is delivered.
#[tokio::test]
async fn held_row_is_reclaimed_immediately_on_restart() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let app = Router::new().fallback(ok_handler);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ok sink");
    let addr = listener.local_addr().expect("ok sink addr");
    let _sink = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let mut config = test_config(None);
    config.notify = NotifyConfig {
        webhook_url: Some(format!("http://{addr}/hook")),
        timeout_ms: 2_000,
        ..NotifyConfig::default()
    };

    // Build a valid outbox payload from a real derived notice.
    let event = BerryEvent::new(
        "evt-crash-1",
        "sess-crash",
        Channel::Transcript,
        BerryEventPayload::Notice {
            severity: Some("error".into()),
            title: Some("Quota exhausted".into()),
            description: None,
            message: Some("gateway quota exhausted".into()),
            code: Some("agent.notify".into()),
            source: Some("agent".into()),
            data: None,
            in_transcript: Some(false),
        },
    );
    let record = berry_hub::notice_planner::notices_for_event(&event)
        .into_iter()
        .next()
        .expect("derived notice");
    let notice_id = record.notice_id.clone();
    let payload = serde_json::to_string(&record).expect("payload");
    db.store
        .enqueue_notice_outbox(
            &notice_id,
            &format!("{notice_id}:sinks:noserverchan"),
            None,
            &record.code,
            "sinks",
            "noserverchan",
            Some(&payload),
            berry_hub::state::now_ms(),
        )
        .await
        .expect("enqueue");
    // Simulate a worker that claimed the row and was SIGKILLed mid-send:
    // state=held with a fresh lease timestamp (the restart must reclaim it
    // immediately, without waiting out the 5-minute lease).
    sqlx::query(
        "UPDATE notice_outbox SET state = 'held', attempts = 1, next_attempt_at = ? \
         WHERE notice_id = ?",
    )
    .bind(berry_hub::state::now_ms())
    .bind(&notice_id)
    .execute(db.store.pool())
    .await
    .expect("seed held row");

    let _hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let state: Option<String> = sqlx::query_scalar(
            "SELECT state FROM notice_outbox WHERE notice_id = ? AND channel = 'sinks'",
        )
        .bind(&notice_id)
        .fetch_optional(db.store.pool())
        .await
        .expect("query state");
        if state.as_deref() == Some("sent") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "held row was not reclaimed and delivered: state={state:?}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let ledger: Option<(String, i32)> = sqlx::query_as(
        "SELECT status, attempts FROM notification_deliveries \
         WHERE notice_id = ? AND sink = 'sinks'",
    )
    .bind(&notice_id)
    .fetch_optional(db.store.pool())
    .await
    .expect("query ledger");
    let (status, attempts) = ledger.expect("ledger row");
    assert_eq!(status, "sent");
    assert!(attempts >= 2, "reclaimed attempt is counted: {attempts}");

    db.cleanup().await;
}
