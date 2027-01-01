//! `GET /api/v1/machines` says beside a machine what build its connected
//! runner said it is on — what tells a fleet's state apart from the semver.

mod common;

use berry_hub::state::{ActiveTurn, now_ms};
use berry_protocol::{BerryEvent, BerryEventPayload, Channel, StreamRef};
use berry_store::{NewMessage, NewRunnerBuild};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

async fn connect_runner_on(hub: &Hub, machine_id: &str, sha256: &str) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    send_json(
        &mut ws,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": machine_id,
                "runnerVersion": "0.2.87",
                "capabilities": {"buildPlatform": "darwin-arm64", "buildSha256": sha256}
            }
        }),
    )
    .await;
    let resp = recv_response(&mut ws, "h1", std::time::Duration::from_secs(5))
        .await
        .expect("runner.hello response");
    assert!(resp.get("error").is_none(), "runner.hello failed: {resp}");
    ws
}

#[tokio::test]
async fn a_machine_shows_the_build_its_runner_said_it_is_on() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let kept = "c".repeat(64);
    db.store
        .insert_runner_build(&NewRunnerBuild {
            id: None,
            platform: "darwin-arm64".into(),
            version: "49529b23".into(),
            sha256: kept.clone(),
            size: 18_322_096,
            ..Default::default()
        })
        .await
        .expect("a build the hub keeps");
    let _on_kept = connect_runner_on(&hub, "m-on-build", &kept).await;
    // A runner on a build the hub no longer keeps: no build to name.
    let _on_unknown = connect_runner_on(&hub, "m-old-build", &"d".repeat(64)).await;

    let one: Value = client
        .get(hub.url("/api/v1/machines/m-on-build"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET machine")
        .json()
        .await
        .expect("machine json");
    assert_eq!(one["machine"]["runnerVersion"], "0.2.87");
    assert_eq!(
        one["machine"]["runnerBuild"],
        json!({
            "id": one["machine"]["runnerBuild"]["id"],
            "platform": "darwin-arm64",
            "version": "49529b23",
            "sha256": kept
        })
    );

    let list: Value = client
        .get(hub.url("/api/v1/machines"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET machines")
        .json()
        .await
        .expect("machines json");
    let machines = list["machines"].as_array().expect("machines");
    let build_of = |id: &str| {
        machines
            .iter()
            .find(|machine| machine["id"] == id)
            .and_then(|machine| machine.get("runnerBuild"))
            .cloned()
    };
    assert_eq!(
        build_of("m-on-build")
            .as_ref()
            .and_then(|b| b["version"].as_str()),
        Some("49529b23")
    );
    assert_eq!(
        build_of("m-old-build"),
        None,
        "a build the hub keeps no longer is not named"
    );

    db.cleanup().await;
}

/// Two looks never send one runner to a build twice: a look that finds
/// another running stands aside, and the next look sends once.
#[tokio::test]
async fn a_look_that_finds_another_running_stands_aside() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let newest = "e".repeat(64);
    db.store
        .insert_runner_build(&NewRunnerBuild {
            id: None,
            platform: "darwin-arm64".into(),
            version: "test-newest".into(),
            sha256: newest.clone(),
            size: 18_322_096,
            ..Default::default()
        })
        .await
        .expect("the newest build");
    let mut runner = connect_runner_on(&hub, "m-behind", &"f".repeat(64)).await;
    let wait = std::time::Duration::from_millis(400);

    // Another look is running: this one sends nothing.
    let held = hub.state.upgrade_look.lock().await;
    assert_eq!(
        berry_hub::runner_builds::bring_runners_to_builds(&hub.state).await,
        0
    );
    drop(held);
    let mut asked = false;
    while let Some(frame) = recv_json(&mut runner, wait).await {
        asked |= frame["method"] == "runner.upgrade";
    }
    assert!(!asked, "a look that stood aside sent nothing");

    // The next look sends the runner to the build, once.
    assert_eq!(
        berry_hub::runner_builds::bring_runners_to_builds(&hub.state).await,
        1
    );
    let frame = recv_until_method(
        &mut runner,
        "runner.upgrade",
        std::time::Duration::from_secs(5),
    )
    .await
    .expect("the runner is asked");
    assert_eq!(frame["params"]["sha256"], newest);
    assert!(
        hub.state.upgrade_look.try_lock().is_ok(),
        "the look released its hold"
    );

    db.cleanup().await;
}

const MIN: i64 = 60_000;

async fn session_on(client: &Client, hub: &Hub, machine_id: &str, title: &str) -> String {
    let created: Value = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": machine_id, "agent": "claude", "title": title}))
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

/// One word of `session`'s turn `turn_1`, said at `at_ms`.
fn word(
    id: &str,
    session: &str,
    channel: Channel,
    payload: BerryEventPayload,
    at_ms: i64,
) -> BerryEvent {
    let mut event = BerryEvent::new(id, session, channel, payload);
    event.turn_id = Some("turn_1".into());
    event.timestamp = at_ms;
    event
}

/// A turn the machine's runner holds open since `since_ms` before now, with
/// `turn.started` as its only word so far, asked to do `prompt`.
async fn open_turn(db: &TempDb, hub: &Hub, session: &str, prompt: &str, since_ms: i64) {
    let started_at = now_ms() - since_ms;
    let message_id = format!("local-{session}");
    db.store
        .insert_message_next_seq(NewMessage {
            id: message_id.clone(),
            session_id: session.to_string(),
            seq: 0,
            local_id: Some(message_id.clone()),
            role: Some("user".into()),
            content: json!({"type": "text", "text": prompt}),
            created_at: started_at,
        })
        .await
        .expect("the prompt's row");
    db.store
        .append_event(
            session,
            word(
                &format!("evt-start-{session}"),
                session,
                Channel::State,
                BerryEventPayload::TurnStarted {
                    trigger: None,
                    started_modes: None,
                    model: None,
                    attempt: None,
                },
                started_at,
            ),
        )
        .await
        .expect("turn.started");
    db.store
        .set_session_active_turn(
            session,
            Some("turn_1"),
            Some(started_at),
            None,
            Some(&message_id),
        )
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
            prompt_message_id: Some(message_id),
            started: true,
            conn_id: None,
        },
    );
}

async fn turn_ended(runner: &mut Ws, session: &str, id: &str) {
    send_json(
        runner,
        &json!({
            "id": id,
            "method": "runner.event",
            "params": {"events": [word(
                &format!("evt-end-{id}"),
                session,
                Channel::State,
                BerryEventPayload::TurnEnded {
                    outcome: "cancelled".into(),
                    stop_reason: None,
                    num_turns: Some(1),
                    duration_ms: Some(10),
                    error: None,

                        error_id: None,
                        error_kind: None,
                        exit_code: None,
                        signal: None,
                    },
                now_ms(),
            )]}
        }),
    )
    .await;
    let resp = recv_response(runner, id, std::time::Duration::from_secs(5))
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");
}

/// Read what the hub sends the runner until it asks for the build: the
/// sessions whose turns it told the runner to stop on the way, and the ask.
async fn stops_then_upgrade(runner: &mut Ws) -> (Vec<String>, Value) {
    let mut stopped: Vec<String> = Vec::new();
    loop {
        let Some(frame) = recv_json(runner, std::time::Duration::from_secs(5)).await else {
            panic!("the runner is asked to upgrade");
        };
        match frame["method"].as_str().unwrap_or_default() {
            "hub.command.cancel" => stopped.push(
                frame["params"]["sessionId"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
            ),
            "runner.upgrade" => {
                stopped.sort();
                return (stopped, frame);
            }
            _ => {}
        }
    }
}

/// `POST /api/v1/machines/{id}/upgrade-runner` without a mode cuts the turns
/// nobody is driving and no others: an update asked for is brought in without
/// interrupting a turn that is answering (until 2026-12-30 the default was
/// `resume`, which cuts every turn at work). A turn it cuts that had not
/// answered has its prompt kept for the new build; one that answered is cut
/// without that, since sending its prompt again would be a second answer.
/// `resume` said in so many words still cuts everything; `idle` cuts nothing.
#[tokio::test]
async fn an_upgrade_without_a_mode_cuts_the_stalled_turns_only() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let mut config = test_config(None);
    config.upgrade_cut_quiet_ms = (5 * MIN) as u64;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("hub");
    let newest = "a".repeat(64);
    db.store
        .insert_runner_build(&NewRunnerBuild {
            id: None,
            platform: "darwin-arm64".into(),
            version: "mode-test-newest".into(),
            sha256: newest.clone(),
            size: 18_322_096,
            ..Default::default()
        })
        .await
        .expect("the newest build");
    let machine = "m-default-mode";
    let mut runner = connect_runner_on(&hub, machine, &"b".repeat(64)).await;
    let client = Client::new();

    // Four sessions on the machine, each with an open turn: one nobody is
    // driving (silent for half an hour, never answered), one at work (it said
    // something a moment ago), one that answered and stayed open, and one
    // waiting on a permission.
    let stale = session_on(&client, &hub, machine, "stale").await;
    let at_work = session_on(&client, &hub, machine, "at work").await;
    let answered = session_on(&client, &hub, machine, "answered").await;
    let waiting = session_on(&client, &hub, machine, "waiting").await;
    for session in [&stale, &at_work, &answered, &waiting] {
        open_turn(&db, &hub, session, "do it", 30 * MIN).await;
    }
    db.store
        .append_event(
            &at_work,
            word(
                "evt-at-work",
                &at_work,
                Channel::Transcript,
                BerryEventPayload::MessageDelta {
                    stream: StreamRef::text("a1"),
                    offset: 0,
                    delta: "working".into(),
                    revision: None,
                },
                now_ms() - 10_000,
            ),
        )
        .await
        .expect("a word a moment ago");
    db.store
        .append_event(
            &answered,
            word(
                "evt-answered",
                &answered,
                Channel::Transcript,
                BerryEventPayload::UsageRoundSummary {
                    summary: berry_protocol::UsageRoundSummaryRecord {
                        num_turns: Some(1),
                        ..Default::default()
                    },
                },
                now_ms() - 20 * MIN,
            ),
        )
        .await
        .expect("the answer");
    db.store
        .append_event(
            &waiting,
            word(
                "evt-perm",
                &waiting,
                Channel::State,
                BerryEventPayload::PermissionRequested {
                    request: berry_protocol::PermissionRequestRecord {
                        request_id: "perm-1".into(),
                        session_id: Some(waiting.clone()),
                        turn_id: Some("turn_1".into()),
                        tool_call_id: Some("call-1".into()),
                        kind: Some("approval".into()),
                        title: Some("write_file".into()),
                        input: Some(json!({"path": "x.txt"})),
                        options: Vec::new(),
                        ..Default::default()
                    },
                },
                now_ms() - 10 * MIN,
            ),
        )
        .await
        .expect("permission.requested");

    let ask = |body: Value| {
        let client = client.clone();
        let url = hub.url(&format!("/api/v1/machines/{machine}/upgrade-runner"));
        async move {
            client
                .post(url)
                .bearer_auth(CLIENT_TOKEN)
                .json(&body)
                .send()
                .await
                .expect("POST upgrade-runner")
                .json::<Value>()
                .await
                .expect("upgrade-runner json")
        }
    };
    let staged = |frame: &Value| json!({"id": frame["id"].clone(), "result": {"state": "staged"}});

    // No mode given: the runner is told to stop the two turns nobody is
    // driving — not the one at work, not the one waiting on the person — and
    // then asked for the build.
    let request = tokio::spawn(ask(json!({})));
    let (stopped, frame) = stops_then_upgrade(&mut runner).await;
    assert_eq!(frame["params"]["sha256"], newest);
    let mut expected = vec![answered.clone(), stale.clone()];
    expected.sort();
    assert_eq!(
        stopped, expected,
        "only the turns nobody is driving are stopped"
    );
    send_json(&mut runner, &staged(&frame)).await;
    let answer = request.await.expect("the upgrade request finished");
    assert_eq!(answer["ok"], true, "upgrade failed: {answer}");
    assert_eq!(answer["mode"], "stalled");
    assert_eq!(answer["state"], "staged");
    assert_eq!(answer["cancelledTurns"], 2);
    let kept: Vec<String> = db
        .store
        .list_runner_resumes(machine, &newest)
        .await
        .expect("the kept prompts")
        .into_iter()
        .map(|row| row.session_id)
        .collect();
    assert_eq!(
        kept,
        vec![stale.clone()],
        "the turn that never answered alone is kept to run again"
    );

    // The runner ends the two it was told to stop, as a runner does.
    turn_ended(&mut runner, &stale, "end-stale").await;
    turn_ended(&mut runner, &answered, "end-answered").await;

    // `resume` said in so many words: everything is cut, and each prompt kept.
    let request = tokio::spawn(ask(json!({"mode": "resume"})));
    let (stopped, frame) = stops_then_upgrade(&mut runner).await;
    let mut expected = vec![at_work.clone(), waiting.clone()];
    expected.sort();
    assert_eq!(stopped, expected);
    send_json(&mut runner, &staged(&frame)).await;
    let answer = request.await.expect("the resume upgrade request finished");
    assert_eq!(answer["mode"], "resume");
    assert_eq!(answer["cancelledTurns"], 2);
    let mut kept: Vec<String> = db
        .store
        .list_runner_resumes(machine, &newest)
        .await
        .expect("the kept prompts")
        .into_iter()
        .map(|row| row.session_id)
        .collect();
    kept.sort();
    let mut expected = vec![stale.clone(), at_work.clone(), waiting.clone()];
    expected.sort();
    assert_eq!(kept, expected);
    turn_ended(&mut runner, &at_work, "end-at-work").await;
    turn_ended(&mut runner, &waiting, "end-waiting").await;

    // `idle` asks the runner and cuts nothing.
    let request = tokio::spawn(ask(json!({"mode": "idle"})));
    let (stopped, frame) = stops_then_upgrade(&mut runner).await;
    assert!(stopped.is_empty(), "idle cut {stopped:?}");
    send_json(&mut runner, &staged(&frame)).await;
    let answer = request.await.expect("the idle upgrade request finished");
    assert_eq!(answer["mode"], "idle");
    assert_eq!(answer["cancelledTurns"], 0);

    // A `drain` upgrade holds the machine's prompts for a moment: the machine
    // says so, and until when — the hold that took no message for an hour and
    // a half on 2026-12-30 was invisible here. Any other mode lets go of it.
    async fn machine_shown(client: &Client, hub: &Hub) -> Value {
        client
            .get(hub.url("/api/v1/machines/m-default-mode"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .expect("GET machine")
            .json::<Value>()
            .await
            .expect("machine json")["machine"]
            .clone()
    }
    let before = machine_shown(&client, &hub).await;
    assert_eq!(before["draining"], false, "{before}");
    assert!(before.get("drainingUntil").is_none(), "{before}");
    let request = tokio::spawn(ask(json!({"mode": "drain"})));
    let (stopped, frame) = stops_then_upgrade(&mut runner).await;
    assert!(stopped.is_empty());
    send_json(&mut runner, &staged(&frame)).await;
    assert_eq!(
        request.await.expect("the drain upgrade request finished")["mode"],
        "drain"
    );
    let held = machine_shown(&client, &hub).await;
    assert_eq!(held["draining"], true, "{held}");
    let until = held["drainingUntil"].as_i64().expect("when the hold ends");
    let now = now_ms();
    assert!(
        until > now + 2 * MIN && until <= now + 4 * MIN,
        "a drain holds for about three minutes: until {until}, now {now}"
    );
    let request = tokio::spawn(ask(json!({"mode": "idle"})));
    let (stopped, frame) = stops_then_upgrade(&mut runner).await;
    assert!(stopped.is_empty());
    send_json(&mut runner, &staged(&frame)).await;
    request.await.expect("the idle upgrade request finished");
    let let_go = machine_shown(&client, &hub).await;
    assert_eq!(let_go["draining"], false, "{let_go}");

    // A mode that is not one: 400, and nothing is sent.
    let answer = ask(json!({"mode": "yolo"})).await;
    assert_eq!(answer["error"]["code"], "invalid_request", "{answer}");

    db.cleanup().await;
}
