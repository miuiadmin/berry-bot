//! Process-level end-to-end helpers: spawn a real `berry-hub`, a real
//! `berry-runner` (driving the mock ACP agent) and real WS/REST clients
//! against a temporary MySQL database.

use std::collections::HashSet;
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use sqlx::mysql::MySqlPoolOptions;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

pub const RUNNER_TOKEN: &str = "e2e-runner-token";
pub const CLIENT_TOKEN: &str = "e2e-client-token";

static COUNTER: AtomicU64 = AtomicU64::new(0);

// ---------------------------------------------------------------------------
// Temp MySQL database
// ---------------------------------------------------------------------------

pub struct TempDb {
    pub url: String,
    admin: String,
    name: String,
    /// Set once the database has been dropped (by `cleanup` or `Drop`).
    cleaned: bool,
}

impl TempDb {
    /// Returns `None` when `BERRY_TEST_MYSQL_URL` is unset (tests skip).
    /// With `BERRY_TEST_REQUIRE_DB=1` (what `rust/scripts/check.sh` sets) a
    /// missing DSN panics instead, so a run cannot go green with every
    /// MySQL-backed test silently skipped.
    pub async fn new() -> Option<Self> {
        let base = std::env::var("BERRY_TEST_MYSQL_URL")
            .ok()
            .filter(|v| !v.trim().is_empty());
        let base = match base {
            Some(base) => base,
            None if matches!(
                std::env::var("BERRY_TEST_REQUIRE_DB").ok().as_deref(),
                Some("1" | "true" | "TRUE" | "yes" | "YES")
            ) =>
            {
                panic!(
                    "BERRY_TEST_REQUIRE_DB=1 but BERRY_TEST_MYSQL_URL is unset: \
                     MySQL integration tests must not silently skip"
                );
            }
            None => return None,
        };
        let admin = admin_url(&base);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let name = format!(
            "berry_e2e_{:x}_{:x}_{:x}",
            nanos,
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        let pool = MySqlPoolOptions::new()
            .max_connections(1)
            .connect(&admin)
            .await
            .expect("connect admin mysql url");
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "CREATE DATABASE `{name}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
        )))
        .execute(&pool)
        .await
        .expect("create temp database");
        pool.close().await;
        let url = format!("{admin}{name}");
        Some(Self {
            url,
            admin,
            name,
            cleaned: false,
        })
    }

    pub async fn cleanup(mut self) {
        if let Ok(pool) = MySqlPoolOptions::new()
            .max_connections(1)
            .connect(&self.admin)
            .await
        {
            let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
                "DROP DATABASE IF EXISTS `{}`",
                self.name
            )))
            .execute(&pool)
            .await;
            pool.close().await;
        }
        self.cleaned = true;
    }
}

/// A test dropped without `cleanup` still takes its database with it.
impl Drop for TempDb {
    fn drop(&mut self) {
        if self.cleaned {
            return;
        }
        self.cleaned = true;
        let admin = std::mem::take(&mut self.admin);
        let name = std::mem::take(&mut self.name);
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let _ = std::thread::Builder::new()
            .name("tempdb-drop".into())
            .spawn(move || {
                if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    rt.block_on(async move {
                        if let Ok(pool) = MySqlPoolOptions::new()
                            .max_connections(1)
                            .connect(&admin)
                            .await
                        {
                            let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
                                "DROP DATABASE IF EXISTS `{name}`"
                            )))
                            .execute(&pool)
                            .await;
                            pool.close().await;
                        }
                    });
                }
                let _ = done_tx.send(());
            });
        let _ = done_rx.recv_timeout(std::time::Duration::from_secs(3));
    }
}

fn admin_url(base: &str) -> String {
    let scheme_end = base.find("://").map(|i| i + 3).unwrap_or(0);
    match base[scheme_end..].find('/') {
        Some(rel) => base[..scheme_end + rel + 1].to_string(),
        None => format!("{base}/"),
    }
}

// ---------------------------------------------------------------------------
// Binaries
// ---------------------------------------------------------------------------

pub struct Binaries {
    pub hub: PathBuf,
    pub runner: PathBuf,
    pub mock_agent: PathBuf,
}

/// Locate the already-built binaries (`cargo build --workspace` first).
/// Returns `None` when they are missing (tests skip with an instruction).
pub fn locate_binaries() -> Option<Binaries> {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    // crates/berry-e2e -> crates -> rust (workspace root)
    let root = manifest_dir.parent()?.parent()?;
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".to_string());
    let out = Command::new(cargo)
        .args(["metadata", "--no-deps", "--format-version", "1"])
        .current_dir(root)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let meta: Value = serde_json::from_slice(&out.stdout).ok()?;
    let target = PathBuf::from(meta.get("target_directory")?.as_str()?);
    let dir = target.join("debug");
    let bins = Binaries {
        hub: dir.join("berry-hub"),
        runner: dir.join("berry-runner"),
        mock_agent: dir.join("berry-test-mock-agent"),
    };
    if bins.hub.exists() && bins.runner.exists() && bins.mock_agent.exists() {
        Some(bins)
    } else {
        None
    }
}

