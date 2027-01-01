//! What a session says about whether it can take a prompt right now, and
//! what the hub does when it cannot (MySQL + in-process hub).

mod common;

use std::time::Duration;

use berry_store::{MachineRegistration, NewSession};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(2);
/// Shaped like a legacy runner's machine id.
const HOME: &str = "11111111-2222-4333-8444-555555555555";

async fn create_session(client: &Client, hub: &Hub, body: Value) -> Value {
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
    resp.json::<Value>().await.expect("create session json")["session"].clone()
}

async fn get_json(client: &Client, hub: &Hub, path: &str) -> Value {
    let resp = client
        .get(hub.url(path))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET");
    assert_eq!(resp.status(), 200, "GET {path}");
    resp.json().await.expect("json")
}

async fn listed_availability(client: &Client, hub: &Hub, session_id: &str) -> Value {
    let list = get_json(client, hub, "/api/v1/sessions?archived=all").await;
    list["sessions"]
        .as_array()
        .expect("sessions array")
        .iter()
        .find(|session| session["id"] == session_id)
        .unwrap_or_else(|| panic!("session {session_id} is listed"))
        .get("availability")
        .cloned()
        .unwrap_or(Value::Null)
}

/// `GET /api/v1/sessions/{id}` answers `{session: …}`.
async fn detail_availability(client: &Client, hub: &Hub, session_id: &str) -> Value {
    get_json(client, hub, &format!("/api/v1/sessions/{session_id}")).await["session"]
        ["availability"]
        .clone()
}

async fn post_prompt(client: &Client, hub: &Hub, session_id: &str) -> (u16, Value) {
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "hello"}))
        .send()
        .await
        .expect("POST /prompt");
    let status = resp.status().as_u16();
    (status, resp.json().await.expect("prompt json"))
}

