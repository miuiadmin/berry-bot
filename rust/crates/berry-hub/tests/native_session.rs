//! The agent's own session id of a session (H-08): a runner hands it up
//! (`runner.session.state`), the hub keeps it in the session's metadata —
//! under the key the old hub used for that agent — and states it with every
//! prompt, so that any runner of the machine resumes the session (MySQL +
//! in-process hub).

mod common;

use std::time::Duration;

use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(2);
/// Shaped like legacy runners' machine ids.
const HOME: &str = "11111111-2222-4333-8444-555555555555";
const AWAY: &str = "22222222-3333-4444-8555-666666666666";

async fn create_session(client: &Client, hub: &Hub, body: Value) -> String {
    let resp = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&body)
        .send()
        .await
        .expect("POST /sessions");
    assert!(
        resp.status().is_success(),
        "create session: {}",
        resp.status()
    );
    resp.json::<Value>().await.expect("create session json")["session"]["id"]
        .as_str()
        .unwrap()
        .to_string()
}

/// Connect a runner of `machine` that offers `agents`, and say nothing else.
async fn connect_runner_offering(hub: &Hub, machine: &str, agents: &[&str]) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    send_json(
        &mut ws,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": machine,
                "runnerVersion": "test-runner-0.1.0",
                "capabilities": {"agents": agents}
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

/// Hand something up as a request — `told` beside the session id — and
/// return the hub's answer.
async fn hand_up(ws: &mut Ws, request_id: &str, session_id: &str, told: Value) -> Value {
    let mut params = json!({"sessionId": session_id});
    for (key, value) in told.as_object().expect("an object of what is told") {
        params[key] = value.clone();
    }
    send_json(
        ws,
        &json!({"id": request_id, "method": "runner.session.state", "params": params}),
    )
    .await;
    recv_response(ws, request_id, WAIT)
        .await
        .unwrap_or_else(|| panic!("the hub answers {request_id}"))
}

async fn post_prompt(client: &Client, hub: &Hub, session_id: &str) -> u16 {
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "hello"}))
        .send()
        .await
        .expect("POST /prompt");
    resp.status().as_u16()
}

/// The `session` a prompt states, as the runner of the session receives it.
async fn stated_with_the_prompt(ws: &mut Ws, session_id: &str) -> Value {
    let frame = recv_until_method(ws, "hub.command.prompt", WAIT)
        .await
        .expect("hub.command.prompt reached the runner");
    assert_eq!(frame["params"]["sessionId"], session_id);
    frame["params"]["session"].clone()
}

