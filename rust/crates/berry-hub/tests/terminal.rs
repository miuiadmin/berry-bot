//! Integration tests for the terminal / PTY channel:
//! `/ws/v1/terminal` client endpoint + hub-side registry + runner terminal
//! commands/notifications.
//!
//! Skipped when `BERRY_TEST_MYSQL_URL` is unset.

mod common;

use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use common::*;
use futures_util::SinkExt;
use reqwest::Client;
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message as WsMessage;

const WAIT: Duration = Duration::from_secs(2);
const QUIET: Duration = Duration::from_millis(300);

async fn create_session(http: &Client, hub: &Hub, body: Value) -> Value {
    let resp = http
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&body)
        .send()
        .await
        .expect("POST /sessions");
    assert!(
        resp.status().is_success(),
        "create session failed: {}",
        resp.status()
    );
    let body: Value = resp.json().await.expect("create session json");
    body["session"].clone()
}

async fn post_json(
    http: &Client,
    hub: &Hub,
    path: &str,
    body: Value,
    bearer: Option<&str>,
) -> (u16, Value) {
    let mut req = http.post(hub.url(path)).json(&body);
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    let resp = req.send().await.expect("POST request");
    let status = resp.status().as_u16();
    let value = resp.json().await.expect("JSON response body");
    (status, value)
}

async fn register_and_login(
    http: &Client,
    hub: &Hub,
    username: &str,
    password: &str,
    namespace: &str,
    bearer: Option<&str>,
) -> String {
    let (status, body) = post_json(
        http,
        hub,
        "/api/v1/auth/register",
        json!({"username": username, "password": password, "namespace": namespace}),
        bearer,
    )
    .await;
    assert_eq!(status, 201, "register {username}: {body}");
    let (status, body) = post_json(
        http,
        hub,
        "/api/v1/auth/login",
        json!({"username": username, "password": password}),
        None,
    )
    .await;
    assert_eq!(status, 200, "login {username}: {body}");
    body["accessToken"]
        .as_str()
        .expect("accessToken string")
        .to_string()
}

