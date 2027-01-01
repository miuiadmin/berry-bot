//! MySQL integration tests for W5-6 durable `notice_outbox`, delivery ledger,
//! stale-`held` crash recovery, human `ack_notice`, and bounded retention
//! pruning (`0039_notice_outbox.sql`).

mod common;

use common::TempDb;

#[tokio::test]
async fn outbox_dedupe_claim_reclaim_ack_and_retention() {
    let Some(db) = TempDb::new().await else {
        return;
    };
    let store = &db.store;

    // 1. Idempotent enqueue by (notice_id, channel, target).
    let inserted = store
        .enqueue_notice_outbox(
            "notice-1",
            "notice-1:sinks:all",
            Some("sess-1"),
            "model.quota_exhausted",
            "sinks",
            "all",
            Some(r#"{"code":"model.quota_exhausted"}"#),
            1_000,
        )
        .await
        .expect("enqueue first");
    assert!(inserted);

    let duplicate = store
        .enqueue_notice_outbox(
            "notice-1",
            "notice-1:sinks:all",
            Some("sess-1"),
            "model.quota_exhausted",
            "sinks",
            "all",
            Some(r#"{"code":"model.quota_exhausted"}"#),
            1_001,
        )
        .await
        .expect("enqueue duplicate");
    assert!(
        !duplicate,
        "duplicate (notice_id, channel, target) must be ignored"
    );

    // 2. Claim transitions pending -> held; a second claim sees nothing.
    let claimed = store
        .claim_due_notice_outbox(1_500, 10)
        .await
        .expect("claim due");
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].notice_id, "notice-1");
    assert_eq!(claimed[0].acked_at, None);

    let second_claim = store
        .claim_due_notice_outbox(1_500, 10)
        .await
        .expect("second claim");
    assert!(
        second_claim.is_empty(),
        "held row must not be double-claimed"
    );

    // 3. Crash recovery: a held row is reclaimed only after its claim lease
    // (next_attempt_at, set by claim_due_notice_outbox) expires. The old
    // created_at is not a lease.
    let none_reclaimed = store
        .reclaim_stale_held_notice_outbox(500)
        .await
        .expect("reclaim before claim timestamp");
    assert_eq!(none_reclaimed, 0);

    let still_fresh = store
        .reclaim_stale_held_notice_outbox(1_000)
        .await
        .expect("created_at must not reclaim a freshly claimed row");
    assert_eq!(still_fresh, 0);

    let reclaimed = store
        .reclaim_stale_held_notice_outbox(1_500)
        .await
        .expect("reclaim at claim lease boundary");
    assert_eq!(reclaimed, 1);

    // 4. Per-user ack does not silence the shared outbox; an admin/global ack
    // marks outbox acked_at, and the re-claimed row observes it.
    store
        .ack_notice("user-1", "notice-1", 2_000)
        .await
        .expect("ack notice");
    let outbox_acked: Option<i64> = sqlx::query_scalar(
        "SELECT acked_at FROM notice_outbox WHERE notice_id = 'notice-1' LIMIT 1",
    )
    .fetch_one(store.pool())
    .await
    .expect("query outbox acked_at");
    assert_eq!(
        outbox_acked, None,
        "per-user ack must not update the shared outbox row"
    );
    store
        .ack_notice_outbox("notice-1", 2_100)
        .await
        .expect("global ack notice");
    let reclaimed_rows = store
        .claim_due_notice_outbox(2_500, 10)
        .await
        .expect("re-claim after crash recovery");
    assert_eq!(reclaimed_rows.len(), 1);
    assert_eq!(reclaimed_rows[0].acked_at, Some(2_100));

    // 5. Mark sent + record delivery ledger; add one still-pending row to verify retention safety.
    store
        .mark_notice_outbox_sent(reclaimed_rows[0].id, 2_500)
        .await
        .expect("mark sent");
    store
        .record_notification_delivery(
            "notice-1",
            "sinks",
            "all",
            "suppressed",
            1,
            None,
            Some("already acknowledged"),
            2_500,
        )
        .await
        .expect("record delivery");

    store
        .enqueue_notice_outbox(
            "notice-pending-old",
            "notice-pending-old:webpush:",
            Some("sess-1"),
            "model.auth_failed",
            "webpush",
            "",
            Some(r#"{"code":"model.auth_failed"}"#),
            1_000,
        )
        .await
        .expect("enqueue pending");

    // 6. Retention pruning removes old terminal sent/dead outbox rows, deliveries and acks,
    //    while preserving unfinished pending rows even when older than the cutoff.
    let report = store.prune_old_data(5_000).await.expect("prune old data");
    assert_eq!(report.notice_outbox, 1);
    assert_eq!(report.notification_deliveries, 1);
    assert_eq!(report.notice_acks, 1);

    let remaining = store
        .claim_due_notice_outbox(6_000, 10)
        .await
        .expect("pending row survived retention");
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].notice_id, "notice-pending-old");

    // 7. Durable notification_state cooldown: allow -> suppress within window -> allow on expiry -> prune.
    let key = "sess-1:model.rate_limited:sinks";
    assert!(
        store
            .check_and_record_notice_cooldown(key, 10_000, 60_000)
            .await
            .expect("first send allowed")
    );
    assert!(
        !store
            .check_and_record_notice_cooldown(key, 40_000, 60_000)
            .await
            .expect("suppressed within cooldown window")
    );
    assert!(
        store
            .check_and_record_notice_cooldown(key, 70_000, 60_000)
            .await
            .expect("allowed once cooldown expires")
    );
    // Pruning before cooldown_until (130_000) keeps active cooldown; pruning after deletes it.
    let kept = store
        .prune_old_data(100_000)
        .await
        .expect("prune mid-cooldown");
    assert_eq!(kept.notification_state, 0);
    let pruned = store
        .prune_old_data(200_000)
        .await
        .expect("prune expired cooldown");
    assert_eq!(pruned.notification_state, 1);

    // 8. Persistent dedupe windows (notification_state) allow max_occurrences
    // within the window and reset after it expires.
    // 7. Persistent dedupe windows (notification_state) allow max_occurrences
    // within the window and reset after it expires.
    assert!(
        store
            .notification_state_claim("dedupe-key", 60_000, 1, 10_000)
            .await
            .expect("first claim")
    );
    assert!(
        !store
            .notification_state_claim("dedupe-key", 60_000, 1, 20_000)
            .await
            .expect("suppressed within window")
    );
    assert!(
        store
            .notification_state_claim("dedupe-key", 60_000, 1, 70_001)
            .await
            .expect("claim after window")
    );
}

