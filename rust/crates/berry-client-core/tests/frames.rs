//! Tests for WS frame classification, reconnect backoff, notification serde
//! and the memory storage backend (no network required).

use std::sync::Arc;

use berry_client_core::*;
use serde_json::{Value, json};

fn sample_event() -> Value {
    json!({
        "schemaVersion": 1,
        "eventId": "evt_1",
        "sessionId": "s1",
        "epoch": 1,
        "seq": 3,
        "timestamp": 100,
        "payload": {
            "type": "message.delta",
            "stream": {"streamId": "st1", "kind": "text"},
            "offset": 0,
            "delta": "hi"
        }
    })
}

#[test]
fn parses_hub_event_notification() {
    let frame = json!({
        "method": "hub.event",
        "params": {"sessionId": "s1", "event": sample_event()}
    });
    match parse_hub_frame(&frame) {
        HubFrame::Event(notification) => {
            assert_eq!(notification.session_id, "s1");
            assert_eq!(notification.event.event_id, "evt_1");
            assert_eq!(notification.event.event_type(), "message.delta");
            assert_eq!(notification.event.seq, Some(3));
        }
        other => panic!("expected Event, got {other:?}"),
    }
}

#[test]
fn parses_hub_subscribed_with_and_without_cursor() {
    let frame = json!({
        "method": "hub.subscribed",
        "params": {"sessionId": "s1", "cursor": {"epoch": 1, "seq": 5}}
    });
    match parse_hub_frame(&frame) {
        HubFrame::Subscribed { session_id, cursor } => {
            assert_eq!(session_id, "s1");
            assert_eq!(cursor, Some(berry_protocol::EventCursor::new(1, 5)));
        }
        other => panic!("expected Subscribed, got {other:?}"),
    }

    let frame = json!({"method": "hub.subscribed", "params": {"sessionId": "s1", "cursor": null}});
    match parse_hub_frame(&frame) {
        HubFrame::Subscribed { session_id, cursor } => {
            assert_eq!(session_id, "s1");
            assert_eq!(cursor, None);
        }
        other => panic!("expected Subscribed, got {other:?}"),
    }
}

#[test]
fn parses_snapshot_required_event_gap_pong_and_error() {
    let frame = json!({
        "method": "hub.snapshot-required",
        "params": {"sessionId": "s1", "reason": "epoch_changed"}
    });
    match parse_hub_frame(&frame) {
        HubFrame::SnapshotRequired(required) => {
            assert_eq!(required.session_id, "s1");
            assert_eq!(required.reason, "epoch_changed");
        }
        other => panic!("expected SnapshotRequired, got {other:?}"),
    }

    let frame = json!({
        "method": "hub.event-gap",
        "params": {"sessionId": "s1", "missed": 3}
    });
    match parse_hub_frame(&frame) {
        HubFrame::EventGap {
            session_id,
            payload,
        } => {
            assert_eq!(session_id.as_deref(), Some("s1"));
            assert_eq!(payload["missed"], 3);
        }
        other => panic!("expected EventGap, got {other:?}"),
    }

    assert!(matches!(
        parse_hub_frame(&json!({"method": "hub.pong", "params": {}})),
        HubFrame::Pong
    ));

    let frame = json!({
        "method": "hub.error",
        "params": {"code": "session_not_found", "message": "session x not found"}
    });
    match parse_hub_frame(&frame) {
        HubFrame::Error(err) => {
            assert_eq!(err.code, "session_not_found");
            assert_eq!(err.message, "session x not found");
        }
        other => panic!("expected Error, got {other:?}"),
    }
}

