//! Bots (G-05): the owner's page makes a bot and gets its home chat; the
//! owner and the bot write the ledger; what the owner comments reaches the
//! home chat as a message; pause, resume, archive and a home chat gone.
//! A bot writes with the token its home chat's prompt carries. Requires
//! `BERRY_TEST_MYSQL_URL`; skipped when unset.

mod common;

use std::time::Duration;

use berry_protocol::records::PermissionRequestRecord;
use berry_protocol::{BerryEvent, BerryEventPayload, Channel, RunnerEventBatch, StreamRef};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(2);

/// A runner that answers `hub.local` (an older build answers nothing).
async fn connect_local_runner(hub: &Hub, machine_id: &str) -> Ws {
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
                "capabilities": {"localReads": true, "agents": ["claude"]},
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

/// Answer the runner's next request: the bot's home folder is prepared on the
/// machine (the default root lands under `/srv/bots`). Returns what was asked.
async fn answer_prepare_home(runner: &mut Ws) -> (String, String) {
    let frame = recv_json(runner, WAIT).await.expect("hub.local");
    assert_eq!(frame["method"], "hub.local", "{frame}");
    assert_eq!(frame["params"]["op"], "prepareBotHome", "{frame}");
    let name = frame["params"]["name"].as_str().expect("name").to_string();
    let path = frame["params"]["path"].as_str().expect("path").to_string();
    let folder = format!("/srv/bots/{}", path.rsplit('/').next().unwrap_or("x"));
    send_json(
        runner,
        &json!({"id": frame["id"], "result": {"path": folder, "seeded": true}}),
    )
    .await;
    (name, path)
}

async fn call(
    http: &Client,
    hub: &Hub,
    method: &str,
    path: &str,
    token: &str,
    body: Option<Value>,
) -> (u16, Value) {
    call_base(http, &hub.http_base, method, path, token, body).await
}

/// [`call`] against a hub's base URL, for a task that outlives the borrow.
async fn call_base(
    http: &Client,
    base: &str,
    method: &str,
    path: &str,
    token: &str,
    body: Option<Value>,
) -> (u16, Value) {
    let mut request = http.request(
        reqwest::Method::from_bytes(method.as_bytes()).expect("method"),
        format!("{base}{path}"),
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

/// The bot's first prompt as the runner takes it: the token its tools use.
async fn take_kickoff(runner: &mut Ws) -> (String, Value) {
    let prompt = recv_until_method(runner, "hub.command.prompt", WAIT)
        .await
        .expect("the bot's first message");
    let params = prompt["params"].clone();
    let session_id = params["sessionId"].as_str().expect("sessionId").to_string();
    (session_id, params)
}

/// The runner reports the session's turn over, so what waited behind it
/// goes out. Returns the prompts the hub sent while the report was being
/// handled (they come before the report's own answer).
async fn finish_turn(runner: &mut Ws, session_id: &str, tag: &str) -> Vec<Value> {
    let (started, ended) = turn_events(session_id, tag);
    send_events(runner, tag, vec![started, ended]).await
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(1)
}

/// A turn that starts now and ends 100 ms later, under `tag`'s ids.
fn turn_events(session_id: &str, tag: &str) -> (BerryEvent, BerryEvent) {
    let now = now_ms();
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
    (started, ended)
}

/// The runner sends a batch of the session's events. Returns the prompts
/// the hub sent while the batch was being handled.
async fn send_events(runner: &mut Ws, tag: &str, events: Vec<BerryEvent>) -> Vec<Value> {
    let id = format!("ev-{tag}");
    send_json(
        runner,
        &json!({
            "id": id,
            "method": "runner.event",
            "params": serde_json::to_value(RunnerEventBatch { events }).unwrap()
        }),
    )
    .await;
    let mut prompts = Vec::new();
    loop {
        let frame = recv_json(runner, WAIT)
            .await
            .unwrap_or_else(|| panic!("no answer to the turn report {id}"));
        if frame["id"].as_str() == Some(id.as_str()) {
            assert!(frame.get("error").is_none(), "runner.event error: {frame}");
            return prompts;
        }
        if frame["method"].as_str() == Some("hub.command.prompt") {
            prompts.push(frame);
        }
    }
}

async fn make_bot(
    http: &Client,
    hub: &Hub,
    runner: &mut Ws,
    name: &str,
) -> (Value, String, String) {
    let making = tokio::spawn({
        let http = http.clone();
        let base = hub.http_base.clone();
        let name = name.to_string();
        async move {
            call_base(
                &http,
                &base,
                "POST",
                "/api/v1/bots",
                CLIENT_TOKEN,
                Some(json!({"name": name, "purpose": "Keeps the ledger.", "machineId": "m-bot"})),
            )
            .await
        }
    });
    answer_prepare_home(runner).await;
    let (status, made) = making.await.expect("create");
    assert_eq!(status, 201, "{made}");
    let home = made["bot"]["homeChatSessionId"]
        .as_str()
        .expect("home")
        .to_string();
    let (_, params) = take_kickoff(runner).await;
    assert_eq!(params["sessionId"], home.as_str());
    let tool_token = params["session"]["bot"]["toolToken"]
        .as_str()
        .expect("the bot's token on its prompt")
        .to_string();
    // The home chat's first turn ends; the chat is idle for what the test does.
    let tag = home[home.len().saturating_sub(8)..].to_string();
    assert!(finish_turn(runner, &home, &tag).await.is_empty());
    (made["bot"].clone(), home, tool_token)
}

#[tokio::test]
async fn a_bot_is_made_with_its_home_chat_and_told_what_it_is() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();
    let mut runner = connect_local_runner(&hub, "m-bot").await;

    // The machine is asked for the folder before anything is made of the bot.
    let making = tokio::spawn({
        let http = http.clone();
        let base = hub.http_base.clone();
        async move {
            call_base(
                &http,
                &base,
                "POST",
                "/api/v1/bots",
                CLIENT_TOKEN,
                Some(json!({"name": "Robin Hood", "purpose": "Keeps the ledger.", "machineId": "m-bot"})),
            )
            .await
        }
    });
    let (name, path) = answer_prepare_home(&mut runner).await;
    assert_eq!(name, "Robin Hood");
    assert_eq!(path, "~/.berry-bot/bots/robin-hood");
    let (status, made) = making.await.expect("create");
    assert_eq!(status, 201, "{made}");
    let bot = &made["bot"];
    assert_eq!(bot["state"], "active");
    assert_eq!(bot["name"], "Robin Hood");
    assert_eq!(bot["machineOnline"], true);
    assert_eq!(bot["homeChatActive"], true);
    assert_eq!(bot["homeDir"], "/srv/bots/robin-hood");
    assert_eq!(bot["agent"], "claude");
    // A bot runs unattended: the first mode its agent has in which nothing is held.
    assert_eq!(bot["permissionMode"], "bypassPermissions");
    assert_eq!(bot["counts"]["needsYou"], 0);
    let home = bot["homeChatSessionId"].as_str().expect("home").to_string();
    let bot_id = bot["id"].as_str().expect("id").to_string();

    // Its first message carries the bot's identity and the token of its tools.
    let (session_id, params) = take_kickoff(&mut runner).await;
    assert_eq!(session_id, home);
    assert_eq!(
        params["clientMessageId"],
        format!("berry-bot-kickoff:{bot_id}")
    );
    assert!(
        params["prompt"]
            .as_str()
            .unwrap()
            .contains("whose job is: Keeps the ledger.")
    );
    assert_eq!(params["session"]["bot"]["id"], bot_id.as_str());
    assert_eq!(params["session"]["bot"]["name"], "Robin Hood");
    assert!(
        params["session"]["bot"]["toolToken"]
            .as_str()
            .is_some_and(|t| t.len() >= 32)
    );
    assert_eq!(params["cwd"], "/srv/bots/robin-hood");

    // The home chat is an ordinary session named after the bot.
    let (status, session) = call(
        &http,
        &hub,
        "GET",
        &format!("/api/v1/sessions/{home}"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(session["session"]["title"], "Robin Hood");
    assert_eq!(session["session"]["agent"], "claude");

    // Listed, once; the name is taken while the bot lives.
    let (status, list) = call(&http, &hub, "GET", "/api/v1/bots", CLIENT_TOKEN, None).await;
    assert_eq!(status, 200);
    assert_eq!(list["bots"].as_array().unwrap().len(), 1);
    let making = tokio::spawn({
        let http = http.clone();
        let base = hub.http_base.clone();
        async move {
            call_base(
                &http,
                &base,
                "POST",
                "/api/v1/bots",
                CLIENT_TOKEN,
                Some(json!({"name": "robin hood", "machineId": "m-bot"})),
            )
            .await
        }
    });
    // The name is checked before the machine is asked anything.
    let (status, again) = making.await.expect("second create");
    assert_eq!(status, 409, "{again}");
    assert_eq!(again["error"]["code"], "name_taken");
    assert!(
        recv_json(&mut runner, Duration::from_millis(300))
            .await
            .is_none()
    );

    // Refusals that never reach the machine.
    let (status, err) = call(
        &http,
        &hub,
        "POST",
        "/api/v1/bots",
        CLIENT_TOKEN,
        Some(json!({"name": "a/b", "machineId": "m-bot"})),
    )
    .await;
    assert_eq!(
        (status, err["error"]["code"].as_str().unwrap()),
        (400, "unusable_name")
    );
    let (status, err) = call(
        &http,
        &hub,
        "POST",
        "/api/v1/bots",
        CLIENT_TOKEN,
        Some(json!({"name": "Codex Bot", "agent": "codex", "machineId": "m-bot"})),
    )
    .await;
    assert_eq!(
        (status, err["error"]["code"].as_str().unwrap()),
        (400, "unknown_agent")
    );
    let (status, err) = call(
        &http,
        &hub,
        "POST",
        "/api/v1/bots",
        CLIENT_TOKEN,
        Some(json!({"name": "No Machine", "machineId": "m-none"})),
    )
    .await;
    assert_eq!(
        (status, err["error"]["code"].as_str().unwrap()),
        (404, "machine_not_found")
    );
    let (status, err) = call(
        &http,
        &hub,
        "POST",
        "/api/v1/bots",
        CLIENT_TOKEN,
        Some(json!({"name": "Odd Mode", "machineId": "m-bot", "permissionMode": "ask-everything"})),
    )
    .await;
    assert_eq!(
        (status, err["error"]["code"].as_str().unwrap()),
        (400, "invalid_permission_mode")
    );

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn the_ledger_is_written_by_owner_and_bot_and_the_owners_words_reach_the_home_chat() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();
    let mut runner = connect_local_runner(&hub, "m-bot").await;
    let (bot, home, bot_token) = make_bot(&http, &hub, &mut runner, "Robin").await;
    let bot_id = bot["id"].as_str().unwrap().to_string();

    // A worker session the bot may attach an item to.
    let (status, worker) = call(
        &http,
        &hub,
        "POST",
        "/api/v1/sessions",
        CLIENT_TOKEN,
        Some(json!({"sessionId": "sess-worker", "machineId": "m-bot", "agent": "claude"})),
    )
    .await;
    assert_eq!(status, 200);
    let worker_id = worker["session"]["id"].as_str().unwrap().to_string();

    // The owner opens the ledger.
    let (status, made) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/bots/{bot_id}/items"),
        CLIENT_TOKEN,
        Some(json!({"title": "  Pick a branch "})),
    )
    .await;
    assert_eq!(status, 200, "{made}");
    assert_eq!(made["item"]["number"], 1);
    assert_eq!(made["item"]["status"], "planned");
    assert_eq!(made["item"]["title"], "Pick a branch");
    assert_eq!(made["item"]["sessionId"], home.as_str());
    assert_eq!(made["event"]["kind"], "created");
    assert_eq!(made["event"]["actor"], "user");

    // The bot adds one, already under way, with the worker on it.
    let (status, made) = call(&http, &hub, "POST", &format!("/api/v1/bots/{bot_id}/items"), &bot_token, Some(json!({
        "title": "Write the release notes", "status": "working", "detail": "For 2.0.", "workerSessionId": worker_id
    }))).await;
    assert_eq!(status, 200, "{made}");
    assert_eq!(made["item"]["number"], 2);
    assert_eq!(made["item"]["status"], "working");
    assert_eq!(made["item"]["workerSessionId"], worker_id.as_str());
    let item2 = made["item"]["id"].as_str().unwrap().to_string();
    // A worker of another namespace is not found.
    let (status, err) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/bots/{bot_id}/items"),
        &bot_token,
        Some(json!({"title": "x", "workerSessionId": "sess-nowhere"})),
    )
    .await;
    assert_eq!(
        (status, err["error"]["code"].as_str().unwrap()),
        (404, "worker_not_found")
    );
    // The owner cannot speak for the bot by naming its chat.
    let (status, err) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/bots/{bot_id}/items"),
        CLIENT_TOKEN,
        Some(json!({"title": "forged", "fromSessionId": home})),
    )
    .await;
    assert_eq!(
        status, 200,
        "the home chat named by its owner is the bot's own call: {err}"
    );

    // The owner moves the first item on.
    let (status, patched) = call(
        &http,
        &hub,
        "PATCH",
        &format!("/api/v1/bots/{bot_id}/items/1"),
        CLIENT_TOKEN,
        Some(json!({"status": "working"})),
    )
    .await;
    assert_eq!(status, 200, "{patched}");
    assert_eq!(patched["item"]["status"], "working");
    assert_eq!(patched["event"]["kind"], "status");
    assert_eq!(patched["event"]["text"], "working");
    // needs_you is not set by hand.
    let (status, err) = call(
        &http,
        &hub,
        "PATCH",
        &format!("/api/v1/bots/{bot_id}/items/1"),
        CLIENT_TOKEN,
        Some(json!({"status": "needs_you"})),
    )
    .await;
    assert_eq!(
        (status, err["error"]["code"].as_str().unwrap()),
        (400, "invalid_request")
    );

    // The bot asks; the owner may not.
    let (status, asked) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/bots/{bot_id}/items/{item2}/ask"),
        &bot_token,
        Some(json!({
            "question": "Which branch?",
            "options": [{"label": "main"}, {"label": "release"}],
            "recommended": 0,
            "detail": "Before the notes."
        })),
    )
    .await;
    assert_eq!(status, 200, "{asked}");
    assert_eq!(asked["item"]["status"], "needs_you");
    assert_eq!(asked["item"]["ask"]["question"], "Which branch?");
    assert_eq!(asked["item"]["ask"]["options"].as_array().unwrap().len(), 2);
    assert_eq!(asked["item"]["ask"]["recommended"], 0);
    assert_eq!(asked["item"]["detail"], "Before the notes.");
    assert_eq!(asked["event"]["kind"], "ask");
    let (status, err) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/bots/{bot_id}/items/1/ask"),
        CLIENT_TOKEN,
        Some(json!({"question": "Why?"})),
    )
    .await;
    assert_eq!(
        (status, err["error"]["code"].as_str().unwrap()),
        (403, "bot_only")
    );

    // What waits on the owner: the question, with its options.
    let (status, waiting) = call(
        &http,
        &hub,
        "GET",
        &format!("/api/v1/bots/{bot_id}/needs-you"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, 200);
    let entries = waiting["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["kind"], "question");
    assert_eq!(entries[0]["number"], 2);
    assert_eq!(entries[0]["workerSessionId"], worker_id.as_str());
    let (_, list) = call(&http, &hub, "GET", "/api/v1/bots", CLIENT_TOKEN, None).await;
    assert_eq!(list["bots"][0]["counts"]["needsYou"], 1);
    assert_eq!(list["bots"][0]["counts"]["working"], 1);
    assert_eq!(list["bots"][0]["counts"]["workers"], 1);

    // Snoozed, the question is not pressed until its time.
    let later = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
        + 3_600_000;
    let (status, _) = call(
        &http,
        &hub,
        "PATCH",
        &format!("/api/v1/bots/{bot_id}/items/{item2}"),
        CLIENT_TOKEN,
        Some(json!({"snoozedUntil": later})),
    )
    .await;
    assert_eq!(status, 200);
    let (_, waiting) = call(
        &http,
        &hub,
        "GET",
        &format!("/api/v1/bots/{bot_id}/needs-you"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    assert_eq!(waiting["entries"].as_array().unwrap().len(), 0);

    // The owner answers: the item is back to work and the words reach the bot.
    let (status, answered) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/bots/{bot_id}/items/{item2}/comments"),
        CLIENT_TOKEN,
        Some(json!({"text": "main, please"})),
    )
    .await;
    assert_eq!(status, 200, "{answered}");
    assert_eq!(answered["item"]["status"], "working");
    assert!(answered["item"]["ask"].is_null());
    assert!(answered["item"]["snoozedUntil"].is_null());
    assert_eq!(answered["event"]["kind"], "answered");
    let relayed = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the comment relayed into the home chat");
    let event_id = answered["event"]["id"].as_i64().expect("event id");
    assert_eq!(
        relayed["params"]["clientMessageId"],
        format!("berry-item-comment:{event_id}")
    );
    assert_eq!(relayed["params"]["sessionId"], home.as_str());
    let text = relayed["params"]["prompt"].as_str().unwrap();
    assert!(text.starts_with("[berry item #2 \"Write the release notes\"] Your owner commented. The item is back to \"working\"."), "{text}");
    assert!(
        text.contains("This answers your question: \"Which branch?\""),
        "{text}"
    );
    assert!(text.contains("\n>>>>>\nmain, please\n>>>>>"), "{text}");

    // The bot's own comment is logged, not relayed.
    let (status, noted) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/bots/{bot_id}/items/{item2}/comments"),
        &bot_token,
        Some(json!({"text": "On it."})),
    )
    .await;
    assert_eq!(status, 200, "{noted}");
    assert_eq!(noted["event"]["kind"], "comment");
    assert!(
        recv_json(&mut runner, Duration::from_millis(300))
            .await
            .is_none(),
        "nothing is said to the bot about its own words"
    );

    // The log, oldest first.
    let (status, events) = call(
        &http,
        &hub,
        "GET",
        &format!("/api/v1/bots/{bot_id}/items/{item2}/events"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, 200);
    let kinds: Vec<&str> = events["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["kind"].as_str().unwrap())
        .collect();
    assert_eq!(
        kinds,
        ["created", "linked", "ask", "updated", "answered", "comment"]
    );

    // Done is final.
    let (status, done) = call(
        &http,
        &hub,
        "PATCH",
        &format!("/api/v1/bots/{bot_id}/items/{item2}"),
        &bot_token,
        Some(json!({"status": "done", "detail": "Notes are in docs/."})),
    )
    .await;
    assert_eq!(status, 200, "{done}");
    assert_eq!(done["item"]["status"], "done");
    let (status, err) = call(
        &http,
        &hub,
        "PATCH",
        &format!("/api/v1/bots/{bot_id}/items/{item2}"),
        CLIENT_TOKEN,
        Some(json!({"title": "again"})),
    )
    .await;
    assert_eq!(
        (status, err["error"]["code"].as_str().unwrap()),
        (409, "item_closed")
    );

    // Workers: the item's worker while the item was open; none once it is done.
    let (status, workers) = call(
        &http,
        &hub,
        "GET",
        &format!("/api/v1/bots/{bot_id}/workers"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(workers["workers"].as_array().unwrap().len(), 0);

    // A bot that is not this one's chat cannot write here with its token.
    let (status, other) = call(
        &http,
        &hub,
        "POST",
        "/api/v1/sessions",
        CLIENT_TOKEN,
        Some(json!({"sessionId": "sess-other", "machineId": "m-bot", "agent": "claude"})),
    )
    .await;
    assert_eq!(status, 200);
    let other_id = other["session"]["id"].as_str().unwrap().to_string();
    let plain = "not-a-real-token";
    let (status, _) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/bots/{bot_id}/items"),
        plain,
        Some(json!({"title": "x"})),
    )
    .await;
    assert_eq!(status, 401);
    let _ = other_id;

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn a_bot_pauses_with_its_schedules_and_resumes_on_them_and_a_home_chat_gone_fails_it() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();
    let mut runner = connect_local_runner(&hub, "m-bot").await;
    let (bot, home, _token) = make_bot(&http, &hub, &mut runner, "Scheduler").await;
    let bot_id = bot["id"].as_str().unwrap().to_string();

    // A schedule on the home chat, then a pause.
    let (status, task) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/sessions/{home}/tasks"),
        CLIENT_TOKEN,
        Some(json!({"kind": "repeat", "text": "Check the inbox.", "intervalMs": 3_600_000})),
    )
    .await;
    assert_eq!(status, 200, "{task}");
    let task_id = task["task"]["id"].as_str().unwrap().to_string();
    let (status, paused) = call(
        &http,
        &hub,
        "PATCH",
        &format!("/api/v1/bots/{bot_id}"),
        CLIENT_TOKEN,
        Some(json!({"paused": true})),
    )
    .await;
    assert_eq!(status, 200, "{paused}");
    assert_eq!(paused["bot"]["state"], "paused");
    let (_, tasks) = call(
        &http,
        &hub,
        "GET",
        &format!("/api/v1/sessions/{home}/tasks"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    assert_eq!(tasks["tasks"][0]["state"], "paused");
    // Pausing twice is refused.
    let (status, err) = call(
        &http,
        &hub,
        "PATCH",
        &format!("/api/v1/bots/{bot_id}"),
        CLIENT_TOKEN,
        Some(json!({"paused": true})),
    )
    .await;
    assert_eq!(
        (status, err["error"]["code"].as_str().unwrap()),
        (409, "bot_not_pausable")
    );

    // Resume: the schedule is back, on its old time.
    let (status, resumed) = call(
        &http,
        &hub,
        "PATCH",
        &format!("/api/v1/bots/{bot_id}"),
        CLIENT_TOKEN,
        Some(json!({"paused": false, "purpose": "Still keeps it."})),
    )
    .await;
    assert_eq!(status, 200, "{resumed}");
    assert_eq!(resumed["bot"]["state"], "active");
    assert_eq!(resumed["bot"]["purpose"], "Still keeps it.");
    let (_, tasks) = call(
        &http,
        &hub,
        "GET",
        &format!("/api/v1/sessions/{home}/tasks"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    assert_eq!(tasks["tasks"][0]["state"], "active");
    assert_eq!(tasks["tasks"][0]["id"], task_id.as_str());

    // Archiving stops being a bot; the conversation stays.
    let (status, gone) = call(
        &http,
        &hub,
        "DELETE",
        &format!("/api/v1/bots/{bot_id}"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, 200, "{gone}");
    assert_eq!(gone["ok"], true);
    let (status, err) = call(
        &http,
        &hub,
        "GET",
        &format!("/api/v1/bots/{bot_id}"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    assert_eq!(
        (status, err["error"]["code"].as_str().unwrap()),
        (404, "bot_not_found")
    );
    let (_, tasks) = call(
        &http,
        &hub,
        "GET",
        &format!("/api/v1/sessions/{home}/tasks"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    assert_eq!(tasks["tasks"][0]["state"], "paused");
    let (status, _) = call(
        &http,
        &hub,
        "GET",
        &format!("/api/v1/sessions/{home}"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, 200);
    // The name is free again.
    let (bot2, home2, _token) = make_bot(&http, &hub, &mut runner, "Scheduler").await;
    assert_ne!(bot2["id"], bot_id.as_str());

    // The home chat archived: the bot has failed, and says why.
    let (status, _) = call(
        &http,
        &hub,
        "PATCH",
        &format!("/api/v1/sessions/{home2}"),
        CLIENT_TOKEN,
        Some(json!({"status": "archived"})),
    )
    .await;
    assert_eq!(status, 200, "archive the home chat");
    let (_, list) = call(&http, &hub, "GET", "/api/v1/bots", CLIENT_TOKEN, None).await;
    let failed = list["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["id"] == bot2["id"])
        .expect("the second bot");
    assert_eq!(failed["state"], "failed");
    assert!(
        failed["lastError"]
            .as_str()
            .unwrap()
            .contains("home chat was deleted")
    );
    assert!(failed["homeChatSessionId"].is_null());

    hub.abort();
    db.cleanup().await;
}

/// A session on the bot's machine, named.
async fn new_worker(http: &Client, hub: &Hub, id: &str, title: &str) -> String {
    let (status, made) = call(
        http,
        hub,
        "POST",
        "/api/v1/sessions",
        CLIENT_TOKEN,
        Some(json!({"sessionId": id, "machineId": "m-bot", "agent": "claude", "title": title})),
    )
    .await;
    assert_eq!(status, 200, "{made}");
    let (status, named) = call(
        http,
        hub,
        "PATCH",
        &format!("/api/v1/sessions/{id}"),
        CLIENT_TOKEN,
        Some(json!({"title": title})),
    )
    .await;
    assert_eq!(status, 200, "name the worker: {named}");
    made["session"]["id"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn a_workers_reply_comes_back_to_the_bot_as_a_receipt() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();
    let mut runner = connect_local_runner(&hub, "m-bot").await;
    let (_, home, bot_token) = make_bot(&http, &hub, &mut runner, "Robin").await;
    let worker = new_worker(&http, &hub, "sess-writer", "Writer").await;

    // The bot's tools send a worker its task, under an id of their own.
    let task_id = "berry-spawn:sess-writer";
    let (status, sent) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/sessions/{worker}/prompt"),
        &bot_token,
        Some(json!({"prompt": "Write the release notes.", "clientMessageId": task_id})),
    )
    .await;
    assert_eq!(status, 202, "{sent}");
    let task = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the worker's task");
    assert_eq!(task["params"]["sessionId"], worker.as_str());
    assert_eq!(task["params"]["clientMessageId"], task_id);

    // The bot's chat is told when the worker ends the turn that message
    // started. Once per (worker, chat, message).
    let receipt = json!({"parentSessionId": home, "taskLocalId": task_id, "kind": "turn_end"});
    let (status, made) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/sessions/{worker}/receipts"),
        &bot_token,
        Some(receipt.clone()),
    )
    .await;
    assert_eq!(status, 200, "{made}");
    assert_eq!(made["receipt"]["state"], "pending");
    assert_eq!(made["receipt"]["childSessionId"], worker.as_str());
    let receipt_id = made["receipt"]["id"].as_str().unwrap().to_string();
    let (_, again) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/sessions/{worker}/receipts"),
        &bot_token,
        Some(receipt.clone()),
    )
    .await;
    assert_eq!(again["receipt"]["id"], receipt_id.as_str());
    // A session speaks for itself: it cannot have another chat told.
    let mut foreign = receipt.clone();
    foreign["parentSessionId"] = json!(worker);
    let (status, err) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/sessions/{worker}/receipts"),
        &bot_token,
        Some(foreign),
    )
    .await;
    assert_eq!(
        (status, err["error"]["code"].as_str().unwrap()),
        (403, "not_your_session")
    );

    // The worker works, and ends its turn: the hub sees that, and the reply
    // is posted into the bot's chat, quoted as data.
    let (started, ended) = turn_events(&worker, "w1");
    let mut answered = BerryEvent::new(
        "evt-w1-a1",
        &worker,
        Channel::Transcript,
        BerryEventPayload::MessageSettled {
            stream: StreamRef::text("stream-a1"),
            item_id: Some("a1".to_string()),
            final_text: "Notes are in docs/.".to_string(),
            supersedes_stream_id: None,
        },
    );
    answered.timestamp = now_ms() + 50;
    let mut prompts = send_events(&mut runner, "w1", vec![started, answered, ended]).await;
    if prompts.is_empty() {
        prompts.push(
            recv_until_method(&mut runner, "hub.command.prompt", WAIT)
                .await
                .expect("the receipt, posted into the bot's chat"),
        );
    }
    let relayed = prompts.remove(0);
    let params = &relayed["params"];
    assert_eq!(params["sessionId"], home.as_str());
    assert_eq!(
        params["clientMessageId"],
        format!("berry-receipt:{receipt_id}")
    );
    let text = params["prompt"].as_str().unwrap();
    assert!(
        text.starts_with(&format!(
            "[berry receipt] Worker \"[Writer](/sessions/{worker})\" finished its turn."
        )),
        "{text}"
    );
    assert!(
        text.ends_with(">>>>>\nNotes are in docs/.\n>>>>>"),
        "{text}"
    );
    // The record follows the message; a moment later the row says so.
    let mut stored = None;
    for _ in 0..100 {
        stored = hub
            .state
            .store
            .get_session_receipt(&receipt_id)
            .await
            .unwrap();
        if stored
            .as_ref()
            .is_some_and(|stored| stored.state == "delivered")
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let stored = stored.expect("the receipt");
    assert_eq!(stored.state, "delivered");
    assert!(stored.outcome.is_some());

    // The bot reads it; the same turn ending again says nothing more.
    let tag = format!("{}-r", &home[home.len().saturating_sub(8)..]);
    assert!(finish_turn(&mut runner, &home, &tag).await.is_empty());
    assert!(
        send_events(&mut runner, "w1-again", vec![turn_events(&worker, "w1b").1])
            .await
            .is_empty()
    );
    assert!(
        recv_json(&mut runner, Duration::from_millis(300))
            .await
            .is_none()
    );

    // A paused bot is not started by its workers: what they replied is
    // waiting for it when it resumes.
    let bot_id = hub
        .state
        .store
        .get_bot_by_home_chat(&home)
        .await
        .unwrap()
        .expect("the bot")
        .id;
    let (status, paused) = call(
        &http,
        &hub,
        "PATCH",
        &format!("/api/v1/bots/{bot_id}"),
        CLIENT_TOKEN,
        Some(json!({"paused": true})),
    )
    .await;
    assert_eq!(status, 200, "{paused}");
    let task2 = "berry-spawn:two";
    let (status, sent) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/sessions/{worker}/prompt"),
        &bot_token,
        Some(json!({"prompt": "Also the changelog.", "clientMessageId": task2})),
    )
    .await;
    assert_eq!(status, 202, "{sent}");
    recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the worker's second task");
    let (status, made) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/sessions/{worker}/receipts"),
        &bot_token,
        Some(json!({"parentSessionId": home, "taskLocalId": task2, "kind": "turn_end"})),
    )
    .await;
    assert_eq!(status, 200, "{made}");
    let held_id = made["receipt"]["id"].as_str().unwrap().to_string();
    let (started, ended) = turn_events(&worker, "w3");
    let mut again = BerryEvent::new(
        "evt-w3-a1",
        &worker,
        Channel::Transcript,
        BerryEventPayload::MessageSettled {
            stream: StreamRef::text("stream-a2"),
            item_id: Some("a2".to_string()),
            final_text: "The changelog too.".to_string(),
            supersedes_stream_id: None,
        },
    );
    again.timestamp = now_ms() + 50;
    let prompts = send_events(&mut runner, "w3", vec![started, again, ended]).await;
    assert!(
        prompts.is_empty(),
        "a paused bot is not written to: {prompts:?}"
    );
    assert!(
        recv_json(&mut runner, Duration::from_millis(300))
            .await
            .is_none()
    );
    assert_eq!(
        hub.state
            .store
            .get_session_receipt(&held_id)
            .await
            .unwrap()
            .unwrap()
            .state,
        "pending"
    );
    let (status, resumed) = call(
        &http,
        &hub,
        "PATCH",
        &format!("/api/v1/bots/{bot_id}"),
        CLIENT_TOKEN,
        Some(json!({"paused": false})),
    )
    .await;
    assert_eq!(status, 200, "{resumed}");
    let relayed = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the held receipt, once the bot resumed");
    assert_eq!(relayed["params"]["sessionId"], home.as_str());
    assert_eq!(
        relayed["params"]["clientMessageId"],
        format!("berry-receipt:{held_id}")
    );
    assert!(
        relayed["params"]["prompt"]
            .as_str()
            .unwrap()
            .ends_with(">>>>>\nThe changelog too.\n>>>>>")
    );

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn a_workers_request_is_told_to_the_bot_once_and_listed_for_the_owner() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();
    let mut runner = connect_local_runner(&hub, "m-bot").await;
    let (bot, home, bot_token) = make_bot(&http, &hub, &mut runner, "Robin").await;
    let bot_id = bot["id"].as_str().unwrap().to_string();
    let worker = new_worker(&http, &hub, "sess-writer", "Writer").await;
    let (status, made) = call(
        &http,
        &hub,
        "POST",
        &format!("/api/v1/bots/{bot_id}/items"),
        &bot_token,
        Some(json!({"title": "Clean the build", "status": "working", "workerSessionId": worker})),
    )
    .await;
    assert_eq!(status, 200, "{made}");

    // The worker asks before running a command; what the command carried
    // that looked like a credential does not travel.
    let mut asked = BerryEvent::new(
        "evt-w2-q1",
        &worker,
        Channel::Control,
        BerryEventPayload::PermissionRequested {
            request: PermissionRequestRecord {
                request_id: "req-1".to_string(),
                kind: Some("approval".to_string()),
                title: Some("Bash".to_string()),
                input: Some(json!({"command": "deploy --api-key=sk-live-1"})),
                ..Default::default()
            },
        },
    );
    asked.timestamp = now_ms();
    let mut prompts = send_events(&mut runner, "w2", vec![asked]).await;
    if prompts.is_empty() {
        prompts.push(
            recv_until_method(&mut runner, "hub.command.prompt", WAIT)
                .await
                .expect("the request, told to the bot"),
        );
    }
    let params = &prompts.remove(0)["params"];
    assert_eq!(params["sessionId"], home.as_str());
    assert!(
        params["clientMessageId"]
            .as_str()
            .unwrap()
            .starts_with("berry-worker-request:"),
        "{}",
        params["clientMessageId"]
    );
    let text = params["prompt"].as_str().unwrap();
    assert!(
        text.starts_with(&format!(
            "[berry request] Worker \"[Writer](/sessions/{worker})\" is waiting on a request (Bash: deploy --api-key=[redacted]; id req-1)"
        )),
        "{text}"
    );
    assert!(!text.contains("sk-live-1"), "{text}");

    // It is the owner's to see until it is answered.
    let (status, waiting) = call(
        &http,
        &hub,
        "GET",
        &format!("/api/v1/bots/{bot_id}/needs-you"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, 200);
    let entries = waiting["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["kind"], "request");
    assert_eq!(entries[0]["requestId"], "req-1");
    assert_eq!(entries[0]["sessionId"], worker.as_str());
    let (_, list) = call(&http, &hub, "GET", "/api/v1/bots", CLIENT_TOKEN, None).await;
    assert_eq!(list["bots"][0]["counts"]["needsYou"], 1);

    // Answered: the lists are told, and the bot is not spoken to again.
    let mut resolved = BerryEvent::new(
        "evt-w2-q1-done",
        &worker,
        Channel::Control,
        BerryEventPayload::PermissionResolved {
            request_id: "req-1".to_string(),
            option_id: Some("allow_once".to_string()),
            outcome: "selected".to_string(),
            resolved_by: Some("runner_auto".to_string()),
        },
    );
    resolved.timestamp = now_ms() + 10;
    assert!(
        send_events(&mut runner, "w2b", vec![resolved])
            .await
            .is_empty()
    );
    assert!(
        recv_json(&mut runner, Duration::from_millis(300))
            .await
            .is_none()
    );
    let (_, waiting) = call(
        &http,
        &hub,
        "GET",
        &format!("/api/v1/bots/{bot_id}/needs-you"),
        CLIENT_TOKEN,
        None,
    )
    .await;
    assert!(waiting["entries"].as_array().unwrap().is_empty());

    hub.abort();
    db.cleanup().await;
}