/// Connect a runner WS and send `runner.hello` carrying `namespace`.
async fn connect_runner_ns(hub: &Hub, machine_id: &str, namespace: &str) -> Ws {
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
                "capabilities": {"test": true},
                "namespace": namespace,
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

async fn connect_terminal_client(hub: &Hub, token: &str, session_id: &str) -> Ws {
    connect_ws(
        &hub.ws_url(&format!(
            "/ws/v1/terminal?token={token}&sessionId={session_id}"
        )),
        None,
    )
    .await
    .expect("connect terminal ws")
}

/// Send a terminal.* notification (no `id`).
async fn send_notification(ws: &mut Ws, method: &str, params: Value) {
    send_json(ws, &json!({"method": method, "params": params})).await;
}

/// Simulate a runner sending a `runner.terminal_*` notification.
async fn runner_notify(ws: &mut Ws, method: &str, params: Value) {
    send_json(ws, &json!({"method": method, "params": params})).await;
}

#[tokio::test]
async fn terminal_open_output_input_resize_exit_roundtrip() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping terminal_open_output_input_resize_exit_roundtrip: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();

    let mut runner = connect_runner(&hub, "m-term").await;
    let session = create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-term-1", "machineId": "m-term", "cwd": "/tmp"}),
    )
    .await;
    let sid = session["id"].as_str().expect("session id");
    let mut client = connect_terminal_client(&hub, CLIENT_TOKEN, sid).await;

    // terminal.open (notification form) -> runner command + terminal.opened.
    // H-01: client-supplied terminalId, shell and cwd are all ignored: the
    // hub generates the id, sends `shell: null` (runner default) and uses the
    // session's cwd (/tmp), not the client's /etc.
    send_notification(
        &mut client,
        "terminal.open",
        json!({
            "terminalId": "client-chosen-id",
            "sessionId": sid,
            "cols": 80,
            "rows": 24,
            "shell": "/bin/sh",
            "cwd": "/etc"
        }),
    )
    .await;
    let open_cmd = recv_until_method(&mut runner, "hub.command.terminal_open", WAIT)
        .await
        .expect("hub.command.terminal_open");
    let term_id = open_cmd["params"]["terminalId"]
        .as_str()
        .expect("generated terminalId")
        .to_string();
    assert!(term_id.starts_with("term_"), "generated id: {term_id}");
    assert_ne!(
        term_id, "client-chosen-id",
        "client terminalId must be ignored"
    );
    assert_eq!(open_cmd["params"]["sessionId"], sid);
    assert_eq!(open_cmd["params"]["cols"], 80);
    assert_eq!(open_cmd["params"]["rows"], 24);
    // client cwd /etc ignored -> hub forwards the session's cwd /tmp.
    assert_eq!(open_cmd["params"]["cwd"], "/tmp");
    // client shell /bin/sh ignored -> null means runner's $SHELL / /bin/sh.
    assert!(open_cmd["params"]["shell"].is_null());

    let opened = recv_until_method(&mut client, "terminal.opened", WAIT)
        .await
        .expect("terminal.opened");
    assert_eq!(opened["params"]["terminalId"], term_id.as_str());
    assert_eq!(opened["params"]["sessionId"], sid);
    assert_eq!(opened["params"]["cols"], 80);
    assert_eq!(opened["params"]["rows"], 24);
    assert!(opened["params"]["shell"].is_null());

    // runner.terminal_output -> client terminal.output (base64 preserved).
    let hi = STANDARD.encode("hi");
    runner_notify(
        &mut runner,
        "runner.terminal_output",
        json!({"terminalId": term_id, "data": hi}),
    )
    .await;
    let output = recv_until_method(&mut client, "terminal.output", WAIT)
        .await
        .expect("terminal.output");
    assert_eq!(output["params"]["terminalId"], term_id.as_str());
    assert_eq!(output["params"]["data"], hi);
    let decoded = STANDARD
        .decode(output["params"]["data"].as_str().expect("data string"))
        .expect("valid base64");
    assert_eq!(decoded, b"hi");

    // terminal.input -> hub.command.terminal_input with identical base64.
    let input_b64 = STANDARD.encode("echo hi\n");
    send_notification(
        &mut client,
        "terminal.input",
        json!({"terminalId": term_id, "data": input_b64}),
    )
    .await;
    let input_cmd = recv_until_method(&mut runner, "hub.command.terminal_input", WAIT)
        .await
        .expect("hub.command.terminal_input");
    assert_eq!(input_cmd["params"]["terminalId"], term_id.as_str());
    assert_eq!(input_cmd["params"]["data"], input_b64);

    // terminal.resize -> hub.command.terminal_resize.
    send_notification(
        &mut client,
        "terminal.resize",
        json!({"terminalId": term_id, "cols": 120, "rows": 40}),
    )
    .await;
    let resize_cmd = recv_until_method(&mut runner, "hub.command.terminal_resize", WAIT)
        .await
        .expect("hub.command.terminal_resize");
    assert_eq!(resize_cmd["params"]["terminalId"], term_id.as_str());
    assert_eq!(resize_cmd["params"]["cols"], 120);
    assert_eq!(resize_cmd["params"]["rows"], 40);

    // runner.terminal_exit -> client terminal.exit + registry removal.
    runner_notify(
        &mut runner,
        "runner.terminal_exit",
        json!({"terminalId": term_id, "exitCode": 0}),
    )
    .await;
    let exit = recv_until_method(&mut client, "terminal.exit", WAIT)
        .await
        .expect("terminal.exit");
    assert_eq!(exit["params"]["terminalId"], term_id.as_str());
    assert_eq!(exit["params"]["exitCode"], 0);
    assert!(exit["params"]["signal"].is_null());

    // Input after exit: terminal is gone.
    send_notification(
        &mut client,
        "terminal.input",
        json!({"terminalId": term_id, "data": input_b64}),
    )
    .await;
    let err = recv_until_method(&mut client, "terminal.error", WAIT)
        .await
        .expect("terminal.error after exit");
    assert_eq!(err["params"]["terminalId"], term_id.as_str());
    assert_eq!(err["params"]["code"], "terminal_not_found");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn terminal_close_ignores_client_id_and_uses_session_cwd() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping terminal_close_ignores_client_id_and_uses_session_cwd: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();

    let mut runner = connect_runner(&hub, "m-term").await;
    let session = create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-term-2", "machineId": "m-term"}),
    )
    .await;
    let sid = session["id"].as_str().expect("session id");
    let mut client = connect_terminal_client(&hub, CLIENT_TOKEN, sid).await;

    // Open with a client-chosen terminalId "term-a": the hub ignores it and
    // assigns its own random term_... id.
    send_notification(
        &mut client,
        "terminal.open",
        json!({"terminalId": "term-a", "sessionId": sid, "cols": 80, "rows": 24}),
    )
    .await;
    let open_cmd = recv_until_method(&mut runner, "hub.command.terminal_open", WAIT)
        .await
        .expect("open term-a");
    let id_a = open_cmd["params"]["terminalId"]
        .as_str()
        .expect("generated id")
        .to_string();
    assert!(id_a.starts_with("term_"), "generated id: {id_a}");
    assert_ne!(id_a, "term-a");
    assert!(open_cmd["params"]["shell"].is_null());
    // Session has no cwd -> cwd null (runner falls back to its own cwd).
    assert!(open_cmd["params"]["cwd"].is_null());
    let opened = recv_until_method(&mut client, "terminal.opened", WAIT)
        .await
        .expect("opened term-a");
    assert_eq!(opened["params"]["terminalId"], id_a.as_str());
    assert!(opened["params"]["shell"].is_null());

    // A second open reusing the same client terminalId "term-a" is NOT a
    // duplicate collision: the hub generates a distinct server id (clients
    // can no longer pre-claim ids or trigger terminal_exists across tenants).
    send_notification(
        &mut client,
        "terminal.open",
        json!({"terminalId": "term-a", "sessionId": sid, "cols": 80, "rows": 24}),
    )
    .await;
    let open_cmd2 = recv_until_method(&mut runner, "hub.command.terminal_open", WAIT)
        .await
        .expect("second open term-a");
    let id_b = open_cmd2["params"]["terminalId"]
        .as_str()
        .expect("generated id 2")
        .to_string();
    assert!(id_b.starts_with("term_"), "generated id 2: {id_b}");
    assert_ne!(id_b, id_a);
    let opened2 = recv_until_method(&mut client, "terminal.opened", WAIT)
        .await
        .expect("opened second term-a");
    assert_eq!(opened2["params"]["terminalId"], id_b.as_str());

    // Close the first terminal -> runner close command + client terminal.exit(null).
    send_notification(&mut client, "terminal.close", json!({"terminalId": id_a})).await;
    let close_cmd = recv_until_method(&mut runner, "hub.command.terminal_close", WAIT)
        .await
        .expect("hub.command.terminal_close");
    assert_eq!(close_cmd["params"]["terminalId"], id_a.as_str());
    let exit = recv_until_method(&mut client, "terminal.exit", WAIT)
        .await
        .expect("terminal.exit on close");
    assert_eq!(exit["params"]["terminalId"], id_a.as_str());
    assert!(exit["params"]["exitCode"].is_null());
    assert!(exit["params"]["signal"].is_null());

    // Registry entry is gone: resize -> terminal_not_found.
    send_notification(
        &mut client,
        "terminal.resize",
        json!({"terminalId": id_a, "cols": 100, "rows": 30}),
    )
    .await;
    let err = recv_until_method(&mut client, "terminal.error", WAIT)
        .await
        .expect("resize after close");
    assert_eq!(err["params"]["terminalId"], id_a.as_str());
    assert_eq!(err["params"]["code"], "terminal_not_found");

    // A late runner.terminal_exit for the closed terminal is dropped.
    runner_notify(
        &mut runner,
        "runner.terminal_exit",
        json!({"terminalId": id_a, "exitCode": 0}),
    )
    .await;
    assert!(
        recv_json(&mut client, QUIET).await.is_none(),
        "late runner.terminal_exit for a closed terminal must be dropped"
    );

    // Explicit cwd from the client ("/var/tmp") is ignored too: the session
    // has no cwd, so the runner receives null.
    send_notification(
        &mut client,
        "terminal.open",
        json!({"sessionId": sid, "cols": 90, "rows": 30, "cwd": "/var/tmp"}),
    )
    .await;
    let gen_cmd = recv_until_method(&mut runner, "hub.command.terminal_open", WAIT)
        .await
        .expect("generated open cmd");
    let gen_id = gen_cmd["params"]["terminalId"]
        .as_str()
        .expect("generated terminalId")
        .to_string();
    assert!(gen_id.starts_with("term_"), "generated id: {gen_id}");
    assert_ne!(gen_id, id_a);
    assert_ne!(gen_id, id_b);
    assert_eq!(gen_cmd["params"]["cols"], 90);
    assert_eq!(gen_cmd["params"]["rows"], 30);
    assert!(
        gen_cmd["params"]["cwd"].is_null(),
        "client cwd must be ignored when the session has no cwd"
    );
    let gen_opened = recv_until_method(&mut client, "terminal.opened", WAIT)
        .await
        .expect("generated terminal.opened");
    assert_eq!(gen_opened["params"]["terminalId"], gen_id.as_str());
    assert_eq!(gen_opened["params"]["cols"], 90);
    assert_eq!(gen_opened["params"]["rows"], 30);

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn terminal_auth_errors_and_request_ids() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping terminal_auth_errors_and_request_ids: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();

    // Missing / invalid credentials are rejected before the upgrade (401).
    let Err(err) = connect_ws(&hub.ws_url("/ws/v1/terminal"), None).await else {
        panic!("missing token should be rejected");
    };
    assert!(matches!(err, WsConnectError::Http(401)), "got {err:?}");
    let Err(err) = connect_ws(&hub.ws_url("/ws/v1/terminal?token=bogus"), None).await else {
        panic!("bad query token should be rejected");
    };
    assert!(matches!(err, WsConnectError::Http(401)), "got {err:?}");
    let Err(err) = connect_ws(&hub.ws_url("/ws/v1/terminal"), Some("bogus")).await else {
        panic!("bad bearer token should be rejected");
    };
    assert!(matches!(err, WsConnectError::Http(401)), "got {err:?}");

    // Session whose machine has no online runner -> runner_unavailable.
    let offline = create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-offline", "machineId": "m-offline"}),
    )
    .await;
    let offline_sid = offline["id"].as_str().expect("session id");
    // Session with no machine assigned -> runner_unavailable.
    let orphan = create_session(&http, &hub, json!({"sessionId": "sess-orphan"})).await;
    let orphan_sid = orphan["id"].as_str().expect("session id");

    let mut client = connect_terminal_client(&hub, CLIENT_TOKEN, offline_sid).await;

    // Malformed JSON frame -> terminal.error invalid_frame (no terminalId).
    client
        .send(WsMessage::Text("{not-json".into()))
        .await
        .expect("send garbage");
    let err = recv_until_method(&mut client, "terminal.error", WAIT)
        .await
        .expect("invalid_frame error");
    assert_eq!(err["params"]["code"], "invalid_frame");
    assert!(err["params"].get("terminalId").is_none_or(Value::is_null));

    // Invalid open params (missing cols) -> invalid_frame. Client-chosen
    // terminalId "t-bad" is ignored: the error carries a server-generated id.
    send_notification(
        &mut client,
        "terminal.open",
        json!({"terminalId": "t-bad", "sessionId": offline_sid, "rows": 24}),
    )
    .await;
    let err = recv_until_method(&mut client, "terminal.error", WAIT)
        .await
        .expect("invalid params error");
    assert_eq!(err["params"]["code"], "invalid_frame");
    let bad_tid = err["params"]["terminalId"].as_str().expect("generated id");
    assert!(bad_tid.starts_with("term_"), "error id: {bad_tid}");
    assert_ne!(bad_tid, "t-bad");

    // No online runner for the machine.
    send_notification(
        &mut client,
        "terminal.open",
        json!({"terminalId": "t-offline", "sessionId": offline_sid, "cols": 80, "rows": 24}),
    )
    .await;
    let err = recv_until_method(&mut client, "terminal.error", WAIT)
        .await
        .expect("runner_unavailable error");
    assert_eq!(err["params"]["code"], "runner_unavailable");
    let offline_tid = err["params"]["terminalId"].as_str().expect("generated id");
    assert!(offline_tid.starts_with("term_"));
    assert_ne!(offline_tid, "t-offline");

    // Session without machineId.
    send_notification(
        &mut client,
        "terminal.open",
        json!({"terminalId": "t-orphan", "sessionId": orphan_sid, "cols": 80, "rows": 24}),
    )
    .await;
    let err = recv_until_method(&mut client, "terminal.error", WAIT)
        .await
        .expect("orphan runner_unavailable error");
    assert_eq!(err["params"]["code"], "runner_unavailable");
    let orphan_tid = err["params"]["terminalId"].as_str().expect("generated id");
    assert!(orphan_tid.starts_with("term_"));
    assert_ne!(orphan_tid, "t-orphan");

    // Unknown session -> session_not_found.
    send_notification(
        &mut client,
        "terminal.open",
        json!({"terminalId": "t-missing", "sessionId": "no-such-session", "cols": 80, "rows": 24}),
    )
    .await;
    let err = recv_until_method(&mut client, "terminal.error", WAIT)
        .await
        .expect("session_not_found error");
    assert_eq!(err["params"]["code"], "session_not_found");
    let missing_tid = err["params"]["terminalId"].as_str().expect("generated id");
    assert!(missing_tid.starts_with("term_"));
    assert_ne!(missing_tid, "t-missing");

    // Input with invalid base64 -> invalid_frame (validated before registry
    // lookup; the input params' terminalId is echoed unchanged).
    send_notification(
        &mut client,
        "terminal.input",
        json!({"terminalId": "t-offline", "data": "!!!not-base64!!!"}),
    )
    .await;
    let err = recv_until_method(&mut client, "terminal.error", WAIT)
        .await
        .expect("bad base64 error");
    assert_eq!(err["params"]["terminalId"], "t-offline");
    assert_eq!(err["params"]["code"], "invalid_frame");

    // Request with an id: terminal.opened notification + RPC result ack.
    let mut runner = connect_runner(&hub, "m-online").await;
    let online = create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-online", "machineId": "m-online"}),
    )
    .await;
    let online_sid = online["id"].as_str().expect("session id");
    send_json(
        &mut client,
        &json!({
            "id": "req-open-1",
            "method": "terminal.open",
            "params": {"terminalId": "t-req", "sessionId": online_sid, "cols": 80, "rows": 24}
        }),
    )
    .await;
    let opened = recv_until_method(&mut client, "terminal.opened", WAIT)
        .await
        .expect("terminal.opened");
    let req_tid = opened["params"]["terminalId"]
        .as_str()
        .expect("generated terminalId")
        .to_string();
    assert!(req_tid.starts_with("term_"), "generated id: {req_tid}");
    assert_ne!(req_tid, "t-req");
    assert_eq!(opened["params"]["sessionId"], online_sid);
    assert_eq!(opened["params"]["cols"], 80);
    assert_eq!(opened["params"]["rows"], 24);
    let ack = recv_response(&mut client, "req-open-1", WAIT)
        .await
        .expect("terminal.open rpc ack");
    assert!(ack.get("error").is_none(), "unexpected ack error: {ack}");
    assert_eq!(ack["result"]["ok"], true);
    assert_eq!(ack["result"]["terminalId"], req_tid.as_str());
    let runner_open = recv_until_method(&mut runner, "hub.command.terminal_open", WAIT)
        .await
        .expect("runner open cmd");
    assert_eq!(runner_open["params"]["terminalId"], req_tid.as_str());

    // Request-id ack on input (using the server-generated id).
    let data = STANDARD.encode("x");
    send_json(
        &mut client,
        &json!({
            "id": "req-input-1",
            "method": "terminal.input",
            "params": {"terminalId": req_tid, "data": data}
        }),
    )
    .await;
    let input_cmd = recv_until_method(&mut runner, "hub.command.terminal_input", WAIT)
        .await
        .expect("runner input cmd");
    assert_eq!(input_cmd["params"]["terminalId"], req_tid.as_str());
    assert_eq!(input_cmd["params"]["data"], data);
    let ack = recv_response(&mut client, "req-input-1", WAIT)
        .await
        .expect("terminal.input rpc ack");
    assert_eq!(ack["result"]["ok"], true);

    // Unknown method with id -> RPC method_not_found error response.
    send_json(
        &mut client,
        &json!({"id": "req-unknown", "method": "terminal.bogus", "params": {}}),
    )
    .await;
    let resp = recv_response(&mut client, "req-unknown", WAIT)
        .await
        .expect("unknown method response");
    assert_eq!(resp["error"]["code"], "method_not_found");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn terminal_namespace_isolation_with_user_tokens() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping terminal_namespace_isolation_with_user_tokens: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();

    // alice (ns-a), bob (ns-b). Anonymous bootstrap is pinned to "default", so
    // the first user is registered with the admin token to pick ns-a.
    let alice = register_and_login(
        &http,
        &hub,
        "alice",
        "password123",
        "ns-a",
        Some(CLIENT_TOKEN),
    )
    .await;
    let bob = register_and_login(
        &http,
        &hub,
        "bob",
        "password123",
        "ns-b",
        Some(CLIENT_TOKEN),
    )
    .await;

    let mut runner_ns_b = connect_runner_ns(&hub, "m-b", "ns-b").await;
    let session = create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-nsb", "machineId": "m-b", "namespace": "ns-b"}),
    )
    .await;
    let sid = session["id"].as_str().expect("session id");
    assert_eq!(session["namespace"], "ns-b");

    // alice connects with her valid token but targets a ns-b session: the
    // session is reported exactly like a missing one (session_not_found) and
    // nothing reaches the runner.
    let mut alice_ws = connect_terminal_client(&hub, &alice, sid).await;
    send_notification(
        &mut alice_ws,
        "terminal.open",
        json!({"terminalId": "t-cross", "sessionId": sid, "cols": 80, "rows": 24}),
    )
    .await;
    let err = recv_until_method(&mut alice_ws, "terminal.error", WAIT)
        .await
        .expect("cross-namespace terminal.error");
    assert_eq!(err["params"]["code"], "session_not_found");
    let cross_tid = err["params"]["terminalId"].as_str().expect("generated id");
    assert!(cross_tid.starts_with("term_"));
    assert_ne!(cross_tid, "t-cross");
    assert!(
        recv_json(&mut runner_ns_b, QUIET).await.is_none(),
        "cross-namespace open must not reach the runner"
    );

    // alice targeting a nonexistent session gets the same error code.
    send_notification(
        &mut alice_ws,
        "terminal.open",
        json!({"terminalId": "t-none", "sessionId": "no-such-session", "cols": 80, "rows": 24}),
    )
    .await;
    let err = recv_until_method(&mut alice_ws, "terminal.error", WAIT)
        .await
        .expect("missing session terminal.error");
    assert_eq!(err["params"]["code"], "session_not_found");

    // bob (ns-b) authenticates via the Authorization header (no ?token=) and
    // may open a terminal on the ns-b session. Client-chosen id/shell/cwd are
    // ignored; the server generates the id.
    let mut bob_ws = connect_ws(&hub.ws_url("/ws/v1/terminal"), Some(&bob))
        .await
        .expect("connect bob terminal ws");
    send_notification(
        &mut bob_ws,
        "terminal.open",
        json!({
            "terminalId": "t-bob",
            "sessionId": sid,
            "cols": 80,
            "rows": 24,
            "shell": "/bin/sh",
            "cwd": "/etc"
        }),
    )
    .await;
    let open_cmd = recv_until_method(&mut runner_ns_b, "hub.command.terminal_open", WAIT)
        .await
        .expect("runner open cmd for bob");
    let bob_tid = open_cmd["params"]["terminalId"]
        .as_str()
        .expect("generated id")
        .to_string();
    assert!(bob_tid.starts_with("term_"));
    assert_ne!(bob_tid, "t-bob");
    assert_eq!(open_cmd["params"]["sessionId"], sid);
    assert!(open_cmd["params"]["shell"].is_null());
    assert!(open_cmd["params"]["cwd"].is_null());
    let opened = recv_until_method(&mut bob_ws, "terminal.opened", WAIT)
        .await
        .expect("bob terminal.opened");
    assert_eq!(opened["params"]["terminalId"], bob_tid.as_str());
    assert_eq!(opened["params"]["sessionId"], sid);

    // Output from the runner reaches bob.
    let data = STANDARD.encode("yo");
    runner_notify(
        &mut runner_ns_b,
        "runner.terminal_output",
        json!({"terminalId": bob_tid, "data": data}),
    )
    .await;
    let out = recv_until_method(&mut bob_ws, "terminal.output", WAIT)
        .await
        .expect("bob terminal.output");
    assert_eq!(out["params"]["terminalId"], bob_tid.as_str());
    assert_eq!(out["params"]["data"], data);

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn terminal_disconnect_cleanup_for_client_and_runner() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping terminal_disconnect_cleanup_for_client_and_runner: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();

    let mut runner = connect_runner(&hub, "m-disc").await;
    let session = create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-disc", "machineId": "m-disc"}),
    )
    .await;
    let sid = session["id"].as_str().expect("session id");

    // Client 1 opens a terminal and then its connection drops: that is not
    // the page closing the terminal — the PTY stays for a page that comes
    // back (E-10) and the runner is told nothing.
    let mut client1 = connect_terminal_client(&hub, CLIENT_TOKEN, sid).await;
    send_notification(
        &mut client1,
        "terminal.open",
        json!({"sessionId": sid, "cols": 80, "rows": 24}),
    )
    .await;
    let open1 = recv_until_method(&mut runner, "hub.command.terminal_open", WAIT)
        .await
        .expect("open 1");
    let id1 = open1["params"]["terminalId"]
        .as_str()
        .expect("generated id 1")
        .to_string();
    assert!(id1.starts_with("term_"));
    let opened1 = recv_until_method(&mut client1, "terminal.opened", WAIT)
        .await
        .expect("opened 1");
    assert_eq!(opened1["params"]["terminalId"], id1.as_str());

    client1.close(None).await.expect("close client1");
    drop(client1);
    assert!(
        recv_json(&mut runner, QUIET).await.is_none(),
        "a dropped page connection must not close the PTY"
    );

    // Client 2 opens a second terminal (it does not ask to come back, so it
    // gets a new one); then the runner disconnects -> client gets
    // terminal.exit(null) and the registry is cleared.
    let mut client2 = connect_terminal_client(&hub, CLIENT_TOKEN, sid).await;
    send_notification(
        &mut client2,
        "terminal.open",
        json!({"sessionId": sid, "cols": 80, "rows": 24}),
    )
    .await;
    let open2 = recv_until_method(&mut runner, "hub.command.terminal_open", WAIT)
        .await
        .expect("open 2");
    let id2 = open2["params"]["terminalId"]
        .as_str()
        .expect("generated id 2")
        .to_string();
    assert!(id2.starts_with("term_"));
    assert_ne!(id2, id1);
    let opened2 = recv_until_method(&mut client2, "terminal.opened", WAIT)
        .await
        .expect("opened 2");
    assert_eq!(opened2["params"]["terminalId"], id2.as_str());

    runner.close(None).await.expect("close runner");
    drop(runner);
    let exit = recv_until_method(&mut client2, "terminal.exit", WAIT)
        .await
        .expect("runner disconnect -> terminal.exit");
    assert_eq!(exit["params"]["terminalId"], id2.as_str());
    assert!(exit["params"]["exitCode"].is_null());
    assert!(exit["params"]["signal"].is_null());

    // Terminal is gone from the registry.
    send_notification(
        &mut client2,
        "terminal.resize",
        json!({"terminalId": id2, "cols": 100, "rows": 30}),
    )
    .await;
    let err = recv_until_method(&mut client2, "terminal.error", WAIT)
        .await
        .expect("resize after runner disconnect");
    assert_eq!(err["params"]["terminalId"], id2.as_str());
    assert_eq!(err["params"]["code"], "terminal_not_found");

    // A new open while the runner is offline -> runner_unavailable (error
    // carries a server-generated id, never the client's "t3").
    send_notification(
        &mut client2,
        "terminal.open",
        json!({"terminalId": "t3", "sessionId": sid, "cols": 80, "rows": 24}),
    )
    .await;
    let err = recv_until_method(&mut client2, "terminal.error", WAIT)
        .await
        .expect("open after runner disconnect");
    assert_eq!(err["params"]["code"], "runner_unavailable");
    let t3_tid = err["params"]["terminalId"].as_str().expect("generated id");
    assert!(t3_tid.starts_with("term_"));
    assert_ne!(t3_tid, "t3");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn terminal_runner_error_is_forwarded_and_cleans_registry() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping terminal_runner_error_is_forwarded_and_cleans_registry: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();

    let mut runner = connect_runner(&hub, "m-err").await;
    let session = create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-err", "machineId": "m-err"}),
    )
    .await;
    let sid = session["id"].as_str().expect("session id");
    let mut client = connect_terminal_client(&hub, CLIENT_TOKEN, sid).await;

    send_notification(
        &mut client,
        "terminal.open",
        json!({"terminalId": "t-err", "sessionId": sid, "cols": 80, "rows": 24}),
    )
    .await;
    let open_cmd = recv_until_method(&mut runner, "hub.command.terminal_open", WAIT)
        .await
        .expect("runner open cmd");
    let id_err = open_cmd["params"]["terminalId"]
        .as_str()
        .expect("generated id")
        .to_string();
    assert!(id_err.starts_with("term_"));
    assert_ne!(id_err, "t-err");
    let opened = recv_until_method(&mut client, "terminal.opened", WAIT)
        .await
        .expect("terminal.opened");
    assert_eq!(opened["params"]["terminalId"], id_err.as_str());

    // runner.terminal_error (e.g. spawn failure) -> terminal.error terminal_failed.
    runner_notify(
        &mut runner,
        "runner.terminal_error",
        json!({"terminalId": id_err, "message": "spawn shell failed: no such file"}),
    )
    .await;
    let err = recv_until_method(&mut client, "terminal.error", WAIT)
        .await
        .expect("terminal.error terminal_failed");
    assert_eq!(err["params"]["terminalId"], id_err.as_str());
    assert_eq!(err["params"]["code"], "terminal_failed");
    assert_eq!(err["params"]["message"], "spawn shell failed: no such file");

    // Registry cleaned: subsequent input -> terminal_not_found.
    let data = STANDARD.encode("x");
    send_notification(
        &mut client,
        "terminal.input",
        json!({"terminalId": id_err, "data": data}),
    )
    .await;
    let err = recv_until_method(&mut client, "terminal.error", WAIT)
        .await
        .expect("terminal_not_found after runner error");
    assert_eq!(err["params"]["code"], "terminal_not_found");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn terminal_open_uses_server_configured_shell() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping terminal_open_uses_server_configured_shell: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let mut config = test_config(None);
    config.terminal_shell = Some("/bin/zsh".to_string());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with terminal shell");
    let http = Client::new();

    let mut runner = connect_runner(&hub, "m-shell").await;
    let session = create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-shell", "machineId": "m-shell", "cwd": "/srv/session"}),
    )
    .await;
    let sid = session["id"].as_str().expect("session id");
    let mut client = connect_terminal_client(&hub, CLIENT_TOKEN, sid).await;

    send_notification(
        &mut client,
        "terminal.open",
        json!({
            "terminalId": "client-id",
            "sessionId": sid,
            "cols": 80,
            "rows": 24,
            "shell": "/bin/sh",
            "cwd": "/etc"
        }),
    )
    .await;
    let open_cmd = recv_until_method(&mut runner, "hub.command.terminal_open", WAIT)
        .await
        .expect("runner open cmd");
    let tid = open_cmd["params"]["terminalId"]
        .as_str()
        .expect("generated id")
        .to_string();
    assert!(tid.starts_with("term_"));
    assert_ne!(tid, "client-id");
    // Server-configured shell wins over the client-supplied "/bin/sh".
    assert_eq!(open_cmd["params"]["shell"], "/bin/zsh");
    // Session cwd wins over the client-supplied "/etc".
    assert_eq!(open_cmd["params"]["cwd"], "/srv/session");

    let opened = recv_until_method(&mut client, "terminal.opened", WAIT)
        .await
        .expect("terminal.opened");
    assert_eq!(opened["params"]["terminalId"], tid.as_str());
    assert_eq!(opened["params"]["shell"], "/bin/zsh");

    hub.abort();
    db.cleanup().await;
}

