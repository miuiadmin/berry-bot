//! The tools of an ordinary session (B-07): a Claude session is given a token
//! on its prompt that renames it and does nothing else; no other agent is;
//! the user's title wins. Requires `BERRY_TEST_MYSQL_URL`; skipped when unset.

mod common;

use std::time::Duration;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, RunnerEventBatch};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(5);

async fn call(
    http: &Client,
    hub: &Hub,
    method: &str,
    path: &str,
    token: &str,
    body: Option<Value>,
) -> (u16, Value) {
    let mut request = http.request(
        reqwest::Method::from_bytes(method.as_bytes()).expect("method"),
        hub.url(path),
    );
    if !token.is_empty() {
        request = request.bearer_auth(token);
    }
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.expect("request");
    let status = response.status().as_u16();
    let text = response.text().await.expect("body");
    let value = serde_json::from_str(&text).unwrap_or(Value::Null);
    (status, value)
}

/// A runner that runs Claude and DSH on `machine_id`.
async fn connect_runner(hub: &Hub, machine_id: &str) -> Ws {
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
                "runnerVersion": "test-runner-0.1.0",
                "capabilities": {"agents": ["claude", "dsh"]},
                "namespace": "default"
            }
        }),
    )
    .await;
    let resp = recv_response(&mut ws, "h1", WAIT)
        .await
        .expect("runner.hello response");
    assert!(resp.get("error").is_none(), "runner.hello failed: {resp}");
    ws
}