#[test]
fn parses_rpc_responses_with_id() {
    // hub.welcome notification
    let frame = json!({
        "method": "hub.welcome",
        "params": {"hubVersion": "v29.282-stack", "protocolVersion": 1, "apiVersion": 1}
    });
    match parse_hub_frame(&frame) {
        HubFrame::Welcome(welcome) => assert_eq!(welcome.hub_version, "v29.282-stack"),
        other => panic!("expected Welcome, got {other:?}"),
    }

    // RPC result for client.hello -> Welcome
    let frame = json!({
        "id": "c1",
        "result": {"hubVersion": "v29.282-stack", "protocolVersion": 1, "apiVersion": 1}
    });
    match parse_hub_frame(&frame) {
        HubFrame::Welcome(welcome) => {
            assert_eq!(welcome.hub_version, "v29.282-stack");
            assert_eq!(welcome.protocol_version, 1);
        }
        other => panic!("expected Welcome, got {other:?}"),
    }

    // RPC result for client.subscribe -> Subscribed
    let frame = json!({
        "id": "c2",
        "result": {"sessionId": "s1", "cursor": {"epoch": 0, "seq": 0}}
    });
    match parse_hub_frame(&frame) {
        HubFrame::Subscribed { session_id, cursor } => {
            assert_eq!(session_id, "s1");
            assert_eq!(cursor, Some(berry_protocol::EventCursor::new(0, 0)));
        }
        other => panic!("expected Subscribed, got {other:?}"),
    }

    // RPC error response
    let frame = json!({
        "id": "c3",
        "error": {"code": "invalid_params", "message": "bad subscribe"}
    });
    match parse_hub_frame(&frame) {
        HubFrame::Error(err) => {
            assert_eq!(err.code, "invalid_params");
            assert_eq!(err.message, "bad subscribe");
        }
        other => panic!("expected Error, got {other:?}"),
    }

    // Generic RPC success response stays a Response.
    let frame = json!({"id": "c4", "result": {"ok": true}});
    match parse_hub_frame(&frame) {
        HubFrame::Response { id, result } => {
            assert_eq!(id, "c4");
            assert_eq!(result, json!({"ok": true}));
        }
        other => panic!("expected Response, got {other:?}"),
    }
}

#[test]
fn unknown_or_malformed_frames_become_other() {
    let frame = json!({"method": "hub.future-method", "params": {"x": 1}});
    assert!(matches!(parse_hub_frame(&frame), HubFrame::Other(v) if v == frame));

    let frame = json!({"hello": "world"});
    assert!(matches!(parse_hub_frame(&frame), HubFrame::Other(v) if v == frame));

    // hub.event with malformed params is tolerated as Other.
    let frame = json!({"method": "hub.event", "params": {"sessionId": "s1"}});
    assert!(matches!(parse_hub_frame(&frame), HubFrame::Other(_)));
}

#[test]
fn hub_frame_serde_roundtrips() {
    let frame = json!({
        "method": "hub.event",
        "params": {"sessionId": "s1", "event": sample_event()}
    });
    let parsed = parse_hub_frame(&frame);
    let encoded = serde_json::to_value(&parsed).unwrap();
    let decoded: HubFrame = serde_json::from_value(encoded).unwrap();
    let re_encoded = serde_json::to_value(&decoded).unwrap();
    assert_eq!(serde_json::to_value(&parsed).unwrap(), re_encoded);
}

#[test]
fn reconnect_backoff_is_exponential_and_capped() {
    assert_eq!(reconnect_delay_ms(0), 500);
    assert_eq!(reconnect_delay_ms(1), 1_000);
    assert_eq!(reconnect_delay_ms(2), 2_000);
    assert_eq!(reconnect_delay_ms(3), 4_000);
    assert_eq!(reconnect_delay_ms(6), 30_000);
    assert_eq!(reconnect_delay_ms(7), 30_000);
    assert_eq!(reconnect_delay_ms(64), 30_000);
    assert_eq!(reconnect_delay(1), std::time::Duration::from_millis(1_000));
    assert_eq!(RECONNECT_BASE_DELAY_MS, 500);
    assert_eq!(RECONNECT_MAX_DELAY_MS, 30_000);
}