async fn open_terminal_ok(client: &mut Ws, runner: &mut Ws, session_id: &str) -> String {
    send_notification(
        client,
        "terminal.open",
        json!({"sessionId": session_id, "cols": 80, "rows": 24}),
    )
    .await;
    let opened = recv_until_method(client, "terminal.opened", WAIT)
        .await
        .expect("terminal.opened");
    let tid = opened["params"]["terminalId"]
        .as_str()
        .expect("terminalId")
        .to_string();
    let cmd = recv_until_method(runner, "hub.command.terminal_open", WAIT)
        .await
        .expect("hub.command.terminal_open");
    assert_eq!(cmd["params"]["terminalId"], tid.as_str());
    tid
}

async fn open_terminal_error(
    client: &mut Ws,
    runner: &mut Ws,
    session_id: &str,
) -> (String, String) {
    send_notification(
        client,
        "terminal.open",
        json!({"sessionId": session_id, "cols": 80, "rows": 24}),
    )
    .await;
    let err = recv_until_method(client, "terminal.error", WAIT)
        .await
        .expect("terminal.error");
    assert!(
        recv_json(runner, QUIET).await.is_none(),
        "an over-limit terminal.open must not reach the runner"
    );
    (
        err["params"]["code"].as_str().unwrap_or("").to_string(),
        err["params"]["message"].as_str().unwrap_or("").to_string(),
    )
}

