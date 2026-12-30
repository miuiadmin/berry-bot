//! Real-process end-to-end test (Track 3-A2): a real Codex 0.180 goes through
//! berry-hub's relay (no key in the Codex process) to a fake Responses
//! gateway, driven by a real berry-runner.
//!
//! Ignored by default because it needs a real `codex` CLI (0.180) on the
//! machine. Run with:
//!   BERRY_TEST_MYSQL_URL=mysql://root:root@127.0.0.1:33307/berry_test \
//!   cargo test -p berry-e2e --test codex_real_e2e -- --ignored --nocapture
//! (build the workspace binaries first: `cargo build --workspace`).

use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use berry_e2e::{
    CLIENT_TOKEN, TempDb, free_port, locate_binaries, spawn_hub_with_env,
    spawn_runner_with_spec_and_env, wait_health,
};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const GATEWAY_KEY: &str = "e2e-codex-upstream-key";

#[derive(Debug, Clone)]
struct Seen {
    path: String,
    authorization: Option<String>,
    has_x_berry: bool,
    body: String,
}

fn sse_events() -> String {
    let message_item = json!({
        "id": "msg_e2e_1",
        "type": "message",
        "status": "completed",
        "role": "assistant",
        "content": [{"type": "output_text", "text": "HELLO_CODEX_OK", "annotations": []}]
    });
    let events = vec![
        (
            "response.created",
            json!({
                "type": "response.created", "sequence_number": 0,
                "response": {"id": "resp_e2e_1", "object": "response", "created_at": 0,
                             "status": "in_progress", "model": "gpt-6.3-astra", "output": []}
            }),
        ),
        (
            "response.in_progress",
            json!({
                "type": "response.in_progress", "sequence_number": 1,
                "response": {"id": "resp_e2e_1", "object": "response", "created_at": 0,
                             "status": "in_progress", "model": "gpt-6.3-astra", "output": []}
            }),
        ),
        (
            "response.output_item.added",
            json!({
                "type": "response.output_item.added", "sequence_number": 2, "output_index": 0,
                "item": {"id": "msg_e2e_1", "type": "message", "status": "in_progress",
                         "role": "assistant", "content": []}
            }),
        ),
        (
            "response.content_part.added",
            json!({
                "type": "response.content_part.added", "sequence_number": 3,
                "item_id": "msg_e2e_1", "output_index": 0, "content_index": 0,
                "part": {"type": "output_text", "text": "", "annotations": []}
            }),
        ),
        (
            "response.output_text.delta",
            json!({
                "type": "response.output_text.delta", "sequence_number": 4,
                "item_id": "msg_e2e_1", "output_index": 0, "content_index": 0,
                "delta": "HELLO_CODEX_OK"
            }),
        ),
        (
            "response.output_text.done",
            json!({
                "type": "response.output_text.done", "sequence_number": 5,
                "item_id": "msg_e2e_1", "output_index": 0, "content_index": 0,
                "text": "HELLO_CODEX_OK"
            }),
        ),
        (
            "response.content_part.done",
            json!({
                "type": "response.content_part.done", "sequence_number": 6,
                "item_id": "msg_e2e_1", "output_index": 0, "content_index": 0,
                "part": {"type": "output_text", "text": "HELLO_CODEX_OK", "annotations": []}
            }),
        ),
        (
            "response.output_item.done",
            json!({
                "type": "response.output_item.done", "sequence_number": 7, "output_index": 0,
                "item": message_item
            }),
        ),
        (
            "response.completed",
            json!({
                "type": "response.completed", "sequence_number": 8,
                "response": {
                    "id": "resp_e2e_1", "object": "response", "created_at": 0,
                    "status": "completed", "model": "gpt-6.3-astra",
                    "output": [message_item],
                    "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15}
                }
            }),
        ),
    ];
    let mut out = String::new();
    for (name, data) in events {
        out.push_str(&format!("event: {name}\ndata: {}\n\n", data));
    }
    out
}

