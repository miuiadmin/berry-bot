//! The hub's own word on a turn that stays open and quiet — for a runner that
//! does not say it itself (`berry_hub::turn_notices`).

mod common;

use berry_hub::state::{ActiveTurn, now_ms};
use berry_hub::turn_notices;
use berry_protocol::{BerryEvent, BerryEventPayload, Channel};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const MIN: i64 = 60_000;

async fn create_session(client: &Client, hub: &Hub) -> String {
    let created: Value = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": "m-quiet", "agent": "claude"}))
        .send()
        .await
        .expect("POST /sessions")
        .json()
        .await
        .expect("session json");
    created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string()
}

fn event(id: &str, session: &str, channel: Channel, payload: BerryEventPayload) -> BerryEvent {
    let mut event = BerryEvent::new(id, session, channel, payload);
    event.turn_id = Some("turn_1".into());
    event
}

/// A turn a connected runner holds open since `since_ms` before now, with
/// `turn.started` as its only event. Returns now: the hub counts a turn's
/// silence from the time of its last visible progress (the event's own time,
/// D7), and this turn's is `since_ms` ago.
async fn open_turn(db: &TempDb, hub: &Hub, session: &str, since_ms: i64) -> i64 {
    let started_at = now_ms() - since_ms;
    let mut started = event(
        &format!("evt-start-{session}"),
        session,
        Channel::State,
        BerryEventPayload::TurnStarted {
            trigger: None,
            started_modes: None,
            model: None,
            attempt: None,
        },
    );
    started.timestamp = started_at;
    db.store
        .append_event(session, started)
        .await
        .expect("turn.started");
    db.store
        .set_session_active_turn(session, Some("turn_1"), Some(started_at), None, None)
        .await
        .expect("the row of record");
    hub.state.active_turns.write().await.insert(
        session.to_string(),
        ActiveTurn {
            turn_id: Some("turn_1".into()),
            started_at_ms: started_at,
            waiting_since_ms: started_at,
            machine_id: None,
            command_id: None,
            prompt_message_id: None,
            started: true,
            conn_id: None,
        },
    );
    now_ms()
}

