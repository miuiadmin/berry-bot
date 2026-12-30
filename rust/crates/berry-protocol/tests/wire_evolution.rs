//! A-13 / S-17: wire evolution contracts — unknown enum values decode to the
//! `Unknown` catch-all (`#[serde(other)]`) instead of failing the whole frame,
//! and an unknown tool status never replaces a known one.

use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, GoalStatus, Origin, StreamRef, ToolCallRecord,
    ToolStatus,
};

#[test]
fn unknown_wire_enum_values_decode_to_unknown_variants() {
    let channel: Channel = serde_json::from_str("\"hologram\"").unwrap();
    assert_eq!(channel, Channel::Unknown);
    let origin: Origin = serde_json::from_str("\"from_the_future\"").unwrap();
    assert_eq!(origin, Origin::Unknown);
    assert_eq!(Origin::Unknown.as_str(), "unknown");

    let status: ToolStatus = serde_json::from_str("\"quantum\"").unwrap();
    assert_eq!(status, ToolStatus::Unknown);
    assert!(!status.is_terminal());

    let goal: GoalStatus = serde_json::from_str("\"teleported\"").unwrap();
    assert_eq!(goal, GoalStatus::Unknown);
}

#[test]
fn event_with_unknown_enum_values_still_decodes() {
    let event: BerryEvent = serde_json::from_value(serde_json::json!({
        "schemaVersion": 1,
        "eventId": "evt_unknown_enum",
        "sessionId": "s1",
        "epoch": 1,
        "seq": 1,
        "timestamp": 5,
        "channel": "hologram",
        "origin": "from_the_future",
        "payload": {
            "type": "tool.started",
            "tool": {"callId": "c1", "status": "quantum"}
        }
    }))
    .expect("unknown enum values must not reject the event");
    assert_eq!(event.channel, Channel::Unknown);
    assert_eq!(event.origin, Some(Origin::Unknown));
    match event.payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.status, ToolStatus::Unknown);
        }
        other => panic!("unexpected payload: {other:?}"),
    }
}

#[test]
fn unknown_status_never_replaces_a_known_tool_status() {
    let mut in_progress = ToolCallRecord {
        call_id: "c1".into(),
        status: ToolStatus::InProgress,
        ..Default::default()
    };
    in_progress.merge_from(&ToolCallRecord {
        call_id: "c1".into(),
        status: ToolStatus::Unknown,
        ..Default::default()
    });
    assert_eq!(in_progress.status, ToolStatus::InProgress);

    let mut completed = ToolCallRecord {
        call_id: "c2".into(),
        status: ToolStatus::Completed,
        ..Default::default()
    };
    completed.merge_from(&ToolCallRecord {
        call_id: "c2".into(),
        status: ToolStatus::Unknown,
        ..Default::default()
    });
    assert_eq!(completed.status, ToolStatus::Completed);
}

#[test]
fn settled_message_payload_round_trips_for_persistence_helpers() {
    // Sanity anchor used by the store schema_version round-trip test.
    let payload = BerryEventPayload::MessageSettled {
        stream: StreamRef::text("s1"),
        item_id: None,
        final_text: "hi".into(),
        supersedes_stream_id: None,
    };
    let round_trip: BerryEventPayload =
        serde_json::from_str(&serde_json::to_string(&payload).unwrap()).unwrap();
    assert_eq!(round_trip.type_name(), "message.settled");
}
