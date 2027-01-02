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

#[test]
fn usage_payloads_decode_from_the_shape_providers_wrote_and_stay_that_shape() {
    use berry_protocol::RateLimitRecord;
    use serde_json::json;

    // A `usage.round_summary` as the Claude CLI's result carries it (the
    // snake_case summary the old Web's parser reads), stored before the
    // payload was typed.
    let stored = json!({
        "type": "usage.round_summary",
        "summary": {
            "provider": "claude",
            "model": "glm-5.4",
            "usage": {"input_tokens": 10, "output_tokens": 5},
            "modelUsage": {"glm-5.4": {"inputTokens": 10, "contextWindow": 1_000_000}},
            "total_cost_usd": 0.25,
            "num_turns": 3,
            "duration_ms": 1200,
            "api_duration_ms": 1000,
            "result_index": 0,
            "terminal_reason": "completed",
            "stop_reason": "end_turn",
            "is_error": false,
            "turn_id": "turn_1",
            "permission_denials": [{"tool_name": "Bash"}],
            "subagent_stats": {"count": 1}
        }
    });
    let payload: BerryEventPayload =
        serde_json::from_value(stored).expect("a stored round summary decodes");
    match &payload {
        BerryEventPayload::UsageRoundSummary { summary } => {
            assert_eq!(summary.provider.as_deref(), Some("claude"));
            assert_eq!(summary.model.as_deref(), Some("glm-5.4"));
            assert_eq!(summary.total_cost_usd, Some(0.25));
            assert_eq!(summary.num_turns, Some(3));
            assert_eq!(summary.api_duration_ms, Some(1000));
            assert_eq!(summary.terminal_reason.as_deref(), Some("completed"));
            assert_eq!(
                summary.model_usage.as_ref().expect("modelUsage")["glm-5.4"]["contextWindow"],
                1_000_000
            );
            assert_eq!(summary.result_index, Some(0));
            assert_eq!(
                summary.permission_denials.as_ref().expect("denials")[0]["tool_name"],
                "Bash"
            );
        }
        other => panic!("not a round summary: {other:?}"),
    }
    // Back on the wire it is the shape the old Web reads, and nothing it did
    // not carry is made up.
    let wire = serde_json::to_value(&payload).unwrap();
    let summary = &wire["summary"];
    assert_eq!(summary["total_cost_usd"], 0.25);
    assert_eq!(summary["modelUsage"]["glm-5.4"]["contextWindow"], 1_000_000);
    assert_eq!(summary["terminal_reason"], "completed");
    assert!(summary.get("safety_stops").is_none());

    // A rate-limit snapshot from Claude's diagnostic: camelCase keys, and a
    // field the record does not name (`rateLimitType`) kept in `extra`.
    let stored = json!({
        "type": "usage.rate_limit",
        "info": {"status": "rejected", "resetsAt": 1234, "rateLimitType": "five_hour"}
    });
    let payload: BerryEventPayload = serde_json::from_value(stored).unwrap();
    match &payload {
        BerryEventPayload::UsageRateLimit { info } => {
            assert_eq!(info.status.as_deref(), Some("rejected"));
            assert_eq!(info.resets_at, Some(1234));
            assert_eq!(
                info.extra.get("rateLimitType").and_then(|v| v.as_str()),
                Some("five_hour")
            );
        }
        other => panic!("not a rate limit: {other:?}"),
    }
    let wire = serde_json::to_value(&payload).unwrap();
    assert_eq!(wire["info"]["status"], "rejected");
    assert_eq!(wire["info"]["resetsAt"], 1234);
    assert_eq!(wire["info"]["rateLimitType"], "five_hour");

    // A provider payload that does not fit the typed fields is kept as it came.
    let odd = RateLimitRecord::from_json(json!({"utilization": "high", "window": "5h"}));
    let wire = serde_json::to_value(&odd).unwrap();
    assert_eq!(wire["utilization"], "high");
    assert_eq!(wire["window"], "5h");
}

/// W1-02 wire budget: a minimal `message.delta` envelope (required fields only,
/// no null padding) stays within 300 bytes.
#[test]
fn minimal_message_delta_event_stays_within_300_bytes() {
    let mut event = BerryEvent::new(
        "e1",
        "s1",
        Channel::Transcript,
        BerryEventPayload::MessageDelta {
            stream: berry_protocol::StreamRef {
                stream_id: "st1".into(),
                kind: berry_protocol::StreamKind::Text,
            },
            offset: 0,
            delta: "hi".into(),
            revision: None,
        },
    );
    event.epoch = Some(1);
    event.seq = Some(2);
    event.timestamp = 1_700_000_000_000;
    event.origin = Some(Origin::Live);
    let json = serde_json::to_string(&event).unwrap();
    assert!(
        json.len() <= 300,
        "minimal message.delta event is {} bytes (> 300): {json}",
        json.len()
    );
    assert!(
        !json.contains("null"),
        "wire event must not carry null padding: {json}"
    );
    // Round-trips through the typed decoder and the payload's hand parser.
    let decoded: BerryEvent = serde_json::from_str(&json).unwrap();
    assert!(matches!(
        decoded.payload,
        BerryEventPayload::MessageDelta { offset: 0, .. }
    ));
}
