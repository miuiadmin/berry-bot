//! High-level `BerryClient` orchestration tests that need no network:
//! state application, listener + broadcast notifications, persistence hooks
//! and the "not connected" error paths.

use std::sync::{Arc, Mutex};

use berry_client_kernel::*;
use berry_protocol::{BerryEvent, EventCursor};
use serde_json::json;

fn sample_event(session: &str, event_id: &str, seq: i64, delta: &str, offset: u64) -> BerryEvent {
    serde_json::from_value(json!({
        "schemaVersion": 1,
        "eventId": event_id,
        "sessionId": session,
        "epoch": 1,
        "seq": seq,
        "timestamp": 2_000 + seq,
        "source": {"kind": "agent", "agent": "claude"},
        "channel": "transcript",
        "payload": {
            "type": "message.delta",
            "stream": {"streamId": "s1", "kind": "text"},
            "offset": offset,
            "delta": delta
        }
    }))
    .unwrap()
}

fn config() -> BerryClientConfig {
    BerryClientConfig::new(
        "http://127.0.0.1:1",
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    )
    .with_client_version("0.1.0-test")
}

#[tokio::test]
async fn applies_events_updates_snapshot_and_emits_notifications() {
    let client = BerryClient::new(config());
    assert_eq!(
        client.config().client_version.as_deref(),
        Some("0.1.0-test")
    );

    let seen: Arc<Mutex<Vec<ClientNotification>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    client.set_listener(move |notification| {
        sink.lock().unwrap().push(notification);
    });
    let mut broadcast = client.subscribe_notifications();

    let changes = client
        .apply_event(&sample_event("sess_c", "evt_1", 1, "hello", 0))
        .await;
    assert!(
        changes
            .iter()
            .any(|c| matches!(c, StateChange::StreamDelta { offset: 5, .. }))
    );
    let changes = client
        .apply_event(&sample_event("sess_c", "evt_2", 2, " world", 5))
        .await;
    assert!(
        changes
            .iter()
            .any(|c| matches!(c, StateChange::StreamDelta { offset: 11, .. }))
    );

    // Snapshot / session view reflect the state machine output.
    let snapshot: ClientSnapshot = client.snapshot().await;
    assert_eq!(snapshot.sessions.len(), 1);
    let view = &snapshot.sessions[0];
    assert_eq!(view.session_id, "sess_c");
    assert_eq!(view.cursor, Some(EventCursor::new(1, 2)));
    assert_eq!(view.streams.len(), 1);
    assert_eq!(view.streams[0].text, "hello world");
    let single = client.session_view("sess_c").await.expect("session view");
    assert_eq!(single.streams[0].text, "hello world");
    assert!(client.session_view("nope").await.is_none());

    // Listener callback got the StateChanges notifications.
    {
        let got = seen.lock().unwrap();
        assert_eq!(got.len(), 2);
        for notification in got.iter() {
            match notification {
                ClientNotification::StateChanges { changes } => {
                    assert!(!changes.is_empty());
                }
                other => panic!("unexpected notification: {other:?}"),
            }
        }
    }

    // Broadcast channel got the same.
    let first = broadcast.try_recv().expect("broadcast notification");
    match first {
        ClientNotification::StateChanges { changes } => assert!(
            changes
                .iter()
                .any(|c| matches!(c, StateChange::StreamDelta { .. }))
        ),
        other => panic!("unexpected broadcast notification: {other:?}"),
    }
    let second = broadcast.try_recv().expect("second broadcast notification");
    assert!(matches!(second, ClientNotification::StateChanges { .. }));

    // Duplicate event -> no changes, no notification.
    let before = seen.lock().unwrap().len();
    let dup = client
        .apply_event(&sample_event("sess_c", "evt_2", 2, " world", 5))
        .await;
    assert!(dup.is_empty());
    assert_eq!(seen.lock().unwrap().len(), before);
}