/// One HTTP/1.1 exchange on a bare TCP socket: reads headers + body, answers
/// and closes. Enough for a fake Responses gateway with no extra deps.
async fn spawn_fake_gateway() -> (u16, Arc<Mutex<Vec<Seen>>>) {
    let seen: Arc<Mutex<Vec<Seen>>> = Arc::new(Mutex::new(Vec::new()));
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind gateway");
    let port = listener.local_addr().expect("addr").port();
    let log = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let log = log.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut header_end = None;
                let mut content_length = 0usize;
                loop {
                    let Ok(n) = stream.read(&mut tmp).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none()
                        && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                    {
                        header_end = Some(pos + 4);
                        let head = String::from_utf8_lossy(&buf[..pos]);
                        for line in head.lines() {
                            if let Some((name, value)) = line.split_once(':')
                                && name.eq_ignore_ascii_case("content-length")
                            {
                                content_length = value.trim().parse::<usize>().unwrap_or_default();
                            }
                        }
                    }
                    if let Some(end) = header_end
                        && buf.len() >= end + content_length
                    {
                        break;
                    }
                }
                let end = header_end.unwrap_or(buf.len());
                let head = String::from_utf8_lossy(&buf[..end]).to_string();
                let mut lines = head.lines();
                let request_line = lines.next().unwrap_or_default().to_string();
                let path = request_line
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or("/")
                    .to_string();
                let mut authorization = None;
                let mut has_x_berry = false;
                for line in lines {
                    if let Some((name, value)) = line.split_once(':') {
                        let name = name.trim().to_ascii_lowercase();
                        if name == "authorization" {
                            authorization = Some(value.trim().to_string());
                        }
                        if name.starts_with("x-berry-") {
                            has_x_berry = true;
                        }
                    }
                }
                let body = String::from_utf8_lossy(&buf[end..]).to_string();
                log.lock().unwrap().push(Seen {
                    path: path.clone(),
                    authorization,
                    has_x_berry,
                    body,
                });
                let (status, content_type, payload) = if path.ends_with("/responses") {
                    ("200 OK", "text/event-stream", sse_events())
                } else if path.ends_with("/models") {
                    (
                        "200 OK",
                        "application/json",
                        json!({"object": "list", "data": [{"id": "gpt-6.3-astra", "object": "model", "created": 0, "owned_by": "berry"}]}).to_string(),
                    )
                } else {
                    (
                        "404 Not Found",
                        "application/json",
                        "{\"error\":{\"message\":\"not found\"}}".to_string(),
                    )
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{payload}",
                    payload.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    (port, seen)
}

#[tokio::test]
#[ignore = "needs a real codex 0.180 CLI; run with --ignored"]
async fn real_codex_180_roundtrip_through_hub_relay() {
    let codex = std::env::var("BERRY_E2E_CODEX_BIN").unwrap_or_else(|_| "codex".to_string());
    let version = Command::new(&codex)
        .arg("--version")
        .output()
        .expect("real codex CLI must be installed for this test");
    let version = String::from_utf8_lossy(&version.stdout).trim().to_string();
    assert!(
        version.contains("0.180"),
        "expected Codex 0.180, got {version}"
    );
    let Some(db) = TempDb::new().await else {
        panic!("BERRY_TEST_MYSQL_URL is required for the real Codex E2E");
    };
    let Some(bins) = locate_binaries() else {
        panic!("build the workspace binaries first (`cargo build --workspace`)");
    };
    let (gateway_port, seen) = spawn_fake_gateway().await;
    let scratch = std::env::temp_dir().join(format!("berry-codex-e2e-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&scratch);
    let home = scratch.join("home");
    let claude_dir = home.join(".claude");
    let codex_home = home.join(".codex");
    let work = scratch.join("work");
    for dir in [&home, &claude_dir, &codex_home, &work] {
        std::fs::create_dir_all(dir).expect("scratch dir");
    }
    let codex_config = codex_home.join("config.toml");
    let codex_auth = codex_home.join("auth.json");
    std::fs::write(&codex_config, b"# untouched sentinel\n").unwrap();
    std::fs::write(&codex_auth, b"{}\n").unwrap();
    let config_before = std::fs::read(&codex_config).unwrap();
    let auth_before = std::fs::read(&codex_auth).unwrap();

    let port = free_port();
    let public_url = format!("http://127.0.0.1:{port}");
    let hub_env: Vec<(&str, &str)> = vec![
        ("BERRY_SECRET_KEY", "e2e-secret"),
        ("BERRY_PUBLIC_URL", &public_url),
        ("BERRY_MODEL_CATALOG_FILE", ""),
    ];
    let _hub = spawn_hub_with_env(&bins, port, &db.url, &hub_env);
    wait_health(&public_url, Duration::from_secs(30))
        .await
        .expect("hub health");

    let http = reqwest::Client::new();
    let created: Value = http
        .post(format!("{public_url}/api/v1/model-catalog/sources"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "name": "e2e-responses",
            "baseUrl": format!("http://127.0.0.1:{gateway_port}/v1"),
            "codex": {"protocol": "openai-responses"},
            "models": ["gpt-6.3-astra"],
            "key": GATEWAY_KEY,
        }))
        .send()
        .await
        .expect("create source")
        .json()
        .await
        .expect("status json");
    let source_id = created["catalog"]["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|source| source["name"] == "e2e-responses")
        .and_then(|source| source["id"].as_str())
        .expect("source id")
        .to_string();

    let home_str = home.to_string_lossy().to_string();
    let claude_str = claude_dir.to_string_lossy().to_string();
    let codex_str = codex_home.to_string_lossy().to_string();
    let agent_spec = format!("codex:{codex}");
    let runner_env: Vec<(&str, &str)> = vec![
        ("HOME", home_str.as_str()),
        ("CLAUDE_CONFIG_DIR", claude_str.as_str()),
        ("CODEX_HOME", codex_str.as_str()),
    ];
    let _runner = spawn_runner_with_spec_and_env(&bins, port, "m-codex", &agent_spec, &runner_env);

    // Wait for the runner to come online.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let machines: Value = http
            .get(format!("{public_url}/api/v1/machines"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if machines["machines"].as_array().is_some_and(|list| {
            list.iter()
                .any(|m| m["id"] == "m-codex" && m["onlineState"] == "online")
        }) {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "runner never came online: {machines}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    let session: Value = http
        .post(format!("{public_url}/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "machineId": "m-codex",
            "agent": "codex",
            "model": format!("{source_id}:gpt-6.3-astra"),
            "cwd": work.to_string_lossy(),
            "tag": "real-codex-e2e"
        }))
        .send()
        .await
        .expect("create session")
        .json()
        .await
        .expect("session json");
    let sid = session["session"]["id"].as_str().expect("sid").to_string();

    // Prompt (retry while the runner settles its first hello).
    let mut accepted = false;
    for _ in 0..80 {
        let resp = http
            .post(format!("{public_url}/api/v1/sessions/{sid}/prompt"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"prompt": "Reply HELLO_CODEX_OK and nothing else.", "clientMessageId": "cm-1"}))
            .send()
            .await
            .expect("POST prompt");
        let status = resp.status();
        if status == reqwest::StatusCode::ACCEPTED {
            accepted = true;
            break;
        }
        assert!(status.is_success() || status == reqwest::StatusCode::CONFLICT);
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    assert!(accepted, "the prompt was never accepted");

    // Wait until the assistant message appears (or the turn fails, showing why).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    loop {
        let messages: Value = http
            .get(format!(
                "{public_url}/api/v1/sessions/{sid}/messages?limit=20"
            ))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let text = messages["messages"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter(|m| m["role"] == "assistant")
                    .filter_map(|m| m["content"]["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();
        if text.contains("HELLO_CODEX_OK") {
            break;
        }
        if !text.is_empty() && tokio::time::Instant::now() > deadline - Duration::from_secs(60) {
            panic!("assistant answered without the marker: {text}");
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no HELLO_CODEX_OK within 90s (assistant text: {text})"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }

    // The gateway saw exactly the upstream key, never an x-berry-* header,
    // and a Responses request naming the model.
    {
        let requests = seen.lock().unwrap();
        let responses: Vec<&Seen> = requests
            .iter()
            .filter(|seen| seen.path.ends_with("/responses"))
            .collect();
        assert!(
            !responses.is_empty(),
            "gateway was never called: {requests:?}"
        );
        for request in &responses {
            assert_eq!(
                request.authorization.as_deref(),
                Some(format!("Bearer {GATEWAY_KEY}").as_str())
            );
            assert!(!request.has_x_berry, "x-berry-* reached the gateway");
            assert!(request.body.contains("gpt-6.3-astra"), "{}", request.body);
        }
    }
    // Relay audit has the call with usage read from the Responses stream.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let calls: Value = http
            .get(format!("{public_url}/api/v1/model-catalog/calls"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if calls["calls"].as_array().is_some_and(|list| {
            list.iter().any(|call| {
                call["gateway"] == format!("codex:{source_id}")
                    && call["status"] == 200
                    && call["inputTokens"] == 10
                    && call["outputTokens"] == 5
            })
        }) {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "audit never recorded the relayed usage: {calls}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // Runner never touched the user's Codex config or auth files.
    assert_eq!(std::fs::read(&codex_config).unwrap(), config_before);
    assert_eq!(std::fs::read(&codex_auth).unwrap(), auth_before);
    let _ = PathBuf::from(&work);
    db.cleanup().await;
}
