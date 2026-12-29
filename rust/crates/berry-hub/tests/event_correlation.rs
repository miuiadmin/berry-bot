//! A tool call's own id is its events' correlation id as the agent gave it.
//! Some are long — a DSH subagent's carries its parent's call id in front of
//! its own — and the hub used to refuse the whole event for it: on 2026-12-29
//! 1,540 such tool events were refused, and each reconnect replayed them for
//! minutes before dropping them. The event is kept; the id is kept in a form
//! that fits. Requires `BERRY_TEST_MYSQL_URL`; skipped when unset.

mod common;

use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, RunnerEventBatch, ToolCallRecord, ToolStatus,
};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: std::time::Duration = std::time::Duration::from_secs(2);
/// A DSH subagent's tool call id, as the runner built it on 2026-12-29.
const LONG_ID: &str = concat!(
    "subagent:2363fddf-e55d-4068-a173-466027a60c4c:call_6c1100db12b140aaafd2de296123f85d",
    "|fc_0d2e2359c0f56b7a016b33b92365b087d0b615e51b7b771f32d1c9e"
);

fn tool_event(event_id: &str, call_id: &str) -> BerryEvent {
    let mut event = BerryEvent::new(
        event_id,
        "sess-corr-1",
        Channel::Transcript,
        BerryEventPayload::ToolCompleted {
            tool: ToolCallRecord {
                call_id: call_id.into(),
                name: Some("Read".into()),
                status: ToolStatus::Completed,
                output: Some(json!([{ "type": "text", "text": "the file" }])),
                ..Default::default()
            },
        },
    );
    event.correlation_id = Some(call_id.into());
    event
}

#[tokio::test]
async fn a_tool_event_whose_correlation_id_is_long_is_kept_under_an_id_that_fits() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let made = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"sessionId": "sess-corr-1", "machineId": "m1", "agent": "claude"}))
        .send()
        .await
        .expect("create session");
    assert_eq!(made.status(), 200);
    let mut runner = connect_runner(&hub, "m1").await;
    let mut page = connect_subscribed_client(&hub, "sess-corr-1").await;

    // Two calls whose ids differ only in the last character.
    assert!(LONG_ID.chars().count() > 128, "{}", LONG_ID.chars().count());
    let twin = format!("{}0", &LONG_ID[..LONG_ID.len() - 1]);
    let params = serde_json::to_value(RunnerEventBatch {
        events: vec![
            tool_event("evt-corr-1", LONG_ID),
            tool_event("evt-corr-2", &twin),
        ],
    })
    .expect("batch");
    send_json(
        &mut runner,
        &json!({"id": "e1", "method": "runner.event", "params": params}),
    )
    .await;
    let resp = recv_response(&mut runner, "e1", WAIT)
        .await
        .expect("runner.event answered");
    assert!(resp.get("error").is_none(), "{resp}");

    // The page is told of both. Each correlation id is no longer than the
    // column, opens with the head of the id the agent gave, and the two are
    // still two; the tool's own call id in the payload is as it was.
    let mut ids: Vec<String> = Vec::new();
    for _ in 0..2 {
        let told = recv_until_method(&mut page, "hub.event", WAIT)
            .await
            .expect("hub.event")["params"]["event"]
            .clone();
        let correlation_id = told["correlationId"].as_str().expect("correlationId");
        assert!(correlation_id.chars().count() <= 128, "{correlation_id}");
        let head: String = LONG_ID.chars().take(80).collect();
        assert!(correlation_id.starts_with(&head), "{correlation_id}");
        let call_id = told["payload"]["tool"]["callId"]
            .as_str()
            .expect("the tool's own call id");
        assert!(call_id.chars().count() > 128, "{call_id}");
        ids.push(correlation_id.to_string());
    }
    assert_ne!(ids[0], ids[1], "{ids:?}");

    // The log a page reads says the same.
    let log: Value = client
        .get(hub.url("/api/v1/sessions/sess-corr-1/events?limit=50"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("events")
        .json()
        .await
        .expect("events json");
    let read: Vec<&str> = log["events"]
        .as_array()
        .expect("events array")
        .iter()
        .filter_map(|event| event["correlationId"].as_str())
        .collect();
    assert_eq!(read.len(), 2, "{log}");
    assert!(
        read.iter().all(|id| ids.iter().any(|kept| kept == id)),
        "{read:?}"
    );
    db.cleanup().await;
}