#[tokio::test]
async fn snapshot_required_and_apply_snapshot_flow_through_the_client() {
    let client = BerryClient::new(config());
    let seen: Arc<Mutex<Vec<ClientNotification>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    client.set_listener(move |notification| {
        sink.lock().unwrap().push(notification);
    });

    let changes = client
        .handle_snapshot_required("sess_s", "epoch_changed")
        .await;
    assert_eq!(
        changes,
        vec![StateChange::NeedsResync {
            session_id: "sess_s".to_string(),
            reason: "epoch_changed".to_string(),
        }]
    );
    let view = client.session_view("sess_s").await.unwrap();
    assert!(view.needs_resync);
    assert_eq!(view.resync_reason.as_deref(), Some("epoch_changed"));

    let snapshot = SessionSnapshot {
        session_id: "sess_s".to_string(),
        epoch: 5,
        cursor: Some(EventCursor::new(5, 10)),
        last_seq: 10,
        messages: vec![TimelineMessage {
            id: "m1".to_string(),
            role: MessageRole::Assistant,
            kind: MessageKind::Message,
            text: "snap text".to_string(),
            turn_id: None,
            seq: Some(10),
            timestamp: Some(1),
            stream_id: None,
            local_id: None,
            origin: None,
        }],
        ..Default::default()
    };
    let changes = client.apply_snapshot(&snapshot).await;
    assert!(matches!(
        changes.as_slice(),
        [StateChange::SnapshotApplied { epoch: 5, .. }]
    ));
    let view = client.session_view("sess_s").await.unwrap();
    assert!(!view.needs_resync);
    assert_eq!(view.messages.len(), 1);
    assert_eq!(view.messages[0].text, "snap text");

    let got = seen.lock().unwrap();
    assert!(got.iter().any(|n| matches!(
        n,
        ClientNotification::StateChanges { changes }
            if changes.iter().any(|c| matches!(c, StateChange::NeedsResync { .. }))
    )));
    assert!(got.iter().any(|n| matches!(
        n,
        ClientNotification::StateChanges { changes }
            if changes.iter().any(|c| matches!(c, StateChange::SnapshotApplied { .. }))
    )));
}

#[tokio::test]
async fn storage_persists_sessions_and_state_across_client_instances() {
    let storage = Arc::new(MemoryStorage::new());
    let client = BerryClient::with_storage(config(), storage.clone());
    assert!(client.storage().is_some());

    client
        .apply_event(&sample_event("sess_p", "evt_p1", 1, "persist", 0))
        .await;

    // Event application persisted the affected session.
    let persisted = storage
        .load_session("sess_p")
        .unwrap()
        .expect("session saved");
    assert_eq!(persisted.session_id, "sess_p");
    assert_eq!(persisted.epoch, 1);
    assert_eq!(persisted.streams["s1"].text, "persist");

    // Whole-state save/load.
    client.save_persisted_state().await.unwrap();
    let saved_state = storage.load_state().unwrap().expect("state saved");
    assert!(saved_state.sessions.contains_key("sess_p"));

    let client2 = BerryClient::with_storage(config(), storage.clone());
    assert!(client2.load_persisted_state().await.unwrap());
    let view = client2.session_view("sess_p").await.unwrap();
    assert_eq!(view.streams[0].text, "persist");
    assert_eq!(
        client2.state().await.connection.status,
        ConnectionStatus::Disconnected,
        "loaded state must not claim a live connection"
    );

    // No storage configured -> load returns false, save is a no-op.
    let plain = BerryClient::new(config());
    assert!(!plain.load_persisted_state().await.unwrap());
    plain.save_persisted_state().await.unwrap();
}

#[tokio::test]
async fn ws_commands_before_connect_report_not_connected() {
    let client = BerryClient::new(config());
    assert!(matches!(
        client.ws_ping().await.unwrap_err(),
        ClientError::NotConnected
    ));
    assert!(matches!(
        client.ws_subscribe("sess_x", None).await.unwrap_err(),
        ClientError::NotConnected
    ));
    assert!(matches!(
        client.open_session("sess_x", None).await.unwrap_err(),
        ClientError::NotConnected
    ));
    assert!(matches!(
        client.ws_unsubscribe("sess_x").await.unwrap_err(),
        ClientError::NotConnected
    ));
    assert!(matches!(
        client
            .ws_send_notification("client.ping", json!({}))
            .await
            .unwrap_err(),
        ClientError::NotConnected
    ));
}

#[tokio::test]
async fn clearing_listener_stops_callbacks() {
    let client = BerryClient::new(config());
    let count = Arc::new(Mutex::new(0usize));
    let sink = count.clone();
    client.set_listener(move |_| {
        *sink.lock().unwrap() += 1;
    });
    client
        .apply_event(&sample_event("sess_l", "evt_l1", 1, "a", 0))
        .await;
    assert_eq!(*count.lock().unwrap(), 1);
    client.clear_listener();
    client
        .apply_event(&sample_event("sess_l", "evt_l2", 2, "b", 1))
        .await;
    assert_eq!(*count.lock().unwrap(), 1, "listener removed");
    // Broadcast still receives even without a listener.
    let mut rx = client.subscribe_notifications();
    client
        .apply_event(&sample_event("sess_l", "evt_l3", 3, "c", 2))
        .await;
    assert!(matches!(
        rx.try_recv().unwrap(),
        ClientNotification::StateChanges { .. }
    ));
}
