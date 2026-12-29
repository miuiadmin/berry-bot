//! Real MySQL-backed integration tests for the Berry 2.0 Wave 4 Hub MCP
//! JSON-RPC 2.0 gateway (`POST /api/v1/mcp`), `GET /api/v1/mcp/catalog`,
//! and L-01 `POST /api/v1/auth/logout-all`.

mod common;

use common::*;
use reqwest::Client;
use serde_json::json;

#[tokio::test]
async fn mcp_gateway_enforces_capability_matrix_and_approval_fail_closed() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // 1. initialize
    let init: serde_json::Value = client
        .post(hub.url("/api/v1/mcp"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}))
        .send()
        .await
        .expect("POST /api/v1/mcp initialize")
        .json()
        .await
        .unwrap();
    assert_eq!(init["result"]["serverInfo"]["name"], "berry-hub-mcp");

    // 2. tools/list for worker excludes privileged tools (spawn_peer, bot_item, inspect_peer)
    let worker_list: serde_json::Value = client
        .post(hub.url("/api/v1/mcp"))
        .bearer_auth(CLIENT_TOKEN)
        .header("x-berry-session-kind", "worker")
        .json(&json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let worker_names: Vec<&str> = worker_list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(!worker_names.contains(&"spawn_peer"), "{worker_names:?}");
    assert!(!worker_names.contains(&"bot_item"), "{worker_names:?}");
    assert!(worker_names.contains(&"change_title"), "{worker_names:?}");

    // 3. Ordinary session calling spawn_peer without Hub approval fails closed (-32004)
    let spawn_denied: serde_json::Value = client
        .post(hub.url("/api/v1/mcp"))
        .bearer_auth(CLIENT_TOKEN)
        .header("x-berry-session-kind", "ordinary")
        .json(&json!({
            "jsonrpc":"2.0","id":3,"method":"tools/call",
            "params":{"name":"spawn_peer","arguments":{"message":"hi"}}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(spawn_denied["error"]["code"], -32004);
    assert_eq!(
        spawn_denied["error"]["data"]["errorCode"],
        "approval_required"
    );

    // 4. Ordinary session calling bot_item fails closed (-32003 permission_denied)
    let bot_denied: serde_json::Value = client
        .post(hub.url("/api/v1/mcp"))
        .bearer_auth(CLIENT_TOKEN)
        .header("x-berry-session-kind", "ordinary")
        .json(&json!({
            "jsonrpc":"2.0","id":4,"method":"tools/call",
            "params":{"name":"bot_item","arguments":{"action":"list"}}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bot_denied["error"]["code"], -32003);
    assert_eq!(
        bot_denied["error"]["data"]["errorCode"],
        "permission_denied"
    );

    // 5. Ordinary session calling inspect_peer without approval fails closed (-32004, T1-4 #1)
    let inspect_denied: serde_json::Value = client
        .post(hub.url("/api/v1/mcp"))
        .bearer_auth(CLIENT_TOKEN)
        .header("x-berry-session-kind", "ordinary")
        .json(&json!({
            "jsonrpc":"2.0","id":41,"method":"tools/call",
            "params":{"name":"inspect_peer","arguments":{"sessionIdPrefix":"s1"}}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(inspect_denied["error"]["code"], -32004);
    assert_eq!(
        inspect_denied["error"]["data"]["errorCode"],
        "approval_required"
    );

    // 5b. Create a session and rename it via POST /api/v1/mcp `change_title`
    let created: serde_json::Value = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"name": "Old Title", "agent": "claude"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = created["session"]["id"].as_str().unwrap();
    let renamed: serde_json::Value = client
        .post(hub.url("/api/v1/mcp"))
        .bearer_auth(CLIENT_TOKEN)
        .header("x-berry-session-id", sid)
        .json(&json!({
            "jsonrpc":"2.0","id":42,"method":"tools/call",
            "params":{"name":"change_title","arguments":{"title":"Berry 2.0 MCP Title"}}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        renamed["result"]["structuredContent"]["title"],
        "Berry 2.0 MCP Title"
    );

    // 5c. Ordinary session calling list_machines executes through Hub store
    let machines_res: serde_json::Value = client
        .post(hub.url("/api/v1/mcp"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "jsonrpc":"2.0","id":5,"method":"tools/call",
            "params":{"name":"list_machines","arguments":{}}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        machines_res["result"]["structuredContent"]["machines"].is_array(),
        "{machines_res}"
    );

    // 6. L-01 POST /api/v1/auth/logout-all works cleanly
    let logout_all: serde_json::Value = client
        .post(hub.url("/api/v1/auth/logout-all"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(logout_all["revoked"], 0);

    db.cleanup().await;
}
