//! Shared integration-test helpers: temporary MySQL databases, an in-process
//! hub on an ephemeral port, HTTP and WebSocket clients.

#![allow(dead_code)]

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use berry_hub::config::{
    DEFAULT_AUTH_MAX_TOKENS_PER_USER, DEFAULT_AUTH_RATE_LIMIT_MAX,
    DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS, DEFAULT_BIND_CODE_TTL_MS, DEFAULT_DELTA_TTL_HOURS,
    DEFAULT_DIRECTORY_MAX_ENTRIES, DEFAULT_FORK_MAX_EVENTS, DEFAULT_HTTP_RATE_LIMIT_BURST,
    DEFAULT_HTTP_RATE_LIMIT_PER_MIN, DEFAULT_MAINTENANCE_DEFAULT_DAYS,
    DEFAULT_MAX_ATTACHMENT_BYTES_PER_PROMPT, DEFAULT_MAX_ATTACHMENTS_PER_PROMPT,
    DEFAULT_MAX_SCRATCHLIST_ATTACHMENTS, DEFAULT_MAX_UPLOAD_BYTES, DEFAULT_QUEUE_MAX_PER_SESSION,
    DEFAULT_RETENTION_DAYS, DEFAULT_RETENTION_SWEEP_MS, DEFAULT_SOCKET_WRITE_WAIT_MS,
    DEFAULT_TELEMETRY_MAX_BATCH, DEFAULT_TERMINAL_DETACHED_TIMEOUT_MS,
    DEFAULT_TERMINAL_IDLE_TIMEOUT_MS, DEFAULT_TERMINAL_MAX_PER_CONN,
    DEFAULT_TERMINAL_MAX_PER_MACHINE, DEFAULT_TERMINAL_MAX_PER_SESSION, DEFAULT_UPLOAD_CHUNK_BYTES,
    DEFAULT_UPLOAD_MIME_ALLOWLIST,
};
use berry_hub::{AppState, Config, NotifyConfig, router};
use berry_store::Store;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sqlx::mysql::MySqlPoolOptions;
use tokio::net::TcpStream;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

pub const RUNNER_TOKEN: &str = "runner-secret-token";
pub const CLIENT_TOKEN: &str = "client-secret-token";

static COUNTER: AtomicU64 = AtomicU64::new(0);

/// Base URL from env, e.g. `mysql://root:root@127.0.0.1:33307/berry_test`.
///
/// With `BERRY_TEST_REQUIRE_DB=1` (what `rust/scripts/check.sh` sets) a missing
/// DSN panics instead of returning `None`, so a run cannot go green with every
/// MySQL-backed test silently skipped.
pub fn base_url() -> Option<String> {
    let value = std::env::var("BERRY_TEST_MYSQL_URL")
        .ok()
        .filter(|v| !v.trim().is_empty());
    if value.is_none() && db_required() {
        panic!(
            "BERRY_TEST_REQUIRE_DB=1 but BERRY_TEST_MYSQL_URL is unset: \
             MySQL integration tests must not silently skip"
        );
    }
    value
}

fn db_required() -> bool {
    matches!(
        std::env::var("BERRY_TEST_REQUIRE_DB").ok().as_deref(),
        Some("1" | "true" | "TRUE" | "yes" | "YES")
    )
}

/// Strip the database path and keep the trailing slash: `mysql://u:p@h:3307/`.
fn admin_url(base: &str) -> String {
    let scheme_end = base.find("://").map(|i| i + 3).unwrap_or(0);
    match base[scheme_end..].find('/') {
        Some(rel) => base[..scheme_end + rel + 1].to_string(),
        None => format!("{base}/"),
    }
}

fn nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

/// One temporary MySQL database. Returns `None` when `BERRY_TEST_MYSQL_URL` is
/// unset (tests then skip).
pub struct TempDb {
    #[allow(dead_code)]
    pub url: String,
    pub store: Store,
    admin: String,
    name: String,
    /// Set once the database has been dropped (by `cleanup` or `Drop`).
    cleaned: bool,
}

