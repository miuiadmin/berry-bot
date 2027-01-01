//! W0-01 regression: hydrating a fresh hub's notice state must not fold events
//! committed later in the same runner batch before their own planner pass.

mod common;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, UsageRecord};
use common::*;

#[tokio::test]
async fn batch_usage_events_do_not_swallow_context_overflow_notices() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start_with_config(db.store.clone(), test_config(None))
        .await
        .expect("start hub");
    let session = db
        .store
        .create_session(berry_store::NewSession {
            tag: Some("hydrate".into()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .expect("create session");
    let usage_event = |id: &str, tokens: i64| {
        let mut event = BerryEvent::new(
            id,
            &session.id,
            Channel::State,
            BerryEventPayload::UsageUpdated {
                usage: UsageRecord {
                    context_tokens: Some(tokens),
                    context_window: Some(100_000),
                    model: Some("glm-5.4".into()),
                    ..Default::default()
                },
            },
        );
        event.turn_id = Some("turn-hydrate".into());
        event
    };
    let batch = vec![
        usage_event("evt-usage-80", 80_000),
        usage_event("evt-usage-95", 95_000),
        usage_event("evt-usage-100", 100_000),
    ];
    let outcomes = db
        .store
        .append_events(&session.id, batch.clone())
        .await
        .expect("append batch");
    // ws_runner commits the whole batch first, then enqueues each event in
    // order on a fresh hub whose notice state is not hydrated yet.
    for outcome in &outcomes {
        berry_hub::notice_planner::enqueue_for_event(&hub.state, &outcome.event).await;
    }
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT code, channel FROM notice_outbox WHERE session_id = ? AND code = 'context.overflow'",
    )
    .bind(&session.id)
    .fetch_all(db.store.pool())
    .await
    .expect("query outbox");
    assert!(
        rows.iter().any(|(_, channel)| channel == "webpush"),
        "100% context.overflow critical notice must reach the outbox: {rows:?}"
    );
    hub.abort();
    db.cleanup().await;
}