/// Ports already handed out by [`free_port`] in this process. The listener is
/// dropped immediately after picking the port (TOCTOU before the child binds),
/// so without this set two concurrent tests can be handed the same just-freed
/// ephemeral port on macOS.
static ALLOCATED_PORTS: OnceLock<Mutex<HashSet<u16>>> = OnceLock::new();

pub fn free_port() -> u16 {
    let allocated = ALLOCATED_PORTS.get_or_init(|| Mutex::new(HashSet::new()));
    loop {
        let listener = match TcpListener::bind("127.0.0.1:0") {
            Ok(listener) => listener,
            Err(_) => continue,
        };
        let port = listener.local_addr().expect("local addr").port();
        let mut guard = allocated.lock().unwrap();
        if guard.insert(port) {
            return port;
        }
        // Already handed out to another test in this process: drop the
        // listener at the end of this iteration and try again.
        drop(guard);
        drop(listener);
    }
}

// ---------------------------------------------------------------------------
// Child processes (killed on drop)
// ---------------------------------------------------------------------------

pub struct ChildGuard(pub Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub fn spawn_hub(bins: &Binaries, port: u16, mysql_url: &str) -> ChildGuard {
    let child = Command::new(&bins.hub)
        .env("BERRY_HUB_BIND", format!("127.0.0.1:{port}"))
        .env("BERRY_HUB_MYSQL_URL", mysql_url)
        .env("BERRY_RUNNER_TOKEN", RUNNER_TOKEN)
        .env("BERRY_CLIENT_TOKEN", CLIENT_TOKEN)
        .env("BERRY_HUB_VERSION", "e2e")
        .env("RUST_LOG", "warn")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn berry-hub");
    ChildGuard(child)
}

pub fn spawn_runner(bins: &Binaries, port: u16, machine_id: &str) -> ChildGuard {
    let hub_url = format!("ws://127.0.0.1:{port}/ws/v1/runner");
    let agent_spec = format!("mock:{}", bins.mock_agent.display());
    let child = Command::new(&bins.runner)
        .args([
            "run",
            "--hub",
            &hub_url,
            "--token",
            RUNNER_TOKEN,
            "--machine-id",
            machine_id,
            "--agent",
            &agent_spec,
            "--heartbeat-ms",
            "1000",
        ])
        .env("RUST_LOG", "warn")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn berry-runner");
    ChildGuard(child)
}

/// Spawn a runner with an explicit agent spec (e.g. `mock:<path> --delay-ms 150`).
pub fn spawn_runner_with_spec(
    bins: &Binaries,
    port: u16,
    machine_id: &str,
    agent_spec: &str,
) -> ChildGuard {
    spawn_runner_with_spec_and_args(bins, port, machine_id, agent_spec, &[])
}

/// Spawn a runner with an explicit agent spec plus extra CLI args (e.g.
/// `["--permissions", "defer"]`).
pub fn spawn_runner_with_spec_and_args(
    bins: &Binaries,
    port: u16,
    machine_id: &str,
    agent_spec: &str,
    extra_args: &[&str],
) -> ChildGuard {
    let hub_url = format!("ws://127.0.0.1:{port}/ws/v1/runner");
    let mut args: Vec<String> = vec![
        "run".to_string(),
        "--hub".to_string(),
        hub_url,
        "--token".to_string(),
        RUNNER_TOKEN.to_string(),
        "--machine-id".to_string(),
        machine_id.to_string(),
        "--agent".to_string(),
        agent_spec.to_string(),
        "--heartbeat-ms".to_string(),
        "1000".to_string(),
    ];
    args.extend(extra_args.iter().map(|a| a.to_string()));
    let child = Command::new(&bins.runner)
        .args(&args)
        .env("RUST_LOG", "warn")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn berry-runner");
    ChildGuard(child)
}

pub async fn wait_health(base_http: &str, max_wait: Duration) -> Result<(), String> {
    let client = reqwest::Client::new();
    let deadline = tokio::time::Instant::now() + max_wait;
    let url = format!("{base_http}/health");
    loop {
        if let Ok(resp) = client.get(&url).send().await
            && resp.status() == reqwest::StatusCode::OK
            && let Ok(v) = resp.json::<Value>().await
            && v["status"] == "ok"
        {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(format!("hub health not ready after {max_wait:?}"));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

// ---------------------------------------------------------------------------
// Minimal WS client
// ---------------------------------------------------------------------------

pub type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub async fn ws_connect(url: &str) -> Ws {
    let (ws, _resp) = connect_async(url).await.expect("ws connect");
    ws
}

pub async fn send_json(ws: &mut Ws, value: &Value) {
    ws.send(Message::Text(value.to_string().into()))
        .await
        .expect("ws send");
}

pub async fn recv_json(ws: &mut Ws, wait: Duration) -> Option<Value> {
    loop {
        match tokio::time::timeout(wait, ws.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                return serde_json::from_str(text.as_str()).ok();
            }
            Ok(Some(Ok(Message::Ping(_)))) | Ok(Some(Ok(Message::Pong(_)))) => continue,
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Err(_) => return None,
            Ok(Some(Ok(_))) => continue,
            Ok(Some(Err(_))) => return None,
        }
    }
}