impl TempDb {
    pub async fn new() -> Option<Self> {
        let base = base_url()?;
        let admin = admin_url(&base);
        let name = format!(
            "berry_hub_test_{:x}_{:x}_{:x}",
            nanos(),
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
        let store = Store::connect_and_migrate(&url)
            .await
            .expect("connect and migrate temp database");
        Some(Self {
            url,
            store,
            admin,
            name,
            cleaned: false,
        })
    }

    pub async fn cleanup(mut self) {
        self.store.close().await;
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

/// A test that is dropped without calling `cleanup` still takes its database
/// with it. Drop cannot await: one short thread with its own runtime closes
/// the pool and drops the database, so a failed or forgetful test cannot grow
/// the local MySQL forever.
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
        // Never let a wedged database hold the end of a test for long.
        let _ = done_rx.recv_timeout(std::time::Duration::from_secs(3));
    }
}

/// In-process hub bound to an ephemeral 127.0.0.1 port. `state` is the hub's
/// own, for the pieces a test drives by hand (the session-task scheduler
/// with a clock of its own).
pub struct Hub {
    pub http_base: String,
    pub ws_base: String,
    pub state: AppState,
    handle: JoinHandle<()>,
}

/// Build the standard test [`Config`], optionally injecting a model catalog
/// file (`None` = built-in catalog).
/// A unique temporary blob directory for one test hub (cleaned up on demand;
/// small leftovers under the OS temp dir are harmless).
pub fn fresh_blob_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "berry-hub-blobs-{tag}-{}-{}-{}",
        std::process::id(),
        nanos(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

pub fn test_config(model_catalog_file: Option<PathBuf>) -> Config {
    Config {
        bind: "127.0.0.1:0".to_string(),
        mysql_url: "unused-in-tests".to_string(),
        runner_token: Some(RUNNER_TOKEN.to_string()),
        runner_auth_mode: Default::default(),
        ota_public_keys: Vec::new(),
        client_token: Some(CLIENT_TOKEN.to_string()),
        hub_version: "test-0.1.0".to_string(),
        auth_token_ttl_days: 30,
        auth_rate_limit_max: DEFAULT_AUTH_RATE_LIMIT_MAX,
        auth_rate_limit_window_ms: DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
        terminal_shell: None,
        terminal_max_per_conn: DEFAULT_TERMINAL_MAX_PER_CONN,
        terminal_max_per_session: DEFAULT_TERMINAL_MAX_PER_SESSION,
        terminal_max_per_machine: DEFAULT_TERMINAL_MAX_PER_MACHINE,
        terminal_idle_timeout_ms: DEFAULT_TERMINAL_IDLE_TIMEOUT_MS,
        terminal_detached_timeout_ms: DEFAULT_TERMINAL_DETACHED_TIMEOUT_MS,
        socket_write_wait_ms: DEFAULT_SOCKET_WRITE_WAIT_MS,
        http_rate_limit_per_min: DEFAULT_HTTP_RATE_LIMIT_PER_MIN,
        http_rate_limit_burst: DEFAULT_HTTP_RATE_LIMIT_BURST,
        queue_max_per_session: DEFAULT_QUEUE_MAX_PER_SESSION,
        fork_max_events: DEFAULT_FORK_MAX_EVENTS,
        retention_days: DEFAULT_RETENTION_DAYS,
        retention_sweep_ms: DEFAULT_RETENTION_SWEEP_MS,
        telemetry_web_retention_days: 0,
        // The session-task scheduler is driven by hand in the tests that need
        // it (`berry_hub::session_tasks::tick_at`), never by the clock.
        session_tasks_tick_ms: 0,
        // Nothing is upgraded by the clock in the tests.
        runner_upgrade_tick_ms: 0,
        hub_turn_stall_ms: 0,
        upgrade_cut_quiet_ms: berry_hub::config::DEFAULT_UPGRADE_CUT_QUIET_MS,
        auto_title_per_turn: true,
        runner_upgrade_soak_ms: 0,
        runner_canary_machines: Vec::new(),
        allowed_origins: Vec::new(),
        auth_max_tokens_per_user: DEFAULT_AUTH_MAX_TOKENS_PER_USER,
        model_catalog_file,
        notify: NotifyConfig::default(),
        push: Default::default(),
        native_push: Default::default(),
        notice_planner: true,
        blob_dir: fresh_blob_dir("hub"),
        max_upload_bytes: DEFAULT_MAX_UPLOAD_BYTES,
        blob_max_total_bytes: 0,
        upload_chunk_bytes: DEFAULT_UPLOAD_CHUNK_BYTES,
        upload_mime_allowlist: DEFAULT_UPLOAD_MIME_ALLOWLIST
            .iter()
            .map(|m| (*m).to_string())
            .collect(),
        max_attachments_per_prompt: DEFAULT_MAX_ATTACHMENTS_PER_PROMPT,
        max_attachment_bytes_per_prompt: DEFAULT_MAX_ATTACHMENT_BYTES_PER_PROMPT,
        max_scratchlist_attachments: DEFAULT_MAX_SCRATCHLIST_ATTACHMENTS,
        public_url: None,
        secret_key: None,
        secret_key_previous: Vec::new(),
        keyring_write_v1: false,
        directory_roots: Vec::new(),
        directory_max_entries: DEFAULT_DIRECTORY_MAX_ENTRIES,
        bind_code_ttl_ms: DEFAULT_BIND_CODE_TTL_MS,
        telemetry_max_batch: DEFAULT_TELEMETRY_MAX_BATCH,
        maintenance_default_days: DEFAULT_MAINTENANCE_DEFAULT_DAYS,
        relay_first_byte_timeout_ms: berry_hub::config::DEFAULT_RELAY_FIRST_BYTE_TIMEOUT_MS,
        relay_stream_idle_timeout_ms: berry_hub::config::DEFAULT_RELAY_STREAM_IDLE_TIMEOUT_MS,
        relay_drain_ms: berry_hub::config::DEFAULT_RELAY_DRAIN_MS,
        relay_token_idle_ms: berry_hub::config::DEFAULT_RELAY_TOKEN_IDLE_MS,
        relay_scrub_error_bodies: berry_hub::config::DEFAULT_RELAY_SCRUB_ERROR_BODIES,
        relay_breaker_failures: berry_hub::config::DEFAULT_RELAY_BREAKER_FAILURES,
        relay_breaker_cooldown_ms: berry_hub::config::DEFAULT_RELAY_BREAKER_COOLDOWN_MS,
        relay_max_inflight: berry_hub::config::DEFAULT_RELAY_MAX_INFLIGHT,
        relay_model_prices_json: None,
        delta_ttl_hours: DEFAULT_DELTA_TTL_HOURS,
    }
}

impl Hub {
    pub async fn start(
        store: Store,
        runner_token: Option<&str>,
        client_token: Option<&str>,
    ) -> Self {
        let mut config = test_config(None);
        config.runner_token = runner_token.map(str::to_string);
        config.client_token = client_token.map(str::to_string);
        Self::start_with_config(store, config)
            .await
            .expect("start hub")
    }

    /// Start a hub with the default test tokens and an optional injected model
    /// catalog file.
    pub async fn start_with_catalog(store: Store, catalog_file: Option<PathBuf>) -> Self {
        Self::start_with_config(store, test_config(catalog_file))
            .await
            .expect("start hub with catalog")
    }

    pub async fn start_with_config(store: Store, config: Config) -> Result<Self, String> {
        let state = AppState::new(store, config).map_err(|err| err.to_string())?;
        state.hydrate_active_turns().await;
        state
            .load_model_catalog()
            .await
            .map_err(|err| err.to_string())?;
        berry_hub::notify::restore_serverchan_budget(&state).await;
        berry_hub::state::spawn_background_tasks(&state);
        let app = router(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind ephemeral port");
        let addr = listener.local_addr().expect("local addr");
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Ok(Self {
            http_base: format!("http://{addr}"),
            ws_base: format!("ws://{addr}"),
            state,
            handle,
        })
    }

    pub fn abort(self) {
        self.handle.abort();
    }

    pub fn url(&self, path: &str) -> String {
        format!("{}{}", self.http_base, path)
    }

    pub fn ws_url(&self, path: &str) -> String {
        format!("{}{}", self.ws_base, path)
    }
}

pub type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Connect a WS client, optionally with an `Authorization: Bearer` header.
pub async fn connect_ws(url: &str, token: Option<&str>) -> Result<Ws, WsConnectError> {
    connect_ws_with_origin(url, token, None).await
}

/// Connect a WS client with an optional `Authorization: Bearer` header and an
/// optional `Origin` header (Origin allow-list tests).
pub async fn connect_ws_with_origin(
    url: &str,
    token: Option<&str>,
    origin: Option<&str>,
) -> Result<Ws, WsConnectError> {
    let mut headers = Vec::new();
    let auth = token.map(|token| format!("Bearer {token}"));
    if let Some(auth) = auth.as_deref() {
        headers.push(("Authorization", auth));
    }
    if let Some(origin) = origin {
        headers.push(("Origin", origin));
    }
    connect_ws_with_headers(url, &headers).await
}

/// Connect a WS client with arbitrary request headers (for example a bearer
/// credential plus `X-Berry-Machine-Id`, or no credentials at all).
pub async fn connect_ws_with_headers(
    url: &str,
    headers: &[(&str, &str)],
) -> Result<Ws, WsConnectError> {
    let mut request = url
        .into_client_request()
        .map_err(|_| WsConnectError::Other)?;
    for (name, value) in headers {
        let name: tokio_tungstenite::tungstenite::http::HeaderName =
            name.parse().map_err(|_| WsConnectError::Other)?;
        let value: tokio_tungstenite::tungstenite::http::HeaderValue =
            value.parse().map_err(|_| WsConnectError::Other)?;
        request.headers_mut().insert(name, value);
    }
    match connect_async(request).await {
        Ok((ws, _resp)) => Ok(ws),
        Err(tokio_tungstenite::tungstenite::Error::Http(resp)) => {
            Err(WsConnectError::Http(resp.status().as_u16()))
        }
        Err(_) => Err(WsConnectError::Other),
    }
}

/// Send one HTTP request, optionally with a bearer token and a JSON body, and
/// return `(status, parsed JSON or Null)`.
pub async fn http_json(
    client: &reqwest::Client,
    method: &str,
    url: &str,
    bearer: Option<&str>,
    body: Option<&Value>,
) -> (u16, Value) {
    let method = reqwest::Method::from_bytes(method.as_bytes()).expect("HTTP method");
    let mut request = client.request(method, url);
    if let Some(token) = bearer {
        request = request.bearer_auth(token);
    }
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request.send().await.expect("HTTP request");
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    let value = serde_json::from_str(&text).unwrap_or(Value::Null);
    (status, value)
}

#[derive(Debug)]
pub enum WsConnectError {
    Http(u16),
    Other,
}

pub async fn send_json(ws: &mut Ws, value: &Value) {
    let text = serde_json::to_string(value).expect("serialize ws frame");
    ws.send(WsMessage::Text(text.into()))
        .await
        .expect("send ws frame");
}

/// Read the next JSON text frame, ignoring ping/pong/binary frames.
pub async fn recv_json(ws: &mut Ws, timeout: Duration) -> Option<Value> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return None;
        }
        match tokio::time::timeout(remaining, ws.next()).await {
            Ok(Some(Ok(WsMessage::Text(text)))) => {
                return serde_json::from_str(text.as_str()).ok();
            }
            Ok(Some(Ok(WsMessage::Binary(_))))
            | Ok(Some(Ok(WsMessage::Ping(_))))
            | Ok(Some(Ok(WsMessage::Pong(_)))) => continue,
            _ => return None,
        }
    }
}