async fn make_session(http: &Client, hub: &Hub, agent: &str) -> String {
    let (status, made) = call(
        http,
        hub,
        "POST",
        "/api/v1/sessions",
        CLIENT_TOKEN,
        Some(json!({"machineId": "m-tools", "agent": agent})),
    )
    .await;
    assert_eq!(status, 200, "{made}");
    made["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string()
}

/// Send a prompt and take the command the runner gets; returns its `session`
/// statement.
async fn prompt_taken(
    http: &Client,
    hub: &Hub,
    runner: &mut Ws,
    session_id: &str,
    tag: &str,
) -> Value {
    let (status, sent) = call(
        http,
        hub,
        "POST",
        &format!("/api/v1/sessions/{session_id}/prompt"),
        CLIENT_TOKEN,
        Some(json!({"prompt": "hi", "commandId": format!("cmd-{tag}"), "clientMessageId": format!("m-{tag}")})),
    )
    .await;
    assert_eq!(status, 202, "{sent}");
    let prompt = recv_until_method(runner, "hub.command.prompt", WAIT)
        .await
        .expect("the prompt as the runner takes it");
    assert_eq!(prompt["params"]["sessionId"], session_id);
    prompt["params"]["session"].clone()
}

/// The runner reports the session's turn over.
async fn finish_turn(runner: &mut Ws, session_id: &str, tag: &str) {
    let now = berry_hub::state::now_ms();
    let turn_id = format!("turn-{tag}");
    let mut started = BerryEvent::new(
        format!("evt-{tag}-start"),
        session_id,
        Channel::State,
        BerryEventPayload::TurnStarted {
            trigger: Some("user_prompt".into()),
            started_modes: None,
            model: None,
            attempt: None,
        },
    );
    started.turn_id = Some(turn_id.clone());
    started.timestamp = now;
    let mut ended = BerryEvent::new(
        format!("evt-{tag}-end"),
        session_id,
        Channel::State,
        BerryEventPayload::TurnEnded {
            outcome: "completed".to_string(),
            stop_reason: Some("end_turn".into()),
            num_turns: Some(1),
            duration_ms: Some(10),
            error: None,

            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        },
    );
    ended.turn_id = Some(turn_id);
    ended.timestamp = now + 100;
    let params = serde_json::to_value(RunnerEventBatch {
        events: vec![started, ended],
    })
    .expect("batch");
    send_json(
        runner,
        &json!({"id": format!("ev-{tag}"), "method": "runner.event", "params": params}),
    )
    .await;
    let resp = recv_response(runner, &format!("ev-{tag}"), WAIT)
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");
}

async fn session_row(http: &Client, hub: &Hub, session_id: &str) -> Value {
    let (status, body) = call(
        http,
        hub,
        "GET",
        &format!("/api/v1/sessions/{session_id}"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    body["session"].clone()
}

async fn rename(
    http: &Client,
    hub: &Hub,
    session_id: &str,
    token: &str,
    title: &str,
) -> (u16, Value) {
    call(
        http,
        hub,
        "PUT",
        &format!("/api/v1/sessions/{session_id}/title"),
        token,
        Some(json!({"title": title})),
    )
    .await
}

#[tokio::test]
async fn a_claude_session_is_given_tools_on_its_prompt_and_no_other_agent_is() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();
    let mut runner = connect_runner(&hub, "m-tools").await;

    let claude = make_session(&http, &hub, "claude").await;
    let stated = prompt_taken(&http, &hub, &mut runner, &claude, "c1").await;
    let token = stated["tools"]["toolToken"]
        .as_str()
        .filter(|token| !token.is_empty())
        .expect("a Claude session is given its tools' token");
    assert_eq!(stated["tools"]["titlePerTurn"], true, "{stated}");
    assert_eq!(stated["tools"]["titleTool"], true, "{stated}");
    assert!(stated.get("bot").is_none(), "{stated}");

    // The same token while it has time left, not a new one per turn.
    finish_turn(&mut runner, &claude, "c1").await;
    let again = prompt_taken(&http, &hub, &mut runner, &claude, "c2").await;
    assert_eq!(again["tools"]["toolToken"], token, "{again}");
    finish_turn(&mut runner, &claude, "c2").await;

    // Another agent still gets the session's own token for its peer / self
    // tools; only the rename tool is Claude's.
    let dsh = make_session(&http, &hub, "dsh").await;
    let stated = prompt_taken(&http, &hub, &mut runner, &dsh, "d1").await;
    let tools = stated
        .get("tools")
        .expect("a dsh session is given its tools' token too");
    assert_eq!(tools["titleTool"], false, "{stated}");
    assert!(
        tools["toolToken"]
            .as_str()
            .is_some_and(|token| !token.is_empty()),
        "{stated}"
    );

    // The token is on record as the session's own, for its tools only.
    let row = db
        .store
        .find_valid_token(&berry_hub::auth::sha256_hex(token))
        .await
        .expect("token lookup")
        .expect("the token is on record");
    assert_eq!(row.subject_kind, "session");
    assert_eq!(row.subject_id, claude);
    assert_eq!(row.scopes, berry_hub::auth::SESSION_TOOLS_SCOPES);

    db.cleanup().await;
}

#[tokio::test]
async fn the_session_s_token_renames_it_and_nothing_else_and_the_user_s_title_wins() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();
    let mut runner = connect_runner(&hub, "m-tools").await;
    let mine = make_session(&http, &hub, "claude").await;
    let stated = prompt_taken(&http, &hub, &mut runner, &mine, "t1").await;
    let token = stated["tools"]["toolToken"]
        .as_str()
        .expect("token")
        .to_string();
    let other = make_session(&http, &hub, "claude").await;
    let (status, _) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/sessions/{other}/prompt"),
        CLIENT_TOKEN,
        Some(json!({"prompt": "hi", "commandId": "cmd-o1", "clientMessageId": "m-o1"})),
    )
    .await;
    assert_eq!(status, 202);

    // It is no credential anywhere else: not the list, not a socket, not
    // another session's title.
    for (method, path) in [
        ("GET", "/api/v1/sessions"),
        ("GET", "/api/v1/machines"),
        ("POST", &format!("/api/v1/sessions/{other}/prompt")),
        ("PATCH", &format!("/api/v1/sessions/{mine}")),
    ] {
        let (status, body) = call(
            &http,
            &hub,
            method,
            path,
            &token,
            Some(json!({"prompt": "no", "title": "no"})),
        )
        .await;
        assert_eq!(status, 403, "{method} {path}: {body}");
        assert_eq!(
            body["error"]["code"], "session_tools_only",
            "{method} {path}: {body}"
        );
    }
    let (status, body) = rename(&http, &hub, &other, &token, "Not mine").await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(body["error"]["code"], "not_your_session", "{body}");

    // A rename takes, is said as the agent's own title is, and is not a lock.
    let (status, body) = rename(&http, &hub, &mine, &token, "  Fix the login loop  ").await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        body,
        json!({"title": "Fix the login loop", "locked": false, "changed": true})
    );
    let row = session_row(&http, &hub, &mine).await;
    assert_eq!(row["title"], "Fix the login loop");
    assert_eq!(row["titleLocked"], false);
    let (status, events) = call(
        &http,
        &hub,
        "GET",
        &format!("/api/v1/sessions/{mine}/events"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, 200, "{events}");
    // (The hub's own title from the first prompt is the other one.)
    let said: Vec<&Value> = events["events"]
        .as_array()
        .expect("events")
        .iter()
        .filter(|event| {
            event["payload"]["type"] == "session.title.changed"
                && event["payload"]["title"] == "Fix the login loop"
        })
        .collect();
    assert_eq!(said.len(), 1, "{said:?}");
    assert_eq!(said[0]["source"]["kind"], "hub");

    // The title already on record writes nothing.
    let (status, body) = rename(&http, &hub, &mine, &token, "Fix the login loop").await;
    assert_eq!(
        body,
        json!({"title": "Fix the login loop", "locked": false, "changed": false})
    );
    assert_eq!(status, 200);

    // The user renames: the title is theirs until they release it.
    let (status, _) = call(
        &http,
        &hub,
        "PATCH",
        &format!("/api/v1/sessions/{mine}"),
        CLIENT_TOKEN,
        Some(json!({"title": "Mine"})),
    )
    .await;
    assert_eq!(status, 200);
    let (status, body) = rename(&http, &hub, &mine, &token, "The agent's again").await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], "title_locked", "{body}");
    assert_eq!(
        body["error"]["message"],
        berry_hub::session_tools::LOCKED_MESSAGE
    );
    assert_eq!(session_row(&http, &hub, &mine).await["title"], "Mine");
    // A refused rename leaves no event either: nothing ever says a title the
    // row does not have.
    let (_, events) = call(
        &http,
        &hub,
        "GET",
        &format!("/api/v1/sessions/{mine}/events"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    let refused_said = events["events"]
        .as_array()
        .expect("events")
        .iter()
        .any(|event| event["payload"]["title"] == "The agent's again");
    assert!(!refused_said, "{events}");

    // Released: the agent may again; the owner may always.
    let (status, _) = call(
        &http,
        &hub,
        "PATCH",
        &format!("/api/v1/sessions/{mine}"),
        CLIENT_TOKEN,
        Some(json!({"title": "", "titleLocked": false})),
    )
    .await;
    assert_eq!(status, 200);
    let (status, body) = rename(&http, &hub, &mine, &token, "After the release").await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["changed"], true);
    let (status, body) = rename(&http, &hub, &other, CLIENT_TOKEN, "The owner's word").await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        session_row(&http, &hub, &other).await["title"],
        "The owner's word"
    );

    // A blank title is refused, with the row as it was.
    let (status, body) = rename(&http, &hub, &mine, &token, "   ").await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_title", "{body}");
    let long: String = std::iter::repeat_n('x', 201).collect();
    let (status, body) = rename(&http, &hub, &mine, &token, &long).await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(
        session_row(&http, &hub, &mine).await["title"],
        "After the release"
    );

    db.cleanup().await;
}

#[tokio::test]
async fn the_token_of_an_archived_session_is_no_credential_at_all() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();
    let mut runner = connect_runner(&hub, "m-tools").await;
    let mine = make_session(&http, &hub, "claude").await;
    let stated = prompt_taken(&http, &hub, &mut runner, &mine, "a1").await;
    let token = stated["tools"]["toolToken"]
        .as_str()
        .expect("token")
        .to_string();
    finish_turn(&mut runner, &mine, "a1").await;
    let (status, _) = call(
        &http,
        &hub,
        "PATCH",
        &format!("/api/v1/sessions/{mine}"),
        CLIENT_TOKEN,
        Some(json!({"status": "archived"})),
    )
    .await;
    assert_eq!(status, 200);
    let before = session_row(&http, &hub, &mine).await["title"].clone();
    let (status, body) = rename(&http, &hub, &mine, &token, "Too late").await;
    assert_eq!(status, 401, "{body}");
    assert_eq!(session_row(&http, &hub, &mine).await["title"], before);

    db.cleanup().await;
}
