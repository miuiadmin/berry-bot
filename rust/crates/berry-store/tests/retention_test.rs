//! berry-store retention pruning tests (M-10). Skipped when
//! BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, StreamRef};
use berry_store::NewSession;
use common::TempDb;
use sqlx::Row;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

async fn append_delta(store: &berry_store::Store, session_id: &str, event_id: &str, at: i64) {
    let mut ev = BerryEvent::new(
        event_id,
        session_id,
        Channel::Transcript,
        BerryEventPayload::MessageDelta {
            stream: StreamRef::text("s1"),
            offset: 0,
            delta: "hello".into(),
            revision: None,
        },
    );
    ev.timestamp = at;
    store
        .append_event(session_id, ev)
        .await
        .expect("append event");
}

#[tokio::test]
async fn prune_removes_old_epoch_events_commands_and_expired_tokens() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    store
        .create_session(NewSession {
            id: Some("s-ret".to_string()),
            namespace: Some("ns-a".to_string()),
            ..Default::default()
        })
        .await
        .expect("create s-ret");
    store
        .create_session(NewSession {
            id: Some("s-cur".to_string()),
            namespace: Some("ns-a".to_string()),
            ..Default::default()
        })
        .await
        .expect("create s-cur");

    // Superseded epoch 0: one old event (prunable) and one recent event (kept).
    append_delta(store, "s-ret", "old-epoch-old", 1_000).await;
    append_delta(store, "s-ret", "old-epoch-recent", 9_000).await;
    store
        .rewind_session("s-ret", 0)
        .await
        .expect("rewind s-ret");
    // Current epoch 1: even an old timestamp must survive.
    append_delta(store, "s-ret", "current-epoch-old", 2_000).await;
    append_delta(store, "s-ret", "current-epoch-recent", 9_000).await;
    // Another session still on epoch 0: current epoch, always kept.
    append_delta(store, "s-cur", "other-current-old", 1_500).await;

    let now = now_ms();
    let insert_command = |id: &str, updated_at: i64| {
        let pool = store.pool().clone();
        let id = id.to_string();
        async move {
            sqlx::query(
                "INSERT INTO commands (command_id, session_id, kind, state, error, created_at, updated_at) \
                 VALUES (?, 's-cur', 'prompt', 'applied', NULL, ?, ?)",
            )
            .bind(&id)
            .bind(updated_at)
            .bind(updated_at)
            .execute(&pool)
            .await
            .expect("insert command");
        }
    };
    insert_command("cmd-old", 1_000).await;
    insert_command("cmd-new", 9_000).await;

    // Tokens: expired, still valid, and non-expiring.
    let tok_expired = "a".repeat(64);
    let tok_valid = "b".repeat(64);
    let tok_forever = "c".repeat(64);
    store
        .create_auth_token(
            "user",
            "usr_x",
            Some("ns-a"),
            &tok_expired,
            "client",
            Some(now - 1_000),
        )
        .await
        .unwrap();
    store
        .create_auth_token(
            "user",
            "usr_x",
            Some("ns-a"),
            &tok_valid,
            "client",
            Some(now + 1_000_000),
        )
        .await
        .unwrap();
    store
        .create_auth_token("user", "usr_x", Some("ns-a"), &tok_forever, "client", None)
        .await
        .unwrap();

    // Cutoff 5000: only timestamps strictly older than 5000 and only old epochs.
    let report = store.prune_old_data(5_000).await.expect("prune");
    assert_eq!(report.events, 1, "only the old-epoch old event is pruned");
    assert_eq!(report.commands, 1, "only the old command row is pruned");
    assert_eq!(report.auth_tokens, 1, "only the expired token is pruned");

    let count_events = |session_id: &str| {
        let store = store.clone();
        let session_id = session_id.to_string();
        async move { store.count_events(&session_id).await.expect("count events") }
    };
    assert_eq!(
        count_events("s-ret").await,
        3,
        "current epoch + recent old-epoch event kept"
    );
    assert_eq!(
        count_events("s-cur").await,
        1,
        "current epoch event kept regardless of age"
    );

    let remaining_event_ids: Vec<String> = sqlx::query(
        "SELECT event_id FROM session_events WHERE session_id = 's-ret' ORDER BY event_id",
    )
    .fetch_all(store.pool())
    .await
    .unwrap()
    .iter()
    .map(|row| row.try_get("event_id").unwrap())
    .collect();
    assert!(!remaining_event_ids.iter().any(|id| id == "old-epoch-old"));
    for kept in [
        "old-epoch-recent",
        "current-epoch-old",
        "current-epoch-recent",
    ] {
        assert!(
            remaining_event_ids.iter().any(|id| id == kept),
            "kept {kept}: {remaining_event_ids:?}"
        );
    }

    let command_ids: Vec<String> =
        sqlx::query("SELECT command_id FROM commands ORDER BY command_id")
            .fetch_all(store.pool())
            .await
            .unwrap()
            .iter()
            .map(|row| row.try_get("command_id").unwrap())
            .collect();
    assert_eq!(command_ids, vec!["cmd-new".to_string()]);

    assert!(
        store
            .get_token_by_hash(&tok_expired)
            .await
            .unwrap()
            .is_none()
    );
    assert!(store.get_token_by_hash(&tok_valid).await.unwrap().is_some());
    assert!(
        store
            .get_token_by_hash(&tok_forever)
            .await
            .unwrap()
            .is_some()
    );

    // A second sweep with the same cutoff removes nothing.
    let again = store.prune_old_data(5_000).await.expect("prune again");
    assert_eq!(again.events, 0);
    assert_eq!(again.commands, 0);
    assert_eq!(again.auth_tokens, 0);

    // A later cutoff also prunes the remaining old-epoch event, never the
    // current epoch.
    let report = store.prune_old_data(10_000).await.expect("prune wide");
    assert_eq!(report.events, 1);
    assert_eq!(report.commands, 1);
    assert_eq!(report.auth_tokens, 0);
    assert_eq!(count_events("s-ret").await, 2);
    assert_eq!(count_events("s-cur").await, 1);

    db.cleanup().await;
}

