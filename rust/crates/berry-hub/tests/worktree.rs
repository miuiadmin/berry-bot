//! `2.1-W1-05` / `RC-M7`: `POST /api/v1/sessions` with
//! `workspace: {type: "worktree", nameHint?}` provisions a sibling Git worktree
//! through the machine's runner and stores it as the session's cwd +
//! `metadata.worktree`, then states it with every prompt (`session.worktree`).
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use std::time::Duration;

use berry_store::NewMachine;
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(2);

async fn json_response(resp: reqwest::Response) -> (u16, Value) {
    let status = resp.status().as_u16();
    let value = resp.json().await.expect("JSON response body");
    (status, value)
}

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
                "capabilities": {
                    "test": true,
                    "localReads": true,
                    "agents": ["claude", "cursor"]
                },
                "namespace": "default"
            }
        }),
    )
    .await;
    let resp = recv_response(&mut ws, "h1", WAIT)
        .await
        .expect("runner.hello response");
    assert!(resp.is_null() || resp.get("error").is_none(), "{resp:?}");
    ws
}

#[tokio::test]
async fn worktree_workspace_provisions_on_the_machine_and_states_it_with_prompts() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let mut runner = connect_local_runner(&hub, "m-wt").await;

    let base = hub.http_base.clone();
    let making = tokio::spawn(async move {
        let resp = Client::new()
            .post(format!("{base}/api/v1/sessions"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({
                "sessionId": "s-wt",
                "machineId": "m-wt",
                "agent": "claude",
                "cwd": "/repo",
                "workspace": {"type": "worktree", "nameHint": "wt1"}
            }))
            .send()
            .await
            .expect("create session request");
        json_response(resp).await
    });

    let frame = recv_json(&mut runner, WAIT).await.expect("hub.local");
    assert_eq!(frame["method"], "hub.local", "{frame}");
    assert_eq!(frame["params"]["op"], "gitWorktreeCreate", "{frame}");
    assert_eq!(frame["params"]["cwd"], "/repo", "{frame}");
    assert_eq!(frame["params"]["query"], "wt1", "{frame}");
    let created = json!({
        "worktreePath": "/repo-worktrees/wt1",
        "branch": "wt1",
        "basePath": "/repo",
        "name": "wt1",
        "createdAt": 1_700_000_000_000i64
    });
    send_json(
        &mut runner,
        &json!({"id": frame["id"], "result": {"worktree": created.clone()}}),
    )
    .await;

    let (status, body) = making.await.expect("join create");
    assert_eq!(status, 200, "{body}");
    let session = &body["session"];
    assert_eq!(session["cwd"], "/repo-worktrees/wt1", "{body}");
    assert_eq!(session["metadata"]["worktree"], created, "{body}");

    // Posting a prompt states the worktree to the runner with the prompt, so
    // the agent's environment gets the BERRY_WORKTREE_* contract.
    let prompting = tokio::spawn({
        let base = hub.http_base.clone();
        async move {
            let resp = Client::new()
                .post(format!("{base}/api/v1/sessions/s-wt/prompt"))
                .bearer_auth(CLIENT_TOKEN)
                .json(&json!({
                    "prompt": "hello",
                    "commandId": "cmd-wt-1",
                    "clientMessageId": "cm-wt-1"
                }))
                .send()
                .await
                .expect("prompt request");
            json_response(resp).await
        }
    });
    let prompt = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("hub.command.prompt");
    assert_eq!(prompt["params"]["cwd"], "/repo-worktrees/wt1", "{prompt}");
    assert_eq!(prompt["params"]["session"]["worktree"], created, "{prompt}");
    let (status, body) = prompting.await.expect("join prompt");
    assert_eq!(status, 202, "{body}");
}

