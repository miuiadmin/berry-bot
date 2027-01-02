//! Berry 2.2 `2.2-W2-01`: MySQL-backed integration tests for the Hub write
//! tools (`bot_item`, `bot_task`, `spawn_peer`) on the MCP gateway and the
//! CLI-First `/api/v1/tools/call` surface. Skipped when
//! `BERRY_TEST_MYSQL_URL` is unset.

mod common;

use std::time::Duration;

use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(2);

/// A runner that answers `hub.local` and can run Claude sessions.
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

async fn answer_prepare_home(runner: &mut Ws) {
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
    assert!(!name.is_empty());
}

/// Create a bot through the real flow and return `(bot, home chat id, tool token)`.
async fn make_bot(
    http: &Client,
    hub: &Hub,
    runner: &mut Ws,
    make_machine: &str,
    name: &str,
) -> (Value, String, String) {
    let making = tokio::spawn({
        let http = http.clone();
        let base = hub.http_base.clone();
        let name = name.to_string();
        let machine = make_machine.to_string();
        async move {
            let mut req = http
                .post(format!("{base}/api/v1/bots"))
                .bearer_auth(CLIENT_TOKEN);
            req = req.json(&json!({
                "name": name,
                "purpose": "Keeps the ledger.",
                "machineId": machine,
            }));
            let response = req.send().await.expect("create bot");
            let status = response.status().as_u16();
            let body: Value = response.json().await.expect("bot body");
            (status, body)
        }
    });
    answer_prepare_home(runner).await;
    let (status, made) = making.await.expect("join create bot");
    assert_eq!(status, 201, "{made}");
    let home = made["bot"]["homeChatSessionId"]
        .as_str()
        .expect("home chat")
        .to_string();
    let prompt = recv_until_method(runner, "hub.command.prompt", WAIT)
        .await
        .expect("the bot's kickoff prompt");
    assert_eq!(prompt["params"]["sessionId"], home.as_str());
    let tool_token = prompt["params"]["session"]["bot"]["toolToken"]
        .as_str()
        .expect("bot tool token")
        .to_string();
    (made["bot"].clone(), home, tool_token)
}

async fn mcp_call(
    http: &Client,
    hub: &Hub,
    token: &str,
    id: i64,
    tool: &str,
    args: Value,
) -> Value {
    let body = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": {"name": tool, "arguments": args},
    });
    let (status, response) = http_json(
        http,
        "POST",
        &hub.url("/api/v1/mcp"),
        Some(token),
        Some(&body),
    )
    .await;
    assert_eq!(status, 200, "{response}");
    response
}

async fn call_tool(http: &Client, hub: &Hub, token: &str, tool: &str, args: Value) -> (u16, Value) {
    http_json(
        http,
        "POST",
        &hub.url("/api/v1/tools/call"),
        Some(token),
        Some(&json!({"tool": tool, "args": args})),
    )
    .await
}