#[tokio::test]
async fn a_native_session_id_is_kept_under_the_old_hubs_key_and_stated_with_every_prompt() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let store = db.store.clone();
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let mut runner = connect_runner_offering(&hub, HOME, &["dsh", "claude"]).await;

    // A session brought over from the old hub keeps its own key: that is the
    // id stated, and nothing else of the session is touched.
    let migrated = create_session(
        &client,
        &hub,
        json!({
            "machineId": HOME,
            "agent": "dsh",
            "cwd": "/tmp",
            "model": "deepseek-chat",
            "metadata": {"dshSessionId": "native-from-the-old-hub", "kept": "as it was"}
        }),
    )
    .await;
    assert_eq!(post_prompt(&client, &hub, &migrated).await, 202);
    let stated = stated_with_the_prompt(&mut runner, &migrated).await;
    assert_eq!(stated["nativeSessionId"], "native-from-the-old-hub");

    // A runner of another machine does not speak for it: refused, and the
    // session's metadata is not touched.
    let mut stranger = connect_runner_offering(&hub, AWAY, &["dsh"]).await;
    let answer = hand_up(
        &mut stranger,
        "s1",
        &migrated,
        json!({"nativeSessionId": "not-yours"}),
    )
    .await;
    assert_eq!(answer["error"]["code"], "session_not_yours", "{answer}");
    let stored = store.get_session(&migrated).await.unwrap().unwrap();
    assert_eq!(
        stored.metadata.as_ref().unwrap()["dshSessionId"],
        "native-from-the-old-hub"
    );

    // The runner of the session hands a new id up: kept under the agent's
    // key, beside the rest of the metadata, and answered with that key.
    let answer = hand_up(
        &mut runner,
        "s2",
        &migrated,
        json!({"nativeSessionId": "native-new"}),
    )
    .await;
    assert_eq!(
        answer["result"],
        json!({"ok": true, "key": "dshSessionId"}),
        "{answer}"
    );
    let stored = store.get_session(&migrated).await.unwrap().unwrap();
    let metadata = stored.metadata.as_ref().unwrap();
    assert_eq!(metadata["dshSessionId"], "native-new");
    assert_eq!(metadata["kept"], "as it was", "other keys stay");

    // Another agent, another key — the one the old hub wrote for it.
    let claude = create_session(
        &client,
        &hub,
        json!({"machineId": HOME, "agent": "claude", "cwd": "/tmp"}),
    )
    .await;
    let answer = hand_up(
        &mut runner,
        "s3",
        &claude,
        json!({"nativeSessionId": "claude-native"}),
    )
    .await;
    assert_eq!(
        answer["result"],
        json!({"ok": true, "key": "claudeSessionId"}),
        "{answer}"
    );
    // Stated with the next prompt: the runner that gets it resumes.
    assert_eq!(post_prompt(&client, &hub, &claude).await, 202);
    let stated = stated_with_the_prompt(&mut runner, &claude).await;
    assert_eq!(stated["nativeSessionId"], "claude-native");
    assert_eq!(stated["agent"], "claude");

    // Told without an id, as an older runner tells it: kept too.
    send_json(
        &mut runner,
        &json!({
            "method": "runner.session.state",
            "params": {"sessionId": &claude, "nativeSessionId": "claude-native-told"}
        }),
    )
    .await;
    for _ in 0..20 {
        let stored = store.get_session(&claude).await.unwrap().unwrap();
        if stored.metadata.as_ref().unwrap()["claudeSessionId"] == "claude-native-told" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let stored = store.get_session(&claude).await.unwrap().unwrap();
    assert_eq!(
        stored.metadata.as_ref().unwrap()["claudeSessionId"],
        "claude-native-told"
    );

    // Refusals in words: a session that does not exist, an id not given.
    let answer = hand_up(
        &mut runner,
        "s4",
        "sess-nobody",
        json!({"nativeSessionId": "x"}),
    )
    .await;
    assert_eq!(answer["error"]["code"], "session_not_found", "{answer}");
    let answer = hand_up(
        &mut runner,
        "s5",
        &claude,
        json!({"nativeSessionId": Value::Null}),
    )
    .await;
    assert_eq!(answer["error"]["code"], "invalid_params", "{answer}");

    // The effort a turn really ran with, told on its own: kept as the
    // session's effort, and stated with the next prompt; told together with
    // the id, both are kept.
    let effort = create_session(
        &client,
        &hub,
        json!({"machineId": HOME, "agent": "dsh", "cwd": "/tmp", "metadata": {"modelReasoningEffort": "max"}}),
    )
    .await;
    let answer = hand_up(
        &mut runner,
        "s6",
        &effort,
        json!({"reasoningEffort": "high"}),
    )
    .await;
    assert_eq!(answer["result"], json!({"ok": true}), "{answer}");
    let stored = store.get_session(&effort).await.unwrap().unwrap();
    assert_eq!(
        stored.metadata.as_ref().unwrap()["modelReasoningEffort"],
        "high",
        "the effort that took replaces the one asked for"
    );
    assert_eq!(post_prompt(&client, &hub, &effort).await, 202);
    let stated = stated_with_the_prompt(&mut runner, &effort).await;
    assert_eq!(stated["reasoningEffort"], "high");
    assert!(
        stated.get("nativeSessionId").is_none(),
        "nothing told of an id"
    );
    let answer = hand_up(
        &mut runner,
        "s7",
        &effort,
        json!({"nativeSessionId": "native-both", "reasoningEffort": "low"}),
    )
    .await;
    assert_eq!(
        answer["result"],
        json!({"ok": true, "key": "dshSessionId"}),
        "{answer}"
    );
    let stored = store.get_session(&effort).await.unwrap().unwrap();
    let metadata = stored.metadata.as_ref().unwrap();
    assert_eq!(metadata["dshSessionId"], "native-both");
    assert_eq!(metadata["modelReasoningEffort"], "low");
}

#[tokio::test]
async fn the_key_is_the_one_the_old_hub_wrote_for_the_agent() {
    use berry_protocol::native_session_metadata_key as key;
    for (agent, expected) in [
        ("dsh", "dshSessionId"),
        ("claude", "claudeSessionId"),
        ("codex", "codexSessionId"),
        ("pi", "piSessionId"),
        ("opencode", "opencodeSessionId"),
        ("cursor", "cursorSessionId"),
    ] {
        assert_eq!(key(agent), expected);
    }
    // An agent the old hub had no word for, or a name that would not make a key.
    assert_eq!(key(""), "nativeSessionId");
    assert_eq!(key("some agent"), "nativeSessionId");
    assert_eq!(key(&"x".repeat(40)), "nativeSessionId");

    // On the wire: the hub states the id with the prompt, a runner hands it
    // up under the same names the old hub used.
    let prompt: berry_protocol::PromptSession =
        serde_json::from_value(json!({"nativeSessionId": "n-1"})).unwrap();
    assert_eq!(prompt.native_session_id.as_deref(), Some("n-1"));
    let told: berry_protocol::RunnerSessionStateParams =
        serde_json::from_value(json!({"sessionId": "s", "nativeSessionId": "n-1"})).unwrap();
    assert_eq!(told.native_session_id.as_deref(), Some("n-1"));
    assert_eq!(
        serde_json::to_value(&told).unwrap(),
        json!({"sessionId": "s", "nativeSessionId": "n-1"})
    );
}
