//! berry-store usage aggregation tests (`session_events` `usage.updated`).
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, StreamRef, UsageRecord};
use berry_store::{NewSession, Store, UsageFilter};
use common::TempDb;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

async fn make_session(store: &Store, id: &str, namespace: &str) {
    let row = store
        .create_session(NewSession {
            id: Some(id.to_string()),
            namespace: Some(namespace.to_string()),
            ..Default::default()
        })
        .await
        .expect("create session");
    assert_eq!(row.id, id);
}

async fn append_usage(
    store: &Store,
    session_id: &str,
    event_id: &str,
    timestamp: i64,
    usage: UsageRecord,
) {
    let mut event = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::UsageUpdated { usage },
    );
    event.timestamp = timestamp;
    store
        .append_event(session_id, event)
        .await
        .expect("append usage event");
}

async fn append_non_usage(store: &Store, session_id: &str, event_id: &str, timestamp: i64) {
    let mut event = BerryEvent::new(
        event_id,
        session_id,
        Channel::Transcript,
        BerryEventPayload::MessageDelta {
            stream: StreamRef::text("s1"),
            offset: 0,
            delta: "hello".to_string(),
            revision: None,
        },
    );
    event.timestamp = timestamp;
    store
        .append_event(session_id, event)
        .await
        .expect("append non-usage event");
}

/// Insert a raw `usage.updated` row (bypassing serde) to exercise malformed /
/// minimal payloads.
async fn insert_raw_usage_row(
    store: &Store,
    session_id: &str,
    seq: i64,
    event_id: &str,
    timestamp: i64,
    payload: &str,
) {
    sqlx::query(
        "INSERT INTO session_events \
         (session_id, epoch, seq, event_id, event_type, channel, origin, `timestamp`, ingested_at, payload) \
         VALUES (?, 0, ?, ?, 'usage.updated', 'state', 'live', ?, ?, ?)",
    )
    .bind(session_id)
    .bind(seq)
    .bind(event_id)
    .bind(timestamp)
    .bind(timestamp)
    .bind(payload)
    .execute(store.pool())
    .await
    .expect("insert raw usage row");
}

#[tokio::test]
async fn usage_empty_result_is_zero() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    make_session(store, "u-empty", "ns-a").await;

    for filter in [
        UsageFilter::default(),
        UsageFilter {
            session_id: Some("u-empty".to_string()),
            ..Default::default()
        },
        UsageFilter {
            namespace: Some("ns-a".to_string()),
            ..Default::default()
        },
        UsageFilter {
            namespace: Some("ns-missing".to_string()),
            ..Default::default()
        },
        UsageFilter {
            from_ms: Some(1),
            to_ms: Some(2),
            ..Default::default()
        },
    ] {
        let summary = store
            .aggregate_usage(&filter)
            .await
            .expect("aggregate empty");
        assert_eq!(summary.input_tokens, 0, "{filter:?}");
        assert_eq!(summary.output_tokens, 0, "{filter:?}");
        assert_eq!(summary.cache_read_tokens, 0, "{filter:?}");
        assert_eq!(summary.cache_creation_tokens, 0, "{filter:?}");
        assert_eq!(summary.thought_tokens, 0, "{filter:?}");
        assert_eq!(summary.total_tokens, 0, "{filter:?}");
        assert_eq!(summary.events, 0, "{filter:?}");
        assert_eq!(summary.first_timestamp, None, "{filter:?}");
        assert_eq!(summary.last_timestamp, None, "{filter:?}");
        assert!(summary.by_model.is_empty(), "{filter:?}");
    }

    db.cleanup().await;
}

