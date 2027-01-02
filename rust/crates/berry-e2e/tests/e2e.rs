//! Real-process end-to-end test: berry-hub + berry-runner(--agent mock:<ACP mock agent>)
//! + WS/REST clients against a temporary MySQL database.
//!
//! Requires: `cargo build --workspace` (for the three binaries) and
//! `BERRY_TEST_MYSQL_URL=mysql://root:root@127.0.0.1:33307/berry_test`.
//! Skips with an explanation when either precondition is missing.

use std::collections::HashSet;
use std::time::Duration;

use berry_e2e::{
    CLIENT_TOKEN, TempDb, free_port, locate_binaries, recv_json, send_json, spawn_hub,
    spawn_runner, wait_health, ws_connect,
};
use serde_json::{Value, json};

#[tokio::test]
async fn hub_runner_mock_agent_roundtrip() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let Some(bins) = locate_binaries() else {
        eprintln!("skip: binaries not built; run `cargo build --workspace` first");
        db.cleanup().await;
        return;
    };

    let port = free_port();
    let _hub = spawn_hub(&bins, port, &db.url);
    let base_http = format!("http://127.0.0.1:{port}");
    if let Err(err) = wait_health(&base_http, Duration::from_secs(90)).await {
        panic!("hub did not become healthy: {err}");
    }

    let http = reqwest::Client::new();
    let resp = http
        .post(format!("{base_http}/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": "m-e2e", "agent": "mock", "tag": "e2e"}))
        .send()
        .await
        .expect("POST /sessions");
    assert!(
        resp.status().is_success(),
        "create session status {}",
        resp.status()
    );
    let created: Value = resp.json().await.expect("create session json");
    let sid = created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();

    // Client subscribes first (empty replay).
    let ws_url = format!("ws://127.0.0.1:{port}/ws/v1/client?token={CLIENT_TOKEN}");
    let mut client_ws = ws_connect(&ws_url).await;
    send_json(
        &mut client_ws,
        &json!({"id": "sub-1", "method": "client.subscribe", "params": {"sessionId": sid}}),
    )
    .await;
    let mut subscribed = false;
    for _ in 0..25 {
        if let Some(frame) = recv_json(&mut client_ws, Duration::from_millis(300)).await {
            if frame["method"] == "hub.subscribed" {
                subscribed = true;
                break;
            }
        } else {
            break;
        }
    }
    assert!(subscribed, "client did not receive hub.subscribed");

    // Start runner with the mock ACP agent, and wait until the hub has it.
    // A prompt goes straight to a runner the hub has heard — one connected
    // long enough to have said its offline spool is drained. In the moment
    // after a runner comes up the hub is still waiting for that word, and a
    // prompt sent then waits in the queue and goes out with it, opening with
    // `prompt.queued`. This round trip reads the same either way; that
    // nothing goes out before the word is berry-hub's
    // `a_prompt_queued_while_the_machine_was_away_runs_once`.
    let _runner = spawn_runner(&bins, port, "m-e2e");
    wait_machine_state(&http, &base_http, "m-e2e", true).await;

    // Send a prompt.
    let mut dispatched = false;
    for _ in 0..80 {
        let resp = http
            .post(format!("{base_http}/api/v1/sessions/{sid}/prompt"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({
                "prompt": "hello e2e",
                "clientMessageId": "cm-1",
                "commandId": "cmd-1"
            }))
            .send()
            .await
            .expect("POST prompt");
        let status = resp.status();
        if status == reqwest::StatusCode::ACCEPTED {
            dispatched = true;
            break;
        }
        assert!(
            status == reqwest::StatusCode::CONFLICT || status == reqwest::StatusCode::OK,
            "unexpected prompt status {status}"
        );
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    assert!(
        dispatched,
        "prompt never dispatched (runner stayed offline?)"
    );

    // Collect hub.event frames until turn.ended.
    let mut events: Vec<Value> = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    while tokio::time::Instant::now() < deadline {
        let Some(frame) = recv_json(&mut client_ws, Duration::from_secs(10)).await else {
            break;
        };
        if frame["method"] == "hub.event" {
            let event = frame["params"]["event"].clone();
            let ty = event["payload"]["type"].as_str().unwrap_or("").to_string();
            events.push(event);
            if ty == "turn.ended" {
                break;
            }
        }
    }
    assert!(!events.is_empty(), "no events received over WS");

    let types: Vec<String> = events
        .iter()
        .map(|e| e["payload"]["type"].as_str().unwrap_or("").to_string())
        .collect();
    assert_eq!(
        run_opens_at(&types),
        Some("turn.started"),
        "types={types:?}"
    );
    assert_eq!(
        types
            .iter()
            .rev()
            .find(|t| t.as_str() != "session.title.changed")
            .map(String::as_str),
        Some("turn.ended"),
        "types={types:?}"
    );
    for expected in [
        "thinking.delta",
        "message.delta",
        "message.settled",
        "tool.started",
        "tool.completed",
        "plan.updated",
    ] {
        assert!(
            types.iter().any(|t| t == expected),
            "missing {expected} in {types:?}"
        );
    }
    // turn.ended outcome completed.
    let ended = events.last().unwrap();
    assert_eq!(ended["payload"]["outcome"], "completed");
    // message.settled text is assembled.
    let settled = events
        .iter()
        .find(|e| e["payload"]["type"] == "message.settled")
        .unwrap();
    assert_eq!(settled["payload"]["finalText"], "Hello world");

    // Envelope invariants: session, epoch, contiguous seq, unique eventId, origin, source.
    let mut seen_ids = HashSet::new();
    for (i, ev) in events.iter().enumerate() {
        assert_eq!(ev["sessionId"], sid.as_str());
        assert_eq!(ev["epoch"], 0);
        assert_eq!(
            ev["seq"],
            (i + 1) as i64,
            "seq must be contiguous; types={types:?}"
        );
        let eid = ev["eventId"].as_str().expect("eventId");
        assert!(eid.starts_with("evt_"), "eventId shape: {eid}");
        assert!(seen_ids.insert(eid.to_string()), "duplicate eventId {eid}");
        assert_eq!(ev["origin"], "live");
        // Hub-generated events (e.g. session.title.changed) carry source.kind=hub
        // with no agent; runner-emitted events must carry the ACP adapter name.
        if ev["source"]["kind"] == "hub" {
            assert!(ev["source"]["agent"].is_null(), "hub event source: {ev}");
        } else {
            assert_eq!(ev["source"]["agent"], "acp");
        }
        assert_eq!(ev["schemaVersion"], 1);
    }
    let n = events.len();

    // REST event log matches WS stream.
    let resp = http
        .get(format!(
            "{base_http}/api/v1/sessions/{sid}/events?limit=500"
        ))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let page: Value = resp.json().await.unwrap();
    assert_eq!(page["kind"], "events");
    let rest_events = page["events"].as_array().unwrap();
    assert_eq!(rest_events.len(), n);
    let rest_types: Vec<&str> = rest_events
        .iter()
        .map(|e| e["payload"]["type"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(
        rest_types,
        types.iter().map(String::as_str).collect::<Vec<_>>()
    );

    // Cursor page: after=0:1 returns seq 2..=n.
    let resp = http
        .get(format!(
            "{base_http}/api/v1/sessions/{sid}/events?after=0:1&limit=500"
        ))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let page2: Value = resp.json().await.unwrap();
    let rest2 = page2["events"].as_array().unwrap();
    assert_eq!(rest2.len(), n - 1);
    assert_eq!(rest2[0]["seq"], 2);

    // Messages projection: user prompt + assistant settled text.
    let resp = http
        .get(format!("{base_http}/api/v1/sessions/{sid}/messages"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let msgs: Value = resp.json().await.unwrap();
    let arr = msgs["messages"].as_array().unwrap();
    assert!(
        arr.iter()
            .any(|m| m["role"] == "user" && m["content"]["text"] == "hello e2e"),
        "user message missing: {msgs}"
    );
    assert!(
        arr.iter()
            .any(|m| m["role"] == "assistant" && m["content"]["text"] == "Hello world"),
        "assistant message missing: {msgs}"
    );

    // Second client: replay after=0:1 returns seq 2..=n then hub.subscribed.
    let mut ws2 = ws_connect(&ws_url).await;
    send_json(
        &mut ws2,
        &json!({
            "id": "sub-2", "method": "client.subscribe",
            "params": {"sessionId": sid, "after": {"epoch": 0, "seq": 1}}
        }),
    )
    .await;
    let mut replayed: Vec<i64> = Vec::new();
    let mut subscribed2 = false;
    for _ in 0..(n + 20) {
        let Some(frame) = recv_json(&mut ws2, Duration::from_secs(2)).await else {
            break;
        };
        if frame["method"] == "hub.event" {
            replayed.push(frame["params"]["event"]["seq"].as_i64().unwrap());
        }
        if frame["method"] == "hub.subscribed" {
            subscribed2 = true;
            break;
        }
    }
    assert!(subscribed2, "second client did not get hub.subscribed");
    assert_eq!(replayed.len(), n - 1, "replayed {replayed:?}");
    assert_eq!(replayed.first().copied(), Some(2));
    assert_eq!(replayed.last().copied(), Some(n as i64));

    // Stale cursor (wrong epoch) -> hub.snapshot-required, no replay.
    let mut ws3 = ws_connect(&ws_url).await;
    send_json(
        &mut ws3,
        &json!({
            "id": "sub-3", "method": "client.subscribe",
            "params": {"sessionId": sid, "after": {"epoch": 9, "seq": 0}}
        }),
    )
    .await;
    let mut snapshot_required = false;
    for _ in 0..15 {
        let Some(frame) = recv_json(&mut ws3, Duration::from_secs(2)).await else {
            break;
        };
        if frame["method"] == "hub.snapshot-required" {
            snapshot_required = true;
            break;
        }
    }
    assert!(
        snapshot_required,
        "expected hub.snapshot-required for stale epoch"
    );

    db.cleanup().await;
}

#[tokio::test]
async fn hub_runner_cancel_roundtrip() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let Some(bins) = locate_binaries() else {
        eprintln!("skip: binaries not built; run `cargo build --workspace` first");
        db.cleanup().await;
        return;
    };

    let port = free_port();
    let _hub = spawn_hub(&bins, port, &db.url);
    let base_http = format!("http://127.0.0.1:{port}");
    if let Err(err) = wait_health(&base_http, Duration::from_secs(90)).await {
        panic!("hub did not become healthy: {err}");
    }

    let http = reqwest::Client::new();
    let resp = http
        .post(format!("{base_http}/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": "m-cancel", "agent": "mock", "tag": "cancel"}))
        .send()
        .await
        .expect("POST /sessions");
    assert!(
        resp.status().is_success(),
        "create session status {}",
        resp.status()
    );
    let created: Value = resp.json().await.expect("create session json");
    let sid = created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();

    let ws_url = format!("ws://127.0.0.1:{port}/ws/v1/client?token={CLIENT_TOKEN}");
    let mut client_ws = ws_connect(&ws_url).await;
    send_json(
        &mut client_ws,
        &json!({"id": "sub-1", "method": "client.subscribe", "params": {"sessionId": sid}}),
    )
    .await;

    // Slow mock agent (150ms per step) so the cancel arrives mid-turn.
    let hub_url = format!("ws://127.0.0.1:{port}/ws/v1/runner");
    let agent_spec = format!("mock:{} --delay-ms 150", bins.mock_agent.display());
    let _runner = berry_e2e::spawn_runner_with_spec(&bins, port, "m-cancel", &agent_spec);

    // Wait until runner is online (machines endpoint), then dispatch prompt.
    let mut online = false;
    for _ in 0..80 {
        let resp = http
            .get(format!("{base_http}/api/v1/machines/m-cancel"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap();
        if resp.status() == 200 {
            let v: Value = resp.json().await.unwrap();
            if v["machine"]["onlineState"] == "online" {
                online = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(online, "runner never came online (url {hub_url})");

    let resp = http
        .post(format!("{base_http}/api/v1/sessions/{sid}/prompt"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "prompt": "slow work",
            "clientMessageId": "cm-cancel",
            "commandId": "cmd-cancel"
        }))
        .send()
        .await
        .expect("POST prompt");
    assert_eq!(
        resp.status(),
        reqwest::StatusCode::ACCEPTED,
        "prompt dispatch"
    );

    // Wait for turn.started to arrive: the turn is under way, and the
    // cancel reaches it mid-way. (In the moment after a runner comes up a
    // prompt waits in the queue for a moment and opens with `prompt.queued`;
    // a stop while it waits there is not what this is about.)
    let mut events: Vec<Value> = Vec::new();
    let started = |events: &[Value]| {
        events
            .iter()
            .any(|event| event["payload"]["type"] == "turn.started")
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while tokio::time::Instant::now() < deadline && !started(&events) {
        if let Some(frame) = recv_json(&mut client_ws, Duration::from_secs(2)).await
            && frame["method"] == "hub.event"
        {
            events.push(frame["params"]["event"].clone());
        }
    }
    assert!(started(&events), "no turn.started before cancel");

    let resp = http
        .post(format!("{base_http}/api/v1/sessions/{sid}/cancel"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"commandId": "cmd-cancel", "reason": "e2e cancel"}))
        .send()
        .await
        .expect("POST cancel");
    assert!(
        resp.status().is_success(),
        "cancel status {}",
        resp.status()
    );

    // Collect until turn.ended.
    while tokio::time::Instant::now() < deadline {
        let Some(frame) = recv_json(&mut client_ws, Duration::from_secs(10)).await else {
            break;
        };
        if frame["method"] == "hub.event" {
            let event = frame["params"]["event"].clone();
            let ty = event["payload"]["type"].as_str().unwrap_or("").to_string();
            events.push(event);
            if ty == "turn.ended" {
                break;
            }
        }
    }
    let types: Vec<String> = events
        .iter()
        .map(|e| e["payload"]["type"].as_str().unwrap_or("").to_string())
        .collect();
    let ended = events.last().expect("turn.ended missing");
    assert_eq!(
        ended["payload"]["type"], "turn.ended",
        "stream did not end with turn.ended: {types:?}"
    );
    assert_eq!(ended["payload"]["outcome"], "cancelled", "types={types:?}");
    assert!(
        !types.iter().any(|t| t == "plan.updated"),
        "cancelled turn should not reach plan.updated: {types:?}"
    );

    // The REST log has the same events, and the session cursor reflects them.
    let resp = http
        .get(format!(
            "{base_http}/api/v1/sessions/{sid}/events?limit=500"
        ))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    let page: Value = resp.json().await.unwrap();
    assert_eq!(page["events"].as_array().unwrap().len(), events.len());

    db.cleanup().await;
}

#[tokio::test]
async fn hub_runner_permission_roundtrip() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let Some(bins) = locate_binaries() else {
        eprintln!("skip: binaries not built; run `cargo build --workspace` first");
        db.cleanup().await;
        return;
    };

    let port = free_port();
    let _hub = spawn_hub(&bins, port, &db.url);
    let base_http = format!("http://127.0.0.1:{port}");
    if let Err(err) = wait_health(&base_http, Duration::from_secs(90)).await {
        panic!("hub did not become healthy: {err}");
    }

    let http = reqwest::Client::new();
    let resp = http
        .post(format!("{base_http}/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": "m-perm", "agent": "mock", "tag": "perm"}))
        .send()
        .await
        .expect("POST /sessions");
    assert!(
        resp.status().is_success(),
        "create session status {}",
        resp.status()
    );
    let created: Value = resp.json().await.expect("create session json");
    let sid = created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();

    // Client subscribes before the turn starts (empty replay).
    let ws_url = format!("ws://127.0.0.1:{port}/ws/v1/client?token={CLIENT_TOKEN}");
    let mut client_ws = ws_connect(&ws_url).await;
    send_json(
        &mut client_ws,
        &json!({"id": "sub-1", "method": "client.subscribe", "params": {"sessionId": sid}}),
    )
    .await;
    let mut subscribed = false;
    for _ in 0..25 {
        if let Some(frame) = recv_json(&mut client_ws, Duration::from_millis(300)).await {
            if frame["method"] == "hub.subscribed" {
                subscribed = true;
                break;
            }
        } else {
            break;
        }
    }
    assert!(subscribed, "client did not receive hub.subscribed");

    // Runner with the mock ACP agent issuing one permission request per turn;
    // permissions stay deferred until the client answers over REST. The agent
    // waits long for the answer: on a slow machine (CI) the round trip over
    // hub, runner and client takes more than the mock's two seconds, and an
    // agent that gave up ends its turn before the answer is in the stream.
    let agent_spec = format!(
        "mock:{} --permission --permission-wait-ms 30000",
        bins.mock_agent.display()
    );
    let _runner = berry_e2e::spawn_runner_with_spec_and_args(
        &bins,
        port,
        "m-perm",
        &agent_spec,
        &["--permissions", "defer"],
    );

    // Wait until the runner is online.
    let mut online = false;
    for _ in 0..80 {
        let resp = http
            .get(format!("{base_http}/api/v1/machines/m-perm"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap();
        if resp.status() == 200 {
            let v: Value = resp.json().await.unwrap();
            if v["machine"]["onlineState"] == "online" {
                online = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(online, "runner never came online");

    let resp = http
        .post(format!("{base_http}/api/v1/sessions/{sid}/prompt"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "prompt": "do something requiring approval",
            "clientMessageId": "cm-perm",
            "commandId": "cmd-prompt-perm"
        }))
        .send()
        .await
        .expect("POST prompt");
    assert_eq!(
        resp.status(),
        reqwest::StatusCode::ACCEPTED,
        "prompt dispatch"
    );

    // Collect events; on permission.requested, answer via REST and keep going.
    let mut events: Vec<Value> = Vec::new();
    let mut responded = false;
    let mut chosen_option: Option<String> = None;
    let mut permission_request_id: Option<String> = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    while tokio::time::Instant::now() < deadline {
        let Some(frame) = recv_json(&mut client_ws, Duration::from_secs(10)).await else {
            break;
        };
        if frame["method"] != "hub.event" {
            continue;
        }
        let event = frame["params"]["event"].clone();
        let ty = event["payload"]["type"].as_str().unwrap_or("").to_string();
        if ty == "permission.requested" && !responded {
            let request = &event["payload"]["request"];
            let request_id = request["requestId"]
                .as_str()
                .expect("requestId")
                .to_string();
            assert_eq!(request["kind"], "approval");
            assert_eq!(request["toolCallId"], "tool-1");
            assert_eq!(request["title"], "write_file");
            assert_eq!(request["input"]["path"], "x.txt");
            let options = request["options"].as_array().expect("options");
            let option_ids: Vec<&str> = options
                .iter()
                .filter_map(|o| o["optionId"].as_str())
                .collect();
            assert_eq!(option_ids, vec!["reject", "allow"]);
            let chosen = options
                .iter()
                .find(|o| {
                    matches!(
                        o["kind"].as_str(),
                        Some("allow_once") | Some("allow_always")
                    )
                })
                .map(|o| o["optionId"].as_str().expect("optionId").to_string())
                .expect("an allow option");
            assert_eq!(chosen, "allow");

            let resp = http
                .post(format!(
                    "{base_http}/api/v1/sessions/{sid}/permissions/{request_id}"
                ))
                .bearer_auth(CLIENT_TOKEN)
                .json(&json!({"commandId": "cmd-perm-1", "optionId": chosen}))
                .send()
                .await
                .expect("POST permission");
            assert_eq!(
                resp.status(),
                reqwest::StatusCode::ACCEPTED,
                "respond permission status"
            );
            let body: Value = resp.json().await.expect("respond permission json");
            assert_eq!(body["commandId"], "cmd-perm-1");
            assert_eq!(body["state"], "dispatched");

            chosen_option = Some(chosen);
            permission_request_id = Some(request_id);
            responded = true;
        }
        events.push(event);
        if ty == "turn.ended" {
            break;
        }
    }
    assert!(responded, "permission.requested never arrived over WS");
    assert!(!events.is_empty(), "no events received over WS");

    let types: Vec<String> = events
        .iter()
        .map(|e| e["payload"]["type"].as_str().unwrap_or("").to_string())
        .collect();
    assert_eq!(
        run_opens_at(&types),
        Some("turn.started"),
        "types={types:?}"
    );
    assert_eq!(
        types
            .iter()
            .rev()
            .find(|t| t.as_str() != "session.title.changed")
            .map(String::as_str),
        Some("turn.ended"),
        "types={types:?}"
    );
    assert!(
        !types.iter().any(|t| t == "permission.cancelled"),
        "types={types:?}"
    );
    let requested_idx = types
        .iter()
        .position(|t| t == "permission.requested")
        .expect("permission.requested in stream");
    let resolved_idx = types
        .iter()
        .position(|t| t == "permission.resolved")
        .unwrap_or_else(|| panic!("permission.resolved in stream: {types:?}"));
    assert!(
        resolved_idx > requested_idx
            && types[requested_idx + 1..resolved_idx]
                .iter()
                .all(|t| t == "session.title.changed"),
        "resolved must follow requested directly (ignoring title events): {types:?}"
    );
    let request_id = permission_request_id.as_deref();
    let chosen = chosen_option.as_deref();
    assert_eq!(events[requested_idx]["channel"], "control");
    let resolved_payload = &events[resolved_idx]["payload"];
    assert_eq!(resolved_payload["requestId"].as_str(), request_id);
    assert_eq!(resolved_payload["optionId"].as_str(), chosen);
    assert_eq!(resolved_payload["outcome"], "selected");
    assert_eq!(resolved_payload["resolvedBy"], "client");
    assert_eq!(events[resolved_idx]["channel"], "control");

    let ended = events.last().unwrap();
    assert_eq!(ended["payload"]["outcome"], "completed");
    let settled = events
        .iter()
        .find(|e| e["payload"]["type"] == "message.settled")
        .expect("message.settled present");
    assert_eq!(settled["payload"]["finalText"], "Hello world");
    assert!(
        types.iter().any(|t| t == "plan.updated"),
        "mock agent must finish its turn after the permission response: {types:?}"
    );

    // Envelope invariants: session, epoch, contiguous seq, unique eventId, origin, source.
    let mut seen_ids = HashSet::new();
    for (i, ev) in events.iter().enumerate() {
        assert_eq!(ev["sessionId"], sid.as_str());
        assert_eq!(ev["epoch"], 0);
        assert_eq!(
            ev["seq"],
            (i + 1) as i64,
            "seq must be contiguous; types={types:?}"
        );
        let eid = ev["eventId"].as_str().expect("eventId");
        assert!(eid.starts_with("evt_"), "eventId shape: {eid}");
        assert!(seen_ids.insert(eid.to_string()), "duplicate eventId {eid}");
        assert_eq!(ev["origin"], "live");
        // Hub-generated events (e.g. session.title.changed) carry source.kind=hub
        // with no agent; runner-emitted events must carry the ACP adapter name.
        if ev["source"]["kind"] == "hub" {
            assert!(ev["source"]["agent"].is_null(), "hub event source: {ev}");
        } else {
            assert_eq!(ev["source"]["agent"], "acp");
        }
        assert_eq!(ev["schemaVersion"], 1);
    }
    let n = events.len();

    // REST event log matches the WS stream exactly.
    let resp = http
        .get(format!(
            "{base_http}/api/v1/sessions/{sid}/events?limit=500"
        ))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let page: Value = resp.json().await.unwrap();
    assert_eq!(page["kind"], "events");
    let rest_events = page["events"].as_array().unwrap();
    assert_eq!(rest_events.len(), n);
    let rest_types: Vec<&str> = rest_events
        .iter()
        .map(|e| e["payload"]["type"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(
        rest_types,
        types.iter().map(String::as_str).collect::<Vec<_>>()
    );
    for (ws_ev, rest_ev) in events.iter().zip(rest_events.iter()) {
        assert_eq!(ws_ev["eventId"], rest_ev["eventId"]);
        assert_eq!(ws_ev["seq"], rest_ev["seq"]);
    }
    let rest_resolved = rest_events
        .iter()
        .find(|e| e["payload"]["type"] == "permission.resolved")
        .expect("permission.resolved in REST log");
    assert_eq!(rest_resolved["payload"]["resolvedBy"], "client");
    assert_eq!(rest_resolved["payload"]["optionId"].as_str(), chosen);

    db.cleanup().await;
}

#[tokio::test]
async fn hub_runner_permission_deny_roundtrip() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let Some(bins) = locate_binaries() else {
        eprintln!("skip: binaries not built; run `cargo build --workspace` first");
        db.cleanup().await;
        return;
    };

    let port = free_port();
    let _hub = spawn_hub(&bins, port, &db.url);
    let base_http = format!("http://127.0.0.1:{port}");
    if let Err(err) = wait_health(&base_http, Duration::from_secs(90)).await {
        panic!("hub did not become healthy: {err}");
    }

    let http = reqwest::Client::new();
    let resp = http
        .post(format!("{base_http}/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": "m-perm-deny", "agent": "mock", "tag": "permission-deny"}))
        .send()
        .await
        .expect("POST /sessions");
    assert!(
        resp.status().is_success(),
        "create session status {}",
        resp.status()
    );
    let created: Value = resp.json().await.expect("create session json");
    let sid = created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();

    let ws_url = format!("ws://127.0.0.1:{port}/ws/v1/client?token={CLIENT_TOKEN}");
    let mut client_ws = ws_connect(&ws_url).await;
    send_json(
        &mut client_ws,
        &json!({"id": "sub-1", "method": "client.subscribe", "params": {"sessionId": sid}}),
    )
    .await;
    let mut subscribed = false;
    for _ in 0..25 {
        if let Some(frame) = recv_json(&mut client_ws, Duration::from_millis(300)).await {
            if frame["method"] == "hub.subscribed" {
                subscribed = true;
                break;
            }
        } else {
            break;
        }
    }
    assert!(subscribed, "client did not receive hub.subscribed");

    let agent_spec = format!("mock:{} --permission", bins.mock_agent.display());
    let _runner = berry_e2e::spawn_runner_with_spec_and_args(
        &bins,
        port,
        "m-perm-deny",
        &agent_spec,
        &["--permissions", "defer"],
    );

    let mut online = false;
    for _ in 0..80 {
        let resp = http
            .get(format!("{base_http}/api/v1/machines/m-perm-deny"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap();
        if resp.status() == 200 {
            let v: Value = resp.json().await.unwrap();
            if v["machine"]["onlineState"] == "online" {
                online = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(online, "runner never came online");

    let resp = http
        .post(format!("{base_http}/api/v1/sessions/{sid}/prompt"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "prompt": "do something and get denied",
            "clientMessageId": "cm-perm-deny",
            "commandId": "cmd-prompt-deny"
        }))
        .send()
        .await
        .expect("POST prompt");
    assert_eq!(
        resp.status(),
        reqwest::StatusCode::ACCEPTED,
        "prompt dispatch"
    );

    let mut events: Vec<Value> = Vec::new();
    let mut responded = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    while tokio::time::Instant::now() < deadline {
        let Some(frame) = recv_json(&mut client_ws, Duration::from_secs(10)).await else {
            break;
        };
        if frame["method"] != "hub.event" {
            continue;
        }
        let event = frame["params"]["event"].clone();
        let ty = event["payload"]["type"].as_str().unwrap_or("").to_string();
        if ty == "permission.requested" && !responded {
            let request_id = event["payload"]["request"]["requestId"]
                .as_str()
                .expect("requestId")
                .to_string();
            // No optionId -> cancellation decision; payload reason is surfaced
            // on permission.cancelled.
            let resp = http
                .post(format!(
                    "{base_http}/api/v1/sessions/{sid}/permissions/{request_id}"
                ))
                .bearer_auth(CLIENT_TOKEN)
                .json(&json!({
                    "commandId": "cmd-deny-1",
                    "payload": {"reason": "user_denied"}
                }))
                .send()
                .await
                .expect("POST permission cancel");
            assert_eq!(
                resp.status(),
                reqwest::StatusCode::ACCEPTED,
                "respond permission cancel status"
            );
            responded = true;
        }
        events.push(event);
        if ty == "turn.ended" {
            break;
        }
    }
    assert!(responded, "permission.requested never arrived over WS");

    let types: Vec<&str> = events
        .iter()
        .map(|e| e["payload"]["type"].as_str().unwrap_or(""))
        .collect();
    assert!(
        !types.contains(&"permission.resolved"),
        "deny path must not resolve: {types:?}"
    );
    let requested_idx = types
        .iter()
        .position(|t| *t == "permission.requested")
        .expect("permission.requested in stream");
    let cancelled_idx = types
        .iter()
        .position(|t| *t == "permission.cancelled")
        .expect("permission.cancelled in stream");
    assert!(
        cancelled_idx > requested_idx
            && types[requested_idx + 1..cancelled_idx]
                .iter()
                .all(|t| *t == "session.title.changed"),
        "cancelled must follow requested directly (ignoring title events): {types:?}"
    );
    let cancelled_payload = &events[cancelled_idx]["payload"];
    assert_eq!(cancelled_payload["reason"], "user_denied");
    assert_eq!(events[cancelled_idx]["channel"], "control");
    assert_eq!(
        types.iter().rev().find(|t| **t != "session.title.changed"),
        Some(&"turn.ended"),
        "types={types:?}"
    );
    assert_eq!(events.last().unwrap()["payload"]["outcome"], "completed");

    for (i, ev) in events.iter().enumerate() {
        assert_eq!(ev["sessionId"], sid.as_str());
        assert_eq!(ev["epoch"], 0);
        assert_eq!(ev["seq"], (i + 1) as i64, "seq contiguous: {types:?}");
        assert_eq!(ev["origin"], "live");
        assert_eq!(ev["schemaVersion"], 1);
    }

    let resp = http
        .get(format!(
            "{base_http}/api/v1/sessions/{sid}/events?limit=500"
        ))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let page: Value = resp.json().await.unwrap();
    let rest_events = page["events"].as_array().unwrap();
    assert_eq!(rest_events.len(), events.len());
    let rest_cancelled = rest_events
        .iter()
        .find(|e| e["payload"]["type"] == "permission.cancelled")
        .expect("permission.cancelled in REST log");
    assert_eq!(rest_cancelled["payload"]["reason"], "user_denied");

    db.cleanup().await;
}

#[tokio::test]
async fn hub_runner_question_roundtrip() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let Some(bins) = locate_binaries() else {
        eprintln!("skip: binaries not built; run `cargo build --workspace` first");
        db.cleanup().await;
        return;
    };

    let port = free_port();
    let _hub = spawn_hub(&bins, port, &db.url);
    let base_http = format!("http://127.0.0.1:{port}");
    if let Err(err) = wait_health(&base_http, Duration::from_secs(90)).await {
        panic!("hub did not become healthy: {err}");
    }

    let http = reqwest::Client::new();
    let resp = http
        .post(format!("{base_http}/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": "m-question", "agent": "mock", "tag": "question"}))
        .send()
        .await
        .expect("POST /sessions");
    assert!(
        resp.status().is_success(),
        "create session status {}",
        resp.status()
    );
    let created: Value = resp.json().await.expect("create session json");
    let sid = created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();

    // Client subscribes before the turn starts (empty replay).
    let ws_url = format!("ws://127.0.0.1:{port}/ws/v1/client?token={CLIENT_TOKEN}");
    let mut client_ws = ws_connect(&ws_url).await;
    send_json(
        &mut client_ws,
        &json!({"id": "sub-1", "method": "client.subscribe", "params": {"sessionId": sid}}),
    )
    .await;
    let mut subscribed = false;
    for _ in 0..25 {
        if let Some(frame) = recv_json(&mut client_ws, Duration::from_millis(300)).await {
            if frame["method"] == "hub.subscribed" {
                subscribed = true;
                break;
            }
        } else {
            break;
        }
    }
    assert!(subscribed, "client did not receive hub.subscribed");

    // Runner with the mock ACP agent issuing one elicitation/create question
    // per turn; it waits for the client's REST answer.
    let agent_spec = format!("mock:{} --question", bins.mock_agent.display());
    let _runner =
        berry_e2e::spawn_runner_with_spec_and_args(&bins, port, "m-question", &agent_spec, &[]);

    // Wait until the runner is online.
    let mut online = false;
    for _ in 0..80 {
        let resp = http
            .get(format!("{base_http}/api/v1/machines/m-question"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap();
        if resp.status() == 200 {
            let v: Value = resp.json().await.unwrap();
            if v["machine"]["onlineState"] == "online" {
                online = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(online, "runner never came online");

    let resp = http
        .post(format!("{base_http}/api/v1/sessions/{sid}/prompt"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "prompt": "ask me something",
            "clientMessageId": "cm-question",
            "commandId": "cmd-prompt-question"
        }))
        .send()
        .await
        .expect("POST prompt");
    assert_eq!(
        resp.status(),
        reqwest::StatusCode::ACCEPTED,
        "prompt dispatch"
    );

    // Collect events; on question.requested, answer via REST and keep going.
    let mut events: Vec<Value> = Vec::new();
    let mut responded = false;
    let mut question_request_id: Option<String> = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    while tokio::time::Instant::now() < deadline {
        let Some(frame) = recv_json(&mut client_ws, Duration::from_secs(10)).await else {
            break;
        };
        if frame["method"] != "hub.event" {
            continue;
        }
        let event = frame["params"]["event"].clone();
        let ty = event["payload"]["type"].as_str().unwrap_or("").to_string();
        if ty == "question.requested" && !responded {
            let question = &event["payload"]["question"];
            let request_id = question["requestId"]
                .as_str()
                .expect("requestId")
                .to_string();
            assert!(
                request_id.starts_with("q-"),
                "requestId shape: {request_id}"
            );
            assert_eq!(question["sessionId"], sid.as_str());
            assert!(question["turnId"].is_string(), "turnId present: {question}");
            assert_eq!(question["toolCallId"], "tool-q");
            assert_eq!(question["prompt"], "Pick one");
            let fields = &question["fields"];
            assert_eq!(fields["type"], "object");
            assert_eq!(fields["properties"]["choice"]["type"], "string");
            assert_eq!(fields["properties"]["choice"]["oneOf"][0]["const"], "A");
            assert_eq!(fields["properties"]["choice"]["oneOf"][1]["const"], "B");

            let resp = http
                .post(format!(
                    "{base_http}/api/v1/sessions/{sid}/questions/{request_id}"
                ))
                .bearer_auth(CLIENT_TOKEN)
                .json(&json!({
                    "commandId": "cmd-q-1",
                    "answers": {"choice": "A"}
                }))
                .send()
                .await
                .expect("POST question");
            assert_eq!(
                resp.status(),
                reqwest::StatusCode::ACCEPTED,
                "respond question status"
            );
            let body: Value = resp.json().await.expect("respond question json");
            assert_eq!(body["commandId"], "cmd-q-1");
            assert_eq!(body["state"], "dispatched");

            question_request_id = Some(request_id);
            responded = true;
        }
        events.push(event);
        if ty == "turn.ended" {
            break;
        }
    }
    assert!(responded, "question.requested never arrived over WS");
    assert!(!events.is_empty(), "no events received over WS");

    let types: Vec<String> = events
        .iter()
        .map(|e| e["payload"]["type"].as_str().unwrap_or("").to_string())
        .collect();
    assert_eq!(
        run_opens_at(&types),
        Some("turn.started"),
        "types={types:?}"
    );
    assert_eq!(
        types
            .iter()
            .rev()
            .find(|t| t.as_str() != "session.title.changed")
            .map(String::as_str),
        Some("turn.ended"),
        "types={types:?}"
    );
    assert!(
        !types.iter().any(|t| t == "question.cancelled"),
        "types={types:?}"
    );
    let requested_idx = types
        .iter()
        .position(|t| t == "question.requested")
        .expect("question.requested in stream");
    let resolved_idx = types
        .iter()
        .position(|t| t == "question.resolved")
        .expect("question.resolved in stream");
    assert!(
        resolved_idx > requested_idx
            && types[requested_idx + 1..resolved_idx]
                .iter()
                .all(|t| t == "session.title.changed"),
        "resolved must follow requested directly (ignoring title events): {types:?}"
    );
    assert_eq!(events[requested_idx]["channel"], "control");
    assert_eq!(
        events[requested_idx]["payload"]["question"]["requestId"].as_str(),
        question_request_id.as_deref()
    );
    let resolved_payload = &events[resolved_idx]["payload"];
    assert_eq!(
        resolved_payload["requestId"].as_str(),
        question_request_id.as_deref()
    );
    assert_eq!(resolved_payload["answers"], json!({"choice": "A"}));
    assert_eq!(events[resolved_idx]["channel"], "control");

    let ended = events.last().unwrap();
    assert_eq!(ended["payload"]["outcome"], "completed");
    assert_eq!(ended["payload"]["stopReason"], "end_turn");
    let settled = events
        .iter()
        .find(|e| e["payload"]["type"] == "message.settled")
        .expect("message.settled present");
    let final_text = settled["payload"]["finalText"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    assert!(
        final_text.contains("answer:accept:{\"choice\":\"A\"}"),
        "mock agent must record the accepted answer; finalText={final_text:?}"
    );
    assert!(
        types.iter().any(|t| t == "plan.updated"),
        "mock agent must finish its turn after the question answer: {types:?}"
    );

    // Envelope invariants + REST log parity.
    let mut seen_ids = HashSet::new();
    for (i, ev) in events.iter().enumerate() {
        assert_eq!(ev["sessionId"], sid.as_str());
        assert_eq!(ev["epoch"], 0);
        assert_eq!(
            ev["seq"],
            (i + 1) as i64,
            "seq must be contiguous; types={types:?}"
        );
        let eid = ev["eventId"].as_str().expect("eventId");
        assert!(eid.starts_with("evt_"), "eventId shape: {eid}");
        assert!(seen_ids.insert(eid.to_string()), "duplicate eventId {eid}");
        assert_eq!(ev["origin"], "live");
        // Hub-generated events (e.g. session.title.changed) carry source.kind=hub
        // with no agent; runner-emitted events must carry the ACP adapter name.
        if ev["source"]["kind"] == "hub" {
            assert!(ev["source"]["agent"].is_null(), "hub event source: {ev}");
        } else {
            assert_eq!(ev["source"]["agent"], "acp");
        }
        assert_eq!(ev["schemaVersion"], 1);
    }
    let n = events.len();

    let resp = http
        .get(format!(
            "{base_http}/api/v1/sessions/{sid}/events?limit=500"
        ))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let page: Value = resp.json().await.unwrap();
    assert_eq!(page["kind"], "events");
    let rest_events = page["events"].as_array().unwrap();
    assert_eq!(rest_events.len(), n);
    let rest_types: Vec<&str> = rest_events
        .iter()
        .map(|e| e["payload"]["type"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(
        rest_types,
        types.iter().map(String::as_str).collect::<Vec<_>>()
    );
    for (ws_ev, rest_ev) in events.iter().zip(rest_events.iter()) {
        assert_eq!(ws_ev["eventId"], rest_ev["eventId"]);
        assert_eq!(ws_ev["seq"], rest_ev["seq"]);
    }
    let rest_resolved = rest_events
        .iter()
        .find(|e| e["payload"]["type"] == "question.resolved")
        .expect("question.resolved in REST log");
    assert_eq!(rest_resolved["payload"]["answers"], json!({"choice": "A"}));

    db.cleanup().await;
}

/// Send a prompt until a runner is online to take it (recording 409s while
/// the runner connects). Panics if it never becomes accepted.
async fn send_prompt_until_accepted(
    http: &reqwest::Client,
    base_http: &str,
    sid: &str,
    prompt: &str,
    client_message_id: &str,
    command_id: &str,
) {
    for _ in 0..80 {
        let resp = http
            .post(format!("{base_http}/api/v1/sessions/{sid}/prompt"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({
                "prompt": prompt,
                "clientMessageId": client_message_id,
                "commandId": command_id
            }))
            .send()
            .await
            .expect("POST prompt");
        let status = resp.status();
        if status == reqwest::StatusCode::ACCEPTED {
            return;
        }
        assert!(
            status == reqwest::StatusCode::CONFLICT || status == reqwest::StatusCode::OK,
            "unexpected prompt status {status}"
        );
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    panic!("prompt {command_id} never dispatched (runner stayed offline?)");
}

/// Where the run opens: the first event that is neither the title nor — for
/// a prompt that waited in the queue, as one does in the moment after its
/// runner comes up — its own `prompt.queued` and `prompt.consumed`.
fn run_opens_at(types: &[String]) -> Option<&str> {
    types
        .iter()
        .find(|t| {
            !matches!(
                t.as_str(),
                "session.title.changed"
                    | "prompt.queued"
                    | "prompt.consumed"
                    | "prompt.wait_changed"
            )
        })
        .map(String::as_str)
}

/// Read `hub.event` frames from the client WS into `events` until a
/// `turn.ended` arrives.
async fn collect_until_turn_ended(client_ws: &mut berry_e2e::Ws, events: &mut Vec<Value>) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    while tokio::time::Instant::now() < deadline {
        let Some(frame) = recv_json(client_ws, Duration::from_secs(10)).await else {
            panic!("client ws closed before turn.ended");
        };
        if frame["method"] != "hub.event" {
            continue;
        }
        let event = frame["params"]["event"].clone();
        let ty = event["payload"]["type"].as_str().unwrap_or("").to_string();
        let ended = ty == "turn.ended";
        events.push(event);
        if ended {
            return;
        }
    }
    panic!("no turn.ended within 30s");
}

/// Wait until the hub lists `machine` as online (or not) — the machine row
/// carries `onlineState`.
async fn wait_machine_state(http: &reqwest::Client, base_http: &str, machine: &str, online: bool) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    loop {
        let machines: Value = http
            .get(format!("{base_http}/api/v1/machines"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .expect("GET machines")
            .json()
            .await
            .expect("machines json");
        let found = machines["machines"]
            .as_array()
            .map(|list| {
                list.iter()
                    .any(|m| m["id"] == machine && (m["onlineState"] == "online") == online)
            })
            .unwrap_or(false);
        if found {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "machine {machine} never became online={online}: {machines}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// A prompt written while its machine is away waits in the queue and goes out
/// on the runner's next hello — and runs once. The settling that follows that
/// hello used to take it for a prompt the connection before never ran, since
/// it was made before the hello that handed it out: `prompt.requeued`, and
/// with the first run's end the copy put back went out, and the same prompt
/// ran a second time (2026-12-29).
#[tokio::test]
async fn hub_runner_offline_prompt_runs_once() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let Some(bins) = locate_binaries() else {
        eprintln!("skip: binaries not built; run `cargo build --workspace` first");
        db.cleanup().await;
        return;
    };

    let port = free_port();
    let _hub = spawn_hub(&bins, port, &db.url);
    let base_http = format!("http://127.0.0.1:{port}");
    if let Err(err) = wait_health(&base_http, Duration::from_secs(90)).await {
        panic!("hub did not become healthy: {err}");
    }

    let http = reqwest::Client::new();
    let resp = http
        .post(format!("{base_http}/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": "m-offline", "agent": "mock", "tag": "e2e"}))
        .send()
        .await
        .expect("POST /sessions");
    assert!(
        resp.status().is_success(),
        "create session status {}",
        resp.status()
    );
    let created: Value = resp.json().await.expect("create session json");
    let sid = created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();

    let ws_url = format!("ws://127.0.0.1:{port}/ws/v1/client?token={CLIENT_TOKEN}");
    let mut client_ws = ws_connect(&ws_url).await;
    send_json(
        &mut client_ws,
        &json!({"id": "sub-1", "method": "client.subscribe", "params": {"sessionId": sid}}),
    )
    .await;
    let mut subscribed = false;
    for _ in 0..25 {
        if let Some(frame) = recv_json(&mut client_ws, Duration::from_millis(300)).await
            && frame["method"] == "hub.subscribed"
        {
            subscribed = true;
            break;
        }
    }
    assert!(subscribed, "client did not receive hub.subscribed");

    // Nothing is connected for the machine: what the person wrote waits.
    let resp = http
        .post(format!("{base_http}/api/v1/sessions/{sid}/prompt"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "prompt": "while you were away",
            "clientMessageId": "cm-offline",
            "commandId": "cmd-offline"
        }))
        .send()
        .await
        .expect("POST prompt");
    assert_eq!(
        resp.status(),
        reqwest::StatusCode::ACCEPTED,
        "a prompt for a machine that is away is accepted"
    );
    let answer: Value = resp.json().await.expect("prompt json");
    assert_eq!(answer["state"], "queued", "{answer}");

    // The runner comes up, and the prompt runs once: it is not put back while
    // the runner has it, and no second turn starts for it. Read on for two
    // seconds past the turn's end, which is when the copy used to go out.
    let _runner = spawn_runner(&bins, port, "m-offline");
    let mut types: Vec<String> = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    let mut ended_at: Option<tokio::time::Instant> = None;
    while tokio::time::Instant::now() < deadline {
        let wait = match ended_at {
            Some(at) => Duration::from_secs(2).saturating_sub(at.elapsed()),
            None => Duration::from_secs(10),
        };
        if wait.is_zero() {
            break;
        }
        let Some(frame) = recv_json(&mut client_ws, wait).await else {
            break;
        };
        if frame["method"] != "hub.event" {
            continue;
        }
        let ty = frame["params"]["event"]["payload"]["type"]
            .as_str()
            .unwrap_or("")
            .to_string();
        if ty == "turn.ended" && ended_at.is_none() {
            ended_at = Some(tokio::time::Instant::now());
        }
        types.push(ty);
    }
    assert!(ended_at.is_some(), "the turn never ended: {types:?}");
    assert_eq!(
        types.iter().filter(|t| *t == "turn.started").count(),
        1,
        "the prompt ran once: {types:?}"
    );
    assert_eq!(
        types.iter().filter(|t| *t == "turn.ended").count(),
        1,
        "{types:?}"
    );
    assert!(
        !types.iter().any(|t| t == "prompt.requeued"),
        "the prompt was put back while the runner had it: {types:?}"
    );
    assert_eq!(
        types.first().map(String::as_str),
        Some("prompt.queued"),
        "{types:?}"
    );

    // Nothing of it is left in the queue.
    let queue: Value = http
        .get(format!("{base_http}/api/v1/sessions/{sid}/queue"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET queue")
        .json()
        .await
        .expect("queue json");
    assert!(
        queue["items"].as_array().is_none_or(<Vec<Value>>::is_empty),
        "{queue}"
    );
    db.cleanup().await;
}

/// A runner that restarts does not reuse the identity of the turn it already
/// ran: the hub numbers each turn, and the second runner's first turn is the
/// hub's next number, so neither the turn ids nor the two answers collide.
#[tokio::test]
async fn hub_runner_restart_keeps_both_turns_and_their_answers() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let Some(bins) = locate_binaries() else {
        eprintln!("skip: binaries not built; run `cargo build --workspace` first");
        db.cleanup().await;
        return;
    };

    let port = free_port();
    let _hub = spawn_hub(&bins, port, &db.url);
    let base_http = format!("http://127.0.0.1:{port}");
    if let Err(err) = wait_health(&base_http, Duration::from_secs(90)).await {
        panic!("hub did not become healthy: {err}");
    }
    let http = reqwest::Client::new();
    let created: Value = http
        .post(format!("{base_http}/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": "m-restart", "agent": "mock", "tag": "e2e-restart"}))
        .send()
        .await
        .expect("POST /sessions")
        .json()
        .await
        .expect("session json");
    let sid = created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();

    let ws_url = format!("ws://127.0.0.1:{port}/ws/v1/client?token={CLIENT_TOKEN}");
    let mut client_ws = ws_connect(&ws_url).await;
    send_json(
        &mut client_ws,
        &json!({"id": "sub-1", "method": "client.subscribe", "params": {"sessionId": sid}}),
    )
    .await;
    let mut subscribed = false;
    for _ in 0..25 {
        if let Some(frame) = recv_json(&mut client_ws, Duration::from_millis(300)).await {
            if frame["method"] == "hub.subscribed" {
                subscribed = true;
                break;
            }
        } else {
            break;
        }
    }
    assert!(subscribed, "client did not receive hub.subscribed");

    // Turn 1 on runner A.
    let mut first_runner = Some(spawn_runner(&bins, port, "m-restart"));
    send_prompt_until_accepted(&http, &base_http, &sid, "first turn", "cm-1", "cmd-1").await;
    let mut events: Vec<Value> = Vec::new();
    collect_until_turn_ended(&mut client_ws, &mut events).await;
    assert_eq!(
        events.last().unwrap()["payload"]["outcome"],
        "completed",
        "first turn completes: {events:?}"
    );

    // The runner goes away after the turn was answered; a fresh runner
    // process starts at turn number 1 of its own. Wait for the hub to see
    // the machine go offline before starting the new one, and for the new
    // one to be online before sending the next prompt (a runner that is
    // being replaced is not the one to send to).
    if let Some(mut runner) = first_runner.take() {
        let _ = runner.0.kill();
        let _ = runner.0.wait();
    }
    wait_machine_state(&http, &base_http, "m-restart", false).await;
    let _second_runner = spawn_runner(&bins, port, "m-restart");
    wait_machine_state(&http, &base_http, "m-restart", true).await;
    // The hello's own post-registration step (turn recovery, queue dispatch)
    // runs right after the handle appears; give it a moment.
    tokio::time::sleep(Duration::from_millis(200)).await;

    // Turn 2 on runner B (the list stays; the new runner connects as m-restart).
    send_prompt_until_accepted(&http, &base_http, &sid, "second turn", "cm-2", "cmd-2").await;
    collect_until_turn_ended(&mut client_ws, &mut events).await;
    assert_eq!(
        events.last().unwrap()["payload"]["outcome"],
        "completed",
        "second turn completes: {events:?}"
    );

    // Two turns, each with the hub's own id, each ended once.
    let starts: Vec<&Value> = events
        .iter()
        .filter(|e| e["payload"]["type"] == "turn.started")
        .collect();
    assert_eq!(starts.len(), 2, "two turns start: {events:?}");
    let turn_ids: HashSet<&str> = starts.iter().filter_map(|e| e["turnId"].as_str()).collect();
    assert_eq!(
        turn_ids.len(),
        2,
        "the restarted runner's turn gets a new id, not runner A's: {starts:?}"
    );
    let ends: Vec<&Value> = events
        .iter()
        .filter(|e| e["payload"]["type"] == "turn.ended")
        .collect();
    assert_eq!(ends.len(), 2, "each turn ends once: {events:?}");
    for end in &ends {
        assert_eq!(end["payload"]["outcome"], "completed", "{end}");
    }
    let settled: Vec<&Value> = events
        .iter()
        .filter(|e| e["payload"]["type"] == "message.settled")
        .collect();
    assert_eq!(settled.len(), 2, "both answers settle: {events:?}");

    // The message projection keeps both answers, with distinct ids.
    let msgs: Value = http
        .get(format!(
            "{base_http}/api/v1/sessions/{sid}/messages?limit=100"
        ))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET messages")
        .json()
        .await
        .expect("messages json");
    let assistant: Vec<&Value> = msgs["messages"]
        .as_array()
        .expect("messages")
        .iter()
        .filter(|m| m["role"] == "assistant")
        .collect();
    assert_eq!(assistant.len(), 2, "both answers are projected: {msgs}");
    let message_ids: HashSet<&str> = assistant.iter().filter_map(|m| m["id"].as_str()).collect();
    assert_eq!(
        message_ids.len(),
        2,
        "the second turn's answer did not overwrite the first: {msgs}"
    );
    for message in &assistant {
        assert_eq!(message["content"]["text"], "Hello world", "{message}");
    }

    db.cleanup().await;
}

/// Drive one prompt roundtrip against a given pair of binaries (current by
/// default, a previous build where named): the prompt is accepted, the turn
/// emits `turn.started` .. `message.settled` .. `turn.ended(completed)`.
async fn mixed_version_roundtrip(
    hub_bin: Option<std::path::PathBuf>,
    runner_bin: Option<std::path::PathBuf>,
    machine: &str,
    tag: &str,
) {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let Some(current) = locate_binaries() else {
        eprintln!("skip: binaries not built; run `cargo build --workspace` first");
        db.cleanup().await;
        return;
    };
    let bins = berry_e2e::Binaries {
        hub: hub_bin.unwrap_or(current.hub),
        runner: runner_bin.unwrap_or(current.runner),
        bot: current.bot,
        mock_agent: current.mock_agent,
    };

    let port = free_port();
    let _hub = spawn_hub(&bins, port, &db.url);
    let base_http = format!("http://127.0.0.1:{port}");
    if let Err(err) = wait_health(&base_http, Duration::from_secs(90)).await {
        panic!("{tag}: hub did not become healthy: {err}");
    }
    let http = reqwest::Client::new();
    let created: Value = http
        .post(format!("{base_http}/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": machine, "agent": "mock", "tag": tag}))
        .send()
        .await
        .expect("POST /sessions")
        .json()
        .await
        .expect("session json");
    let sid = created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();

    let ws_url = format!("ws://127.0.0.1:{port}/ws/v1/client?token={CLIENT_TOKEN}");
    let mut client_ws = ws_connect(&ws_url).await;
    send_json(
        &mut client_ws,
        &json!({"id": "sub-1", "method": "client.subscribe", "params": {"sessionId": sid}}),
    )
    .await;
    let mut subscribed = false;
    for _ in 0..25 {
        if let Some(frame) = recv_json(&mut client_ws, Duration::from_millis(300)).await {
            if frame["method"] == "hub.subscribed" {
                subscribed = true;
                break;
            }
        } else {
            break;
        }
    }
    assert!(subscribed, "{tag}: client did not receive hub.subscribed");

    let _runner = spawn_runner(&bins, port, machine);
    send_prompt_until_accepted(&http, &base_http, &sid, "hi 跨界版本", "cm-1", "cmd-1").await;
    let mut events: Vec<Value> = Vec::new();
    collect_until_turn_ended(&mut client_ws, &mut events).await;
    let types: Vec<&str> = events
        .iter()
        .filter_map(|e| e["payload"]["type"].as_str())
        .collect();
    assert!(types.contains(&"turn.started"), "{tag}: {types:?}");
    assert!(types.contains(&"message.settled"), "{tag}: {types:?}");
    assert_eq!(
        events.last().unwrap()["payload"]["outcome"],
        "completed",
        "{tag}: {events:?}"
    );
    let messages: Value = http
        .get(format!("{base_http}/api/v1/sessions/{sid}/messages"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET messages")
        .json()
        .await
        .expect("messages json");
    assert!(
        messages["messages"]
            .as_array()
            .is_some_and(|list| list.iter().any(|m| m["role"] == "assistant")),
        "{tag}: no assistant message projected: {messages}"
    );

    db.cleanup().await;
}

/// Mixed-version matrix (review §4.1 item 5): a previous runner build
/// against the current hub. `BERRY_E2E_PREV_RUNNER` names the binary; the
/// test skips when it is unset (locally point it at the old runner kept
/// beside the installed one).
#[tokio::test]
async fn previous_runner_against_current_hub_prompt_roundtrip() {
    let Ok(prev) = std::env::var("BERRY_E2E_PREV_RUNNER") else {
        eprintln!("skip: BERRY_E2E_PREV_RUNNER is not set");
        return;
    };
    let prev = std::path::PathBuf::from(prev);
    if !prev.exists() {
        eprintln!(
            "skip: BERRY_E2E_PREV_RUNNER does not exist: {}",
            prev.display()
        );
        return;
    }
    mixed_version_roundtrip(None, Some(prev), "m-prev-runner", "prev-runner").await;
}

/// Mixed-version matrix: a previous hub build against the current runner.
/// `BERRY_E2E_PREV_HUB` names the binary; the test skips when it is unset.
#[tokio::test]
async fn previous_hub_against_current_runner_prompt_roundtrip() {
    let Ok(prev) = std::env::var("BERRY_E2E_PREV_HUB") else {
        eprintln!("skip: BERRY_E2E_PREV_HUB is not set");
        return;
    };
    let prev = std::path::PathBuf::from(prev);
    if !prev.exists() {
        eprintln!(
            "skip: BERRY_E2E_PREV_HUB does not exist: {}",
            prev.display()
        );
        return;
    }
    mixed_version_roundtrip(Some(prev), None, "m-prev-hub", "prev-hub").await;
}