#[tokio::test]
async fn prune_web_telemetry_sweeps_only_web_rows() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let now = now_ms();
    let events = vec![
        berry_store::NewTelemetryEvent {
            event_type: "web".into(),
            name: "boot".into(),
            value: Some(12.0),
            ts: now,
            attributes: None,
        },
        berry_store::NewTelemetryEvent {
            event_type: "web".into(),
            name: "longtask".into(),
            value: Some(80.0),
            ts: now,
            attributes: None,
        },
        berry_store::NewTelemetryEvent {
            event_type: "perf".into(),
            name: "session_open_ms".into(),
            value: Some(40.0),
            ts: now,
            attributes: None,
        },
    ];
    store
        .insert_telemetry_events("ns-web", None, &events)
        .await
        .expect("insert telemetry");

    // Nothing is old yet.
    let removed = store
        .prune_web_telemetry(now - 60_000)
        .await
        .expect("prune recent");
    assert_eq!(removed, 0);

    // A cutoff past every row removes the two web rows, never the perf row.
    let removed = store
        .prune_web_telemetry(now + 60_000)
        .await
        .expect("prune all web");
    assert_eq!(removed, 2);
    let summary = store
        .telemetry_summary(Some("ns-web"), None, None)
        .await
        .expect("summary");
    assert_eq!(summary.total, 1);
    assert_eq!(summary.by_type.len(), 1);
    assert_eq!(summary.by_type[0].key, "perf");

    db.cleanup().await;
}

async fn append_stream_delta(
    store: &berry_store::Store,
    session_id: &str,
    event_id: &str,
    stream_id: &str,
    thinking: bool,
    at: i64,
) {
    let stream = if thinking {
        StreamRef::reasoning(stream_id)
    } else {
        StreamRef::text(stream_id)
    };
    let payload = if thinking {
        BerryEventPayload::ThinkingDelta {
            stream,
            offset: 0,
            delta: "think".into(),
            revision: None,
        }
    } else {
        BerryEventPayload::MessageDelta {
            stream,
            offset: 0,
            delta: "hello".into(),
            revision: None,
        }
    };
    let mut ev = BerryEvent::new(event_id, session_id, Channel::Transcript, payload);
    ev.timestamp = at;
    store
        .append_event(session_id, ev)
        .await
        .expect("append delta");
}

async fn append_stream_settled(
    store: &berry_store::Store,
    session_id: &str,
    event_id: &str,
    stream_id: &str,
    thinking: bool,
    at: i64,
) {
    let stream = if thinking {
        StreamRef::reasoning(stream_id)
    } else {
        StreamRef::text(stream_id)
    };
    let payload = if thinking {
        BerryEventPayload::ThinkingSettled {
            stream,
            item_id: None,
            final_text: "done".into(),
            supersedes_stream_id: None,
        }
    } else {
        BerryEventPayload::MessageSettled {
            stream,
            item_id: None,
            final_text: "done".into(),
            supersedes_stream_id: None,
        }
    };
    let mut ev = BerryEvent::new(event_id, session_id, Channel::Transcript, payload);
    ev.timestamp = at;
    store
        .append_event(session_id, ev)
        .await
        .expect("append settled");
}

#[tokio::test]
async fn prune_settled_deltas_removes_only_old_deltas_of_settled_streams() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    store
        .create_session(NewSession {
            id: Some("s-delta".to_string()),
            namespace: Some("ns-a".to_string()),
            ..Default::default()
        })
        .await
        .expect("create s-delta");

    // Old text delta whose stream settled -> pruned.
    append_stream_delta(store, "s-delta", "d-old-text", "s1", false, 1_000).await;
    // Old thinking delta whose stream never settled -> kept.
    append_stream_delta(store, "s-delta", "d-old-open", "r1", true, 1_100).await;
    append_stream_settled(store, "s-delta", "settled-text", "s1", false, 2_000).await;
    // Old thinking delta whose stream settled -> pruned.
    append_stream_delta(store, "s-delta", "d-old-think", "t1", true, 1_200).await;
    append_stream_settled(store, "s-delta", "settled-think", "t1", true, 1_300).await;
    // Recent delta of a settled stream -> kept by the cutoff.
    append_stream_delta(store, "s-delta", "d-recent", "s2", false, 9_000).await;
    append_stream_settled(store, "s-delta", "settled-recent", "s2", false, 9_500).await;

    let deleted = store
        .prune_settled_deltas(5_000)
        .await
        .expect("prune settled deltas");
    assert_eq!(deleted, 2);

    let remaining: Vec<String> = sqlx::query(
        "SELECT event_id FROM session_events WHERE session_id = 's-delta' ORDER BY seq",
    )
    .fetch_all(store.pool())
    .await
    .unwrap()
    .iter()
    .map(|row| row.try_get("event_id").unwrap())
    .collect();
    assert_eq!(
        remaining,
        vec![
            "d-old-open".to_string(),
            "settled-text".to_string(),
            "settled-think".to_string(),
            "d-recent".to_string(),
            "settled-recent".to_string(),
        ]
    );

    // A second sweep with the same cutoff removes nothing.
    assert_eq!(store.prune_settled_deltas(5_000).await.unwrap(), 0);

    db.cleanup().await;
}
