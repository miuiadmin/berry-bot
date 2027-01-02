//! Berry 2.2 `2.2-W2-01`: `machine_local_read` through the Hub MCP gateway —
//! directory / files / git_diff reads over the runner's `hub.local` channel,
//! session/machine scoping, approval, and credential denials. Skipped when
//! `BERRY_TEST_MYSQL_URL` is unset.

mod common;

use std::time::Duration;

use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(2);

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
                "capabilities": {"test": true, "localReads": true, "agents": ["claude"]},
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

async fn create_session(http: &Client, hub: &Hub, body: Value) {
    let (status, created) = http_json(
        http,
        "POST",
        &hub.url("/api/v1/sessions"),
        Some(CLIENT_TOKEN),
        Some(&body),
    )
    .await;
    assert_eq!(status, 200, "{created}");
}

async fn approve(http: &Client, hub: &Hub, session_id: &str) {
    let (status, granted) = http_json(
        http,
        "POST",
        &hub.url("/api/v1/mcp/approvals"),
        Some(CLIENT_TOKEN),
        Some(&json!({
            "sessionId": session_id,
            "toolName": "machine_local_read",
        })),
    )
    .await;
    assert_eq!(status, 201, "{granted}");
}

fn spawn_mcp_call(
    hub: &Hub,
    token: &str,
    id: i64,
    session_id: Option<&str>,
    args: Value,
) -> tokio::task::JoinHandle<(u16, Value)> {
    let base = hub.http_base.clone();
    let token = token.to_string();
    let mut params = json!({"name": "machine_local_read", "arguments": args});
    if let Some(session_id) = session_id {
        params["sessionId"] = json!(session_id);
    }
    tokio::spawn(async move {
        let body = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": params,
        });
        let response = Client::new()
            .post(format!("{base}/api/v1/mcp"))
            .bearer_auth(token)
            .json(&body)
            .send()
            .await
            .expect("mcp request");
        let status = response.status().as_u16();
        let value: Value = response.json().await.expect("mcp body");
        (status, value)
    })
}

async fn call_mcp(hub: &Hub, token: &str, id: i64, session_id: Option<&str>, args: Value) -> Value {
    let (status, response) = spawn_mcp_call(hub, token, id, session_id, args)
        .await
        .expect("join mcp call");
    assert_eq!(status, 200, "{response}");
    response
}

async fn expect_local_request(
    runner: &mut Ws,
    asking: tokio::task::JoinHandle<(u16, Value)>,
    op: &str,
    result: Value,
) -> (Value, Value) {
    let frame = recv_json(runner, WAIT).await.expect("hub.local frame");
    assert_eq!(frame["method"], "hub.local", "{frame}");
    assert_eq!(frame["params"]["op"], op, "{frame}");
    send_json(runner, &json!({"id": frame["id"], "result": result})).await;
    let (status, response) = asking.await.expect("join mcp call");
    assert_eq!(status, 200, "{response}");
    assert!(response.get("error").is_none(), "{response}");
    (frame, response)
}

async fn expect_local_error(
    runner: &mut Ws,
    asking: tokio::task::JoinHandle<(u16, Value)>,
    op: &str,
    code: &str,
    message: &str,
) -> Value {
    let frame = recv_json(runner, WAIT).await.expect("hub.local frame");
    assert_eq!(frame["method"], "hub.local", "{frame}");
    assert_eq!(frame["params"]["op"], op, "{frame}");
    send_json(
        runner,
        &json!({"id": frame["id"], "error": {"code": code, "message": message}}),
    )
    .await;
    let (status, response) = asking.await.expect("join mcp call");
    assert_eq!(status, 200, "{response}");
    assert_eq!(response["error"]["data"]["errorCode"], code, "{response}");
    response
}