#[tokio::test]
async fn worktree_route_reads_old_runner_shape_and_errors_stay_honest() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let mut runner = connect_local_runner(&hub, "m-wt").await;

    // `POST /api/v1/machines/{id}/worktree` — an older runner answers
    // `{path, git}`; the hub fills the typed fields.
    let base = hub.http_base.clone();
    let making = tokio::spawn(async move {
        let resp = Client::new()
            .post(format!("{base}/api/v1/machines/m-wt/worktree"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"directory": "/repo", "name": "wt2"}))
            .send()
            .await
            .expect("worktree request");
        json_response(resp).await
    });
    let frame = recv_json(&mut runner, WAIT).await.expect("hub.local");
    assert_eq!(frame["params"]["op"], "gitWorktreeCreate", "{frame}");
    assert_eq!(frame["params"]["query"], "wt2", "{frame}");
    send_json(
        &mut runner,
        &json!({"id": frame["id"], "result": {
            "path": "/repo-worktrees/wt2",
            "git": {"branch": "wt2", "output": "/repo"}
        }}),
    )
    .await;
    let (status, body) = making.await.expect("join worktree");
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["worktreePath"], "/repo-worktrees/wt2");
    assert_eq!(body["branch"], "wt2");
    assert_eq!(body["basePath"], "/repo");
    assert_eq!(body["name"], "wt2");
    assert!(body["createdAt"].as_i64().is_some(), "{body}");

    // A worktree workspace needs a repository `cwd` and a `machineId`.
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/sessions"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"machineId": "m-wt", "workspace": {"type": "worktree"}}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_request", "{body}");
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/sessions"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"cwd": "/repo", "workspace": {"type": "worktree"}}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_request", "{body}");

    // A machine whose runner is offline: 409 runner_unavailable, no session.
    db.store
        .upsert_machine(NewMachine {
            id: "m-offline".into(),
            ..Default::default()
        })
        .await
        .expect("seed offline machine");
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/sessions"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({
                "machineId": "m-offline",
                "cwd": "/repo",
                "workspace": {"type": "worktree"}
            }))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], "runner_unavailable", "{body}");

    // A runner that predates `hub.local`: 501 method_not_found.
    let _old_runner = connect_runner(&hub, "m-old").await;
    let (status, body) = json_response(
        client
            .post(hub.url("/api/v1/sessions"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({
                "machineId": "m-old",
                "cwd": "/repo",
                "workspace": {"type": "worktree"}
            }))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 501, "{body}");
    assert_eq!(body["error"]["code"], "method_not_found", "{body}");
}

#[tokio::test]
async fn deleting_a_worktree_session_asks_the_runner_to_remove_it() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let mut runner = connect_local_runner(&hub, "m-wt").await;
    let client = Client::new();
    let base = hub.http_base.clone();
    let making = tokio::spawn({
        let base = base.clone();
        async move {
            let resp = Client::new()
                .post(format!("{base}/api/v1/sessions"))
                .bearer_auth(CLIENT_TOKEN)
                .json(&json!({
                    "sessionId": "s-wt-rm",
                    "machineId": "m-wt",
                    "agent": "claude",
                    "cwd": "/repo",
                    "workspace": {"type": "worktree", "nameHint": "wt-rm"}
                }))
                .send()
                .await
                .expect("create session request");
            json_response(resp).await
        }
    });
    let frame = recv_json(&mut runner, WAIT).await.expect("hub.local");
    assert_eq!(frame["params"]["op"], "gitWorktreeCreate", "{frame}");
    send_json(
        &mut runner,
        &json!({"id": frame["id"], "result": {"worktree": {
            "worktreePath": "/repo-worktrees/wt-rm",
            "branch": "wt-rm",
            "basePath": "/repo",
            "name": "wt-rm",
            "createdAt": 1_700_000_000_000i64
        }}}),
    )
    .await;
    let (status, body) = making.await.expect("join create");
    assert_eq!(status, 200, "{body}");

    let (status, body) = json_response(
        client
            .patch(hub.url("/api/v1/sessions/s-wt-rm"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"status": "archived"}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200, "{body}");

    let deleting = tokio::spawn(async move {
        let resp = Client::new()
            .delete(format!("{base}/api/v1/sessions/s-wt-rm"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .expect("delete request");
        resp.status().as_u16()
    });
    // `session.drop` (the runner-side session cache) comes first, then the
    // worktree removal.
    let frame = loop {
        let frame = recv_json(&mut runner, WAIT).await.expect("hub.local");
        match frame["params"]["op"].as_str() {
            Some("session.drop") => {
                send_json(&mut runner, &json!({"id": frame["id"], "result": null})).await;
            }
            Some("gitWorktreeRemove") => break frame,
            other => panic!("unexpected hub.local op {other:?}: {frame}"),
        }
    };
    assert_eq!(frame["params"]["cwd"], "/repo", "{frame}");
    assert_eq!(frame["params"]["path"], "/repo-worktrees/wt-rm", "{frame}");
    send_json(
        &mut runner,
        &json!({"id": frame["id"], "result": {"path": "/repo-worktrees/wt-rm"}}),
    )
    .await;
    assert_eq!(deleting.await.expect("join delete"), 204);
    db.cleanup().await;
}