#[test]
fn ws_url_with_token_appends_only_once() {
    assert_eq!(
        ws_url_with_token("wss://berry.ucyy.cn/ws/v1/client", None),
        "wss://berry.ucyy.cn/ws/v1/client"
    );
    assert_eq!(
        ws_url_with_token("wss://berry.ucyy.cn/ws/v1/client", Some("tok/en")),
        "wss://berry.ucyy.cn/ws/v1/client?token=tok%2Fen"
    );
    assert_eq!(
        ws_url_with_token("ws://127.0.0.1:8787/ws/v1/client?foo=1", Some("abc")),
        "ws://127.0.0.1:8787/ws/v1/client?foo=1&token=abc"
    );
    // Existing token is preserved untouched.
    assert_eq!(
        ws_url_with_token("ws://h/ws/v1/client?token=already", Some("other")),
        "ws://h/ws/v1/client?token=already"
    );
}

#[test]
fn client_notification_serde_shape() {
    let notification = ClientNotification::StateChanges {
        changes: vec![StateChange::NeedsResync {
            session_id: "s1".to_string(),
            reason: "seq_gap".to_string(),
        }],
    };
    let value = serde_json::to_value(&notification).unwrap();
    assert_eq!(value["type"], "state_changes");
    assert_eq!(value["changes"][0]["type"], "needs_resync");
    assert_eq!(value["changes"][0]["sessionId"], "s1");
    assert_eq!(value["changes"][0]["reason"], "seq_gap");
    let decoded: ClientNotification = serde_json::from_value(value).unwrap();
    match decoded {
        ClientNotification::StateChanges { changes } => {
            assert_eq!(
                changes,
                vec![StateChange::NeedsResync {
                    session_id: "s1".to_string(),
                    reason: "seq_gap".to_string(),
                }]
            );
        }
        other => panic!("unexpected notification: {other:?}"),
    }

    let connected = ClientNotification::Connected {
        hub_version: "v29.282-stack".to_string(),
        protocol_version: 1,
        api_version: 1,
    };
    let value = serde_json::to_value(&connected).unwrap();
    assert_eq!(value["type"], "connected");
    assert_eq!(value["hubVersion"], "v29.282-stack");
    assert_eq!(value["protocolVersion"], 1);
}

#[test]
fn memory_storage_roundtrips_state_and_sessions() {
    let storage = MemoryStorage::new();
    assert!(storage.load_state().unwrap().is_none());
    assert!(storage.load_session("s1").unwrap().is_none());

    let mut state = ClientState::default();
    let mut session = SessionState::new("s1");
    session.epoch = 4;
    session.cursor = Some(berry_protocol::EventCursor::new(4, 9));
    session.last_seq = 9;
    session.title = Some("stored".to_string());
    state.sessions.insert("s1".to_string(), session.clone());

    storage.save_state(&state).unwrap();
    let loaded = storage.load_state().unwrap().expect("state saved");
    assert_eq!(loaded.sessions.len(), 1);
    assert_eq!(loaded.sessions["s1"].epoch, 4);
    assert_eq!(loaded.sessions["s1"].title.as_deref(), Some("stored"));

    // Session-level save/load on a fresh storage.
    let session_storage = MemoryStorage::new();
    session_storage.save_session(&session).unwrap();
    let loaded_session = session_storage.load_session("s1").unwrap().unwrap();
    assert_eq!(
        loaded_session.cursor,
        Some(berry_protocol::EventCursor::new(4, 9))
    );
    // save_session also makes the session visible via load_state.
    let state_from_sessions = session_storage.load_state().unwrap().unwrap();
    assert!(state_from_sessions.sessions.contains_key("s1"));

    session_storage.delete_session("s1").unwrap();
    assert!(session_storage.load_session("s1").unwrap().is_none());

    storage.clear().unwrap();
    assert!(storage.load_state().unwrap().is_none());

    // Trait object usability.
    let as_trait: Arc<dyn ClientStorage> = Arc::new(MemoryStorage::new());
    as_trait.save_state(&state).unwrap();
    assert!(as_trait.load_session("s1").unwrap().is_some());
}
