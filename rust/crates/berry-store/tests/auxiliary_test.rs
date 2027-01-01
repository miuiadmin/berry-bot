//! berry-store auxiliary-route repositories (G-10..G-15): hub settings +
//! audit, bind codes, observations, telemetry, maintenance helpers and the
//! extended retention prune. Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_store::{
    BindRedeemOutcome, MaintenanceStatus, NewFile, NewFileUpload, NewObservation, NewSession,
    NewTelemetryEvent, ObservationFilter, TelemetryFilter,
};
use common::TempDb;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[tokio::test]
async fn hub_settings_and_audit_roundtrip() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    assert!(store.list_hub_settings().await.unwrap().is_empty());
    assert!(store.get_hub_setting("siteName").await.unwrap().is_none());

    let entries = vec![
        ("siteName".to_string(), serde_json::json!("Berry Hub")),
        ("registrationEnabled".to_string(), serde_json::json!(false)),
    ];
    let detail = serde_json::json!({"changes": {"siteName": "Berry Hub"}});
    let rows = store
        .put_hub_settings(
            &entries,
            "admin",
            "hub.settings.update",
            "siteName,registrationEnabled",
            Some(&detail),
        )
        .await
        .unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(
        store
            .get_hub_setting("siteName")
            .await
            .unwrap()
            .unwrap()
            .value,
        serde_json::json!("Berry Hub")
    );
    assert_eq!(
        store
            .get_hub_setting("registrationEnabled")
            .await
            .unwrap()
            .unwrap()
            .value,
        serde_json::json!(false)
    );

    // Upsert overwrites and adds another audit row.
    store
        .put_hub_settings(
            &[("siteName".to_string(), serde_json::json!("Renamed"))],
            "admin",
            "hub.settings.update",
            "siteName",
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        store
            .get_hub_setting("siteName")
            .await
            .unwrap()
            .unwrap()
            .value,
        serde_json::json!("Renamed")
    );
    let audit = store.list_hub_audit(10).await.unwrap();
    assert_eq!(audit.len(), 2);
    assert_eq!(audit[0].action, "hub.settings.update");
    assert_eq!(audit[0].target, "siteName");
    assert!(audit[0].actor == "admin");
    assert_eq!(audit[1].detail, Some(detail));

    let appended = store
        .append_hub_audit("admin", "maintenance.prune", "prune", None)
        .await
        .unwrap();
    assert_eq!(appended.action, "maintenance.prune");
    assert_eq!(store.list_hub_audit(2).await.unwrap().len(), 2);

    db.cleanup().await;
}

#[tokio::test]
async fn bind_codes_redeem_once_expire_and_reject_reuse() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let user = store
        .create_user("ns-a", "alice", "hash-not-used-here")
        .await
        .unwrap();

    let now = now_ms();
    let hash = "1".repeat(64);
    let row = store
        .create_bind_code(&hash, "ns-a", &user.id, now + 60_000)
        .await
        .unwrap();
    assert_eq!(row.namespace, "ns-a");
    assert!(row.used_at.is_none());
    assert!(store.get_bind_code(&hash).await.unwrap().is_some());

    // Duplicate code hash is a conflict.
    assert!(matches!(
        store
            .create_bind_code(&hash, "ns-a", &user.id, now + 60_000)
            .await,
        Err(berry_store::StoreError::Conflict(_))
    ));

    // Redeem: creates a valid user token in one transaction.
    let token_hash = "2".repeat(64);
    let outcome = store
        .redeem_bind_code(&hash, now, &token_hash, Some(now + 3_600_000))
        .await
        .unwrap();
    let BindRedeemOutcome::Redeemed {
        row: redeemed,
        token_id,
    } = outcome
    else {
        panic!("expected Redeemed, got {outcome:?}");
    };
    assert!(redeemed.used_at.is_some());
    assert_eq!(
        redeemed.used_by_token_id.as_deref(),
        Some(token_id.as_str())
    );
    let token = store
        .find_valid_token(&token_hash)
        .await
        .unwrap()
        .expect("token");
    assert_eq!(token.subject_kind, "user");
    assert_eq!(token.subject_id, user.id);
    assert_eq!(token.namespace.as_deref(), Some("ns-a"));
    assert_eq!(token.scopes, "client");

    // Second redeem is Used; unknown hash is NotFound.
    assert_eq!(
        store
            .redeem_bind_code(&hash, now, &"3".repeat(64), None)
            .await
            .unwrap(),
        BindRedeemOutcome::Used
    );
    assert_eq!(
        store
            .redeem_bind_code(&"9".repeat(64), now, &"4".repeat(64), None)
            .await
            .unwrap(),
        BindRedeemOutcome::NotFound
    );

    // Expired code.
    let expired_hash = "5".repeat(64);
    store
        .create_bind_code(&expired_hash, "ns-a", &user.id, now - 1)
        .await
        .unwrap();
    assert_eq!(
        store
            .redeem_bind_code(&expired_hash, now, &"6".repeat(64), None)
            .await
            .unwrap(),
        BindRedeemOutcome::Expired
    );
    assert!(
        store
            .find_valid_token(&"6".repeat(64))
            .await
            .unwrap()
            .is_none()
    );

    // Pruning deletes expired rows only.
    let pruned = store.prune_expired_bind_codes(now).await.unwrap();
    assert_eq!(pruned, 1);
    assert!(store.get_bind_code(&expired_hash).await.unwrap().is_none());
    assert!(store.get_bind_code(&hash).await.unwrap().is_some());

    db.cleanup().await;
}

