//! W0-01 SIGKILL fault-injection E2E: a real `berry-hub` child process takes a
//! P0 notice through the durable outbox and is killed with `SIGKILL` while
//! the sink is still holding the delivery. The row must stay `held` (never
//! marked `sent` before the sink accepted it); a freshly started hub process
//! reclaims the orphaned claim and delivers the notice exactly once.

mod common;

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::State as AxumState;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use berry_protocol::{BerryEvent, BerryEventPayload, Channel, RunnerEventBatch};
use common::{CLIENT_TOKEN, RUNNER_TOKEN, TempDb, connect_ws, recv_response, send_json};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};

#[derive(Clone)]
struct SinkState {
    /// 0 = hold the response open (simulates a delivery in flight when the hub
    /// dies), 1 = accept and record the notification.
    mode: Arc<AtomicU8>,
    held: Arc<AtomicUsize>,
    delivered: Arc<Mutex<Vec<Value>>>,
}

async fn sink_handler(AxumState(state): AxumState<SinkState>, Json(body): Json<Value>) -> Response {
    if state.mode.load(Ordering::SeqCst) == 0 {
        state.held.fetch_add(1, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_secs(60)).await;
        return (StatusCode::SERVICE_UNAVAILABLE, "held").into_response();
    }
    state
        .delivered
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .push(body);
    (StatusCode::OK, "ok").into_response()
}

fn hub_command(db_url: &str, webhook_url: &str, blob_dir: &PathBuf) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_berry-hub"));
    // The test process may inherit a running runner's BERRY_* environment;
    // start the child from a clean slate so the fixture is deterministic.
    cmd.env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("BERRY_HUB_MYSQL_URL", db_url)
        .env("BERRY_HUB_BIND", "127.0.0.1:0")
        .env("BERRY_RUNNER_TOKEN", RUNNER_TOKEN)
        .env("BERRY_CLIENT_TOKEN", CLIENT_TOKEN)
        .env("BERRY_NOTIFY_WEBHOOK_URL", webhook_url)
        .env("BERRY_NOTIFY_TIMEOUT_MS", "30000")
        .env("BERRY_NOTICE_PLANNER", "true")
        .env("BERRY_ALERTS_DISABLED", "1")
        .env("BERRY_BLOB_DIR", blob_dir)
        .env("BERRY_LOG_FORMAT", "text")
        .env("RUST_LOG", "info")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    cmd
}

fn listen_addr(line: &str) -> Option<String> {
    // tracing-subscriber may ANSI-color fields even on a pipe; strip escape
    // sequences before reading `addr=127.0.0.1:PORT`.
    let mut clean = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for next in chars.by_ref() {
                    if next.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        clean.push(ch);
    }
    let line = clean.as_str();
    if !line.contains("berry-hub listening") {
        return None;
    }
    line.split_whitespace()
        .find_map(|token| token.strip_prefix("addr="))
        .map(|addr| addr.trim_end_matches([',', ';']).to_string())
}

async fn spawn_hub(db_url: &str, webhook_url: &str, blob_dir: &PathBuf) -> (Child, String) {
    let mut child = hub_command(db_url, webhook_url, blob_dir)
        .spawn()
        .expect("spawn berry-hub child");
    let stdout = child.stdout.take().expect("child stdout piped");
    let stderr = child.stderr.take().expect("child stderr piped");
    let (addr_tx, addr_rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        let mut addr_tx = Some(addr_tx);
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(addr) = listen_addr(&line)
                && let Some(addr_tx) = addr_tx.take()
            {
                let _ = addr_tx.send(addr);
            }
        }
    });
    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(_)) = lines.next_line().await {}
    });
    let addr = tokio::time::timeout(Duration::from_secs(20), addr_rx)
        .await
        .expect("timed out waiting for berry-hub to listen")
        .expect("berry-hub child exited before listening");
    (child, addr)
}

async fn outbox_sinks_row(store: &berry_store::Store, code: &str) -> Option<(String, String, i32)> {
    sqlx::query_as(
        "SELECT state, notice_id, attempts FROM notice_outbox \
         WHERE code = ? AND channel = 'sinks' ORDER BY id ASC LIMIT 1",
    )
    .bind(code)
    .fetch_optional(store.pool())
    .await
    .expect("query outbox row")
}

async fn sent_delivery_count(store: &berry_store::Store, notice_id: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT CAST(COUNT(*) AS SIGNED) FROM notification_deliveries \
         WHERE notice_id = ? AND sink = 'sinks' AND status = 'sent'",
    )
    .bind(notice_id)
    .fetch_one(store.pool())
    .await
    .expect("query sent delivery count")
}