#[tokio::test]
async fn machine_local_read_reads_directory_files_and_git_diff_through_hub_local() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();
    let mut runner = connect_local_runner(&hub, "m-local").await;
    let sid = "sess-local-read";
    create_session(
        &http,
        &hub,
        json!({"sessionId": sid, "machineId": "m-local", "agent": "claude", "cwd": "/ws/proj"}),
    )
    .await;

    // No server-side approval -> the tool is gated.
    let unapproved = call_mcp(
        &hub,
        CLIENT_TOKEN,
        1,
        Some(sid),
        json!({"kind": "directory"}),
    )
    .await;
    assert_eq!(
        unapproved["error"]["data"]["errorCode"], "approval_required",
        "{unapproved}"
    );

    // directory: no path defaults to the session's cwd.
    approve(&http, &hub, sid).await;
    let asking = spawn_mcp_call(
        &hub,
        CLIENT_TOKEN,
        2,
        Some(sid),
        json!({"kind": "directory"}),
    );
    let (frame, response) = expect_local_request(
        &mut runner,
        asking,
        "listDirectory",
        json!({"entries": [{"name": "src", "path": "/ws/proj/src", "isDir": true}]}),
    )
    .await;
    assert_eq!(frame["params"]["sessionId"], sid);
    assert_eq!(frame["params"]["cwd"], "/ws/proj");
    assert_eq!(frame["params"]["agent"], "claude");
    assert_eq!(frame["params"]["path"], "/ws/proj");
    let structured = &response["result"]["structuredContent"];
    assert_eq!(structured["kind"], "directory");
    assert_eq!(structured["machineId"], "m-local");
    assert_eq!(structured["sessionId"], sid);
    assert_eq!(structured["path"], "/ws/proj");
    assert_eq!(structured["entries"][0]["name"], "src");
    assert!(
        response["result"]["content"][0]["text"]
            .as_str()
            .is_some_and(|text| text.contains("\"entries\"")),
        "{response}"
    );

    // files with a path reads that file through the runner's blacklisted read.
    approve(&http, &hub, sid).await;
    let asking = spawn_mcp_call(
        &hub,
        CLIENT_TOKEN,
        3,
        Some(sid),
        json!({"kind": "files", "path": "src/main.rs"}),
    );
    let (frame, response) = expect_local_request(
        &mut runner,
        asking,
        "readFile",
        json!({"file": {
            "path": "/ws/proj/src/main.rs",
            "size": 12,
            "truncated": false,
            "encoding": "utf-8",
            "content": "let x = 1;\n"
        }}),
    )
    .await;
    assert_eq!(frame["params"]["path"], "src/main.rs");
    let structured = &response["result"]["structuredContent"];
    assert_eq!(structured["kind"], "files");
    assert_eq!(structured["path"], "src/main.rs");
    assert_eq!(structured["file"]["content"], "let x = 1;\n");

    // files without a path lists workspace paths through searchFiles.
    approve(&http, &hub, sid).await;
    let asking = spawn_mcp_call(
        &hub,
        CLIENT_TOKEN,
        4,
        Some(sid),
        json!({"kind": "files", "query": "main"}),
    );
    let (frame, response) = expect_local_request(
        &mut runner,
        asking,
        "searchFiles",
        json!({"paths": ["/ws/proj/src/main.rs"]}),
    )
    .await;
    assert_eq!(frame["params"]["query"], "main");
    let structured = &response["result"]["structuredContent"];
    assert_eq!(structured["files"][0], "/ws/proj/src/main.rs");
    assert_eq!(structured["paths"][0], "/ws/proj/src/main.rs");

    // git_diff with a path asks for that file's unified diff.
    approve(&http, &hub, sid).await;
    let asking = spawn_mcp_call(
        &hub,
        CLIENT_TOKEN,
        5,
        Some(sid),
        json!({"kind": "git_diff", "path": "src/main.rs", "staged": true}),
    );
    let (frame, response) = expect_local_request(
        &mut runner,
        asking,
        "gitDiffFile",
        json!({"git": {"files": [], "diff": "@@ -1 +1 @@\n-old\n+new\n"}}),
    )
    .await;
    assert_eq!(frame["params"]["path"], "src/main.rs");
    assert_eq!(frame["params"]["staged"], true);
    let structured = &response["result"]["structuredContent"];
    assert_eq!(structured["kind"], "git_diff");
    assert_eq!(structured["path"], "src/main.rs");
    assert_eq!(structured["git"]["diff"], "@@ -1 +1 @@\n-old\n+new\n");
    assert_eq!(structured["diff"], "@@ -1 +1 @@\n-old\n+new\n");

    // git_diff without a path returns the working tree's numstat output.
    approve(&http, &hub, sid).await;
    let asking = spawn_mcp_call(
        &hub,
        CLIENT_TOKEN,
        6,
        Some(sid),
        json!({"kind": "git_diff"}),
    );
    let (frame, response) = expect_local_request(
        &mut runner,
        asking,
        "gitDiffNumstat",
        json!({"git": {"files": [], "output": "1\t0\tsrc/main.rs\n"}}),
    )
    .await;
    assert_eq!(frame["params"]["staged"], false);
    let structured = &response["result"]["structuredContent"];
    assert_eq!(structured["output"], "1\t0\tsrc/main.rs\n");
    assert_eq!(structured["git"]["output"], "1\t0\tsrc/main.rs\n");

    // The CLI-First `/api/v1/tools/call` surface answers the same tool, with
    // the approval bound to the exact args hash.
    let call_args = json!({"kind": "directory", "path": "/ws/proj"});
    let (status, pending) = http_json(
        &http,
        "POST",
        &hub.url("/api/v1/tools/call"),
        Some(CLIENT_TOKEN),
        Some(&json!({
            "tool": "machine_local_read",
            "sessionId": sid,
            "args": call_args,
        })),
    )
    .await;
    assert_eq!(status, 202, "{pending}");
    assert_eq!(pending["status"], "pending_approval");
    let args_sha = pending["argsSha256"].as_str().unwrap().to_string();
    let (status, granted) = http_json(
        &http,
        "POST",
        &hub.url("/api/v1/mcp/approvals"),
        Some(CLIENT_TOKEN),
        Some(&json!({
            "sessionId": sid,
            "toolName": "machine_local_read",
            "argsSha256": args_sha,
        })),
    )
    .await;
    assert_eq!(status, 201, "{granted}");
    let calling = tokio::spawn({
        let base = hub.http_base.clone();
        async move {
            let response = Client::new()
                .post(format!("{base}/api/v1/tools/call"))
                .bearer_auth(CLIENT_TOKEN)
                .json(&json!({
                    "tool": "machine_local_read",
                    "sessionId": sid,
                    "args": {"kind": "directory", "path": "/ws/proj"},
                }))
                .send()
                .await
                .expect("tools/call request");
            let status = response.status().as_u16();
            let body: Value = response.json().await.expect("tools/call body");
            (status, body)
        }
    });
    let frame = recv_json(&mut runner, WAIT).await.expect("hub.local frame");
    assert_eq!(frame["method"], "hub.local", "{frame}");
    assert_eq!(frame["params"]["op"], "listDirectory", "{frame}");
    send_json(
        &mut runner,
        &json!({"id": frame["id"], "result": {"entries": []}}),
    )
    .await;
    let (status, called) = calling.await.expect("join tools/call");
    assert_eq!(status, 200, "{called}");
    assert_eq!(called["status"], "ok", "{called}");
    assert_eq!(
        called["result"]["structuredContent"]["kind"], "directory",
        "{called}"
    );
    assert_eq!(
        called["result"]["structuredContent"]["sessionId"], sid,
        "{called}"
    );

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn machine_local_read_enforces_scope_prefix_and_credential_errors() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();
    let mut runner = connect_local_runner(&hub, "m-local").await;
    let sid = "sess-local-scope";
    create_session(
        &http,
        &hub,
        json!({"sessionId": sid, "machineId": "m-local", "agent": "claude", "cwd": "/ws/proj"}),
    )
    .await;
    create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-peer-read", "machineId": "m-local", "agent": "claude", "cwd": "/ws/peer"}),
    )
    .await;

    // A session with no machine is refused with machine_unbound (no runner call).
    create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-unbound", "agent": "claude"}),
    )
    .await;
    approve(&http, &hub, "sess-unbound").await;
    let response = call_mcp(
        &hub,
        CLIENT_TOKEN,
        20,
        Some("sess-unbound"),
        json!({"kind": "directory", "path": "/ws/proj"}),
    )
    .await;
    assert_eq!(
        response["error"]["data"]["errorCode"], "machine_unbound",
        "{response}"
    );

    // A machine whose runner predates hub.local answers method_not_found.
    let _old_runner = connect_runner(&hub, "m-old").await;
    create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-old-runner", "machineId": "m-old", "agent": "claude", "cwd": "/ws"}),
    )
    .await;
    approve(&http, &hub, "sess-old-runner").await;
    let response = call_mcp(
        &hub,
        CLIENT_TOKEN,
        21,
        Some("sess-old-runner"),
        json!({"kind": "directory"}),
    )
    .await;
    assert_eq!(
        response["error"]["data"]["errorCode"], "method_not_found",
        "{response}"
    );

    // An offline machine is runner_unavailable.
    db.store
        .upsert_machine(berry_store::NewMachine {
            id: "m-offline".to_string(),
            namespace: Some("default".to_string()),
            name: None,
            runner_version: None,
            capabilities: None,
            online: false,
        })
        .await
        .unwrap();
    create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-offline", "machineId": "m-offline", "agent": "claude", "cwd": "/ws"}),
    )
    .await;
    approve(&http, &hub, "sess-offline").await;
    let response = call_mcp(
        &hub,
        CLIENT_TOKEN,
        22,
        Some("sess-offline"),
        json!({"kind": "directory"}),
    )
    .await;
    assert_eq!(
        response["error"]["data"]["errorCode"], "runner_unavailable",
        "{response}"
    );

    // A credential read is refused by the runner's blacklist and nothing of
    // the file leaks back through the hub.
    approve(&http, &hub, sid).await;
    let asking = spawn_mcp_call(
        &hub,
        CLIENT_TOKEN,
        23,
        Some(sid),
        json!({"kind": "files", "path": ".ssh/id_ed25519"}),
    );
    let denied = expect_local_error(
        &mut runner,
        asking,
        "readFile",
        "permission_denied",
        "/Users/x/.ssh/id_ed25519 is in a protected credential/sensitive location",
    )
    .await;
    assert!(denied.get("result").is_none(), "{denied}");
    let text = serde_json::to_string(&denied).unwrap();
    assert!(!text.contains("PRIVATE KEY"), "{text}");

    // sessionIdPrefix inspects another session of the same namespace.
    approve(&http, &hub, sid).await;
    let asking = spawn_mcp_call(
        &hub,
        CLIENT_TOKEN,
        24,
        Some(sid),
        json!({"kind": "directory", "sessionIdPrefix": "sess-peer"}),
    );
    let (frame, response) =
        expect_local_request(&mut runner, asking, "listDirectory", json!({"entries": []})).await;
    assert_eq!(frame["params"]["sessionId"], "sess-peer-read");
    assert_eq!(frame["params"]["path"], "/ws/peer");
    assert_eq!(
        response["result"]["structuredContent"]["sessionId"],
        "sess-peer-read"
    );

    // Ambiguous prefix stays ambiguous.
    create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-amb-one", "machineId": "m-local", "agent": "claude"}),
    )
    .await;
    create_session(
        &http,
        &hub,
        json!({"sessionId": "sess-amb-two", "machineId": "m-local", "agent": "claude"}),
    )
    .await;
    approve(&http, &hub, sid).await;
    let response = call_mcp(
        &hub,
        CLIENT_TOKEN,
        25,
        Some(sid),
        json!({"kind": "directory", "sessionIdPrefix": "sess-amb"}),
    )
    .await;
    assert_eq!(
        response["error"]["data"]["errorCode"], "ambiguous_prefix",
        "{response}"
    );

    // A session token scoped to namespace "default" cannot name another
    // namespace's session through sessionIdPrefix (reported as not found).
    create_session(
        &http,
        &hub,
        json!({
            "sessionId": "sess-other-namespace",
            "namespace": "other",
            "machineId": "m-other",
            "agent": "claude",
            "cwd": "/ws/other"
        }),
    )
    .await;
    let session_tok = "tok_machine_local_read_scope";
    db.store
        .create_auth_token(
            "session",
            sid,
            Some("default"),
            &berry_hub::auth::sha256_hex(session_tok),
            berry_hub::auth::SESSION_TOOLS_SCOPES,
            None,
        )
        .await
        .unwrap();
    approve(&http, &hub, sid).await;
    let response = call_mcp(
        &hub,
        session_tok,
        26,
        None,
        json!({"kind": "directory", "sessionIdPrefix": "sess-other-namespace"}),
    )
    .await;
    assert_eq!(
        response["error"]["data"]["errorCode"], "session_not_found",
        "{response}"
    );

    // An unknown kind is an invalid request, never a silent machine probe.
    approve(&http, &hub, sid).await;
    let response = call_mcp(
        &hub,
        CLIENT_TOKEN,
        27,
        Some(sid),
        json!({"kind": "secrets"}),
    )
    .await;
    assert_eq!(
        response["error"]["data"]["errorCode"], "invalid_kind",
        "{response}"
    );

    hub.abort();
    db.cleanup().await;
}