#[tokio::test]
async fn usage_aggregates_filters_models_and_windows() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    make_session(store, "s-a1", "ns-a").await;
    make_session(store, "s-a2", "ns-a").await;
    make_session(store, "s-b1", "ns-b").await;

    append_usage(
        store,
        "s-a1",
        "e1",
        1000,
        UsageRecord {
            input_tokens: 100,
            output_tokens: 50,
            total_tokens: Some(160),
            thought_tokens: Some(10),
            cache_read_tokens: Some(5),
            cache_creation_tokens: Some(3),
            context_tokens: Some(99),
            context_window: Some(200_000),
            model: Some("glm-5.4".to_string()),
            ..Default::default()
        },
    )
    .await;
    // totalTokens omitted -> input + output.
    append_usage(
        store,
        "s-a1",
        "e2",
        2000,
        UsageRecord {
            input_tokens: 10,
            output_tokens: 5,
            model: Some("glm-5.3-flash".to_string()),
            ..Default::default()
        },
    )
    .await;
    append_usage(
        store,
        "s-a2",
        "e3",
        2000,
        UsageRecord {
            input_tokens: 20,
            output_tokens: 30,
            total_tokens: Some(50),
            thought_tokens: Some(1),
            cache_read_tokens: Some(2),
            cache_creation_tokens: Some(1),
            model: Some("glm-5.4".to_string()),
            ..Default::default()
        },
    )
    .await;
    // No model -> "unknown".
    append_usage(
        store,
        "s-b1",
        "e4",
        3000,
        UsageRecord {
            input_tokens: 7,
            output_tokens: 8,
            total_tokens: Some(15),
            ..Default::default()
        },
    )
    .await;
    // Blank model -> "unknown".
    append_usage(
        store,
        "s-a1",
        "e5",
        3000,
        UsageRecord {
            input_tokens: 1,
            output_tokens: 1,
            total_tokens: Some(2),
            model: Some("   ".to_string()),
            ..Default::default()
        },
    )
    .await;
    // Non-usage events never count.
    append_non_usage(store, "s-b1", "non-usage-1", 2500).await;
    append_non_usage(store, "s-a1", "non-usage-2", 4000).await;

    // --- all ---
    let all = store
        .aggregate_usage(&UsageFilter::default())
        .await
        .expect("aggregate all");
    assert_eq!(all.events, 5);
    assert_eq!(all.input_tokens, 138);
    assert_eq!(all.output_tokens, 94);
    assert_eq!(all.total_tokens, 242);
    assert_eq!(all.thought_tokens, 11);
    assert_eq!(all.cache_read_tokens, 7);
    assert_eq!(all.cache_creation_tokens, 4);
    assert_eq!(all.first_timestamp, Some(1000));
    assert_eq!(all.last_timestamp, Some(3000));
    let models: Vec<&str> = all.by_model.iter().map(|m| m.model.as_str()).collect();
    assert_eq!(
        models,
        vec!["glm-5.3-flash", "glm-5.4", "unknown"],
        "byModel sorted by model name"
    );
    let flash = &all.by_model[0];
    assert_eq!(
        (flash.input_tokens, flash.output_tokens, flash.total_tokens),
        (10, 5, 15)
    );
    assert_eq!(flash.events, 1);
    let glm = &all.by_model[1];
    assert_eq!(
        (glm.input_tokens, glm.output_tokens, glm.total_tokens),
        (120, 80, 210)
    );
    assert_eq!(
        (
            glm.cache_read_tokens,
            glm.cache_creation_tokens,
            glm.thought_tokens
        ),
        (7, 4, 11)
    );
    assert_eq!(glm.events, 2);
    let unknown = &all.by_model[2];
    assert_eq!(
        (
            unknown.input_tokens,
            unknown.output_tokens,
            unknown.total_tokens
        ),
        (8, 9, 17)
    );
    assert_eq!(unknown.events, 2);

    // --- session filter ---
    let s_a1 = store
        .aggregate_usage(&UsageFilter {
            session_id: Some("s-a1".to_string()),
            ..Default::default()
        })
        .await
        .expect("aggregate session s-a1");
    assert_eq!(s_a1.events, 3);
    assert_eq!(s_a1.input_tokens, 111);
    assert_eq!(s_a1.output_tokens, 56);
    assert_eq!(s_a1.total_tokens, 177);
    assert_eq!(s_a1.thought_tokens, 10);
    assert_eq!(s_a1.cache_read_tokens, 5);
    assert_eq!(s_a1.cache_creation_tokens, 3);
    assert_eq!(s_a1.first_timestamp, Some(1000));
    assert_eq!(s_a1.last_timestamp, Some(3000));
    assert_eq!(
        s_a1.by_model
            .iter()
            .map(|m| (m.model.as_str(), m.events))
            .collect::<Vec<_>>(),
        vec![("glm-5.3-flash", 1), ("glm-5.4", 1), ("unknown", 1)]
    );

    // --- namespace filter ---
    let ns_a = store
        .aggregate_usage(&UsageFilter {
            namespace: Some("ns-a".to_string()),
            ..Default::default()
        })
        .await
        .expect("aggregate ns-a");
    assert_eq!(ns_a.events, 4);
    assert_eq!(ns_a.input_tokens, 131);
    assert_eq!(ns_a.output_tokens, 86);
    assert_eq!(ns_a.total_tokens, 227);
    assert_eq!(ns_a.thought_tokens, 11);
    assert_eq!(ns_a.cache_read_tokens, 7);
    assert_eq!(ns_a.cache_creation_tokens, 4);
    assert_eq!(ns_a.first_timestamp, Some(1000));
    assert_eq!(ns_a.last_timestamp, Some(3000));

    let ns_b = store
        .aggregate_usage(&UsageFilter {
            namespace: Some("ns-b".to_string()),
            ..Default::default()
        })
        .await
        .expect("aggregate ns-b");
    assert_eq!(ns_b.events, 1);
    assert_eq!(ns_b.input_tokens, 7);
    assert_eq!(ns_b.output_tokens, 8);
    assert_eq!(ns_b.total_tokens, 15);
    assert_eq!(ns_b.first_timestamp, Some(3000));
    assert_eq!(ns_b.last_timestamp, Some(3000));
    assert_eq!(ns_b.by_model.len(), 1);
    assert_eq!(ns_b.by_model[0].model, "unknown");

    // --- session + namespace intersection ---
    let s_a1_ns_a = store
        .aggregate_usage(&UsageFilter {
            session_id: Some("s-a1".to_string()),
            namespace: Some("ns-a".to_string()),
            ..Default::default()
        })
        .await
        .expect("aggregate s-a1 in ns-a");
    assert_eq!(s_a1_ns_a.events, 3);
    assert_eq!(s_a1_ns_a.total_tokens, 177);

    let s_a1_ns_b = store
        .aggregate_usage(&UsageFilter {
            session_id: Some("s-a1".to_string()),
            namespace: Some("ns-b".to_string()),
            ..Default::default()
        })
        .await
        .expect("aggregate s-a1 in ns-b");
    assert_eq!(s_a1_ns_b.events, 0);
    assert_eq!(s_a1_ns_b.total_tokens, 0);
    assert_eq!(s_a1_ns_b.first_timestamp, None);
    assert!(s_a1_ns_b.by_model.is_empty());

    // --- time windows (inclusive bounds) ---
    let exact = store
        .aggregate_usage(&UsageFilter {
            from_ms: Some(2000),
            to_ms: Some(2000),
            ..Default::default()
        })
        .await
        .expect("aggregate exact boundary");
    assert_eq!(exact.events, 2, "boundary timestamps are inclusive");
    assert_eq!(exact.input_tokens, 30);
    assert_eq!(exact.output_tokens, 35);
    assert_eq!(exact.total_tokens, 65);
    assert_eq!(exact.first_timestamp, Some(2000));
    assert_eq!(exact.last_timestamp, Some(2000));

    let upto_2000 = store
        .aggregate_usage(&UsageFilter {
            from_ms: Some(1000),
            to_ms: Some(2000),
            ..Default::default()
        })
        .await
        .expect("aggregate 1000..=2000");
    assert_eq!(upto_2000.events, 3);
    assert_eq!(upto_2000.first_timestamp, Some(1000));
    assert_eq!(upto_2000.last_timestamp, Some(2000));
    assert_eq!(upto_2000.total_tokens, 225);

    let from_2001 = store
        .aggregate_usage(&UsageFilter {
            from_ms: Some(2001),
            ..Default::default()
        })
        .await
        .expect("aggregate from 2001");
    assert_eq!(from_2001.events, 2);
    assert_eq!(from_2001.input_tokens, 8);
    assert_eq!(from_2001.first_timestamp, Some(3000));
    assert_eq!(from_2001.last_timestamp, Some(3000));

    let to_1500 = store
        .aggregate_usage(&UsageFilter {
            to_ms: Some(1500),
            ..Default::default()
        })
        .await
        .expect("aggregate to 1500");
    assert_eq!(to_1500.events, 1);
    assert_eq!(to_1500.input_tokens, 100);
    assert_eq!(to_1500.total_tokens, 160);

    let after_all = store
        .aggregate_usage(&UsageFilter {
            from_ms: Some(4000),
            ..Default::default()
        })
        .await
        .expect("aggregate after all events");
    assert_eq!(after_all.events, 0);
    assert_eq!(after_all.first_timestamp, None);

    let s_a1_window = store
        .aggregate_usage(&UsageFilter {
            session_id: Some("s-a1".to_string()),
            from_ms: Some(2000),
            to_ms: Some(3000),
            ..Default::default()
        })
        .await
        .expect("aggregate s-a1 window");
    assert_eq!(s_a1_window.events, 2);
    assert_eq!(s_a1_window.input_tokens, 11);
    assert_eq!(s_a1_window.output_tokens, 6);
    assert_eq!(s_a1_window.total_tokens, 17);
    assert_eq!(
        s_a1_window
            .by_model
            .iter()
            .map(|m| m.model.as_str())
            .collect::<Vec<_>>(),
        vec!["glm-5.3-flash", "unknown"]
    );

    db.cleanup().await;
}

