//! Real MySQL integration tests for Berry 2.1 Wave 1 (`2.1-W1-02`):
//!   - `session_checkpoints.projection_json` O(Delta-seq) incremental rebuild
//!   - `session_epoch_cuts` inheritance pointers on rewind & fork
//!   - `session_state_blobs` vertical split storage & full cascade delete

mod common;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, EventSource, Origin};
use berry_store::NewSession;
use common::TempDb;

fn make_event(session_id: &str, event_id: &str, payload: BerryEventPayload) -> BerryEvent {
    BerryEvent {
        event_id: event_id.to_string(),
        schema_version: 1,
        session_id: session_id.to_string(),
        turn_id: Some("turn-1".to_string()),
        epoch: None,
        seq: None,
        timestamp: 1_700_000_000_000,
        source_seq: None,
        ingested_at: None,
        source: EventSource::default(),
        channel: Channel::default(),
        origin: Some(Origin::Live),
        parent_event_id: None,
        correlation_id: None,
        payload,
    }
}

#[tokio::test]
async fn checkpoint_projection_rebuilds_incrementally_and_tracks_epoch_cuts_and_blobs() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let store = &db.store;
    let session = store
        .create_session(NewSession {
            id: Some("sess-w1-cp".into()),
            namespace: Some("ns-w1".into()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .unwrap();

    // 1. Append initial turn.started event & run rebuild -> persists projection_json at seq 1.
    store
        .append_event(
            &session.id,
            make_event(
                &session.id,
                "ev-1",
                BerryEventPayload::TurnStarted {
                    trigger: None,
                    model: Some("glm-5.4".into()),
                    started_modes: None,
                    attempt: None,
                },
            ),
        )
        .await
        .unwrap();

    let proj1 = store.rebuild_session_state(&session.id).await.unwrap();
    assert_eq!(
        proj1.active_turn.as_ref().map(|t| t.turn_id.as_str()),
        Some("turn-1")
    );
    let cp1 = store
        .get_session_checkpoint(&session.id)
        .await
        .unwrap()
        .expect("checkpoint saved");
    assert_eq!(cp1.through_seq, 1);

    // 2. Append turn.ended at seq 2 -> second rebuild starts from projection_json baseline (seq 1)
    //    and advances cleanly to seq 2.
    store
        .append_event(
            &session.id,
            make_event(
                &session.id,
                "ev-2",
                BerryEventPayload::TurnEnded {
                    outcome: "completed".into(),
                    stop_reason: None,
                    num_turns: None,
                    duration_ms: Some(42),
                    error: None,
                    error_id: None,
                    error_kind: None,
                    exit_code: None,
                    signal: None,
                },
            ),
        )
        .await
        .unwrap();

    let proj2 = store.rebuild_session_state(&session.id).await.unwrap();
    assert_eq!(
        proj2.turns.last().and_then(|t| t.outcome.as_deref()),
        Some("completed")
    );
    let cp2 = store
        .get_session_checkpoint(&session.id)
        .await
        .unwrap()
        .expect("checkpoint advanced");
    assert_eq!(cp2.through_seq, 2);

    // 3. Rewind to seq 1 -> invalidates stale checkpoint AND records epoch cut pointer.
    let rewound = store.rewind_session(&session.id, 1).await.unwrap();
    assert_eq!(rewound.epoch, 1);
    assert!(
        store
            .get_session_checkpoint(&session.id)
            .await
            .unwrap()
            .is_none(),
        "rewind must invalidate stale epoch-0 checkpoint"
    );
    let cuts = store.list_epoch_cuts(&session.id).await.unwrap();
    assert_eq!(cuts.len(), 1);
    assert_eq!(cuts[0].epoch, 1);
    assert_eq!(cuts[0].parent_epoch, 0);
    assert_eq!(cuts[0].cutoff_seq, 1);
    assert_eq!(cuts[0].operation, "rewind");

    // 3b. Verify `Store::list_events_with_lineage` never duplicates copied
    // prefix rows on hybrid rewind AND stitches pure zero-copy epoch cuts.
    let lineage = store
        .list_events_with_lineage(&session.id, 100)
        .await
        .unwrap();
    assert_eq!(lineage.len(), 1, "lineage read must not duplicate seq <= 1");
    assert_eq!(lineage[0].seq, Some(1));

    // 4. Vertical split blob store CRUD & full session cascade cleanup.
    store
        .upsert_state_blob(
            &session.id,
            "subagent_live_text",
            "agent-1",
            r#"{"text":"streaming"}"#,
            1_700_000_001_000,
        )
        .await
        .unwrap();
    let blobs = store
        .list_state_blobs(&session.id, "subagent_live_text")
        .await
        .unwrap();
    assert_eq!(blobs.len(), 1);
    assert_eq!(blobs[0].item_key, "agent-1");

    store.delete_session_cascade(&session.id).await.unwrap();
    assert!(store.list_epoch_cuts(&session.id).await.unwrap().is_empty());
    assert!(
        store
            .list_state_blobs(&session.id, "subagent_live_text")
            .await
            .unwrap()
            .is_empty()
    );

    db.cleanup().await;
}
