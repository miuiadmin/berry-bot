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
    pub bot: PathBuf,
    pub mock_agent: PathBuf,
}

/// Locate the already-built binaries (`cargo build --workspace` first) in
/// the directory this test was built in: `CARGO_TARGET_DIR` as it is when
/// the test runs, then as it was when it was built — a test binary started
/// by hand carries no cargo environment — and only then what cargo's
/// configuration says. Asking cargo first answered with another line's
/// build: on 2026-12-29 eleven runs were green against a hub that did not
/// have the change under test.
/// Returns `None` when they are missing (tests skip with an instruction).
pub fn locate_binaries() -> Option<Binaries> {
    let target = match std::env::var("CARGO_TARGET_DIR")
        .ok()
        .or_else(|| option_env!("CARGO_TARGET_DIR").map(str::to_string))
    {
        Some(dir) => PathBuf::from(dir),
        None => {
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
            PathBuf::from(meta.get("target_directory")?.as_str()?)
        }
    };
    let dir = target.join("debug");
    let bins = Binaries {
        hub: dir.join("berry-hub"),
        runner: dir.join("berry-runner"),
        bot: dir.join("berry-bot"),
        mock_agent: dir.join("berry-test-mock-agent"),
    };
    if bins.hub.exists() && bins.runner.exists() && bins.bot.exists() && bins.mock_agent.exists() {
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

/// What the test's hub and runner log (`RUST_LOG`): `warn`, or what
/// `BERRY_E2E_LOG` says when a run is to be looked into (`info`, `debug`).
fn child_log_level() -> String {
    std::env::var("BERRY_E2E_LOG")
        .ok()
        .filter(|level| !level.trim().is_empty())
        .unwrap_or_else(|| "warn".to_string())
}

/// Take every `BERRY_*` variable among `names` out of the command's
/// environment; the rest is left as it was.
fn without_berry(
    mut command: Command,
    names: impl IntoIterator<Item = std::ffi::OsString>,
) -> Command {
    for name in names {
        if name.to_string_lossy().starts_with("BERRY_") {
            command.env_remove(name);
        }
    }
    command
}

/// One of the test's own processes, on an environment of the test's choosing:
/// nothing of this process's `BERRY_*` is inherited.
///
/// The agent processes that run these tests on a developer's machine are
/// started by a Berry runner, and inherit its configuration. A runner started
/// from it connects to the test's hub all right, but opens the live runner's
/// spool and state — replays the live runner's undelivered events to the test
/// hub, and sweeps the live runner's attachments at its start (2026-12-29).
/// And a hub started from it reads whatever else a deployment left in the
/// environment.
fn own_process(program: &std::path::Path) -> Command {
    without_berry(
        Command::new(program),
        std::env::vars_os().map(|(name, _)| name),
    )
}

/// A directory of the test's own, for a process to keep its files in.
fn scratch_dir(tag: &str) -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "berry-e2e-{tag}-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create the test's scratch directory");
    dir
}

/// A runner of the test's own: keeping its state and spool in a directory of
/// the test's. What it is told of the hub and of itself, the caller says.
fn runner_process(bins: &Binaries) -> Command {
    let state_dir = scratch_dir("runner").join("state");
    let mut command = own_process(&bins.runner);
    command.args(["run", "--state-dir"]).arg(&state_dir);
    command
}

pub fn spawn_hub(bins: &Binaries, port: u16, mysql_url: &str) -> ChildGuard {
    spawn_hub_with_env(bins, port, mysql_url, &[])
}

/// [`spawn_hub`], with extra environment variables (e.g. a secret key and a
/// public URL for relay-backed tests).
pub fn spawn_hub_with_env(
    bins: &Binaries,
    port: u16,
    mysql_url: &str,
    extra_env: &[(&str, &str)],
) -> ChildGuard {
    let mut command = own_process(&bins.hub);
    command
        .env("BERRY_HUB_BIND", format!("127.0.0.1:{port}"))
        .env("BERRY_HUB_MYSQL_URL", mysql_url)
        .env("BERRY_RUNNER_TOKEN", RUNNER_TOKEN)
        .env("BERRY_CLIENT_TOKEN", CLIENT_TOKEN)
        .env("BERRY_HUB_VERSION", "e2e")
        .env("RUST_LOG", child_log_level());
    for (name, value) in extra_env {
        command.env(name, value);
    }
    let child = command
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
    let mut command = runner_process(bins);
    let child = command
        .args([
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
        .env("RUST_LOG", child_log_level())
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

/// [`spawn_runner_with_spec`], with extra environment variables (for example
/// a scratch `HOME`/`CODEX_HOME` for a real-agent test).
pub fn spawn_runner_with_spec_and_env(
    bins: &Binaries,
    port: u16,
    machine_id: &str,
    agent_spec: &str,
    extra_env: &[(&str, &str)],
) -> ChildGuard {
    let hub_url = format!("ws://127.0.0.1:{port}/ws/v1/runner");
    let args: Vec<String> = vec![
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
    let mut command = runner_process(bins);
    command.args(&args).env("RUST_LOG", child_log_level());
    for (name, value) in extra_env {
        command.env(name, value);
    }
    let child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn berry-runner");
    ChildGuard(child)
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
    let mut command = runner_process(bins);
    let child = command
        .args(&args)
        .env("RUST_LOG", child_log_level())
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_process_of_the_tests_inherits_none_of_a_runners_variables() {
        let names = [
            "PATH",
            "HOME",
            "BERRY_RUNNER_TOKEN",
            "BERRY_RUNNER_STATE_DIR",
            "BERRY_AGENT_SPEC_DSH",
            "XBERRY_RUNNER_TOKEN",
            "berry_runner_token",
        ]
        .map(std::ffi::OsString::from);
        let mut command = without_berry(Command::new("berry-runner"), names);
        let mut taken: Vec<std::ffi::OsString> = command
            .get_envs()
            .filter(|(_, value)| value.is_none())
            .map(|(name, _)| name.to_os_string())
            .collect();
        taken.sort();
        assert_eq!(
            taken,
            [
                "BERRY_AGENT_SPEC_DSH",
                "BERRY_RUNNER_STATE_DIR",
                "BERRY_RUNNER_TOKEN"
            ]
            .map(std::ffi::OsString::from)
        );
        // What the test says after is the command's.
        command.env("BERRY_HUB_BIND", "127.0.0.1:1");
        assert_eq!(
            command
                .get_envs()
                .find(|(name, _)| *name == std::ffi::OsStr::new("BERRY_HUB_BIND"))
                .and_then(|(_, value)| value),
            Some(std::ffi::OsStr::new("127.0.0.1:1"))
        );
    }
}