#[tokio::test]
async fn usage_tolerates_missing_fields_and_skips_malformed_payloads() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    make_session(store, "s-tol", "ns-t").await;

    // Missing totalTokens / thoughtTokens / cache* / model -> defaults.
    append_usage(
        store,
        "s-tol",
        "e-valid",
        1000,
        UsageRecord {
            input_tokens: 10,
            output_tokens: 5,
            ..Default::default()
        },
    )
    .await;

    // Valid JSON usage.updated with no `usage` key -> zeros, still an event.
    insert_raw_usage_row(
        store,
        "s-tol",
        100,
        "e-no-usage",
        2000,
        r#"{"type":"usage.updated"}"#,
    )
    .await;
    // `usage: null` -> zeros, counted.
    insert_raw_usage_row(
        store,
        "s-tol",
        101,
        "e-null-usage",
        3000,
        r#"{"type":"usage.updated","usage":null}"#,
    )
    .await;
    // Not JSON at all -> skipped.
    insert_raw_usage_row(store, "s-tol", 102, "e-bad-json", 4000, "not json {{{").await;
    // Valid JSON but not the expected object shape -> skipped.
    insert_raw_usage_row(store, "s-tol", 103, "e-array", 4500, "[]").await;
    insert_raw_usage_row(
        store,
        "s-tol",
        104,
        "e-bad-usage",
        5000,
        r#"{"type":"usage.updated","usage":"oops"}"#,
    )
    .await;

    let summary = store
        .aggregate_usage(&UsageFilter {
            session_id: Some("s-tol".to_string()),
            ..Default::default()
        })
        .await
        .expect("aggregate tolerant");
    assert_eq!(summary.events, 3, "malformed rows are skipped");
    assert_eq!(summary.input_tokens, 10);
    assert_eq!(summary.output_tokens, 5);
    assert_eq!(summary.total_tokens, 15, "total falls back to input+output");
    assert_eq!(summary.thought_tokens, 0);
    assert_eq!(summary.cache_read_tokens, 0);
    assert_eq!(summary.cache_creation_tokens, 0);
    assert_eq!(summary.first_timestamp, Some(1000));
    assert_eq!(
        summary.last_timestamp,
        Some(3000),
        "skipped rows do not move timestamps"
    );
    assert_eq!(summary.by_model.len(), 1);
    assert_eq!(summary.by_model[0].model, "unknown");
    assert_eq!(summary.by_model[0].events, 3);
    assert_eq!(summary.by_model[0].total_tokens, 15);

    // The DTO conversion mirrors the store summary.
    let dto = summary.to_dto();
    assert_eq!(dto.events, 3);
    assert_eq!(dto.total_tokens, 15);
    assert_eq!(dto.by_model[0].model, "unknown");

    db.cleanup().await;
}