#[tokio::test]
async fn bot_item_and_bot_task_write_tools_work_for_the_bot_home_chat() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();
    let mut runner = connect_local_runner(&hub, "m-bot").await;
    let (bot, home, bot_token) = make_bot(&http, &hub, &mut runner, "m-bot", "Herald").await;
    let bot_id = bot["id"].as_str().expect("bot id").to_string();

    // The BotHome tool catalog lists the ledger, schedules and local reads.
    let listed = {
        let body = json!({"jsonrpc":"2.0","id":10,"method":"tools/list","params":{}});
        let (status, response) = http_json(
            &http,
            "POST",
            &hub.url("/api/v1/mcp"),
            Some(&bot_token),
            Some(&body),
        )
        .await;
        assert_eq!(status, 200, "{response}");
        response
    };
    let tool_names: Vec<&str> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    for expected in ["bot_item", "bot_task", "machine_local_read"] {
        assert!(
            tool_names.contains(&expected),
            "BotHome catalog misses {expected}: {tool_names:?}"
        );
    }

    // ---- bot_item: add, list, show, ask (options from the tool schema), comment, set, done.
    let added = mcp_call(
        &http,
        &hub,
        &bot_token,
        11,
        "bot_item",
        json!({"action":"add","title":"Ship the report","detail":"PDF by Friday","status":"working"}),
    )
    .await;
    assert!(added.get("error").is_none(), "{added}");
    let item = added["result"]["structuredContent"]["item"].clone();
    assert_eq!(item["title"], "Ship the report");
    assert_eq!(item["status"], "working");
    assert_eq!(item["number"], 1);
    assert_eq!(
        added["result"]["structuredContent"]["event"]["actor"], "bot",
        "{added}"
    );
    let item_id = item["id"].as_str().expect("item id").to_string();

    let listed_items = mcp_call(
        &http,
        &hub,
        &bot_token,
        12,
        "bot_item",
        json!({"action":"list"}),
    )
    .await;
    let items = listed_items["result"]["structuredContent"]["items"]
        .as_array()
        .expect("items");
    assert_eq!(items.len(), 1, "{listed_items}");
    assert_eq!(items[0]["id"], item_id.as_str());

    let shown = mcp_call(
        &http,
        &hub,
        &bot_token,
        13,
        "bot_item",
        json!({"action":"show","itemId":"#1"}),
    )
    .await;
    assert_eq!(
        shown["result"]["structuredContent"]["item"]["id"],
        item_id.as_str()
    );
    assert!(
        shown["result"]["structuredContent"]["events"]
            .as_array()
            .is_some_and(|events| !events.is_empty()),
        "{shown}"
    );

    // `options` is a bare string list in the catalog schema; the ledger's
    // {label} shape is accepted from the tool call without rejecting it.
    let asked = mcp_call(
        &http,
        &hub,
        &bot_token,
        14,
        "bot_item",
        json!({
            "action":"ask",
            "itemId":"#1",
            "ask":{"question":"Ship it now?","options":["Ship","Wait"],"recommended":0},
        }),
    )
    .await;
    assert!(asked.get("error").is_none(), "{asked}");
    assert_eq!(
        asked["result"]["structuredContent"]["item"]["status"],
        "needs_you"
    );
    assert_eq!(
        asked["result"]["structuredContent"]["item"]["ask"]["options"][0]["label"],
        "Ship"
    );
    assert_eq!(
        asked["result"]["structuredContent"]["item"]["ask"]["recommended"],
        0
    );

    let commented = mcp_call(
        &http,
        &hub,
        &bot_token,
        15,
        "bot_item",
        json!({"action":"comment","itemId":"#1","text":"Owner picked Ship"}),
    )
    .await;
    assert!(commented.get("error").is_none(), "{commented}");
    assert_eq!(
        commented["result"]["structuredContent"]["event"]["kind"],
        "comment"
    );

    let updated = mcp_call(
        &http,
        &hub,
        &bot_token,
        16,
        "bot_item",
        json!({"action":"set","itemId":"#1","status":"working","detail":"revised scope"}),
    )
    .await;
    assert!(updated.get("error").is_none(), "{updated}");
    assert_eq!(
        updated["result"]["structuredContent"]["item"]["status"],
        "working"
    );
    assert_eq!(
        updated["result"]["structuredContent"]["item"]["detail"],
        "revised scope"
    );

    let done = mcp_call(
        &http,
        &hub,
        &bot_token,
        17,
        "bot_item",
        json!({"action":"done","itemId":"#1"}),
    )
    .await;
    assert!(done.get("error").is_none(), "{done}");
    assert_eq!(
        done["result"]["structuredContent"]["item"]["status"],
        "done"
    );

    let open_only = mcp_call(
        &http,
        &hub,
        &bot_token,
        18,
        "bot_item",
        json!({"action":"list"}),
    )
    .await;
    assert!(
        open_only["result"]["structuredContent"]["items"]
            .as_array()
            .unwrap()
            .is_empty(),
        "{open_only}"
    );
    let with_all = mcp_call(
        &http,
        &hub,
        &bot_token,
        19,
        "bot_item",
        json!({"action":"list","all":true}),
    )
    .await;
    assert_eq!(
        with_all["result"]["structuredContent"]["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // ---- bot_task: add, list, pause, resume, delete.
    let task_created = mcp_call(
        &http,
        &hub,
        &bot_token,
        20,
        "bot_task",
        json!({"action":"add","every":"90m","text":"check the queue"}),
    )
    .await;
    assert!(task_created.get("error").is_none(), "{task_created}");
    let task = task_created["result"]["structuredContent"]["task"].clone();
    assert_eq!(task["kind"], "repeat");
    assert_eq!(task["intervalMs"], 5_400_000);
    assert_eq!(task["state"], "active");
    let task_id = task["id"].as_str().expect("task id").to_string();

    let tasks = mcp_call(
        &http,
        &hub,
        &bot_token,
        21,
        "bot_task",
        json!({"action":"list"}),
    )
    .await;
    assert_eq!(
        tasks["result"]["structuredContent"]["tasks"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "{tasks}"
    );

    let paused = mcp_call(
        &http,
        &hub,
        &bot_token,
        22,
        "bot_task",
        json!({"action":"pause","taskId": task_id}),
    )
    .await;
    assert_eq!(
        paused["result"]["structuredContent"]["task"]["state"],
        "paused"
    );

    let resumed = mcp_call(
        &http,
        &hub,
        &bot_token,
        23,
        "bot_task",
        json!({"action":"resume","taskId": task_id}),
    )
    .await;
    assert_eq!(
        resumed["result"]["structuredContent"]["task"]["state"],
        "active"
    );

    let deleted = mcp_call(
        &http,
        &hub,
        &bot_token,
        24,
        "bot_task",
        json!({"action":"delete","taskId": task_id}),
    )
    .await;
    assert_eq!(deleted["result"]["structuredContent"]["ok"], true);
    assert!(db.store.list_session_tasks(&home).await.unwrap().is_empty());

    // ---- The same handlers answer /api/v1/tools/call (CLI-First surface).
    let (status, called) = call_tool(
        &http,
        &hub,
        &bot_token,
        "bot_item",
        json!({"action":"list","all":true}),
    )
    .await;
    assert_eq!(status, 200, "{called}");
    assert_eq!(
        called["result"]["structuredContent"]["items"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "{called}"
    );

    // An ordinary session's token has neither the ledger nor schedule capability.
    let ordinary = "tok_ordinary_for_bot_write_test";
    db.store
        .create_auth_token(
            "session",
            &home,
            Some("default"),
            &berry_hub::auth::sha256_hex(ordinary),
            berry_hub::auth::SESSION_TOOLS_SCOPES,
            None,
        )
        .await
        .unwrap();
    let (status, denied) =
        call_tool(&http, &hub, ordinary, "bot_item", json!({"action":"list"})).await;
    assert_eq!(status, 403, "{denied}");
    assert_eq!(denied["error"]["code"], "permission_denied");

    // The ledger rows belong to this bot.
    let rows = db.store.list_bot_items(&bot_id).await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].title, "Ship the report");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn spawn_peer_requires_approval_and_delivers_the_first_message_to_the_runner() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let http = Client::new();
    let mut runner = connect_local_runner(&hub, "m-peer").await;

    // The parent session lives on the connected machine.
    let parent_id = "sess-parent-peer";
    let (status, created) = http_json(
        &http,
        "POST",
        &hub.url("/api/v1/sessions"),
        Some(CLIENT_TOKEN),
        Some(&json!({
            "sessionId": parent_id,
            "machineId": "m-peer",
            "agent": "claude",
            "cwd": "/ws/proj"
        })),
    )
    .await;
    assert_eq!(status, 200, "{created}");

    let token = "tok_spawn_peer_ordinary_0001";
    db.store
        .create_auth_token(
            "session",
            parent_id,
            Some("default"),
            &berry_hub::auth::sha256_hex(token),
            berry_hub::auth::SESSION_TOOLS_SCOPES,
            None,
        )
        .await
        .unwrap();

    let args = json!({"message": "do the thing", "name": "Worker", "cwd": "/ws/child"});
    let (status, pending) = call_tool(&http, &hub, token, "spawn_peer", args.clone()).await;
    assert_eq!(status, 202, "{pending}");
    assert_eq!(pending["status"], "pending_approval");
    let args_sha = pending["argsSha256"].as_str().unwrap().to_string();

    // A parameter swap does not slip past the bound approval.
    let (status, swapped) = call_tool(
        &http,
        &hub,
        token,
        "spawn_peer",
        json!({"message": "something else"}),
    )
    .await;
    assert_eq!(status, 202, "{swapped}");

    let (status, granted) = http_json(
        &http,
        "POST",
        &hub.url("/api/v1/mcp/approvals"),
        Some(CLIENT_TOKEN),
        Some(&json!({
            "sessionId": parent_id,
            "toolName": "spawn_peer",
            "argsSha256": args_sha,
        })),
    )
    .await;
    assert_eq!(status, 201, "{granted}");

    let spawning = tokio::spawn({
        let base = hub.http_base.clone();
        let token = token.to_string();
        async move {
            let response = Client::new()
                .post(format!("{base}/api/v1/tools/call"))
                .bearer_auth(token)
                .json(&json!({"tool": "spawn_peer", "args": args}))
                .send()
                .await
                .expect("spawn_peer request");
            let status = response.status().as_u16();
            let body: Value = response.json().await.expect("spawn_peer body");
            (status, body)
        }
    });

    // The spawned worker's first message is dispatched to the runner.
    let prompt = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the spawned worker's first prompt");
    let child_id = prompt["params"]["sessionId"]
        .as_str()
        .expect("child session id")
        .to_string();
    assert_ne!(child_id, parent_id);
    assert_eq!(prompt["params"]["prompt"], "do the thing");
    assert_eq!(prompt["params"]["cwd"], "/ws/child");

    let (status, spawned) = spawning.await.expect("join spawn_peer");
    assert_eq!(status, 200, "{spawned}");
    assert_eq!(spawned["status"], "ok");
    let structured = &spawned["result"]["structuredContent"];
    assert_eq!(structured["sessionId"], child_id.as_str());
    assert_eq!(structured["name"], "Worker");
    assert!(
        structured["commandId"].as_str().is_some(),
        "a prompt command id is returned: {spawned}"
    );

    let (status, child) = http_json(
        &http,
        "GET",
        &hub.url(&format!("/api/v1/sessions/{child_id}")),
        Some(CLIENT_TOKEN),
        None,
    )
    .await;
    assert_eq!(status, 200, "{child}");
    assert_eq!(child["session"]["title"], "Worker");
    assert_eq!(child["session"]["machineId"], "m-peer");
    assert_eq!(child["session"]["cwd"], "/ws/child");
    assert_eq!(child["session"]["agent"], "claude");

    hub.abort();
    db.cleanup().await;
}