/// Read frames until one with `method == method` arrives.
pub async fn recv_until_method(ws: &mut Ws, method: &str, timeout: Duration) -> Option<Value> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return None;
        }
        let frame = recv_json(ws, remaining).await?;
        if frame.get("method").and_then(Value::as_str) == Some(method) {
            return Some(frame);
        }
    }
}

/// Read frames until one with `id == id` (a response).
pub async fn recv_response(ws: &mut Ws, id: &str, timeout: Duration) -> Option<Value> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return None;
        }
        let frame = recv_json(ws, remaining).await?;
        if frame.get("id").and_then(Value::as_str) == Some(id) {
            return Some(frame);
        }
    }
}

/// Standard runner hello request.
pub fn runner_hello(id: &str, machine_id: &str) -> Value {
    json!({
        "id": id,
        "method": "runner.hello",
        "params": {
            "machineId": machine_id,
            "runnerVersion": "test-runner-0.1.0",
            "capabilities": {"test": true}
        }
    })
}

/// Connect a runner WS, send `runner.hello` and wait for the response.
pub async fn connect_runner(hub: &Hub, machine_id: &str) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    send_json(&mut ws, &runner_hello("h1", machine_id)).await;
    let resp = recv_response(&mut ws, "h1", Duration::from_secs(2))
        .await
        .expect("runner.hello response");
    assert!(resp.get("error").is_none(), "runner.hello failed: {resp}");
    let result = &resp["result"];
    assert_eq!(result["protocolVersion"], 1);
    assert_eq!(result["apiVersion"], 1);
    assert_eq!(result["hubVersion"], "test-0.1.0");
    // The hub declares what it can do in the welcome too.
    assert_eq!(result["capabilities"]["eventBatchAck"], true, "{result}");
    assert_eq!(result["capabilities"]["acceptedReceipt"], true, "{result}");
    assert_eq!(result["limits"]["eventBatchMax"], 256, "{result}");
    ws
}

/// Connect a client WS and send `client.subscribe` (as a notification, no id).
pub async fn connect_subscribed_client(hub: &Hub, session_id: &str) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/client"), Some(CLIENT_TOKEN))
        .await
        .expect("connect client ws");
    send_json(
        &mut ws,
        &json!({
            "method": "client.subscribe",
            "params": {"sessionId": session_id}
        }),
    )
    .await;
    let subscribed = recv_until_method(&mut ws, "hub.subscribed", Duration::from_secs(2))
        .await
        .expect("hub.subscribed");
    assert_eq!(subscribed["params"]["sessionId"], session_id);
    ws
}