#[tokio::test]
async fn usage_aggregation_index_and_explain() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    // M-09: migration 0006 creates (event_type, timestamp, session_id).
    use sqlx::Row as _;
    let rows = sqlx::query(
        "SELECT COLUMN_NAME AS col, SEQ_IN_INDEX AS pos \
         FROM information_schema.statistics \
         WHERE table_schema = DATABASE() AND table_name = 'session_events' \
           AND index_name = 'idx_session_events_type_ts' ORDER BY seq_in_index",
    )
    .fetch_all(store.pool())
    .await
    .expect("information_schema query");
    let columns: Vec<String> = rows
        .iter()
        .map(|row| row.try_get::<String, _>("col").unwrap())
        .collect();
    assert_eq!(
        columns,
        vec!["event_type", "timestamp", "session_id"],
        "usage index columns/order"
    );

    // Edge case covered by the SQL rewrite: `totalTokens: null` falls back to
    // input+output, while malformed types are skipped.
    make_session(store, "s-sql-edge", "ns-edge").await;
    insert_raw_usage_row(
        store,
        "s-sql-edge",
        1,
        "edge-total-null",
        1_000,
        r#"{"usage":{"inputTokens":10,"outputTokens":5,"totalTokens":null}}"#,
    )
    .await;
    insert_raw_usage_row(
        store,
        "s-sql-edge",
        2,
        "edge-bad-input",
        2_000,
        r#"{"usage":{"inputTokens":"bad","outputTokens":5}}"#,
    )
    .await;
    insert_raw_usage_row(
        store,
        "s-sql-edge",
        3,
        "edge-model-null",
        3_000,
        r#"{"usage":{"inputTokens":1,"outputTokens":1,"model":null}}"#,
    )
    .await;
    let summary = store
        .aggregate_usage(&UsageFilter {
            session_id: Some("s-sql-edge".to_string()),
            ..Default::default()
        })
        .await
        .expect("aggregate SQL edge rows");
    assert_eq!(summary.events, 2);
    assert_eq!(summary.input_tokens, 11);
    assert_eq!(summary.output_tokens, 6);
    assert_eq!(summary.total_tokens, 17);
    assert_eq!(summary.by_model.len(), 1);
    assert_eq!(summary.by_model[0].model, "unknown");

    db.cleanup().await;
}
