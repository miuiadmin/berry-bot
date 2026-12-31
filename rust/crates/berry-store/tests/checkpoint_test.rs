//! MySQL integration test for the Berry 2.0 Wave 2 Checkpoint baseline
//! (Constitution G5): the persisted checkpoint advances incrementally from the
//! stored baseline and converges to the same golden state the pure domain
//! kernel / store projection / client produce for the shared golden trace.

mod common;

use berry_protocol::BerryEvent;
use berry_store::NewSession;
use berry_testkit::{
    GOLDEN_SESSION_ID, golden_content_revision, golden_summary, golden_trace, summarize_via_domain,
};
use common::TempDb;
use sqlx::Row;

/// The trace fixture carries hub-assigned positions; the store assigns them
/// itself, so strip them and let the log allocate epoch/seq.
fn for_ingest(events: &[BerryEvent]) -> Vec<BerryEvent> {
    events
        .iter()
        .map(|event| {
            let mut event = event.clone();
            event.session_id = GOLDEN_SESSION_ID.to_string();
            event.epoch = None;
            event.seq = None;
            event.ingested_at = None;
            event
        })
        .collect()
}

#[tokio::test]
async fn checkpoint_rebuild_is_incremental_and_converges_to_the_golden_summary() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping checkpoint_test: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let store = &db.store;
    let session = store
        .create_session(NewSession {
            id: Some(GOLDEN_SESSION_ID.to_string()),
            tag: Some("checkpoint".into()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .expect("create session");
    assert_eq!(session.id, GOLDEN_SESSION_ID);

    let trace = for_ingest(&golden_trace());

    // First half: 13 events appended one by one (replay-style backlog).
    for event in trace[..13].iter().cloned() {
        store
            .append_event(&session.id, event)
            .await
            .expect("append");
    }
    let half = store
        .rebuild_session_checkpoint(&session.id)
        .await
        .expect("rebuild half");
    assert_eq!(half.through_seq, 13);
    assert_eq!(half.content_revision, 10, "mid-trace content revision");

    // Second half appended as one batch.
    store
        .append_events(&session.id, trace[13..].to_vec())
        .await
        .expect("append batch");

    // Re-appending the first half must be an idempotent no-op.
    let replay = store
        .append_events(&session.id, trace[..13].to_vec())
        .await
        .expect("replay first half");
    assert!(replay.iter().all(|outcome| outcome.deduplicated));

    // Incremental rebuild from the stored baseline (through_seq 13 → 26).
    let cp = store
        .rebuild_session_checkpoint(&session.id)
        .await
        .expect("rebuild full");
    assert_eq!(cp.through_seq, 26);
    assert_eq!(cp.epoch, half.epoch);
    assert_eq!(cp.content_revision, golden_content_revision());
    assert!(cp.turn.is_terminal());
    assert_eq!(cp.turn.turn_id(), Some("turn_2"));

    // The turn-end checkpoint path must persist the versioned projection
    // baseline too; NULL here forced every rebuild back to a full replay.
    let projection_json: Option<String> = sqlx::query(
        "SELECT CAST(projection_json AS CHAR) AS projection_json FROM session_checkpoints WHERE session_id = ?",
    )
    .bind(&session.id)
    .fetch_one(store.pool())
    .await
    .expect("query checkpoint projection")
    .try_get("projection_json")
    .expect("projection_json column");
    assert!(
        projection_json.is_some(),
        "turn-end checkpoint must persist projection_json"
    );

    // The stored log folded through the pure domain kernel agrees with the
    // checkpoint and with the shared golden summary.
    let page = store
        .list_events(&session.id, None, 500)
        .await
        .expect("list events");
    assert_eq!(page.events.len(), 26);
    for (index, event) in page.events.iter().enumerate() {
        assert_eq!(event.seq, Some(index as i64 + 1), "hub allocates seq 1..=N");
        assert_eq!(event.epoch, Some(cp.epoch));
    }
    let (domain_cp, summary) = summarize_via_domain(&page.events);
    // A fresh store session starts at epoch 0 (the golden fixture itself is
    // pinned at epoch 1); everything else must match byte for byte.
    let mut expected = golden_summary();
    expected.epoch = cp.epoch;
    assert_eq!(summary, expected);
    assert_eq!(domain_cp.content_revision, cp.content_revision);
    assert_eq!(domain_cp.through_seq, cp.through_seq);
}

#[tokio::test]
async fn checkpoint_upsert_is_monotonic_and_never_regresses_on_stale_write() {
    let Some(db) = common::TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let store = &db.store;
    let session = store
        .create_session(NewSession {
            id: None,
            namespace: Some("default".into()),
            machine_id: None,
            tag: None,
            agent: Some("claude".into()),
            model: None,
            cwd: None,
            metadata: None,
        })
        .await
        .expect("create session");

    let newer = berry_domain::SessionCheckpoint {
        session_id: session.id.clone(),
        epoch: 1,
        through_seq: 20,
        content_revision: 10,
        turn: berry_domain::TurnLifecycle::Idle,
        updated_at_ms: 2_000,
    };
    store.upsert_session_checkpoint(&newer).await.unwrap();

    // Racing stale write (same epoch, lower through_seq) MUST be ignored.
    let stale = berry_domain::SessionCheckpoint {
        session_id: session.id.clone(),
        epoch: 1,
        through_seq: 5,
        content_revision: 2,
        turn: berry_domain::TurnLifecycle::Idle,
        updated_at_ms: 1_000,
    };
    store.upsert_session_checkpoint(&stale).await.unwrap();
    let got = store
        .get_session_checkpoint(&session.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(got.epoch, 1);
    assert_eq!(
        got.through_seq, 20,
        "stale write must not regress through_seq"
    );
    assert_eq!(
        got.content_revision, 10,
        "stale write must not regress content_revision"
    );

    // Newer epoch advances cleanly even with a lower seq.
    let next_epoch = berry_domain::SessionCheckpoint {
        session_id: session.id.clone(),
        epoch: 2,
        through_seq: 1,
        content_revision: 1,
        turn: berry_domain::TurnLifecycle::Idle,
        updated_at_ms: 3_000,
    };
    store.upsert_session_checkpoint(&next_epoch).await.unwrap();
    let got2 = store
        .get_session_checkpoint(&session.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(got2.epoch, 2);
    assert_eq!(got2.through_seq, 1);
    assert_eq!(got2.content_revision, 1);
}

#[tokio::test]
async fn rebuild_session_state_atomically_advances_checkpoint_via_fold_delta() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping checkpoint_test: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let store = &db.store;
    let session = store
        .create_session(NewSession {
            id: Some(GOLDEN_SESSION_ID.to_string()),
            tag: Some("rebuild-checkpoint".into()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .expect("create session");

    let trace = for_ingest(&golden_trace());
    for event in &trace {
        store
            .append_event(&session.id, event.clone())
            .await
            .expect("append");
    }

    assert!(
        store
            .get_session_checkpoint(&session.id)
            .await
            .unwrap()
            .is_none(),
        "no checkpoint persisted before rebuild"
    );

    let projection = store
        .rebuild_session_state(&session.id)
        .await
        .expect("rebuild_session_state");
    assert!(
        !projection.tools.is_empty(),
        "rebuilt projection preserves golden tools"
    );

    let cp = store
        .get_session_checkpoint(&session.id)
        .await
        .expect("get checkpoint")
        .expect("rebuild_session_state must persist checkpoint atomically");
    assert_eq!(cp.epoch, 0);
    assert_eq!(cp.through_seq, trace.len() as i64);
    assert_eq!(cp.content_revision, golden_content_revision());
}

#[tokio::test]
async fn oversized_diffs_spill_to_session_state_blobs_and_rehydrate_on_read() {
    use sqlx::Row;
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping checkpoint_test: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let store = &db.store;
    let session = store
        .create_session(NewSession {
            id: Some("sess-blob-spill".into()),
            tag: Some("blob-spill".into()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .expect("create session");

    let big_diff = format!("+{}", "x".repeat(24 * 1024));
    let ev = BerryEvent::new(
        "ev-big-diff",
        &session.id,
        berry_protocol::Channel::Transcript,
        berry_protocol::BerryEventPayload::ArtifactDiff {
            call_id: Some("call_1".into()),
            path: Some("src/huge.rs".into()),
            diff: Some(big_diff.clone()),
        },
    );
    store.append_event(&session.id, ev).await.expect("append");

    // Hot row `session_state.diffs` must be NULL (spilled to vertical table).
    let hot: Option<String> = sqlx::query("SELECT diffs FROM session_state WHERE session_id = ?")
        .bind(&session.id)
        .fetch_one(store.pool())
        .await
        .expect("query hot row")
        .try_get("diffs")
        .expect("diffs col");
    assert!(
        hot.is_none(),
        "oversized diffs (>16 KiB) must spill out of hot session_state row"
    );

    let blob_count: i64 = sqlx::query(
        "SELECT COUNT(*) AS cnt FROM session_state_blobs WHERE session_id = ? AND facet = 'diffs'",
    )
    .bind(&session.id)
    .fetch_one(store.pool())
    .await
    .expect("query blob table")
    .try_get("cnt")
    .expect("cnt");
    assert_eq!(blob_count, 1);

    // Reading session state transparently rehydrates the full 24 KiB diff.
    let loaded = store
        .get_session_state(&session.id)
        .await
        .expect("get_session_state")
        .expect("state exists");
    assert_eq!(loaded.diffs.len(), 1);
    assert_eq!(loaded.diffs[0].diff, Some(big_diff));
}

#[tokio::test]
async fn appending_after_a_spilled_facet_keeps_the_blob_and_facet() {
    use berry_protocol::BerryEventPayload;
    use sqlx::Row;
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping checkpoint_test: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let store = &db.store;
    let session = store
        .create_session(NewSession {
            id: Some("sess-blob-append".into()),
            tag: Some("blob-append".into()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .expect("create session");

    let big_diff = format!("+{}", "x".repeat(24 * 1024));
    let diff_event = BerryEvent::new(
        "ev-big-diff-1",
        &session.id,
        berry_protocol::Channel::Transcript,
        BerryEventPayload::ArtifactDiff {
            call_id: Some("call_1".into()),
            path: Some("src/huge.rs".into()),
            diff: Some(big_diff.clone()),
        },
    );
    store
        .append_event(&session.id, diff_event)
        .await
        .expect("append diff");

    // A later projection-affecting event must not wipe the spilled facet when
    // the write path loads (and saves) the projection.
    let mode_event = BerryEvent::new(
        "ev-mode-1",
        &session.id,
        berry_protocol::Channel::Control,
        BerryEventPayload::SessionModeChanged {
            mode: None,
            permission_mode: Some("plan".into()),
            interaction_mode: None,
        },
    );
    store
        .append_event(&session.id, mode_event)
        .await
        .expect("append mode");

    let blob_count: i64 = sqlx::query(
        "SELECT COUNT(*) AS cnt FROM session_state_blobs WHERE session_id = ? AND facet = 'diffs'",
    )
    .bind(&session.id)
    .fetch_one(store.pool())
    .await
    .expect("query blob table")
    .try_get("cnt")
    .expect("cnt");
    assert_eq!(
        blob_count, 1,
        "spilled diff blob must survive the next append"
    );

    let state = store
        .get_session_state(&session.id)
        .await
        .expect("get_session_state")
        .expect("state exists");
    assert_eq!(
        state.diffs.len(),
        1,
        "diff facet must not be lost on append"
    );
    assert_eq!(state.diffs[0].diff, Some(big_diff.clone()));
    assert_eq!(
        state.mode.and_then(|mode| mode.permission_mode),
        Some("plan".to_string())
    );

    // The mode update path (`set_session_modes`) takes the same write route.
    store
        .set_session_modes(&session.id, Some("yolo"), None)
        .await
        .expect("set_session_modes");
    let after_modes = store
        .get_session_state(&session.id)
        .await
        .expect("get_session_state")
        .expect("state exists");
    assert_eq!(
        after_modes.diffs.len(),
        1,
        "set_session_modes must keep spilled facets"
    );
    assert_eq!(after_modes.diffs[0].diff, Some(big_diff));
}