/// The stall lines of a session's timeline, oldest first: `(message, seq)`.
async fn stall_lines(client: &Client, hub: &Hub, session: &str) -> Vec<(String, i64)> {
    let resp = client
        .get(hub.url(&format!("/api/v1/sessions/{session}/timeline?limit=50")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET timeline");
    let page: Value = resp.json().await.expect("timeline json");
    page["rows"]
        .as_array()
        .expect("rows")
        .iter()
        .filter(|row| row["kind"] == "notice")
        .map(|row| {
            (
                row["message"].as_str().unwrap_or_default().to_string(),
                row["seq"].as_i64().unwrap_or_default(),
            )
        })
        .collect()
}

async fn quiet_hub(db: &TempDb) -> Hub {
    let mut config = test_config(None);
    config.hub_turn_stall_ms = 1_000;
    Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("hub")
}

#[tokio::test]
async fn a_quiet_turn_is_said_once_then_every_repeat_and_no_more_than_six_times() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = quiet_hub(&db).await;
    let client = Client::new();
    let sid = create_session(&client, &hub).await;
    let t0 = open_turn(&db, &hub, &sid, 200).await;

    // Not a second yet half a second on; quiet for twice the wait after that:
    // said, in the agent's own name, as a line of the conversation that the
    // timeline carries.
    assert_eq!(
        turn_notices::sweep(&hub.state, t0 + 500).await,
        0,
        "not yet a second"
    );
    assert_eq!(turn_notices::sweep(&hub.state, t0 + 2_000).await, 1);
    let lines = stall_lines(&client, &hub, &sid).await;
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(
        lines[0]
            .0
            .starts_with("Claude has sent nothing for 1 minute and the turn is still open."),
        "{lines:?}"
    );
    assert!(!lines[0].0.contains("last time"), "{lines:?}");

    // Not again at once: a repeat's worth after that line.
    assert_eq!(turn_notices::sweep(&hub.state, t0 + 4 * MIN).await, 0);
    assert_eq!(turn_notices::sweep(&hub.state, t0 + 6 * MIN).await, 1);
    for at in [12, 18, 24, 30] {
        assert_eq!(
            turn_notices::sweep(&hub.state, t0 + at * MIN).await,
            1,
            "a repeat at {at} minutes"
        );
    }
    // Six lines, and no seventh however long the turn stays open.
    assert_eq!(turn_notices::sweep(&hub.state, t0 + 120 * MIN).await, 0);
    let lines = stall_lines(&client, &hub, &sid).await;
    assert_eq!(lines.len(), 6, "{lines:?}");
    assert!(
        lines[5].0.contains("This is the last time it is said"),
        "{lines:?}"
    );
    assert!(
        lines.windows(2).all(|pair| pair[0].1 < pair[1].1),
        "lines keep their journal order: {lines:?}"
    );

    db.cleanup().await;
}

#[tokio::test]
async fn a_turn_waiting_on_the_person_or_already_spoken_of_by_its_runner_is_left_alone() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = quiet_hub(&db).await;
    let client = Client::new();
    let sid = create_session(&client, &hub).await;
    let t0 = open_turn(&db, &hub, &sid, 10 * MIN).await;

    // A permission is on screen: the turn waits on the person, however long.
    db.store
        .append_event(
            &sid,
            event(
                "evt-perm",
                &sid,
                Channel::State,
                BerryEventPayload::PermissionRequested {
                    request: berry_protocol::PermissionRequestRecord {
                        request_id: "perm-1".into(),
                        session_id: Some(sid.clone()),
                        turn_id: Some("turn_1".into()),
                        tool_call_id: Some("call-1".into()),
                        kind: Some("approval".into()),
                        title: Some("write_file".into()),
                        input: Some(json!({"path": "x.txt"})),
                        options: Vec::new(),
                        ..Default::default()
                    },
                },
            ),
        )
        .await
        .expect("permission.requested");
    assert_eq!(turn_notices::sweep(&hub.state, t0 + 60 * MIN).await, 0);

    // Answered: the silence is counted from the answer — the hub's wait again.
    db.store
        .append_event(
            &sid,
            event(
                "evt-resolved",
                &sid,
                Channel::State,
                BerryEventPayload::PermissionResolved {
                    request_id: "perm-1".into(),
                    option_id: Some("allow".into()),
                    outcome: "allowed".into(),
                    resolved_by: Some("client".into()),
                },
            ),
        )
        .await
        .expect("permission.resolved");
    let answered = now_ms();
    assert_eq!(turn_notices::sweep(&hub.state, answered + 500).await, 0);
    assert_eq!(turn_notices::sweep(&hub.state, answered + 2_000).await, 1);

    // The first turn ends; another session's runner said its silence itself:
    // the hub counts that line and waits a repeat's worth from it.
    db.store
        .clear_session_active_turn(&sid)
        .await
        .expect("the first turn ended");
    hub.state.active_turns.write().await.remove(&sid);
    let other = create_session(&client, &hub).await;
    let t1 = open_turn(&db, &hub, &other, 10 * MIN).await;
    db.store
        .append_event(
            &other,
            event(
                "evt-runners-own",
                &other,
                Channel::Transcript,
                BerryEventPayload::Notice {
                    severity: Some("warning".into()),
                    title: None,
                    description: None,
                    message: Some(
                        "Claude has sent nothing for 3 minutes and the turn is still open.".into(),
                    ),
                    code: Some("turn.stalled".into()),
                    source: Some("runner".into()),
                    data: None,
                    in_transcript: Some(true),
                },
            ),
        )
        .await
        .expect("the runner's own line");
    let t1 = t1.max(now_ms());
    assert_eq!(turn_notices::sweep(&hub.state, t1 + 4 * MIN).await, 0);
    assert_eq!(turn_notices::sweep(&hub.state, t1 + 6 * MIN).await, 1);
    let lines = stall_lines(&client, &hub, &other).await;
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(
        lines[1].0.contains("Claude has sent nothing for"),
        "{lines:?}"
    );

    db.cleanup().await;
}