/// Connect a runner that offers exactly `agents`.
async fn connect_runner_offering(hub: &Hub, machine_id: &str, agents: &[&str]) -> Ws {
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

fn is_unavailable_with(availability: &Value, reason: &str) -> bool {
    availability["state"] == "unavailable" && availability["reason"] == reason
}

#[tokio::test]
async fn a_session_names_what_keeps_it_from_taking_a_prompt() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let store = db.store.clone();
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // Belongs to no machine at all.
    let orphan = create_session(&client, &hub, json!({})).await;
    let orphan_id = orphan["id"].as_str().unwrap().to_string();
    let seen = listed_availability(&client, &hub, &orphan_id).await;
    assert!(is_unavailable_with(&seen, "no_machine"), "{seen}");
    assert!(is_unavailable_with(
        &detail_availability(&client, &hub, &orphan_id).await,
        "no_machine"
    ));

    // Belongs to a machine, but nothing is connected for it.
    let dsh = create_session(
        &client,
        &hub,
        json!({"machineId": HOME, "agent": "dsh", "cwd": "/tmp"}),
    )
    .await;
    let dsh_id = dsh["id"].as_str().unwrap().to_string();
    let seen = listed_availability(&client, &hub, &dsh_id).await;
    assert!(is_unavailable_with(&seen, "machine_offline"), "{seen}");
    // Availability still says the machine is offline, but a prompt written
    // meanwhile is accepted into the durable queue instead of refused.
    let offline = create_session(
        &client,
        &hub,
        json!({"machineId": HOME, "agent": "dsh", "cwd": "/tmp"}),
    )
    .await;
    let offline_id = offline["id"].as_str().unwrap().to_string();
    let (status, body) = post_prompt(&client, &hub, &offline_id).await;
    assert_eq!(status, 202, "offline prompt is queued: {body}");
    assert_eq!(body["state"], "queued");

    // Importing the machine gives it a row and a name, not a runner.
    store
        .register_machine(MachineRegistration {
            id: HOME.to_string(),
            name: Some("主机 A".to_string()),
            runner_version: Some("0.2.87".to_string()),
            ..Default::default()
        })
        .await
        .expect("register machine");
    let seen = listed_availability(&client, &hub, &dsh_id).await;
    assert!(is_unavailable_with(&seen, "machine_offline"), "{seen}");

    // The machine's runner connects and offers dsh.
    let runner = connect_runner_offering(&hub, HOME, &["claude", "dsh"]).await;
    let seen = listed_availability(&client, &hub, &dsh_id).await;
    assert_eq!(seen["state"], "ready", "{seen}");
    assert_eq!(
        detail_availability(&client, &hub, &dsh_id).await["state"],
        "ready"
    );
    let (status, body) = post_prompt(&client, &hub, &dsh_id).await;
    assert_eq!(status, 202, "prompt to a ready session: {body}");
    assert_eq!(body["state"], "dispatched");

    // The machine keeps the name the import gave it (`{"machine": …}`).
    let machine =
        get_json(&client, &hub, &format!("/api/v1/machines/{HOME}")).await["machine"].clone();
    assert_eq!(machine["name"], "主机 A");
    assert_eq!(machine["onlineState"], "online");

    // A session on an agent the runner did not offer says so, and is refused
    // with the same words.
    let pi = create_session(
        &client,
        &hub,
        json!({"machineId": HOME, "agent": "pi", "cwd": "/tmp"}),
    )
    .await;
    let pi_id = pi["id"].as_str().unwrap().to_string();
    let seen = listed_availability(&client, &hub, &pi_id).await;
    assert!(is_unavailable_with(&seen, "agent_unsupported"), "{seen}");
    let (status, body) = post_prompt(&client, &hub, &pi_id).await;
    assert_eq!(status, 409);
    assert_eq!(body["error"]["code"], "agent_unsupported");
    assert!(
        body["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .contains("pi"),
        "{body}"
    );

    // Archived sessions are never ready, runner or not.
    let resp = client
        .patch(hub.url(&format!("/api/v1/sessions/{dsh_id}")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"status": "archived"}))
        .send()
        .await
        .expect("PATCH /sessions");
    assert!(resp.status().is_success(), "archive: {}", resp.status());
    let seen = listed_availability(&client, &hub, &dsh_id).await;
    assert!(is_unavailable_with(&seen, "session_archived"), "{seen}");

    drop(runner);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let seen = listed_availability(&client, &hub, &pi_id).await;
        if is_unavailable_with(&seen, "machine_offline") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "session still {seen} after its runner went away"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn a_runner_that_offered_no_agents_is_taken_to_run_any() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    // A session put straight into the store, the way the importer leaves one.
    let session_id = format!("sess-{}", std::process::id());
    db.store
        .create_session(NewSession {
            id: Some(session_id.clone()),
            namespace: Some("default".to_string()),
            machine_id: Some("m1".to_string()),
            agent: Some("anything-at-all".to_string()),
            cwd: Some("/tmp".to_string()),
            ..Default::default()
        })
        .await
        .expect("create session");
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // The standard test runner offers `{"test": true}` and no agent list.
    let _runner = connect_runner(&hub, "m1").await;
    let seen = listed_availability(&client, &hub, &session_id).await;
    assert_eq!(seen["state"], "ready", "{seen}");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn a_prompt_carries_the_session_as_it_is_stored() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let store = db.store.clone();
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // Configured before any runner connected, as a long-lived session is.
    let session = create_session(
        &client,
        &hub,
        json!({
            "machineId": HOME,
            "agent": "dsh",
            "cwd": "/tmp",
            "model": "deepseek-chat",
            "metadata": {"modelReasoningEffort": "max"}
        }),
    )
    .await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/mode")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"permissionMode": "read-only"}))
        .send()
        .await
        .expect("POST /mode");
    assert!(resp.status().is_success(), "set mode: {}", resp.status());

    let mut runner = connect_runner_offering(&hub, HOME, &["claude", "dsh"]).await;
    let (status, body) = post_prompt(&client, &hub, &session_id).await;
    assert_eq!(status, 202, "prompt: {body}");

    // What the runner is handed: the session as stored, with the prompt.
    let frame = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("hub.command.prompt reached the runner");
    assert_eq!(frame["params"]["sessionId"], session_id);
    let mut stated = frame["params"]["session"]
        .as_object()
        .expect("session object")
        .clone();
    // Every ordinary session carries its own tools now; dsh is not the
    // agent that renames through `change_title`.
    let tools = stated.remove("tools").expect("the session's own tools");
    assert_eq!(
        stated,
        json!({
            "agent": "dsh",
            "model": "deepseek-chat",
            "permissionMode": "read-only",
            "reasoningEffort": "max"
        })
        .as_object()
        .unwrap()
        .clone(),
        "agent, model, mode and effort as stored; nothing stated is absent"
    );
    assert!(
        tools["toolToken"]
            .as_str()
            .is_some_and(|token| !token.is_empty()),
        "{tools}"
    );
    assert_eq!(tools["titlePerTurn"], true, "{tools}");
    assert_eq!(tools["titleTool"], false, "{tools}");
    assert_eq!(frame["params"]["cwd"], "/tmp");

    // Stored state is the hub's to keep: the runner needs none of its own.
    let stored = store.get_session(&session_id).await.unwrap().unwrap();
    assert_eq!(stored.permission_mode.as_deref(), Some("read-only"));

    hub.abort();
    db.cleanup().await;
}
