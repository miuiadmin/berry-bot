//! Real MySQL-backed adversarial & positive integration tests for the Berry 2.0
//! Hub MCP JSON-RPC 2.0 gateway (`POST /api/v1/mcp`, `POST /api/v1/mcp/approvals`,
//! `GET /api/v1/mcp/catalog`) and P0 S-01 / A-01 fail-closed enforcement.

mod common;

use common::*;
use reqwest::{Client, StatusCode};
use serde_json::json;

#[tokio::test]
async fn mcp_gateway_rejects_forged_headers_cross_namespace_and_tool_token_escalation() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // Create two sessions in separate namespaces.
    let s_ns1: serde_json::Value = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"title": "NS1 Session", "agent": "claude", "namespace": "ns-one"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid1 = s_ns1["session"]["id"].as_str().unwrap().to_string();

    let s_ns2: serde_json::Value = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"title": "NS2 Secret Session", "agent": "claude", "namespace": "ns-two"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid2 = s_ns2["session"]["id"].as_str().unwrap().to_string();

    // Mint real `session-tools` token bound to sid1 (ns-one) and `bot-tools` token bound to sid1.
    let session_tok = "tok_session_tools_for_sid1_test_0001";
    db.store
        .create_auth_token(
            "session",
            &sid1,
            Some("ns-one"),
            &berry_hub::auth::sha256_hex(session_tok),
            berry_hub::auth::SESSION_TOOLS_SCOPES,
            None,
        )
        .await
        .unwrap();
    let bot_tok = "tok_bot_tools_for_sid1_test_0002";
    db.store
        .create_auth_token(
            "session",
            &sid1,
            Some("ns-one"),
            &berry_hub::auth::sha256_hex(bot_tok),
            berry_hub::auth::SESSION_TOKEN_SCOPES,
            None,
        )
        .await
        .unwrap();

    // 1. initialize negotiates supported protocol version
    let init: serde_json::Value = client
        .post(hub.url("/api/v1/mcp"))
        .bearer_auth(session_tok)
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(init["result"]["protocolVersion"], "2025-03-26");

    // 2. Forged `x-berry-session-kind: bot_home` with `session-tools` token MUST be ignored -> bot_item denied
    let forged_kind: serde_json::Value = client
        .post(hub.url("/api/v1/mcp"))
        .bearer_auth(session_tok)
        .header("x-berry-session-kind", "bot_home")
        .json(&json!({
            "jsonrpc":"2.0","id":2,"method":"tools/call",
            "params":{"name":"bot_item","arguments":{"action":"list"}}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(forged_kind["error"]["code"], -32003);
    assert_eq!(
        forged_kind["error"]["data"]["errorCode"],
        "permission_denied"
    );

    // 3. Forged `x-berry-approval-granted: true` MUST be ignored on both spawn_peer and inspect_peer
    for (id, tool, args) in [
        (3, "spawn_peer", json!({"message":"hi"})),
        (4, "inspect_peer", json!({"sessionIdPrefix": &sid2[..6]})),
    ] {
        let res: serde_json::Value = client
            .post(hub.url("/api/v1/mcp"))
            .bearer_auth(session_tok)
            .header("x-berry-approval-granted", "true")
            .json(&json!({
                "jsonrpc":"2.0","id":id,"method":"tools/call",
                "params":{"name":tool,"arguments":args}
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(res["error"]["code"], -32004, "{tool}: {res}");
        assert_eq!(
            res["error"]["data"]["errorCode"], "approval_required",
            "{tool}: {res}"
        );
    }

    let s2_before = db.store.get_session(&sid2).await.unwrap().unwrap();

    // 4. Forged `x-berry-session-id: <sid2>` with `session-tools` token MUST NOT touch sid2 (always binds to sid1)
    let rename_attempt: serde_json::Value = client
        .post(hub.url("/api/v1/mcp"))
        .bearer_auth(session_tok)
        .header("x-berry-session-id", &sid2)
        .json(&json!({
            "jsonrpc":"2.0","id":5,"method":"tools/call",
            "params":{"name":"change_title","arguments":{"title":"Renamed Self Only"}}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        rename_attempt["result"]["structuredContent"]["title"],
        "Renamed Self Only"
    );
    let s1_after = db.store.get_session(&sid1).await.unwrap().unwrap();
    let s2_after = db.store.get_session(&sid2).await.unwrap().unwrap();
    assert_eq!(s1_after.title.as_deref(), Some("Renamed Self Only"));
    assert_eq!(
        s2_after.title, s2_before.title,
        "forged header must never rename another session"
    );
    // Verify `change_title` emitted a `session.title.changed` journal event on sid1.
    let evts = db.store.list_events(&sid1, None, 50).await.unwrap().events;
    assert!(
        evts.iter().any(|e| matches!(
            e.payload,
            berry_protocol::BerryEventPayload::SessionTitleChanged { .. }
        )),
        "change_title must emit session.title.changed event"
    );

    // 5. Tool tokens (`session-tools` AND `bot-tools`) MUST be refused on human/account routes
    for tok in [session_tok, bot_tok] {
        let approval_status = client
            .post(hub.url("/api/v1/mcp/approvals"))
            .bearer_auth(tok)
            .json(&json!({"sessionId": &sid1, "toolName": "inspect_peer"}))
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(
            approval_status,
            StatusCode::FORBIDDEN,
            "tool token must not self-mint MCP approvals"
        );

        let devices_status = client
            .get(hub.url("/api/v1/devices"))
            .bearer_auth(tok)
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(
            devices_status,
            StatusCode::FORBIDDEN,
            "tool token must not access /api/v1/devices"
        );

        let logout_status = client
            .post(hub.url("/api/v1/auth/logout-all"))
            .bearer_auth(tok)
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(
            logout_status,
            StatusCode::FORBIDDEN,
            "tool token must not access /api/v1/auth/logout-all"
        );

        // Berry 2.1 `2.1-W0-01`: NO agent tool token (including `bot-tools`)
        // may open host PTY `/ws/v1/terminal`, client WS `/ws/v1/client`,
        // delete sessions, create bots, upload files, or read notify status.
        let pty_status = client
            .get(hub.url("/ws/v1/terminal"))
            .bearer_auth(tok)
            .header("connection", "Upgrade")
            .header("upgrade", "websocket")
            .header("sec-websocket-version", "13")
            .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(
            pty_status,
            StatusCode::FORBIDDEN,
            "tool token must NEVER open host PTY /ws/v1/terminal"
        );

        let ws_client_status = client
            .get(hub.url("/ws/v1/client"))
            .bearer_auth(tok)
            .header("connection", "Upgrade")
            .header("upgrade", "websocket")
            .header("sec-websocket-version", "13")
            .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(
            ws_client_status,
            StatusCode::FORBIDDEN,
            "tool token must NEVER open /ws/v1/client"
        );

        let del_session_status = client
            .delete(hub.url(&format!("/api/v1/sessions/{sid1}")))
            .bearer_auth(tok)
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(
            del_session_status,
            StatusCode::FORBIDDEN,
            "tool token must NOT delete sessions"
        );

        let create_bot_status = client
            .post(hub.url("/api/v1/bots"))
            .bearer_auth(tok)
            .json(&json!({"name":"rogue","purpose":"nope","machineId":"m1"}))
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(
            create_bot_status,
            StatusCode::FORBIDDEN,
            "tool token must NOT create bots"
        );

        let upload_status = client
            .post(hub.url("/api/v1/files/uploads"))
            .bearer_auth(tok)
            .json(&json!({"fileName":"a.txt","size":1}))
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(
            upload_status,
            StatusCode::FORBIDDEN,
            "tool token must NOT initiate file uploads"
        );
    }

    // 5b. `worker-tools` token resolves to SessionKind::Worker (cannot spawn peers
    //     or access bot ledger or host PTY).
    let worker_tok = "berry_test_worker_tools_tok_1";
    db.store
        .create_auth_token(
            "session",
            &sid1,
            Some("ns-one"),
            &berry_hub::auth::sha256_hex(worker_tok),
            berry_hub::auth::WORKER_TOOLS_SCOPES,
            None,
        )
        .await
        .unwrap();
    let worker_pty = client
        .get(hub.url("/ws/v1/terminal"))
        .bearer_auth(worker_tok)
        .header("connection", "Upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-version", "13")
        .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(worker_pty, StatusCode::FORBIDDEN);
    let worker_list: serde_json::Value = client
        .post(hub.url("/api/v1/mcp"))
        .bearer_auth(worker_tok)
        .json(&json!({"jsonrpc":"2.0","id":55,"method":"tools/list","params":{}}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let worker_tools: Vec<&str> = worker_list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(
        !worker_tools.contains(&"spawn_peer") && !worker_tools.contains(&"bot_item"),
        "worker-tools must resolve to SessionKind::Worker (got {worker_tools:?})"
    );

    // 5c. Berry 2.1 `2.1-W0-03`: 30s single-use stream-ticket exchange.
    //     - Tool tokens cannot mint tickets (403).
    let tool_mint = client
        .post(hub.url("/api/v1/auth/stream-ticket"))
        .bearer_auth(bot_tok)
        .json(&json!({"path": "/ws/v1/client"}))
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(tool_mint, StatusCode::FORBIDDEN);

    //     - Human mints a ticket scoped to /ws/v1/client.
    let mint_res = client
        .post(hub.url("/api/v1/auth/stream-ticket"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"path": "/ws/v1/client"}))
        .send()
        .await
        .unwrap();
    assert_eq!(mint_res.status(), StatusCode::CREATED);
    let minted: serde_json::Value = mint_res.json().await.unwrap();
    let ticket = minted["ticket"].as_str().unwrap().to_string();
    assert_eq!(minted["ttlSeconds"], 30);

    //     - Misusing a /ws/v1/client ticket on /ws/v1/terminal is 403 ticket_scope_mismatch
    //       AND consumes the ticket so replay is dead.
    let wrong_path = client
        .get(hub.url(&format!("/ws/v1/terminal?ticket={ticket}")))
        .header("connection", "Upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-version", "13")
        .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_path.status(), StatusCode::FORBIDDEN);
    let wrong_body: serde_json::Value = wrong_path.json().await.unwrap();
    assert_eq!(wrong_body["error"]["code"], "ticket_scope_mismatch");

    //     - Replaying the already-consumed ticket returns 401 ticket_expired
    //       (distinct from unauthorized so clients know to re-mint, not log out).
    let replay = client
        .get(hub.url(&format!("/ws/v1/client?ticket={ticket}")))
        .header("connection", "Upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-version", "13")
        .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
        .send()
        .await
        .unwrap();
    assert_eq!(replay.status(), StatusCode::UNAUTHORIZED);
    let replay_body: serde_json::Value = replay.json().await.unwrap();
    assert_eq!(replay_body["error"]["code"], "ticket_expired");

    // 5d. Berry 2.1 `2.1-W2-01`: Pure CLI-First `GET /api/v1/tools/catalog` &
    //     `POST /api/v1/tools/call` with two-phase `202 pending_approval` + `argsSha256`.
    let cat: serde_json::Value = client
        .get(hub.url("/api/v1/tools/catalog"))
        .bearer_auth(session_tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cat["sessionKind"], "Ordinary");
    assert!(
        cat["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "list_peers")
    );

    let pending_res = client
        .post(hub.url("/api/v1/tools/call"))
        .bearer_auth(session_tok)
        .json(&json!({"tool": "spawn_peer", "args": {"message": "hello"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(pending_res.status(), StatusCode::ACCEPTED);
    let pending_body: serde_json::Value = pending_res.json().await.unwrap();
    assert_eq!(pending_body["status"], "pending_approval");
    assert!(
        pending_body["approvalId"]
            .as_str()
            .unwrap()
            .starts_with("appr_")
    );
    let expected_sha = pending_body["argsSha256"].as_str().unwrap().to_string();
    assert_eq!(expected_sha.len(), 64);

    // Human grants approval cryptographically bound to `argsSha256`.
    let bound_grant = client
        .post(hub.url("/api/v1/mcp/approvals"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "sessionId": &sid1,
            "toolName": "spawn_peer",
            "argsSha256": expected_sha,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bound_grant.status(), StatusCode::CREATED);

    // Parameter-swap TOCTOU attempt with different args is REJECTED (still 202 pending_approval).
    let tampered = client
        .post(hub.url("/api/v1/tools/call"))
        .bearer_auth(session_tok)
        .json(&json!({"tool": "spawn_peer", "args": {"message": "rm -rf /"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(tampered.status(), StatusCode::ACCEPTED);

    // Auto-approved tool (`list_peers`) succeeds directly with 200 `{status: "ok"}`.
    let ok_res = client
        .post(hub.url("/api/v1/tools/call"))
        .bearer_auth(session_tok)
        .json(&json!({"tool": "list_peers", "args": {}}))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_res.status(), StatusCode::OK);
    let ok_body: serde_json::Value = ok_res.json().await.unwrap();
    assert_eq!(ok_body["status"], "ok");

    // 5e. Berry 2.1 `2.1-W3-02`: GET /metrics returns Prometheus gauges to
    //     human callers and refuses agent tool tokens with 403.
    let metrics_tool = client
        .get(hub.url("/metrics"))
        .bearer_auth(bot_tok)
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(metrics_tool, StatusCode::FORBIDDEN);

    let metrics_human = client
        .get(hub.url("/metrics"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(metrics_human.status(), StatusCode::OK);
    let metrics_text = metrics_human.text().await.unwrap();
    assert!(metrics_text.contains("berry_hub_db_pool_connections"));
    assert!(metrics_text.contains("berry_hub_runners_connected"));

    // 6. Real server-side approval granted by human allows inspect_peer ONCE, then consumes grant,
    //    AND ns-one session token still CANNOT inspect ns-two session (namespace isolation).
    let grant_res = client
        .post(hub.url("/api/v1/mcp/approvals"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"sessionId": &sid1, "toolName": "inspect_peer"}))
        .send()
        .await
        .unwrap();
    assert_eq!(grant_res.status(), StatusCode::CREATED);

    let cross_ns_inspect: serde_json::Value = client
        .post(hub.url("/api/v1/mcp"))
        .bearer_auth(session_tok)
        .json(&json!({
            "jsonrpc":"2.0","id":6,"method":"tools/call",
            "params":{"name":"inspect_peer","arguments":{"sessionIdPrefix": &sid2}}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        cross_ns_inspect["error"]["data"]["errorCode"], "peer_not_found",
        "ns-one token must not see ns-two peer even when approved"
    );

    // One-shot grant is now consumed: second call requires fresh approval.
    let second_call: serde_json::Value = client
        .post(hub.url("/api/v1/mcp"))
        .bearer_auth(session_tok)
        .json(&json!({
            "jsonrpc":"2.0","id":7,"method":"tools/call",
            "params":{"name":"inspect_peer","arguments":{"sessionIdPrefix": &sid1[..8]}}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        second_call["error"]["data"]["errorCode"],
        "approval_required"
    );

    // 7. Human admin calling POST /api/v1/auth/logout-all succeeds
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