/// A turn nobody is driving is not "quietly working": the map of active turns
/// holds only what a connected runner runs, so an open turn without one is
/// never said.
#[tokio::test]
async fn a_turn_without_a_connected_runner_is_not_said() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = quiet_hub(&db).await;
    let client = Client::new();
    let sid = create_session(&client, &hub).await;
    let t0 = open_turn(&db, &hub, &sid, 60 * MIN).await;
    hub.state.active_turns.write().await.remove(&sid);
    assert_eq!(turn_notices::sweep(&hub.state, t0 + 60 * MIN).await, 0);
    assert!(stall_lines(&client, &hub, &sid).await.is_empty());

    db.cleanup().await;
}

/// The hub's line is a row of the page like the runner's own: the newest row
/// of the timeline, under the id a client gives the same line live.
#[tokio::test]
async fn the_hub_line_is_a_row_of_the_page() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = quiet_hub(&db).await;
    let client = Client::new();
    let sid = create_session(&client, &hub).await;
    let t0 = open_turn(&db, &hub, &sid, 2_000).await;
    assert_eq!(turn_notices::sweep(&hub.state, t0 + 2_000).await, 1);
    let resp = client
        .get(hub.url(&format!("/api/v1/sessions/{sid}/timeline?limit=50")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET timeline");
    let page: Value = resp.json().await.expect("timeline json");
    let rows = page["rows"].as_array().expect("rows");
    assert_eq!(rows.len(), 1, "{page}");
    assert_eq!(rows[0]["kind"], "notice");
    assert_eq!(rows[0]["seq"], page["lastSeq"]);
    assert_eq!(
        rows[0]["id"],
        format!("notice:{}:{}", page["epoch"], page["lastSeq"])
    );
    assert_eq!(rows[0]["severity"], "warning");

    // W0-01: the hub's own stall line is planned through the durable outbox
    // (no direct legacy notify), with one row per outbound channel. The
    // background worker claims these rows as soon as they are enqueued, so
    // read the durable rows and delivery ledger instead of racing a claim.
    let mut outbox: Vec<(String, String, String)> = Vec::new();
    for _ in 0..50 {
        outbox = sqlx::query_as(
            "SELECT channel, target, state FROM notice_outbox \
             WHERE code = 'turn.stalled' AND session_id = ? ORDER BY channel",
        )
        .bind(&sid)
        .fetch_all(db.store.pool())
        .await
        .expect("query turn.stalled outbox");
        if outbox.len() == 3 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(
        outbox.len(),
        3,
        "turn.stalled must reach the outbox: {outbox:?}"
    );
    let channels: Vec<&str> = outbox.iter().map(|(ch, _, _)| ch.as_str()).collect();
    assert!(channels.contains(&"native_push"), "{channels:?}");
    assert!(channels.contains(&"webpush"), "{channels:?}");
    assert!(channels.contains(&"sinks"), "{channels:?}");
    assert!(
        outbox
            .iter()
            .filter(|(ch, _, _)| ch == "sinks")
            .all(|(_, target, _)| target == "noserverchan"),
        "warning stall must not spend ServerChan: {outbox:?}"
    );
    // The worker must settle every row through the delivery ledger.
    let mut settled = 0i64;
    for _ in 0..50 {
        settled = sqlx::query_scalar(
            "SELECT CAST(COUNT(DISTINCT CONCAT(d.sink, ':', d.target)) AS SIGNED) FROM notification_deliveries d \
             JOIN notice_outbox o ON o.notice_id = d.notice_id \
             WHERE o.code = 'turn.stalled' AND o.session_id = ?",
        )
        .bind(&sid)
        .fetch_one(db.store.pool())
        .await
        .expect("query stall deliveries");
        if settled == 3 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(
        settled, 3,
        "turn.stalled rows must be settled in the ledger"
    );

    db.cleanup().await;
}