/// A real hub child process takes a P0 notice into the durable outbox, gets
/// SIGKILLed mid-delivery, and a restarted process delivers it.
#[tokio::test]
async fn hub_sigkill_mid_delivery_recovers_p0_notice_without_false_sent() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let mode = Arc::new(AtomicU8::new(0));
    let held = Arc::new(AtomicUsize::new(0));
    let delivered = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new().fallback(sink_handler).with_state(SinkState {
        mode: Arc::clone(&mode),
        held: Arc::clone(&held),
        delivered: Arc::clone(&delivered),
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind sink");
    let sink_addr = listener.local_addr().expect("sink addr");
    let _sink = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let webhook_url = format!("http://{sink_addr}/hook");
    let blob_dir =
        std::env::temp_dir().join(format!("berry-hub-sigkill-blobs-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&blob_dir);

    let session = db
        .store
        .create_session(berry_store::NewSession {
            machine_id: Some("m-sigkill".into()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .expect("create session");

    let (mut first, first_addr) = spawn_hub(&db.url, &webhook_url, &blob_dir).await;
    let mut runner = connect_ws(
        &format!("ws://{first_addr}/ws/v1/runner"),
        Some(RUNNER_TOKEN),
    )
    .await
    .expect("connect runner ws");
    send_json(
        &mut runner,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": "m-sigkill",
                "runnerVersion": "test-runner-0.1.0",
                "capabilities": {"test": true}
            }
        }),
    )
    .await;
    let hello = recv_response(&mut runner, "h1", Duration::from_secs(5))
        .await
        .expect("runner.hello response");
    assert!(hello.get("error").is_none(), "runner.hello failed: {hello}");

    let mut notice = BerryEvent::new(
        "evt-sigkill-p0",
        &session.id,
        Channel::Transcript,
        BerryEventPayload::Notice {
            severity: Some("error".into()),
            title: Some("Quota exhausted".into()),
            description: None,
            message: Some("gateway quota exhausted".into()),
            code: Some("model.quota_exhausted".into()),
            source: Some("agent".into()),
            data: None,
            in_transcript: Some(false),
        },
    );
    notice.timestamp = berry_hub::state::now_ms();
    let batch = serde_json::to_value(RunnerEventBatch {
        events: vec![notice],
    })
    .expect("serialize batch");
    send_json(
        &mut runner,
        &json!({"id": "e1", "method": "runner.event", "params": batch}),
    )
    .await;
    let appended = recv_response(&mut runner, "e1", Duration::from_secs(5))
        .await
        .expect("runner.event response");
    assert!(
        appended.get("error").is_none(),
        "event rejected: {appended}"
    );

    // The durable outbox row is written and claimed (`held`) while the sink
    // holds the response open; nothing may be marked `sent` yet.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    let notice_id = loop {
        let row = outbox_sinks_row(&db.store, "model.quota_exhausted").await;
        if let Some((state, notice_id, _)) = &row
            && state == "held"
            && held.load(Ordering::SeqCst) >= 1
        {
            break notice_id.clone();
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "outbox row never reached held mid-delivery: {row:?}, held={}",
            held.load(Ordering::SeqCst)
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(
        sent_delivery_count(&db.store, &notice_id).await,
        0,
        "notice must not be marked sent before the sink accepted it"
    );

    // SIGKILL the real hub process mid-delivery.
    first.kill().await.expect("send SIGKILL to berry-hub");
    let status = first.wait().await.expect("wait for killed berry-hub");
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(
            status.signal(),
            Some(9),
            "hub child must die from SIGKILL, got {status:?}"
        );
    }
    #[cfg(not(unix))]
    assert!(!status.success(), "hub child must not exit successfully");

    // The orphaned claim is still `held` (not falsely `sent`) after SIGKILL.
    let after_kill = outbox_sinks_row(&db.store, "model.quota_exhausted")
        .await
        .expect("outbox row survives SIGKILL");
    assert_eq!(after_kill.0, "held", "{after_kill:?}");
    assert_eq!(after_kill.1, notice_id);
    assert_eq!(
        sent_delivery_count(&db.store, &notice_id).await,
        0,
        "SIGKILL must not leave a false sent delivery record"
    );

    // Sink recovers, a fresh hub process starts and reclaims the held row.
    mode.store(1, Ordering::SeqCst);
    let (mut second, _second_addr) = spawn_hub(&db.url, &webhook_url, &blob_dir).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(25);
    loop {
        let row = outbox_sinks_row(&db.store, "model.quota_exhausted").await;
        let delivered_now = delivered
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len();
        if let Some((state, _, _)) = &row
            && state == "sent"
            && delivered_now >= 1
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "restarted hub did not deliver the held notice: {row:?}, delivered={delivered_now}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    let bodies = delivered
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    assert_eq!(bodies.len(), 1, "notice delivered exactly once: {bodies:?}");
    assert_eq!(bodies[0]["kind"], "model.quota_exhausted");
    assert_eq!(bodies[0]["sessionId"], session.id);
    assert!(
        bodies[0]["title"]
            .as_str()
            .is_some_and(|title| title.contains("Quota exhausted")),
        "{bodies:?}"
    );
    assert!(
        bodies[0]["text"]
            .as_str()
            .is_some_and(|text| text.contains("gateway quota exhausted")),
        "{bodies:?}"
    );

    let ledger: Option<(String, i32)> = sqlx::query_as(
        "SELECT status, attempts FROM notification_deliveries \
         WHERE notice_id = ? AND sink = 'sinks'",
    )
    .bind(&notice_id)
    .fetch_optional(db.store.pool())
    .await
    .expect("query delivery ledger");
    let (status, attempts) = ledger.expect("delivery ledger row");
    assert_eq!(status, "sent");
    assert_eq!(attempts, 1, "reclaimed row delivered on its first attempt");
    let attempts_in_outbox: i32 = sqlx::query_scalar(
        "SELECT attempts FROM notice_outbox WHERE notice_id = ? AND channel = 'sinks'",
    )
    .bind(&notice_id)
    .fetch_one(db.store.pool())
    .await
    .expect("query outbox attempts");
    assert_eq!(attempts_in_outbox, 0, "a reclaimed held row is not a retry");

    let _ = second.kill().await;
    let _ = second.wait().await;
    db.cleanup().await;
    let _ = std::fs::remove_dir_all(&blob_dir);
}
