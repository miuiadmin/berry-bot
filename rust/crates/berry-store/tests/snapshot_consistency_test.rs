//! MySQL integration tests for A-14 consistent single-transaction session
//! snapshots (`Store::read_consistent_snapshot`).

mod common;

use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, EventSource, Origin, StreamKind, StreamRef,
};
use berry_store::NewSession;
use common::TempDb;

#[tokio::test]
async fn consistent_snapshot_returns_atomic_session_events_state_and_active_streams() {
    let Some(db) = TempDb::new().await else {
        return;
    };
    let store = &db.store;
    let session = store
        .create_session(NewSession {
            id: Some("sess-snap-rr".into()),
            tag: Some("snap".into()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .expect("create session");

    let mk = |event_id: &str, payload: BerryEventPayload, ts: i64| BerryEvent {
        event_id: event_id.into(),
        schema_version: 1,
        session_id: session.id.clone(),
        turn_id: Some("turn_1".into()),
        epoch: None,
        seq: None,
        timestamp: ts,
        source_seq: None,
        ingested_at: None,
        source: EventSource::default(),
        channel: Channel::default(),
        origin: Some(Origin::Live),
        parent_event_id: None,
        correlation_id: None,
        payload,
    };

    store
        .append_event(
            &session.id,
            mk(
                "ev-start",
                BerryEventPayload::TurnStarted {
                    trigger: None,
                    model: Some("glm-5.4".into()),
                    started_modes: None,
                    attempt: None,
                },
                1_000,
            ),
        )
        .await
        .expect("turn.started");

    store
        .append_event(
            &session.id,
            mk(
                "ev-delta",
                BerryEventPayload::MessageDelta {
                    stream: StreamRef {
                        stream_id: "s-1".into(),
                        kind: StreamKind::Text,
                    },
                    offset: 0,
                    delta: "hello consistent snapshot".into(),
                    revision: None,
                },
                1_100,
            ),
        )
        .await
        .expect("message.delta");

    // Full snapshot sees session, cursor, both events, state, and active stream atomically.
    let full = store
        .read_consistent_snapshot(&session.id, false, 50)
        .await
        .expect("full snapshot")
        .expect("session exists");
    assert_eq!(full.session.last_seq, 2);
    assert_eq!(full.cursor.epoch, 0);
    assert_eq!(full.cursor.seq, 2);
    assert_eq!(full.recent_events.len(), 2);
    assert_eq!(full.active_streams.len(), 1);
    assert_eq!(full.active_streams[0].text, "hello consistent snapshot");

    // Light snapshot skips event tail while keeping the exact same cursor & active stream.
    let light = store
        .read_consistent_snapshot(&session.id, true, 50)
        .await
        .expect("light snapshot")
        .expect("session exists");
    assert!(light.recent_events.is_empty());
    assert_eq!(light.cursor.epoch, 0);
    assert_eq!(light.cursor.seq, 2);
    assert_eq!(light.active_streams.len(), 1);

    // Non-existent session returns None cleanly.
    assert!(
        store
            .read_consistent_snapshot("sess-missing", false, 50)
            .await
            .expect("missing")
            .is_none()
    );
}