#[tokio::test]
async fn observations_filter_paginate_and_namespace_isolate() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let mut seqs = Vec::new();
    for (i, (ns, kind, session)) in [
        ("ns-a", "session.created", Some("s1")),
        ("ns-a", "turn.started", Some("s1")),
        ("ns-a", "machine.online", None),
        ("ns-b", "session.created", Some("s2")),
    ]
    .into_iter()
    .enumerate()
    {
        let row = store
            .insert_observation(NewObservation {
                namespace: ns.to_string(),
                session_id: session.map(str::to_string),
                machine_id: if kind == "machine.online" {
                    Some("m1".to_string())
                } else {
                    None
                },
                kind: kind.to_string(),
                summary: Some(format!("obs-{i}")),
                payload: Some(serde_json::json!({"i": i})),
            })
            .await
            .unwrap();
        assert_eq!(row.summary.as_deref(), Some(format!("obs-{i}").as_str()));
        seqs.push(row.seq);
    }
    assert!(
        seqs.windows(2).all(|w| w[0] < w[1]),
        "seq must increase: {seqs:?}"
    );

    // Newest first, all namespaces.
    let all = store
        .list_observations(&ObservationFilter {
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(all.len(), 4);
    assert_eq!(all[0].summary.as_deref(), Some("obs-3"));
    assert_eq!(all[3].summary.as_deref(), Some("obs-0"));

    // Namespace filter.
    let ns_a = store
        .list_observations(&ObservationFilter {
            namespace: Some("ns-a".into()),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(ns_a.len(), 3);
    assert!(ns_a.iter().all(|r| r.namespace == "ns-a"));

    // Session + kind + machine filters.
    let by_session = store
        .list_observations(&ObservationFilter {
            session_id: Some("s1".into()),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(by_session.len(), 2);
    let by_kind = store
        .list_observations(&ObservationFilter {
            kind: Some("machine.online".into()),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(by_kind.len(), 1);
    assert_eq!(by_kind[0].machine_id.as_deref(), Some("m1"));
    let by_machine = store
        .list_observations(&ObservationFilter {
            machine_id: Some("m1".into()),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(by_machine.len(), 1);

    // Keyset pagination: first page (2) then before=last seq.
    let page1 = store
        .list_observations(&ObservationFilter {
            limit: 2,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(page1.len(), 2);
    let page2 = store
        .list_observations(&ObservationFilter {
            before_seq: Some(page1[1].seq),
            limit: 2,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(page2.len(), 2);
    assert!(page2.iter().all(|r| r.seq < page1[1].seq));

    // `since` filter (strictly greater than created_at).
    let newest_at = all[0].created_at;
    let since = store
        .list_observations(&ObservationFilter {
            since: Some(newest_at),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(since.is_empty());

    db.cleanup().await;
}

#[tokio::test]
async fn telemetry_ingest_summary_list_and_prune() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let base_ts = 1_700_000_000_000_i64;
    let events = vec![
        NewTelemetryEvent {
            event_type: "perf".into(),
            name: "session_open_ms".into(),
            value: Some(10.0),
            ts: base_ts,
            attributes: Some(serde_json::json!({"platform": "ios"})),
        },
        NewTelemetryEvent {
            event_type: "perf".into(),
            name: "session_open_ms".into(),
            value: Some(30.0),
            ts: base_ts + 100,
            attributes: None,
        },
        NewTelemetryEvent {
            event_type: "perf".into(),
            name: "no_value".into(),
            value: None,
            ts: base_ts + 200,
            attributes: None,
        },
        NewTelemetryEvent {
            event_type: "audit".into(),
            name: "login".into(),
            value: None,
            ts: base_ts + 300,
            attributes: None,
        },
    ];
    let inserted = store
        .insert_telemetry_events("ns-a", Some("usr_1"), &events)
        .await
        .unwrap();
    assert_eq!(inserted, 4);
    store
        .insert_telemetry_events(
            "ns-b",
            None,
            &[NewTelemetryEvent {
                event_type: "perf".into(),
                name: "session_open_ms".into(),
                value: Some(100.0),
                ts: base_ts,
                attributes: None,
            }],
        )
        .await
        .unwrap();

    // Whole-store summary.
    let summary = store.telemetry_summary(None, None, None).await.unwrap();
    assert_eq!(summary.total, 5);
    assert_eq!(summary.by_type.len(), 2);
    let perf = summary.by_type.iter().find(|b| b.key == "perf").unwrap();
    assert_eq!(perf.count, 4);
    assert_eq!(perf.sum, Some(140.0));
    // AVG ignores NULL values (3 numeric values out of 4 rows).
    assert!(
        (perf.avg.unwrap() - 140.0 / 3.0).abs() < 1e-9,
        "{:?}",
        perf.avg
    );
    assert_eq!(perf.min, Some(10.0));
    assert_eq!(perf.max, Some(100.0));
    let audit = summary.by_type.iter().find(|b| b.key == "audit").unwrap();
    assert_eq!(audit.count, 1);
    assert_eq!(audit.sum, None);
    let by_name = summary
        .by_name
        .iter()
        .find(|b| b.key == "session_open_ms")
        .unwrap();
    assert_eq!(by_name.count, 3);

    // Namespace + window filters.
    let ns_a = store
        .telemetry_summary(Some("ns-a"), Some(base_ts), Some(base_ts + 100))
        .await
        .unwrap();
    assert_eq!(ns_a.total, 2);
    assert_eq!(ns_a.by_type.len(), 1);
    assert_eq!(ns_a.by_type[0].sum, Some(40.0));

    // Event list filter + ordering (newest received_at first; ties by id desc).
    let listed = store
        .list_telemetry_events(&TelemetryFilter {
            namespace: Some("ns-a".into()),
            event_type: Some("perf".into()),
            name: Some("session_open_ms".into()),
            from: Some(base_ts),
            to: Some(base_ts + 100),
            limit: 10,
        })
        .await
        .unwrap();
    assert_eq!(listed.len(), 2);
    assert!(listed.iter().all(|e| e.value.is_some()));

    let all_ns_b = store
        .list_telemetry_events(&TelemetryFilter {
            namespace: Some("ns-b".into()),
            limit: 10,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(all_ns_b.len(), 1);
    assert_eq!(all_ns_b[0].value, Some(100.0));

    // Extended retention prune removes old telemetry rows.
    let report = store.prune_old_data(now_ms() + 60_000).await.unwrap();
    assert_eq!(report.telemetry_events, 5);
    let after = store.telemetry_summary(None, None, None).await.unwrap();
    assert_eq!(after.total, 0);

    db.cleanup().await;
}

#[tokio::test]
async fn maintenance_status_and_expired_upload_prune() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    store
        .create_session(NewSession {
            id: Some("s-maint".into()),
            namespace: Some("default".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    store
        .insert_file(NewFile {
            id: "file_maint".into(),
            namespace: "default".into(),
            user_id: None,
            session_id: Some("s-maint".into()),
            filename: "a.txt".into(),
            mime: "text/plain".into(),
            size: 5,
            sha256: "a".repeat(64),
            ..Default::default()
        })
        .await
        .unwrap();
    store
        .insert_file_upload(NewFileUpload {
            id: "upl_expired".into(),
            namespace: "default".into(),
            user_id: None,
            session_id: None,
            filename: "b.bin".into(),
            mime: "application/octet-stream".into(),
            size: Some(10),
            sha256: None,
            chunk_size: 4,
            total_chunks: Some(3),
            ..Default::default()
        })
        .await
        .unwrap();

    let status: MaintenanceStatus = store.maintenance_status().await.unwrap();
    assert_eq!(status.sessions, 1);
    assert_eq!(status.files, 1);
    assert_eq!(status.file_uploads, 1);
    assert_eq!(status.observations, 0);
    assert_eq!(status.telemetry_events, 0);
    assert_eq!(status.hub_settings, 0);
    assert_eq!(status.bind_codes, 0);

    let shas = store.list_file_sha256().await.unwrap();
    assert_eq!(shas, vec!["a".repeat(64)]);
    let upload_ids = store.list_all_upload_ids().await.unwrap();
    assert_eq!(upload_ids, vec!["upl_expired".to_string()]);

    // Cutoff in the past leaves everything intact.
    let none = store
        .prune_expired_uploads(now_ms() - 60_000)
        .await
        .unwrap();
    assert!(none.upload_ids.is_empty());
    assert_eq!(none.chunks, 0);

    // Cutoff in the future removes the unfinished upload only.
    let pruned = store
        .prune_expired_uploads(now_ms() + 60_000)
        .await
        .unwrap();
    assert_eq!(pruned.upload_ids, vec!["upl_expired".to_string()]);
    assert_eq!(pruned.chunks, 0);
    let status = store.maintenance_status().await.unwrap();
    assert_eq!(status.file_uploads, 0);
    assert_eq!(status.files, 1, "completed files are never pruned");
    assert!(store.list_all_upload_ids().await.unwrap().is_empty());

    db.cleanup().await;
}