/// What a `terminal.output` frame carried, as text.
fn output_text(frame: &Value) -> String {
    String::from_utf8(
        STANDARD
            .decode(frame["params"]["data"].as_str().expect("base64 data"))
            .expect("decoded"),
    )
    .expect("utf-8 output")
}

#[tokio::test]
async fn a_page_that_comes_back_finds_its_terminal_with_what_it_missed() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping a_page_that_comes_back_finds_its_terminal_with_what_it_missed: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let mut config = test_config(None);
    // Only the detached timeout closes here (the idle sweeper is off).
    config.terminal_idle_timeout_ms = 0;
    config.terminal_detached_timeout_ms = 400;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with a short detached timeout");
    let http = Client::new();
    let mut runner = connect_runner(&hub, "m-back").await;
    let session = create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-back", "machineId": "m-back"}),
    )
    .await;
    let sid = session["id"].as_str().expect("session id").to_string();
    let says = |text: &str| STANDARD.encode(text);

    // A page opens a terminal, the terminal writes, and the page's connection
    // drops without closing it.
    let mut page1 = connect_terminal_client(&hub, CLIENT_TOKEN, &sid).await;
    let tid = open_terminal_ok(&mut page1, &mut runner, &sid).await;
    runner_notify(
        &mut runner,
        "runner.terminal_output",
        json!({"terminalId": tid, "data": says("before the drop\n")}),
    )
    .await;
    let live = recv_until_method(&mut page1, "terminal.output", WAIT)
        .await
        .expect("output while attached");
    assert_eq!(output_text(&live), "before the drop\n");
    page1.close(None).await.expect("close page1");
    drop(page1);
    // While nobody is attached the terminal goes on writing: kept, not lost.
    runner_notify(
        &mut runner,
        "runner.terminal_output",
        json!({"terminalId": tid, "data": says("while away\n")}),
    )
    .await;
    assert!(
        recv_json(&mut runner, QUIET).await.is_none(),
        "the PTY is not closed while nobody is attached"
    );

    // The page comes back: the same terminal, at the size it asks for now,
    // and what it missed, oldest first, then live again.
    let mut page2 = connect_terminal_client(&hub, CLIENT_TOKEN, &sid).await;
    send_notification(
        &mut page2,
        "terminal.open",
        json!({"sessionId": sid, "cols": 100, "rows": 30, "reattach": true}),
    )
    .await;
    let opened = recv_until_method(&mut page2, "terminal.opened", WAIT)
        .await
        .expect("terminal.opened");
    assert_eq!(opened["params"]["terminalId"], tid.as_str());
    assert_eq!(opened["params"]["reattached"], true);
    assert_eq!(opened["params"]["cols"], 100);
    assert_eq!(opened["params"]["rows"], 30);
    let resize = recv_until_method(&mut runner, "hub.command.terminal_resize", WAIT)
        .await
        .expect("the PTY takes the page's size");
    assert_eq!(resize["params"]["terminalId"], tid.as_str());
    assert_eq!(resize["params"]["cols"], 100);
    // The ring is bytes, not frames: what was missed comes back as a stream.
    let replay = recv_until_method(&mut page2, "terminal.output", WAIT)
        .await
        .expect("replayed output");
    assert_eq!(output_text(&replay), "before the drop\nwhile away\n");
    assert!(
        recv_json(&mut page2, QUIET)
            .await
            .is_none_or(|frame| frame["method"] != "terminal.output"),
        "nothing else to replay"
    );
    runner_notify(
        &mut runner,
        "runner.terminal_output",
        json!({"terminalId": tid, "data": says("live again\n")}),
    )
    .await;
    let again = recv_until_method(&mut page2, "terminal.output", WAIT)
        .await
        .expect("live output after coming back");
    assert_eq!(output_text(&again), "live again\n");
    send_notification(
        &mut page2,
        "terminal.input",
        json!({"terminalId": tid, "data": says("x")}),
    )
    .await;
    let input = recv_until_method(&mut runner, "hub.command.terminal_input", WAIT)
        .await
        .expect("the page that came back may write");
    assert_eq!(input["params"]["terminalId"], tid.as_str());

    // Another page asking to come back is not handed a terminal in use: it
    // gets a new one, and is told so.
    let mut page3 = connect_terminal_client(&hub, CLIENT_TOKEN, &sid).await;
    send_notification(
        &mut page3,
        "terminal.open",
        json!({"sessionId": sid, "cols": 80, "rows": 24, "reattach": true}),
    )
    .await;
    let opened3 = recv_until_method(&mut page3, "terminal.opened", WAIT)
        .await
        .expect("terminal.opened for page3");
    assert_eq!(opened3["params"]["reattached"], false);
    let fresh = opened3["params"]["terminalId"]
        .as_str()
        .expect("a new id")
        .to_string();
    assert_ne!(fresh, tid);
    let open3 = recv_until_method(&mut runner, "hub.command.terminal_open", WAIT)
        .await
        .expect("a new PTY");
    assert_eq!(open3["params"]["terminalId"], fresh.as_str());
    // Closing it explicitly is the page's to do, and reaches the runner.
    send_notification(&mut page3, "terminal.close", json!({"terminalId": fresh})).await;
    recv_until_method(&mut page3, "terminal.exit", WAIT)
        .await
        .expect("terminal.exit for the closed one");
    let close3 = recv_until_method(&mut runner, "hub.command.terminal_close", WAIT)
        .await
        .expect("an explicit close reaches the runner");
    assert_eq!(close3["params"]["terminalId"], fresh.as_str());

    // page2 drops and nobody comes back within the detached timeout: the
    // terminal is closed, and a page asking later gets a new one.
    page2.close(None).await.expect("close page2");
    drop(page2);
    let close = recv_until_method(&mut runner, "hub.command.terminal_close", WAIT * 4)
        .await
        .expect("closed after the detached timeout");
    assert_eq!(close["params"]["terminalId"], tid.as_str());
    let mut page4 = connect_terminal_client(&hub, CLIENT_TOKEN, &sid).await;
    send_notification(
        &mut page4,
        "terminal.open",
        json!({"sessionId": sid, "cols": 80, "rows": 24, "reattach": true}),
    )
    .await;
    let opened4 = recv_until_method(&mut page4, "terminal.opened", WAIT)
        .await
        .expect("terminal.opened for page4");
    assert_eq!(opened4["params"]["reattached"], false);
    assert!(
        recv_json(&mut page4, QUIET)
            .await
            .is_none_or(|frame| frame["method"] != "terminal.output"),
        "a new terminal has nothing to replay"
    );

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn only_the_caller_that_opened_a_terminal_comes_back_to_it() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping only_the_caller_that_opened_a_terminal_comes_back_to_it: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();
    let bob = register_and_login(
        &http,
        &hub,
        "bob",
        "password123",
        "ns-b",
        Some(CLIENT_TOKEN),
    )
    .await;
    let mut runner = connect_runner_ns(&hub, "m-own", "ns-b").await;
    let session = create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-own", "machineId": "m-own", "namespace": "ns-b"}),
    )
    .await;
    let sid = session["id"].as_str().expect("session id").to_string();

    // Bob opens a terminal on the session and his connection drops.
    let mut bob_ws = connect_terminal_client(&hub, &bob, &sid).await;
    let bobs = open_terminal_ok(&mut bob_ws, &mut runner, &sid).await;
    bob_ws.close(None).await.expect("close bob");
    drop(bob_ws);

    // The admin token reaches the same session, but it is another caller:
    // asking to come back gets a terminal of its own, never Bob's.
    let mut admin_ws = connect_terminal_client(&hub, CLIENT_TOKEN, &sid).await;
    send_notification(
        &mut admin_ws,
        "terminal.open",
        json!({"sessionId": sid, "cols": 80, "rows": 24, "reattach": true}),
    )
    .await;
    let opened = recv_until_method(&mut admin_ws, "terminal.opened", WAIT)
        .await
        .expect("terminal.opened for the admin");
    assert_eq!(opened["params"]["reattached"], false);
    assert_ne!(opened["params"]["terminalId"], bobs.as_str());
    recv_until_method(&mut runner, "hub.command.terminal_open", WAIT)
        .await
        .expect("a new PTY for the admin");

    // Bob himself, on a new connection, comes back to his terminal.
    let mut bob_ws2 = connect_terminal_client(&hub, &bob, &sid).await;
    send_notification(
        &mut bob_ws2,
        "terminal.open",
        json!({"sessionId": sid, "cols": 80, "rows": 24, "reattach": true}),
    )
    .await;
    let opened = recv_until_method(&mut bob_ws2, "terminal.opened", WAIT)
        .await
        .expect("terminal.opened for Bob again");
    assert_eq!(opened["params"]["reattached"], true);
    assert_eq!(opened["params"]["terminalId"], bobs.as_str());
    let resize = recv_until_method(&mut runner, "hub.command.terminal_resize", WAIT)
        .await
        .expect("the PTY takes the page's size again");
    assert_eq!(resize["params"]["terminalId"], bobs.as_str());
    assert!(
        recv_json(&mut runner, QUIET).await.is_none(),
        "coming back opens no PTY"
    );

    // A second user of the same namespace is another caller too.
    let carol = register_and_login(
        &http,
        &hub,
        "carol",
        "password123",
        "ns-b",
        Some(CLIENT_TOKEN),
    )
    .await;
    bob_ws2.close(None).await.expect("close bob again");
    drop(bob_ws2);
    let mut carol_ws = connect_terminal_client(&hub, &carol, &sid).await;
    send_notification(
        &mut carol_ws,
        "terminal.open",
        json!({"sessionId": sid, "cols": 80, "rows": 24, "reattach": true}),
    )
    .await;
    let opened = recv_until_method(&mut carol_ws, "terminal.opened", WAIT)
        .await
        .expect("terminal.opened for Carol");
    assert_eq!(opened["params"]["reattached"], false);
    assert_ne!(opened["params"]["terminalId"], bobs.as_str());

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn terminal_limits_enforced_per_connection_session_and_machine() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping terminal_limits_enforced_per_connection_session_and_machine: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let mut config = test_config(None);
    config.terminal_max_per_conn = 2;
    config.terminal_max_per_session = 3;
    config.terminal_max_per_machine = 4;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with terminal limits");
    let http = Client::new();
    let mut runner = connect_runner(&hub, "m-lim").await;

    let mut sids = Vec::new();
    for id in ["sess-lim-1", "sess-lim-2", "sess-lim-3"] {
        let session =
            create_session(&http, &hub, json!({"sessionId": id, "machineId": "m-lim"})).await;
        sids.push(session["id"].as_str().unwrap().to_string());
    }
    let s1 = sids[0].clone();
    let s2 = sids[1].clone();
    let s3 = sids[2].clone();

    let mut conn_a = connect_terminal_client(&hub, CLIENT_TOKEN, &s1).await;
    open_terminal_ok(&mut conn_a, &mut runner, &s1).await;
    open_terminal_ok(&mut conn_a, &mut runner, &s1).await;
    // Per-connection cap (2) reached: the 3rd open is refused before the runner.
    let (code, message) = open_terminal_error(&mut conn_a, &mut runner, &s1).await;
    assert_eq!(code, "too_many_terminals");
    assert!(message.contains("per connection"), "{message}");

    // Per-session cap (3): conn_b's 1st open is the session's 3rd terminal...
    let mut conn_b = connect_terminal_client(&hub, CLIENT_TOKEN, &s1).await;
    open_terminal_ok(&mut conn_b, &mut runner, &s1).await;
    // ...and its 2nd open is refused by the session cap.
    let (code, message) = open_terminal_error(&mut conn_b, &mut runner, &s1).await;
    assert_eq!(code, "too_many_terminals");
    assert!(message.contains("per session"), "{message}");

    // Per-machine cap (4): conn_c opens s2 (machine total -> 4), then s3 fails.
    let mut conn_c = connect_terminal_client(&hub, CLIENT_TOKEN, &s3).await;
    open_terminal_ok(&mut conn_c, &mut runner, &s2).await;
    let (code, message) = open_terminal_error(&mut conn_c, &mut runner, &s3).await;
    assert_eq!(code, "too_many_terminals");
    assert!(message.contains("per machine"), "{message}");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn terminal_idle_timeout_closes_inactive_and_input_keeps_alive() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping terminal_idle_timeout_closes_inactive_and_input_keeps_alive: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let mut config = test_config(None);
    config.terminal_idle_timeout_ms = 200;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with short idle timeout");
    let http = Client::new();

    let mut runner = connect_runner(&hub, "m-idle").await;
    let session = create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-idle", "machineId": "m-idle"}),
    )
    .await;
    let sid = session["id"].as_str().unwrap().to_string();
    let mut client = connect_terminal_client(&hub, CLIENT_TOKEN, &sid).await;

    // Idle terminal: closed by the sweeper, runner told close, client gets exit null.
    let tid_idle = open_terminal_ok(&mut client, &mut runner, &sid).await;
    let exit = recv_until_method(&mut client, "terminal.exit", WAIT)
        .await
        .expect("idle terminal.exit");
    assert_eq!(exit["params"]["terminalId"], tid_idle.as_str());
    assert!(exit["params"]["exitCode"].is_null());
    assert!(exit["params"]["signal"].is_null());
    let close = recv_until_method(&mut runner, "hub.command.terminal_close", WAIT)
        .await
        .expect("hub.command.terminal_close for idle terminal");
    assert_eq!(close["params"]["terminalId"], tid_idle.as_str());

    // Active terminal: input refreshes last_activity so it survives past the
    // timeout, then is reaped once input stops.
    let tid_active = open_terminal_ok(&mut client, &mut runner, &sid).await;
    let data = STANDARD.encode("x");
    for _ in 0..10 {
        tokio::time::sleep(Duration::from_millis(35)).await;
        send_notification(
            &mut client,
            "terminal.input",
            json!({"terminalId": tid_active, "data": data}),
        )
        .await;
        let cmd = recv_until_method(&mut runner, "hub.command.terminal_input", WAIT)
            .await
            .expect("hub.command.terminal_input");
        assert_eq!(cmd["params"]["terminalId"], tid_active.as_str());
        if let Some(frame) = recv_json(&mut client, Duration::from_millis(5)).await {
            assert_ne!(
                frame["method"], "terminal.exit",
                "active terminal was reaped: {frame}"
            );
        }
    }
    let exit = recv_until_method(&mut client, "terminal.exit", WAIT)
        .await
        .expect("idle terminal.exit after input stops");
    assert_eq!(exit["params"]["terminalId"], tid_active.as_str());
    assert!(exit["params"]["exitCode"].is_null());

    hub.abort();
    db.cleanup().await;
}