#[tokio::test]
async fn cooldown_check_is_read_only_and_recording_happens_after_success() {
    let Some(db) = TempDb::new().await else {
        return;
    };
    let store = &db.store;
    let key = "sess-1:model.rate_limited:sinks";
    // A failed attempt can check repeatedly without consuming the window.
    assert!(
        !store
            .notice_cooldown_active(key, 10_000)
            .await
            .expect("check")
    );
    assert!(
        !store
            .notice_cooldown_active(key, 10_001)
            .await
            .expect("check again")
    );
    // Recording only happens once a delivery succeeded; it then suppresses
    // within the window and opens again after expiry.
    store
        .record_notice_cooldown(key, 10_000, 60_000)
        .await
        .expect("record after sent");
    assert!(
        store
            .notice_cooldown_active(key, 40_000)
            .await
            .expect("active")
    );
    assert!(
        !store
            .notice_cooldown_active(key, 70_001)
            .await
            .expect("expired")
    );
}

#[tokio::test]
async fn concurrent_outbox_claims_never_return_the_same_row() {
    let Some(db) = TempDb::new().await else {
        return;
    };
    let store = &db.store;
    for index in 0..6 {
        store
            .enqueue_notice_outbox(
                &format!("notice-claim-{index}"),
                &format!("notice-claim-{index}:sinks:all"),
                None,
                "model.rate_limited",
                "sinks",
                "all",
                Some(r#"{"code":"model.rate_limited"}"#),
                1_000 + index,
            )
            .await
            .expect("enqueue");
    }
    let first = store.claim_due_notice_outbox(2_000, 4);
    let second = store.claim_due_notice_outbox(2_000, 4);
    let (left, right) = tokio::join!(first, second);
    let mut ids: Vec<i64> = left
        .expect("claim a")
        .into_iter()
        .chain(right.expect("claim b"))
        .map(|row| row.id)
        .collect();
    let total = ids.len();
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(
        ids.len(),
        total,
        "two claims must not return the same outbox row"
    );
    assert_eq!(total, 6);
}

#[tokio::test]
async fn direct_notice_event_enqueues_outbox_in_append_transaction() {
    let Some(db) = TempDb::new().await else {
        return;
    };
    let store = &db.store;
    store.set_notice_outbox_enabled(true);
    let session = store
        .create_session(berry_store::NewSession {
            tag: Some("outbox-tx".into()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .expect("create session");
    let notice = |id: &str, code: &str| {
        berry_protocol::BerryEvent::new(
            id,
            &session.id,
            berry_protocol::Channel::Transcript,
            berry_protocol::BerryEventPayload::Notice {
                severity: Some("warning".into()),
                title: Some("Turn quiet".into()),
                description: None,
                message: Some("no output for a while token=secretvalue".into()),
                code: Some(code.into()),
                source: Some("hub".into()),
                data: None,
                in_transcript: Some(true),
            },
        )
    };
    store
        .append_event(&session.id, notice("evt-stall-1", "turn.stalled"))
        .await
        .expect("append turn.stalled");

    // Committed with the event: no planner/worker pass has run here.
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT channel, target, code FROM notice_outbox WHERE session_id = ? ORDER BY channel",
    )
    .bind(&session.id)
    .fetch_all(store.pool())
    .await
    .expect("query outbox");
    assert_eq!(
        rows.iter().map(|(c, _, _)| c.as_str()).collect::<Vec<_>>(),
        vec!["native_push", "sinks", "webpush"],
        "{rows:?}"
    );
    assert!(
        rows.iter().all(|(_, _, code)| code == "turn.stalled"),
        "{rows:?}"
    );
    assert_eq!(
        rows.iter()
            .find(|(c, _, _)| c == "sinks")
            .map(|(_, t, _)| t.as_str()),
        Some("noserverchan")
    );
    // Payload stored in the outbox is already redacted.
    let payload: String =
        sqlx::query_scalar("SELECT payload_json FROM notice_outbox WHERE session_id = ? LIMIT 1")
            .bind(&session.id)
            .fetch_one(store.pool())
            .await
            .expect("payload");
    assert!(!payload.contains("secretvalue"), "{payload}");
    assert!(payload.contains("[REDACTED]") || !payload.contains("token=secretvalue"));

    // Replaying the same event id is idempotent: no duplicate outbox rows.
    store
        .append_event(&session.id, notice("evt-stall-1", "turn.stalled"))
        .await
        .expect("replay");
    let count: i64 = sqlx::query_scalar(
        "SELECT CAST(COUNT(*) AS SIGNED) FROM notice_outbox WHERE session_id = ?",
    )
    .bind(&session.id)
    .fetch_one(store.pool())
    .await
    .expect("count");
    assert_eq!(count, 3);

    // A store with the switch off (planner disabled) writes no outbox rows.
    store.set_notice_outbox_enabled(false);
    store
        .append_event(&session.id, notice("evt-stall-2", "turn.stalled"))
        .await
        .expect("append with switch off");
    let after: i64 = sqlx::query_scalar(
        "SELECT CAST(COUNT(*) AS SIGNED) FROM notice_outbox WHERE session_id = ?",
    )
    .bind(&session.id)
    .fetch_one(store.pool())
    .await
    .expect("count after");
    assert_eq!(after, 3);
}
