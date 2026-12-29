//! The hub's side of a connection nobody reads: a runner whose socket went
//! half-open — a NAT or a VPN dropped it without telling either end — is
//! taken for gone once it stops taking frames for `socket_write_wait_ms`,
//! not kept "online" for as long as the stack keeps retransmitting to it.
//!
//! It used to be kept that long: fifteen minutes on 2026-12-29, a machine
//! listed online, answering nothing, the prompts queued to it waiting on a
//! writer stuck in one write — with the loop that would have noticed the
//! silence waiting behind it.

mod common;

use std::time::{Duration, Instant};

use common::*;
use reqwest::Client;
use serde_json::{Value, json};

/// One prompt stays under the hub's 256 KiB limit; sixty-four of them are
/// more than any socket takes from a peer that reads nothing — macOS gives
/// up within the first twenty, Linux tunes its buffers up to some ten
/// megabytes and needs the rest (CI, 2026-12-30).
const PROMPT_BYTES: usize = 200 * 1024;
const SESSIONS: usize = 64;

async fn post(client: &Client, hub: &Hub, path: &str, body: Value) -> (u16, Value) {
    let resp = client
        .post(hub.url(path))
        .bearer_auth(CLIENT_TOKEN)
        .json(&body)
        .send()
        .await
        .expect("request");
    let status = resp.status().as_u16();
    let value = resp.json().await.expect("JSON");
    (status, value)
}

async fn machine_state(client: &Client, hub: &Hub, machine: &str) -> String {
    let machines: Value = client
        .get(hub.url("/api/v1/machines"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET machines")
        .json()
        .await
        .expect("machines JSON");
    machines["machines"]
        .as_array()
        .and_then(|list| {
            list.iter()
                .find(|m| m["id"] == machine)
                .map(|m| m["onlineState"].to_string())
        })
        .unwrap_or_else(|| "not listed".to_string())
}

#[tokio::test]
async fn a_runner_that_stops_reading_is_taken_offline_within_the_write_wait() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let mut config = test_config(None);
    config.socket_write_wait_ms = 1_000;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = Client::new();

    // A runner that says hello — and is never read again: the stream is
    // kept, so the socket stays open with its buffers full.
    let never_read = connect_runner(&hub, "m-stuck").await;
    assert_eq!(machine_state(&client, &hub, "m-stuck").await, "\"online\"");

    // More to send it than its socket takes. The hub may have taken the
    // runner for gone before the last of these is posted: a prompt is then
    // refused while the connection is closing (409 `runner_unavailable`) or
    // queued for the machine's next hello (202) — both are its own answer,
    // and the point of this test is the taking-down itself.
    let mut sessions = Vec::new();
    for n in 0..SESSIONS {
        let (status, body) = post(
            &client,
            &hub,
            "/api/v1/sessions",
            json!({"machineId": "m-stuck"}),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        sessions.push(body["session"]["id"].as_str().unwrap().to_string());
        let (status, body) = post(
            &client,
            &hub,
            &format!("/api/v1/sessions/{}/prompt", sessions[n]),
            json!({"prompt": "x".repeat(PROMPT_BYTES)}),
        )
        .await;
        let gone = status == 409 && body["error"]["code"] == "runner_unavailable";
        assert!(status == 202 || gone, "prompt {n}: {status} {body}");
    }

    // Taken for gone: the write wait, and not the quarter of an hour the
    // stack takes to say so.
    let deadline = Instant::now() + Duration::from_secs(15);
    let state = loop {
        let state = machine_state(&client, &hub, "m-stuck").await;
        if state != "\"online\"" {
            break state;
        }
        assert!(
            Instant::now() < deadline,
            "the machine is still online 15 s after its runner stopped reading"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(state, "\"offline\"", "{state}");

    // What was handed to that runner waits for its next hello to learn
    // whether it took any of it (`a_prompt_the_runner_never_accepted…` in
    // `prompt_taken`): not this test's to say.

    drop(never_read);
    hub.abort();
    db.cleanup().await;
}
