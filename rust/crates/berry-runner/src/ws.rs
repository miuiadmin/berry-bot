//! WebSocket client for the hub runner channel.
//!
//! Wire protocol (Berry protocol v1):
//! - → `runner.hello` (RpcRequest, id `hello-1`) then wait for its RpcResponse
//! - → `runner.heartbeat` (RpcNotification, params `{machineId}`) every
//!   `heartbeat_ms`
//! - → `runner.event` (RpcRequest with a live-batch id, params
//!   `RunnerEventBatch`) small batches of live events, acknowledged out of the
//!   spool by the hub's `{accepted, duplicates}` response
//! - → `runner.command.receipt` (RpcNotification, params )
//! - ← `hub.command.prompt` (RpcNotification or any frame with `method`)
//! - ← `hub.command.cancel`
//! - ← `hub.command.respond_permission` / `hub.command.respond_question`
//! - ← `hub.command.session_config` / `hub.command.goal` /
//!   `hub.command.plan_response` (protocol §12 / B6h): validated, recorded in
//!   the session's runner state and always answered with a
//!   `runner.command.receipt` (`applied`, or `rejected` with an `RpcError` for
//!   invalid params / invalid state transitions).
//!
//! A prompt first gets `accepted` when the runner took the command (before
//! the turn starts), then `applied` for cancelled turns (outcome `cancelled`,
//! error `null`) or `failed` with an `RpcError` for a failed one.
//!
//! "applied" is also used for cancelled turns (outcome `cancelled`, error
//! `null`); failed turns send receipt state `failed` with an `RpcError`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use berry_protocol::protocol::methods;
use berry_protocol::{
    AnyFrame, BerryEvent, BerryEventPayload, CancelCommandParams, GoalCommandParams, LocalRequest,
    LocalResponse, PlanResponseCommandParams, PromptCommandParams, PromptSession,
    RespondPermissionParams, RespondQuestionParams, RpcError, RpcNotification, RpcRequest,
    RunnerActiveTurn, RunnerCommandReceipt, RunnerEventBatch, RunnerHello,
    RunnerTerminalOpenParams, RunnerUpgradeParams, SessionConfigCommandParams, SteerParams,
    TerminalCloseParams, TerminalInputParams, TerminalResizeParams,
};
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::{Semaphore, mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_util::sync::CancellationToken;

use crate::adapter::{EffortReporter, NativeSessionBinder};
use crate::commands::{
    MAX_COMMAND_ID_CHARS, SessionConfigState, session_config_warnings, validate_command_id,
    validate_goal_command, validate_plan_response, validate_session_config, validate_session_id,
};
use crate::config::RunnerConfig;
use crate::permission::PermissionBroker;
use crate::process::{ProcessTracker, reap_orphans};
use crate::question::QuestionBroker;
use crate::registry::AgentRegistry;
use crate::relay_calls::RelayCallManager;
use crate::spool::{Outbox, SPOOL_MAX_BATCH, Spool};
use crate::state::StateStore;
use crate::terminal::TerminalManager;
use crate::turn::{DEFAULT_STALL_MAX_NOTICES, TurnRunner};
use crate::util::{OUTBOUND_QUEUE_ENV, lock_or_recover, resolve_outbound_queue_capacity};

const INITIAL_BACKOFF: Duration = Duration::from_millis(500);
/// When the hub closes the socket itself (a hub restart or swap), the runner
/// should be back as soon as the new process listens — not after the backoff
/// a failed network attempt would earn.
const CLEAN_CLOSE_BACKOFF: Duration = Duration::from_millis(150);
const MAX_BACKOFF: Duration = Duration::from_secs(30);
const HELLO_ID: &str = "hello-1";

/// What the runner is between connections: everything a turn needs to keep
/// running while the hub connection comes and goes. Built once for the life
/// of the process ([`run_forever`]); a connection borrows it.
struct Shared {
    config: RunnerConfig,
    /// What this machine serves and the adapter for each agent; a session's
    /// own `agent` picks the one that runs it.
    registry: Arc<AgentRegistry>,
    /// Spool-aware outbound sink (H-09): events are appended to the offline
    /// spool before live delivery and replayed after reconnect.
    outbox: Arc<Outbox>,
    sessions: Mutex<HashMap<String, Arc<TurnRunner>>>,
    active: Mutex<HashMap<String, ActiveRun>>,
    /// Per-session turn serialization (H-16).
    session_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Spawned prompt task handles (joined when the runner stops, so late
    /// events reach the spool first).
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    /// The turns running right now, by session: what the hub is told of in
    /// `runner.hello` so it keeps queuing prompts behind them.
    running: Mutex<HashMap<String, RunningTurn>>,
    /// Global concurrent-turn limit (H-16); `None` = unlimited.
    semaphore: Option<Arc<Semaphore>>,
    /// H-08 persisted session state store (`None` = disabled).
    state: Option<Arc<StateStore>>,
    /// H-16 spawned-agent child tracker (`None` = disabled).
    processes: Option<Arc<ProcessTracker>>,
    permissions: Arc<PermissionBroker>,
    questions: Arc<QuestionBroker>,
    /// Where the files of a turn for its agent are written
    /// ([`crate::turn_files`]).
    turn_files_dir: PathBuf,
    /// PTYs belong to the connection their output goes out on: a new
    /// connection gets a new manager, the old one's PTYs are closed.
    terminals: RwLock<Arc<TerminalManager>>,
    /// What this runner asked of the hub (H-08: a native session id handed
    /// up), waiting for its answer by request id and, while the connection
    /// is down, for a connection to carry the question.
    asks: Mutex<HashMap<String, oneshot::Sender<AnyFrame>>>,
    next_ask_id: AtomicU64,
    /// Model calls made for the hub (`hub.relay_open`), by call id.
    relay_calls: Arc<RelayCallManager>,
    /// Bounded local deduplication table of non-cancelled completed prompts
    /// (`(session_id, client_message_id)`) persisted atomically beside the
    /// spool (Wave 3 / Constitution G3).
    prompt_dedup: Mutex<crate::prompt_dedup::PromptDedup>,
    /// Cancelled when this process is to end for an upgrade or restart. The
    /// connection loop drains what is queued and leaves; `run_forever`
    /// settles and flushes before returning so the supervisor starts the new
    /// build only after this one is done cleanly.
    shutdown: CancellationToken,
}

/// The turn this runner has in flight for a session: the token that cancels
/// it and the hub's turn id, so a late cancel aimed at an earlier turn does
/// not stop this one.
#[derive(Clone)]
struct ActiveRun {
    token: CancellationToken,
    turn_id: String,
}

/// One turn a prompt task is running, for [`RunnerHello::active_turns`].
struct RunningTurn {
    turn_id: String,
    started_at_ms: i64,
    prompt_message_id: Option<String>,
}

impl Shared {
    fn build(
        config: &RunnerConfig,
        outbox: Arc<Outbox>,
        shutdown: CancellationToken,
    ) -> Result<Arc<Self>, String> {
        let registry = Arc::new(AgentRegistry::build(
            &config.agent_spec,
            &config.agent_specs,
            config.permissions,
        )?);
        tracing::info!(
            agents = ?registry.offered(),
            default_agent = %registry.default_agent(),
            "agents served by this runner"
        );
        let state = config
            .state_dir
            .as_ref()
            .map(|dir| StateStore::open_shared(dir, config.state_ttl_ms));
        let processes = config
            .state_dir
            .as_ref()
            .map(|dir| Arc::new(ProcessTracker::new(dir)));
        let semaphore = if config.max_concurrent_turns == 0 {
            None
        } else {
            Some(Arc::new(Semaphore::new(config.max_concurrent_turns)))
        };
        Ok(Arc::new(Self {
            config: config.clone(),
            registry,
            relay_calls: Arc::new(RelayCallManager::new(outbox.clone())),
            outbox,
            sessions: Mutex::new(HashMap::new()),
            active: Mutex::new(HashMap::new()),
            session_locks: Mutex::new(HashMap::new()),
            tasks: Mutex::new(Vec::new()),
            running: Mutex::new(HashMap::new()),
            semaphore,
            state,
            processes,
            // The sessions' "always allow" rules outlive the process: under
            // the runner's state directory, or — a runner run without one —
            // the user's default one. Everything the runner keeps is under
            // the directory it was configured with; none of it is a
            // directory found in the environment once more (2026-12-29).
            permissions: Arc::new(PermissionBroker::with_state_dir(config.rules_dir())),
            turn_files_dir: config.turn_files_dir(),
            questions: Arc::new(QuestionBroker::new()),
            terminals: RwLock::new(Arc::new(TerminalManager::new(
                mpsc::channel(1).0,
                config.cwd.clone(),
            ))),
            asks: Mutex::new(HashMap::new()),
            next_ask_id: AtomicU64::new(0),
            prompt_dedup: Mutex::new(
                config
                    .spool_dir
                    .as_ref()
                    .or(config.state_dir.as_ref())
                    .map(|dir| {
                        crate::prompt_dedup::PromptDedup::load(dir.join("executed-prompts.json"))
                    })
                    .unwrap_or_else(crate::prompt_dedup::PromptDedup::in_memory),
            ),
            shutdown,
        }))
    }

    fn terminals(&self) -> Arc<TerminalManager> {
        self.terminals
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// The turns running right now, for the hub.
    async fn running_turns(&self) -> Vec<RunnerActiveTurn> {
        lock_or_recover(&self.running)
            .iter()
            .map(|(session_id, turn)| RunnerActiveTurn {
                session_id: session_id.clone(),
                turn_id: turn.turn_id.clone(),
                started_at_ms: turn.started_at_ms,
                prompt_message_id: turn.prompt_message_id.clone(),
            })
            .collect()
    }

    /// Note that a turn started on `session_id` (and forget the last one).
    /// `prompt_message_id` is the hub's message it runs, when it runs one.
    fn note_running(
        &self,
        session_id: &str,
        turn_id: &str,
        started_at_ms: i64,
        prompt_message_id: Option<String>,
    ) {
        lock_or_recover(&self.running).insert(
            session_id.to_string(),
            RunningTurn {
                turn_id: turn_id.to_string(),
                started_at_ms,
                prompt_message_id,
            },
        );
    }

    fn forget_running(&self, session_id: &str, turn_id: &str) {
        let mut running = lock_or_recover(&self.running);
        if running
            .get(session_id)
            .is_some_and(|turn| turn.turn_id == turn_id)
        {
            running.remove(session_id);
        }
    }

    /// Whether this runner can stop without cutting anything off: no turn
    /// is running or waiting to start, no warm agent still has background
    /// work, and nothing this process made (events, receipts) is still
    /// waiting to be acknowledged by the hub.
    fn is_idle(&self) -> bool {
        lock_or_recover(&self.running).is_empty()
            && lock_or_recover(&self.active).is_empty()
            && self.registry.background_sessions().is_empty()
            && self.outbox.is_quiet()
    }

    /// Stop everything: the turns, the questions, the asks. For a runner that
    /// is going away — a dropped connection is not that.
    async fn settle(&self) {
        fail_asks(self);
        self.terminals().close_all();
        self.relay_calls.abort_all();
        let tokens: Vec<CancellationToken> = lock_or_recover(&self.active)
            .values()
            .map(|run| run.token.clone())
            .collect();
        for token in tokens {
            token.cancel();
        }
        self.questions.cancel_all().await;
        // Wait briefly for prompt tasks to finish emitting their cancelled
        // turn.ended / receipt (before the spool is flushed for the last time).
        let handles = std::mem::take(&mut *lock_or_recover(&self.tasks));
        if !handles.is_empty() {
            let join_all = futures_util::future::join_all(handles);
            if tokio::time::timeout(Duration::from_secs(2), join_all)
                .await
                .is_err()
            {
                tracing::warn!("prompt tasks still running after stop grace period");
            }
        }
    }
}

/// How long the hub has to say it keeps a native session id.
const NATIVE_BIND_TIMEOUT: Duration = Duration::from_secs(10);

/// Takes an ask out of the shared list once nobody waits for its answer.
struct AskGuard<'a> {
    shared: &'a Shared,
    id: String,
}

impl Drop for AskGuard<'_> {
    fn drop(&mut self) {
        lock_or_recover(&self.shared.asks).remove(&self.id);
    }
}

/// Ask the hub something and wait for its answer. The connection may be down
/// when the ask is made or drop before the answer: the question then waits
/// for a connection — as long as the runner lives, since a hub that is
/// restarting is no reason to fail a turn that is still running — and goes
/// out on the next one, once per connection. `timeout` is what the hub has
/// to answer on a connection that carries the question; a connection that
/// goes away first takes its unanswered questions to the next one.
/// `Err` says why there is no answer: the runner stopped, or `timeout`
/// passed — in which case a late answer is dropped.
async fn ask_hub(
    shared: &Arc<Shared>,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<AnyFrame, String> {
    let id = format!(
        "ask-{}",
        shared.next_ask_id.fetch_add(1, Ordering::SeqCst) + 1
    );
    let (tx, rx) = oneshot::channel();
    let request = json!({"id": id, "method": method, "params": params});
    let text = serde_json::to_string(&request).map_err(|err| err.to_string())?;
    lock_or_recover(&shared.asks).insert(id.clone(), tx);
    let _guard = AskGuard {
        shared,
        id: id.clone(),
    };
    tokio::pin!(rx);
    loop {
        if !lock_or_recover(&shared.asks).contains_key(&id) {
            return Err("the runner stopped before the hub answered".to_string());
        }
        if !shared.outbox.has_connection() {
            shared.outbox.wait_live().await;
            continue;
        }
        if !shared.outbox.send_raw(text.clone()).await {
            // Gone as it was handed over: the answer would go with it too.
            shared.outbox.wait_gone().await;
            continue;
        }
        tokio::select! {
            answer = &mut rx => {
                return match answer {
                    Ok(frame) => Ok(frame),
                    Err(_) => Err("the runner stopped before the hub answered".to_string()),
                };
            }
            _ = shared.outbox.wait_gone() => continue,
            _ = tokio::time::sleep(timeout) => {
                return Err("the hub did not answer in time".to_string());
            }
        }
    }
}

/// End every ask still waiting: there will be no answer (the runner is
/// stopping).
fn fail_asks(shared: &Shared) {
    lock_or_recover(&shared.asks).clear();
    shared.outbox.wake_all();
}

/// Serialize and enqueue one outbound non-event frame on the live connection.
/// Returns `false` when the queue is closed, disconnected, or serialization
/// failed.
async fn send_json<T: Serialize>(outbox: &Arc<Outbox>, value: &T) -> bool {
    match serde_json::to_string(value) {
        Ok(text) => outbox.send_raw(text).await,
        Err(err) => {
            tracing::warn!(error = %err, "failed to serialize outbound frame");
            false
        }
    }
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let keep = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn build_url(config: &RunnerConfig) -> String {
    if config.token.is_empty() {
        return config.hub_url.clone();
    }
    let sep = if config.hub_url.contains('?') {
        '&'
    } else {
        '?'
    };
    format!(
        "{}{}token={}",
        config.hub_url,
        sep,
        percent_encode(&config.token)
    )
}

/// Open the offline event spool when a spool directory is configured.
fn open_spool(config: &RunnerConfig) -> Option<Arc<Spool>> {
    let dir = config.spool_dir.as_ref()?;
    match Spool::open(dir, config.spool_max_events, config.spool_max_bytes) {
        Ok(spool) => Some(Arc::new(spool)),
        Err(err) => {
            tracing::warn!(dir = %dir.display(), error = %err, "failed to open event spool; offline buffering disabled");
            None
        }
    }
}

/// Startup orphan/state cleanup (H-16 + H-08 expiry).
fn startup_cleanup(config: &RunnerConfig) {
    if let Some(dir) = &config.state_dir {
        let report = reap_orphans(dir);
        if report != Default::default() {
            tracing::info!(
                dead_removed = report.dead_removed,
                stale_removed = report.stale_removed,
                children_terminated = report.children_terminated,
                "startup orphan reap finished"
            );
        }
        let store = StateStore::open(dir);
        let cleanup = store.cleanup();
        if cleanup != Default::default() {
            tracing::info!(
                expired_removed = cleanup.expired_removed,
                corrupt_removed = cleanup.corrupt_removed,
                tmp_removed = cleanup.tmp_removed,
                kept = cleanup.kept,
                "startup session state cleanup finished"
            );
        }
        // What a process before this one kept for the turns it ran is no one's.
        crate::attachments::remove_all(Some(dir));
    }
}

/// How long a connection has to stay up for its end not to count as another
/// failed attempt.
const STABLE_CONNECTION: Duration = Duration::from_secs(15);

/// Put one frame on the hub socket, or say why not: the socket failed, or
/// the hub took no frame off it for `wait` — it is not there any more
/// ([`crate::config::DEFAULT_SOCKET_WRITE_WAIT_MS`]).
async fn send_on_socket<S>(
    sink: &mut S,
    message: Message,
    wait: Duration,
    what: &str,
) -> Result<(), String>
where
    S: futures_util::Sink<Message> + Unpin,
    S::Error: std::fmt::Display,
{
    match tokio::time::timeout(wait, sink.send(message)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => Err(format!("{what}: ws send failed: {e}")),
        Err(_) => Err(format!(
            "{what}: the hub took no frame off the socket for {} ms",
            wait.as_millis()
        )),
    }
}

/// The connection's writer: puts the frames of its queue on the socket, one
/// at a time, until the queue ends (`Ok(())`), a frame cannot go out
/// (`Err`: the socket failed, or the hub took none for `wait`), or `close`
/// is asked for — then what is queued still goes out first, a Close frame
/// after it, and the writer ends (`Ok(())`).
///
/// Once the connection is up this task is the only one that writes its
/// socket, so that a write which does not complete holds up nothing but
/// itself. The loop that reads the hub goes on, and with it the watch that
/// reconnects after 45 silent seconds: it sees the writer end and leaves.
/// When the loop wrote the socket itself, a hub that had stopped reading
/// held it in that write for as long as the stack keeps retransmitting —
/// fifteen minutes on 2026-12-29, with a machine's events arriving that
/// late — and nothing else on the connection moved.
async fn socket_writer<S>(
    mut sink: S,
    mut frames: mpsc::Receiver<String>,
    wait: Duration,
    close: CancellationToken,
) -> Result<(), String>
where
    S: futures_util::Sink<Message> + Unpin,
    S::Error: std::fmt::Display,
{
    loop {
        let text = tokio::select! {
            text = frames.recv() => match text {
                Some(text) => text,
                None => return Ok(()),
            },
            () = close.cancelled() => {
                // What is queued goes out first — the last turn's events
                // and its receipt — so that an upgrade does not outrun them.
                while let Ok(text) = frames.try_recv() {
                    send_on_socket(
                        &mut sink,
                        Message::Text(text.into()),
                        wait,
                        "a queued frame",
                    )
                    .await?;
                }
                // A hub that took no frame will not take a Close: it is not
                // waited for.
                send_on_socket(&mut sink, Message::Close(None), CLOSE_WAIT, "the close").await?;
                return Ok(());
            }
        };
        send_on_socket(
            &mut sink,
            Message::Text(text.into()),
            wait,
            "a queued frame",
        )
        .await?;
    }
}

/// How long a frame waits to go out on the loop's way out (a stop, an
/// upgrade): a dead socket must not hold the process open.
const SHUTDOWN_DRAIN_WAIT: Duration = Duration::from_secs(2);
/// How long the Close frame at the end of a connection waits to go out.
const CLOSE_WAIT: Duration = Duration::from_millis(300);

/// Run forever, reconnecting with exponential backoff (500ms → 30s) until
/// `shutdown` is cancelled. The offline event spool, the sessions and their
/// running turns live across reconnects: a turn is not the connection's, so a
/// dropped connection only detaches the outbound queue — events produced
/// meanwhile are spooled and replayed after the next `runner.hello`, which
/// also tells the hub which turns are still running.
///
/// The backoff doubles only while attempts keep failing close together: once
/// a connection stayed up for [`STABLE_CONNECTION`] the next wait starts
/// over from the bottom, however that connection ended — a hub restarting
/// after hours of quiet is not the n-th retry.
pub async fn run_forever(config: RunnerConfig, shutdown: CancellationToken) -> Result<(), String> {
    crate::machine_id::check_no_legacy_runner(&config.machine_id)?;
    startup_cleanup(&config);
    // Track 3-B: the shared model gateway rides with the Agent Runtime — any
    // host that runs a runner has this loopback engine (unless turned off).
    crate::model_gateway::spawn_in_background(config.state_dir.as_deref());
    // A build put beside the executable while something was running is put in
    // place now that nothing is; this process ends, and whatever runs the
    // runner starts the new one.
    match crate::upgrade::apply_staged_at_start() {
        Ok(true) => {
            tracing::info!(
                "a build staged earlier is in place of this runner's executable; starting again on it"
            );
            std::process::exit(0);
        }
        Ok(false) => {}
        Err(err) => {
            tracing::warn!(error = %err, "the build beside the executable could not be put in place");
        }
    }
    let outbox = Outbox::new(open_spool(&config));
    let shared = Shared::build(&config, outbox.clone(), shutdown.clone())?;
    let mut wait = INITIAL_BACKOFF;
    loop {
        if shutdown.is_cancelled() {
            break;
        }
        let started = std::time::Instant::now();
        let result = run_once_inner(&config, Some(&shutdown), &shared).await;
        if !shutdown.is_cancelled() {
            match &result {
                Ok(()) => {
                    tracing::warn!(hub = %config.hub_url, "hub connection closed; reconnecting");
                }
                Err(err) => {
                    tracing::warn!(hub = %config.hub_url, error = %err, "hub connection failed; reconnecting");
                }
            }
            let hub_closed =
                matches!(&result, Err(err) if err.starts_with("hub closed connection"));
            if hub_closed {
                // The hub shuts down on purpose before a swap and reconnects
                // are expected right away; do not carry a backoff earned by
                // an earlier failure into the restart.
                wait = CLEAN_CLOSE_BACKOFF;
            } else if started.elapsed() >= STABLE_CONNECTION {
                wait = INITIAL_BACKOFF;
            }
            tokio::select! {
                _ = shutdown.cancelled() => break,
                _ = tokio::time::sleep(wait) => {}
            }
            wait = (wait * 2).min(MAX_BACKOFF);
        }
    }
    shared.settle().await;
    if let Some(spool) = outbox.spool() {
        spool.flush();
    }
    Ok(())
}

/// Serve exactly one connection and return when it ends (the runner is done).
pub async fn run_once(config: &RunnerConfig) -> Result<(), String> {
    crate::machine_id::check_no_legacy_runner(&config.machine_id)?;
    startup_cleanup(config);
    let outbox = Outbox::new(open_spool(config));
    let shutdown = CancellationToken::new();
    let shared = Shared::build(config, outbox.clone(), shutdown.clone())?;
    let result = run_once_inner(config, Some(&shutdown), &shared).await;
    shared.settle().await;
    if let Some(spool) = outbox.spool() {
        spool.flush();
    }
    result
}

/// Connect once and serve until the connection ends. What a turn needs stays
/// in `shared`; only the outbound queue, the PTYs and the answers this
/// connection owed belong to it.
async fn run_once_inner(
    config: &RunnerConfig,
    shutdown: Option<&CancellationToken>,
    shared: &Arc<Shared>,
) -> Result<(), String> {
    // A bot's tools, and an ordinary session's own, call the hub's REST API
    // from this machine's bridge. Said here, where every way of running the
    // runner passes — `run_forever` included: said only in `run_once` it was
    // never said in production, and no bridge was ever served (2026-12-29).
    crate::bot_launch::set_hub_url(&config.hub_url);
    let url = build_url(config);
    let mut request = url
        .as_str()
        .into_client_request()
        .map_err(|e| format!("invalid hub url `{}`: {e}", config.hub_url))?;
    if !config.token.is_empty()
        && let Ok(value) = HeaderValue::from_str(&format!("Bearer {}", config.token))
    {
        request.headers_mut().insert("Authorization", value);
    }
    // rustls 0.23 needs an explicit process-level CryptoProvider when both
    // aws-lc-rs and ring are compiled in; ring is intentionally pinned here
    // to keep berry-runner zero-C-dep on musl/macOS builds.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let (ws, _response) = tokio_tungstenite::connect_async(request)
        .await
        .map_err(|e| format!("connect to {} failed: {e}", config.hub_url))?;
    tracing::info!(hub = %config.hub_url, machine_id = %config.machine_id, "connected to hub");

    let (mut sink, mut stream) = ws.split();
    let outbound_capacity =
        resolve_outbound_queue_capacity(std::env::var(OUTBOUND_QUEUE_ENV).ok().as_deref());
    let (out_tx, out_rx) = mpsc::channel::<String>(outbound_capacity);

    // The turns still running from before this connection: the hub keeps
    // queuing prompts behind them instead of taking the session for idle.
    let running = shared.running_turns().await;
    // Sessions with a warm agent's background jobs still running even with no
    // turn on them: a reconnect must not tombstone them.
    let background_sessions = shared.registry.background_sessions();
    // What this runner is: the hash of its own executable, for the hub to
    // know which build it runs and whether to send it to another.
    let build_sha = tokio::task::spawn_blocking(crate::upgrade::own_sha)
        .await
        .ok()
        .flatten();

    // Handshake: send runner.hello and wait for the matching response.
    let hello = RpcRequest {
        id: HELLO_ID.to_string(),
        method: methods::RUNNER_HELLO.to_string(),
        params: Some(
            serde_json::to_value(RunnerHello {
                machine_id: config.machine_id.clone(),
                runner_version: Some(env!("CARGO_PKG_VERSION").to_string()),
                capabilities: Some(berry_protocol::RunnerCapabilities {
                    // What this process can run. The hub refuses a session on
                    // an agent missing here (`agent_unsupported`) instead of
                    // handing it over to be run by the wrong adapter.
                    agents: Some(shared.registry.offered()),
                    streaming: true,
                    terminal: true,
                    // This runner can have its agent setups and keys read
                    // (`hub.collect`), so the hub may file its gateways (E-07).
                    model_setup: true,
                    // This runner answers `hub.local`: what its working
                    // directories hold (skills, files, Git) for the page.
                    local_reads: true,
                    // DSH's stream plugin exposes agent.steer; hub.steer may
                    // put a prompt into a running turn's next step.
                    steer: true,
                    // A model call the hub hands over may come with its body
                    // compressed (`bodyZstdB64`): it is megabytes of text.
                    relay_body_zstd: true,
                    // This runner can be brought to a build the hub keeps
                    // (`runner.upgrade`): the platform it runs on, the hash
                    // of the executable it is, and what its build was called.
                    build_platform: Some(crate::upgrade::platform()),
                    build_sha256: build_sha,
                    build_label: crate::upgrade::build_label().map(str::to_string),
                    // Semantic app version (same unified version as web/hub);
                    // buildLabel above is the commit build identity.
                    cli_version: Some(env!("CARGO_PKG_VERSION").to_string()),
                    // This runner sends an `accepted` receipt when it takes a
                    // prompt, so the hub keeps the message `sent` until then.
                    accepted_receipt: true,
                    // This runner sends runner.spool_drained after its offline
                    // spool replay, so the hub can settle unreported turns
                    // and background tasks at that signal.
                    spool_drained: true,
                    platform: Some(
                        match std::env::consts::OS {
                            "macos" => "darwin",
                            "windows" => "win32",
                            other => other,
                        }
                        .to_string(),
                    ),
                    extra: serde_json::Map::new(),
                }),
                namespace: config.namespace.clone(),
                // Always present: this runner keeps its turns across a
                // reconnect (an empty list means none are running now).
                active_turns: Some(running),
                // Always present too: sessions whose warm process still runs
                // background tasks outside any turn (possibly empty).
                background_sessions: Some(background_sessions),
                // This machine carries model calls to gateways the hub itself
                // cannot reach (`hub.relay_open`).
                relays_model_calls: Some(true),
            })
            .map_err(|e| format!("serialize hello: {e}"))?,
        ),
    };
    let hello_text = serde_json::to_string(&hello).map_err(|e| format!("serialize hello: {e}"))?;
    let write_wait = Duration::from_millis(config.socket_write_wait_ms.max(1));
    send_on_socket(
        &mut sink,
        Message::Text(hello_text.into()),
        write_wait,
        "runner.hello",
    )
    .await?;

    let hello_wait = async {
        loop {
            match stream.next().await {
                Some(Ok(Message::Text(text))) => {
                    let frame: AnyFrame = match serde_json::from_str(text.as_str()) {
                        Ok(f) => f,
                        Err(_) => continue,
                    };
                    if frame.method.is_none() && frame.id.as_deref() == Some(HELLO_ID) {
                        if let Some(err) = frame.error {
                            return Err(format!("runner.hello rejected: {}", err.message));
                        }
                        return Ok(());
                    }
                }
                Some(Ok(Message::Binary(bytes))) => {
                    if let Ok(text) = std::str::from_utf8(&bytes)
                        && let Ok(frame) = serde_json::from_str::<AnyFrame>(text)
                        && frame.method.is_none()
                        && frame.id.as_deref() == Some(HELLO_ID)
                    {
                        if let Some(err) = frame.error {
                            return Err(format!("runner.hello rejected: {}", err.message));
                        }
                        return Ok(());
                    }
                }
                Some(Ok(Message::Close(_))) | None => {
                    return Err("hub closed connection during runner.hello".into());
                }
                Some(Ok(_)) => {}
                Some(Err(e)) => return Err(format!("ws error during runner.hello: {e}")),
            }
        }
    };
    let hello_result = match shutdown {
        Some(token) => tokio::select! {
            _ = token.cancelled() => return Ok(()),
            res = tokio::time::timeout(Duration::from_secs(10), hello_wait) => res,
        },
        None => tokio::time::timeout(Duration::from_secs(10), hello_wait).await,
    };
    match hello_result {
        Ok(Ok(())) => {}
        Ok(Err(e)) => return Err(e),
        Err(_) => return Err("runner.hello timed out".into()),
    }
    tracing::info!(machine_id = %config.machine_id, version = env!("CARGO_PKG_VERSION"), "runner.hello accepted");
    // The build running is up: no longer one whose starts are counted
    // (upgrade.rs).
    crate::upgrade::note_up();

    // Attach the live outbound queue, then replay any spooled offline events
    // in protocol batches (≤256 events) as `runner.event` requests.
    shared.outbox.attach(out_tx.clone());
    // Receipts for turns that ended while the hub was away go out on this
    // connection (queued before the event loop starts, after the replay).
    shared.outbox.flush_receipt_frames().await;
    // PTYs go out on this connection.
    {
        let mut terminals = shared.terminals.write().unwrap_or_else(|e| e.into_inner());
        *terminals = Arc::new(TerminalManager::new(out_tx.clone(), config.cwd.clone()));
    }
    let mut replay_buffered: Vec<String> = Vec::new();
    if let Err(err) = replay_spool(
        &shared.outbox,
        &mut sink,
        &mut stream,
        &mut replay_buffered,
        write_wait,
    )
    .await
    {
        shared.outbox.detach();
        return Err(err);
    }
    // The spool is empty and everything it held has been accepted by the hub:
    // say so (after any live events flushed ahead of it) so the hub can
    // settle the turns and background tasks this hello did not name.
    {
        let drained = serde_json::to_string(&berry_protocol::RpcNotification {
            method: methods::RUNNER_SPOOL_DRAINED.to_string(),
            params: Some(json!({})),
        })
        .map_err(|e| format!("serialize runner.spool_drained: {e}"))?;
        if !shared.outbox.send_raw(drained).await {
            shared.outbox.detach();
            return Err("runner.spool_drained could not be sent".to_string());
        }
    }

    let close = CancellationToken::new();
    let mut writer = tokio::spawn(socket_writer(sink, out_rx, write_wait, close.clone()));
    let result = event_loop(
        shared,
        &mut stream,
        &mut writer,
        close.clone(),
        replay_buffered,
        shutdown,
    )
    .await;
    // The loop has left: the socket closes with it. (`abort` on a task that
    // already ended does nothing.)
    writer.abort();

    // Detach first so events of the turns still running are spooled instead of
    // being dropped into a dead outbound queue.
    shared.outbox.detach();
    // Kill any PTYs spawned for this hub connection: they belong to the
    // connection lifetime and are not reattached on reconnect.
    shared.terminals().close_all();
    // A model call made for the hub has its answer read by the hub over this
    // connection: with the connection gone there is nowhere for it to go.
    shared.relay_calls.abort_all();
    if let Some(spool) = shared.outbox.spool() {
        spool.flush();
    }
    result
}

/// Replay pending spooled events as `runner.event` requests (batches ≤ 256)
/// after `runner.hello`. Frames received while waiting for the hub's reply
/// (e.g. queued hub commands) are buffered and handed to the event loop.
async fn replay_spool<S, R>(
    outbox: &Arc<Outbox>,
    sink: &mut S,
    stream: &mut R,
    buffered: &mut Vec<String>,
    write_wait: Duration,
) -> Result<usize, String>
where
    S: futures_util::Sink<Message> + Unpin,
    S::Error: std::fmt::Display,
    R: futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    let Some(spool) = outbox.spool() else {
        return Ok(0);
    };
    if spool.is_empty() {
        return Ok(0);
    }
    let dropped = spool.dropped();
    if dropped > 0 {
        tracing::warn!(dropped, "event spool dropped oldest entries due to cap");
    }
    outbox.begin_replay();
    let mut total = 0usize;
    let mut dropped = 0usize;
    let mut seq = 0u64;
    let mut pending: std::collections::VecDeque<Vec<berry_protocol::BerryEvent>> =
        std::collections::VecDeque::new();
    loop {
        if pending.is_empty() {
            let batch = spool.take_pending(SPOOL_MAX_BATCH);
            if batch.is_empty() {
                if outbox.try_finish_replay() {
                    break;
                }
                continue;
            }
            pending.push_back(batch);
        }
        let batch = match pending.pop_front() {
            Some(batch) => batch,
            None => continue,
        };
        let ids: Vec<String> = batch.iter().map(|e| e.event_id.clone()).collect();
        seq += 1;
        let req_id = format!("spool-replay-{seq}");
        let request = RpcRequest {
            id: req_id.clone(),
            method: methods::RUNNER_EVENT.to_string(),
            params: Some(json!(RunnerEventBatch {
                events: batch.clone()
            })),
        };
        let text =
            serde_json::to_string(&request).map_err(|e| format!("serialize spool replay: {e}"))?;
        send_on_socket(
            sink,
            Message::Text(text.into()),
            write_wait,
            "a spool replay request",
        )
        .await?;
        let response = wait_for_rpc_response(sink, stream, &req_id, buffered, write_wait).await?;
        if let Some(err) = response.error {
            if batch.len() > 1 {
                // One oversized/invalid event must not take the whole batch
                // with it: split and try each half so only the offending
                // event is ever dropped.
                let mid = batch.len() / 2;
                let (left, right) = batch.split_at(mid);
                pending.push_front(right.to_vec());
                pending.push_front(left.to_vec());
                tracing::warn!(
                    code = %err.code,
                    message = %err.message,
                    events = batch.len(),
                    "hub rejected a spool replay batch; splitting it"
                );
            } else {
                let event = &batch[0];
                tracing::warn!(
                    code = %err.code,
                    message = %err.message,
                    event_id = %event.event_id,
                    event_type = event.payload.type_name(),
                    "hub rejected a spooled event; dropping it"
                );
                spool.ack_ids(&ids);
                dropped += 1;
            }
            continue;
        }
        spool.ack_ids(&ids);
        total += ids.len();
    }
    spool.flush();
    tracing::info!(replayed = total, dropped, "offline event spool replayed");
    Ok(total)
}

/// Wait for the RPC response matching `req_id`, buffering any other frames.
async fn wait_for_rpc_response<S, R>(
    sink: &mut S,
    stream: &mut R,
    req_id: &str,
    buffered: &mut Vec<String>,
    write_wait: Duration,
) -> Result<AnyFrame, String>
where
    S: futures_util::Sink<Message> + Unpin,
    S::Error: std::fmt::Display,
    R: futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    let fut = async {
        loop {
            match stream.next().await {
                Some(Ok(Message::Text(text))) => {
                    let text = text.to_string();
                    if let Ok(frame) = serde_json::from_str::<AnyFrame>(&text)
                        && frame.method.is_none()
                        && frame.id.as_deref() == Some(req_id)
                    {
                        return Ok(frame);
                    }
                    if buffered.len() < 1024 {
                        buffered.push(text);
                    }
                }
                Some(Ok(Message::Binary(bytes))) => {
                    if let Ok(text) = std::str::from_utf8(&bytes) {
                        if let Ok(frame) = serde_json::from_str::<AnyFrame>(text)
                            && frame.method.is_none()
                            && frame.id.as_deref() == Some(req_id)
                        {
                            return Ok(frame);
                        }
                        if buffered.len() < 1024 {
                            buffered.push(text.to_string());
                        }
                    }
                }
                Some(Ok(Message::Ping(payload))) => {
                    let _ =
                        send_on_socket(sink, Message::Pong(payload), write_wait, "a pong").await;
                }
                Some(Ok(Message::Close(_))) => {
                    return Err("hub closed connection during spool replay".into());
                }
                None => return Err("hub connection ended during spool replay".into()),
                Some(Err(e)) => return Err(format!("ws read error during spool replay: {e}")),
                Some(Ok(_)) => {}
            }
        }
    };
    match tokio::time::timeout(Duration::from_secs(10), fut).await {
        Ok(result) => result,
        Err(_) => Err("spool replay response timed out".into()),
    }
}

async fn event_loop<R>(
    shared: &Arc<Shared>,
    stream: &mut R,
    writer: &mut tokio::task::JoinHandle<Result<(), String>>,
    close: CancellationToken,
    initial_frames: Vec<String>,
    shutdown: Option<&CancellationToken>,
) -> Result<(), String>
where
    R: futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    let heartbeat_ms = shared.config.heartbeat_ms.max(1);
    let heartbeat = Duration::from_millis(heartbeat_ms);
    let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + heartbeat, heartbeat);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // The hub pings every 5 s. Any inbound frame proves the socket is alive;
    // 45 s without one means the connection is half-open and must reconnect so
    // queued prompts are handed to a live connection. 45 s is the same
    // deadline the hub gives a quiet runner: a hub that is briefly busy (a
    // migration or a slow query) must not make every runner reconnect at once.
    let mut last_rx = Instant::now();
    let mut liveness = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_secs(5),
        Duration::from_secs(5),
    );
    liveness.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Live events leave in batches (up to 64 events at once; a smaller one on
    // this interval once the frame before it is answered) as `runner.event`
    // requests; the hub's answer confirms them out of the spool.
    let mut flush_tick = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_millis(20),
        Duration::from_millis(20),
    );
    flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let shutdown_wait = async move {
        match shutdown {
            Some(token) => token.cancelled().await,
            None => std::future::pending::<()>().await,
        }
    };
    tokio::pin!(shutdown_wait);

    // Frames received while the spool was being replayed (before the main
    // loop started) are processed first.
    for text in initial_frames {
        handle_incoming(&text, shared).await;
    }

    loop {
        tokio::select! {
            biased;
            _ = &mut shutdown_wait => {
                // The writer puts what is already queued to the hub on the
                // wire (the last turn's events and its receipt) and the
                // Close frame after it, before the connection closes, so an
                // upgrade does not outrun them. Bounded: a dead socket must
                // not hold the process open.
                close.cancel();
                if !writer.is_finished()
                    && tokio::time::timeout(SHUTDOWN_DRAIN_WAIT, &mut *writer)
                        .await
                        .is_err()
                {
                    tracing::debug!(
                        "the connection's writer did not finish within the shutdown's wait"
                    );
                }
                tracing::info!("runner shutting down");
                return Ok(());
            }
            // Incoming hub commands are checked before the outbound queue: a
            // flooding PTY (terminal output pours into `out`) must not starve
            // `terminal_input` / `terminal_close` / `cancel` frames.
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(msg)) => {
                        match msg {
                            Message::Text(text) => handle_incoming(text.as_str(), shared).await,
                            Message::Binary(bytes) => {
                                if let Ok(text) = std::str::from_utf8(&bytes) {
                                    handle_incoming(text, shared).await;
                                }
                            }
                            // A ping is answered while it is being read
                            // (tungstenite puts the pong on the wire itself).
                            Message::Ping(_) => {}
                            Message::Close(_) => {
                                return Err("hub closed connection".into());
                            }
                            _ => {}
                        }
                        // Time this runner spent handling the frame is not the
                        // hub being silent.
                        last_rx = Instant::now();
                    }
                    Some(Err(e)) => return Err(format!("ws read error: {e}")),
                    None => return Err("hub connection ended".into()),
                }
            }
            // The writer ended: the socket failed, or the hub stopped taking
            // frames. Nothing waits on a hub like that.
            ended = &mut *writer => {
                return match ended {
                    Ok(Ok(())) => Err("the hub connection's queue ended".into()),
                    Ok(Err(reason)) => Err(reason),
                    Err(e) => Err(format!("the hub connection's writer task failed: {e}")),
                };
            }
            _ = flush_tick.tick() => {
                shared.outbox.flush_live_events_paced().await;
            }
            _ = ticker.tick() => {
                let notif = RpcNotification {
                    method: methods::RUNNER_HEARTBEAT.to_string(),
                    params: Some(json!({"machineId": shared.config.machine_id})),
                };
                let text = serde_json::to_string(&notif)
                    .map_err(|e| format!("serialize heartbeat: {e}"))?;
                // Queued without waiting — this loop is what drains the queue.
                if !shared.outbox.post(text) {
                    tracing::debug!("the outbound queue is full or gone; a heartbeat is skipped");
                }
            }
            _ = liveness.tick() => {
                if last_rx.elapsed() > Duration::from_secs(45) {
                    return Err("hub silent for more than 45s; reconnecting".into());
                }
            }
        }
    }
}

async fn handle_incoming(text: &str, shared: &Arc<Shared>) {
    let frame: AnyFrame = match serde_json::from_str(text) {
        Ok(frame) => frame,
        Err(err) => {
            tracing::warn!(error = %err, "ignoring non-RPC hub frame");
            return;
        }
    };
    let Some(method) = frame.method else {
        // The hub's answer to a live event batch: the events leave the spool
        // only now (or are split and retried when refused).
        if let Some(id) = frame.id.as_ref()
            && shared
                .outbox
                .handle_event_response(id, frame.error.as_ref(), frame.result.as_ref())
                .await
        {
            return;
        }
        // The answer to something this runner asked (H-08).
        if let Some(id) = frame.id.as_ref()
            && let Some(tx) = lock_or_recover(&shared.asks).remove(id)
        {
            let _ = tx.send(frame);
        }
        return;
    };
    match method.as_str() {
        methods::HUB_COMMAND_PROMPT => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<PromptCommandParams>(params) {
                Ok(params) => {
                    tracing::info!(command_id = %params.command_id, session_id = %params.session_id, "hub.command.prompt received");
                    if let Some(cmid) = params
                        .client_message_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        && lock_or_recover(&shared.prompt_dedup).contains(&params.session_id, cmid)
                    {
                        tracing::warn!(
                            command_id = %params.command_id,
                            session_id = %params.session_id,
                            client_message_id = %cmid,
                            "skipping duplicate prompt already completed on this runner"
                        );
                        send_receipt(&shared.outbox, &params.command_id, "applied", None).await;
                        return;
                    }
                    // The hub's receipt of the hand-over: sent before the turn
                    // starts, so the hub can tell a prompt its runner took
                    // from one that died on the way.
                    send_receipt(&shared.outbox, &params.command_id, "accepted", None).await;
                    spawn_prompt(shared.clone(), params);
                }
                Err(err) => tracing::warn!(error = %err, "invalid hub.command.prompt params"),
            }
        }
        methods::HUB_COLLECT => {
            // The hub reads this machine's setups and keys; the answer goes
            // up to it, which seals the keys (E-07). Nothing is logged of it
            // but that it was answered.
            let request: berry_protocol::CollectModelSetupRequest =
                serde_json::from_value(frame.params.clone().unwrap_or(Value::Null))
                    .unwrap_or_default();
            let answer = crate::collect::collect(&request);
            tracing::info!(
                claude = answer.claude.is_some(),
                keys = answer.key_refs.len(),
                "hub.collect answered"
            );
            let reply = json!({
                "id": frame.id.clone().unwrap_or_default(),
                "result": serde_json::to_value(&answer).unwrap_or(Value::Null)
            });
            if let Ok(text) = serde_json::to_string(&reply) {
                let _ = shared.outbox.send_raw(text).await;
            }
        }
        methods::HUB_PROBE => {
            // The hub asks this machine to try gateways with its own keys;
            // the tries take as long as gateways take to answer, so they run
            // on their own and the answer follows when they are done.
            let request: berry_protocol::ProbeModelSourcesRequest =
                serde_json::from_value(frame.params.clone().unwrap_or(Value::Null))
                    .unwrap_or_default();
            let id = frame.id.clone().unwrap_or_default();
            let outbox = shared.outbox.clone();
            tokio::spawn(async move {
                let answer = crate::probe::probe(&request).await;
                let reply = json!({
                    "id": id,
                    "result": serde_json::to_value(&answer).unwrap_or(Value::Null)
                });
                if let Ok(text) = serde_json::to_string(&reply) {
                    let _ = outbox.send_raw(text).await;
                }
            });
        }
        methods::HUB_RELAY_OPEN => {
            // A model call to a gateway the hub itself cannot reach, made
            // here on its behalf (relay_calls.rs).
            match serde_json::from_value::<berry_protocol::RunnerRelayOpenParams>(
                frame.params.clone().unwrap_or(Value::Null),
            ) {
                Ok(params) => shared.relay_calls.open(frame.id, params),
                Err(err) => {
                    tracing::warn!(error = %err, "invalid hub.relay_open params");
                    if let Some(id) = frame.id {
                        let outbox = shared.outbox.clone();
                        tokio::spawn(async move {
                            let reply = json!({
                                "id": id,
                                "error": {"code": "invalid_params", "message": err.to_string()}
                            });
                            let _ = outbox.send_raw(reply.to_string()).await;
                        });
                    }
                }
            }
        }
        methods::HUB_RELAY_ABORT => {
            match crate::relay_calls::abort_params(frame.params.clone().unwrap_or(Value::Null)) {
                Ok(params) => shared.relay_calls.abort(&params.call_id),
                Err(err) => tracing::warn!(error = %err, "invalid hub.relay_abort params"),
            }
        }
        methods::HUB_RELAY_PAUSE | methods::HUB_RELAY_RESUME => {
            // The hub holds enough of the answer for its caller, or reads
            // again (relay_calls.rs).
            match crate::relay_calls::abort_params(frame.params.clone().unwrap_or(Value::Null)) {
                Ok(params) => shared
                    .relay_calls
                    .hold(&params.call_id, method == methods::HUB_RELAY_PAUSE),
                Err(err) => tracing::warn!(error = %err, "invalid relay hold params"),
            }
        }
        methods::HUB_STEER => {
            // Put a prompt into the running turn's next step (DSH `agent.steer`)
            // instead of cancelling the turn. Answered like any hub request;
            // an error tells the hub to fall back to cancel-and-prompt.
            let id = frame.id.clone().unwrap_or_default();
            let params = frame.params.clone().unwrap_or(Value::Null);
            let outbox = shared.outbox.clone();
            let shared = shared.clone();
            tokio::spawn(async move {
                let reply = match serde_json::from_value::<SteerParams>(params) {
                    Ok(params) => {
                        let has_turn =
                            lock_or_recover(&shared.active).contains_key(&params.session_id);
                        let adapter = lock_or_recover(&shared.sessions)
                            .get(&params.session_id)
                            .map(|runner| runner.adapter().clone());
                        let result = if !has_turn {
                            Err("the session has no active turn to steer".to_string())
                        } else {
                            match adapter {
                                Some(adapter) => {
                                    adapter.steer(&params.session_id, &params.prompt).await
                                }
                                None => Err("the session has no active runner".to_string()),
                            }
                        };
                        match result {
                            Ok(()) => json!({"id": id, "result": {"ok": true}}),
                            Err(message) => json!({
                                "id": id,
                                "error": {"code": "steer_unavailable", "message": message}
                            }),
                        }
                    }
                    Err(err) => json!({
                        "id": id,
                        "error": {"code": "invalid_params", "message": err.to_string()}
                    }),
                };
                if let Ok(text) = serde_json::to_string(&reply) {
                    let _ = outbox.send_raw(text).await;
                }
            });
        }
        methods::HUB_LOCAL => {
            // Something done on this machine for a session and answered here
            // (`local.rs`). It reads the disk and may run `git`, so it runs off
            // the task that reads this connection.
            let id = frame.id.clone().unwrap_or_default();
            let params = frame.params.clone().unwrap_or(Value::Null);
            let outbox = shared.outbox.clone();
            let shared = shared.clone();
            tokio::spawn(async move {
                let shutdown = shared.shutdown.clone();
                let answer =
                    tokio::task::spawn_blocking(move || -> Result<LocalResponse, RpcError> {
                        let request: LocalRequest =
                            serde_json::from_value(params).map_err(|err| {
                                RpcError::new(
                                    "invalid_params",
                                    format!("hub.local params are not shaped as expected: {err}"),
                                )
                            })?;
                        crate::local::handle(request, &|session_id| {
                            shared.permissions.forget_rules(session_id);
                            if let Some(state) = &shared.state {
                                state.delete(session_id);
                            }
                            if let Some(runner) =
                                lock_or_recover(&shared.sessions).remove(session_id)
                            {
                                runner.adapter().forget_session(session_id);
                            }
                        })
                    })
                    .await
                    .unwrap_or_else(|err| Err(RpcError::new("local_failed", err.to_string())));
                // `runner.restart` is answered here and then done: this
                // process ends, and whatever runs the runner starts it again.
                let restart = matches!(&answer, Ok(result) if result.restarted == Some(true));
                let reply = match answer {
                    Ok(result) => json!({
                        "id": id,
                        "result": serde_json::to_value(result).unwrap_or(Value::Null)
                    }),
                    Err(err) => json!({"id": id, "error": err}),
                };
                if let Ok(text) = serde_json::to_string(&reply) {
                    let _ = outbox.send_raw(text).await;
                }
                if restart {
                    tracing::info!("restarting as the hub asked");
                    shutdown.cancel();
                }
            });
        }
        methods::RUNNER_UPGRADE => {
            // Bring this executable to a build the hub keeps (`upgrade.rs`):
            // a fetch of tens of megabytes is not made on the task that reads
            // this connection.
            let id = frame.id.clone().unwrap_or_default();
            let params = frame.params.clone().unwrap_or(Value::Null);
            let outbox = shared.outbox.clone();
            let shared = shared.clone();
            let hub_url = shared.config.hub_url.clone();
            tokio::spawn(async move {
                let idle = {
                    let shared = shared.clone();
                    Arc::new(move || shared.is_idle())
                };
                let idle_after = idle.clone();
                let shutdown_after = shared.shutdown.clone();
                let answer = match serde_json::from_value::<RunnerUpgradeParams>(params) {
                    Ok(params) => {
                        match crate::upgrade::upgrade(&hub_url, &params, idle, move || {
                            crate::upgrade::watch_for_idle(idle_after, shutdown_after)
                        })
                        .await
                        {
                            Ok(result) => Ok(json!(result)),
                            Err(err) => Err(err),
                        }
                    }
                    Err(err) => Err(RpcError::new(
                        "invalid_params",
                        format!("runner.upgrade params are not shaped as expected: {err}"),
                    )),
                };
                // `restarting` is answered and then done: this process ends,
                // and whatever runs the runner starts the new build.
                let restarting = matches!(&answer, Ok(value)
                    if value.get("state").and_then(Value::as_str) == Some("restarting"));
                let reply = match answer {
                    Ok(result) => json!({"id": id, "result": result}),
                    Err(err) => json!({"id": id, "error": err}),
                };
                if let Ok(text) = serde_json::to_string(&reply) {
                    let _ = outbox.send_raw(text).await;
                }
                if restarting {
                    tracing::info!("starting again on the build the hub sent");
                    shared.shutdown.cancel();
                }
            });
        }
        methods::HUB_COMMAND_CANCEL => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<CancelCommandParams>(params) {
                Ok(params) => {
                    let run = lock_or_recover(&shared.active)
                        .get(&params.session_id)
                        .cloned();
                    match run {
                        Some(run)
                            if params
                                .turn_id
                                .as_deref()
                                .is_none_or(|wanted| wanted == run.turn_id) =>
                        {
                            tracing::info!(command_id = %params.command_id, session_id = %params.session_id, turn_id = %run.turn_id, "hub.command.cancel received");
                            run.token.cancel();
                            // The cancel command is a command of its own: the
                            // turn's prompt receipt does not answer for it.
                            send_receipt(&shared.outbox, &params.command_id, "applied", None).await;
                        }
                        Some(run) => {
                            tracing::info!(
                                command_id = %params.command_id,
                                session_id = %params.session_id,
                                wanted = ?params.turn_id,
                                current = %run.turn_id,
                                "cancel aimed at an earlier turn; the current turn is left running"
                            );
                            send_receipt(
                                &shared.outbox,
                                &params.command_id,
                                "rejected",
                                Some(RpcError::new(
                                    "turn_mismatch",
                                    "the cancel names a turn that is no longer the session's active turn",
                                )),
                            )
                            .await;
                        }
                        None => {
                            tracing::info!(session_id = %params.session_id, "cancel for session with no active turn");
                            send_receipt(&shared.outbox, &params.command_id, "applied", None).await;
                        }
                    }
                }
                Err(err) => tracing::warn!(error = %err, "invalid hub.command.cancel params"),
            }
        }
        methods::HUB_COMMAND_RESPOND_PERMISSION => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<RespondPermissionParams>(params) {
                Ok(params) => {
                    tracing::info!(
                        command_id = %params.command_id,
                        session_id = %params.session_id,
                        request_id = %params.request_id,
                        option_id = ?params.option_id,
                        "hub.command.respond_permission received"
                    );
                    let resolved = shared
                        .permissions
                        .resolve(
                            &params.session_id,
                            &params.request_id,
                            params.option_id,
                            params.payload,
                        )
                        .await;
                    if !resolved {
                        tracing::info!(
                            session_id = %params.session_id,
                            request_id = %params.request_id,
                            "permission decision ignored: no pending request for session"
                        );
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "invalid hub.command.respond_permission params")
                }
            }
        }
        methods::HUB_COMMAND_RESPOND_QUESTION => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<RespondQuestionParams>(params) {
                Ok(params) => {
                    tracing::info!(
                        command_id = %params.command_id,
                        session_id = %params.session_id,
                        request_id = %params.request_id,
                        has_answers = params.answers.is_some(),
                        "hub.command.respond_question received"
                    );
                    let resolved = shared
                        .questions
                        .resolve(&params.session_id, &params.request_id, params.answers)
                        .await;
                    if !resolved {
                        tracing::info!(
                            session_id = %params.session_id,
                            request_id = %params.request_id,
                            "question answer ignored: no pending request for session"
                        );
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "invalid hub.command.respond_question params")
                }
            }
        }
        methods::HUB_COMMAND_SESSION_CONFIG => {
            handle_session_config(shared, frame.params.unwrap_or(Value::Null)).await
        }
        methods::HUB_COMMAND_GOAL => {
            handle_goal_command(shared, frame.params.unwrap_or(Value::Null)).await
        }
        methods::HUB_COMMAND_PLAN_RESPONSE => {
            handle_plan_response(shared, frame.params.unwrap_or(Value::Null)).await
        }
        methods::HUB_COMMAND_TERMINAL_OPEN => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<RunnerTerminalOpenParams>(params.clone()) {
                Ok(params) => {
                    tracing::debug!(terminal_id = %params.terminal_id, "hub.command.terminal_open received");
                    shared.terminals().open(params);
                }
                Err(err) => {
                    tracing::warn!(error = %err, "invalid hub.command.terminal_open params");
                    shared.terminals().emit_error(
                        raw_terminal_id(&params),
                        format!("invalid terminal_open params: {err}"),
                    );
                }
            }
        }
        methods::HUB_COMMAND_TERMINAL_INPUT => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<TerminalInputParams>(params.clone()) {
                Ok(params) => shared.terminals().input(params),
                Err(err) => {
                    tracing::warn!(error = %err, "invalid hub.command.terminal_input params");
                    shared.terminals().emit_error(
                        raw_terminal_id(&params),
                        format!("invalid terminal_input params: {err}"),
                    );
                }
            }
        }
        methods::HUB_COMMAND_TERMINAL_RESIZE => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<TerminalResizeParams>(params.clone()) {
                Ok(params) => shared.terminals().resize(params),
                Err(err) => {
                    tracing::warn!(error = %err, "invalid hub.command.terminal_resize params");
                    shared.terminals().emit_error(
                        raw_terminal_id(&params),
                        format!("invalid terminal_resize params: {err}"),
                    );
                }
            }
        }
        methods::HUB_COMMAND_TERMINAL_CLOSE => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<TerminalCloseParams>(params.clone()) {
                Ok(params) => shared.terminals().close(params),
                Err(err) => {
                    tracing::warn!(error = %err, "invalid hub.command.terminal_close params");
                    shared.terminals().emit_error(
                        raw_terminal_id(&params),
                        format!("invalid terminal_close params: {err}"),
                    );
                }
            }
        }
        methods::HUB_PING => {
            // The hub's watchdog counts frames from the runner; a busy one
            // whose heartbeat ticker is late still answers the ping.
            let pong = RpcNotification {
                method: methods::HUB_PONG.to_string(),
                params: Some(json!({"machineId": shared.config.machine_id})),
            };
            send_json(&shared.outbox, &pong).await;
        }
        methods::HUB_ERROR => {
            // A frame the hub would not take outside an RPC answer: say so;
            // events stay in the spool until an answer accounts for them.
            let params = frame.params.unwrap_or(Value::Null);
            tracing::warn!(
                code = params.get("code").and_then(|v| v.as_str()).unwrap_or(""),
                message = params.get("message").and_then(|v| v.as_str()).unwrap_or(""),
                "hub reported an error"
            );
        }
        other => {
            tracing::debug!(method = %other, "ignoring hub frame");
        }
    }
}

/// Best-effort commandId from unparsed params, so invalid frames can still be
/// answered with a `rejected` receipt when the id is usable.
fn raw_command_id(params: &Value) -> Option<String> {
    params
        .get("commandId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

async fn send_receipt(out: &Arc<Outbox>, command_id: &str, state: &str, error: Option<RpcError>) {
    let receipt = RpcNotification {
        method: methods::RUNNER_COMMAND_RECEIPT.to_string(),
        params: Some(json!(RunnerCommandReceipt {
            command_id: command_id.to_string(),
            state: state.to_string(),
            error,
        })),
    };
    match serde_json::to_string(&receipt) {
        Ok(text) => {
            // Kept and sent on the next connection when none is attached: a
            // turn that ended while the hub was away still reports its fate.
            out.send_receipt_frame(command_id, text).await;
        }
        Err(err) => tracing::warn!(error = %err, "failed to serialize command receipt"),
    }
}

/// Answer an unparseable / invalid hub command with a `rejected` receipt when
/// a usable commandId can be extracted; otherwise log and drop (the hub would
/// reject a receipt with an empty id anyway).
async fn reject_unparsed_command(
    shared: &Arc<Shared>,
    raw_params: &Value,
    code: &str,
    message: String,
) {
    let Some(command_id) = raw_command_id(raw_params) else {
        tracing::warn!("rejected hub command has no usable commandId; no receipt can be sent");
        return;
    };
    if command_id.chars().count() > MAX_COMMAND_ID_CHARS {
        tracing::warn!(
            command_id_len = command_id.chars().count(),
            "rejected hub command commandId is too long; no receipt can be sent"
        );
        return;
    }
    send_receipt(
        &shared.outbox,
        &command_id,
        "rejected",
        Some(RpcError::new(code, message)),
    )
    .await;
}

async fn emit_runner_event(outbox: &Arc<Outbox>, event: BerryEvent) {
    // `Outbox::send_event` spools the event when configured and buffers it for
    // the next live `runner.event` batch request.
    let _ = outbox.send_event(&event).await;
}

/// H-12 runner-local extension of `hub.command.session_config`: optional
/// `model` / `reasoningEffort` (`reasoning_effort` / `effort` aliases). The
/// protocol schema does not carry these yet; when present they are validated
/// and recorded per session (forward-compatible).
fn extract_model_extension(raw: &Value) -> Result<(Option<String>, Option<String>), RpcError> {
    let read = |keys: &[&str]| -> Result<Option<String>, RpcError> {
        for key in keys {
            if let Some(value) = raw.get(*key) {
                if value.is_null() {
                    continue;
                }
                let Some(text) = value.as_str() else {
                    return Err(RpcError::new(
                        "invalid_params",
                        format!("`{key}` must be a string"),
                    ));
                };
                let text = text.trim();
                if text.is_empty() || text.chars().count() > 128 {
                    return Err(RpcError::new(
                        "invalid_params",
                        format!("`{key}` must be 1-128 characters"),
                    ));
                }
                return Ok(Some(text.to_string()));
            }
        }
        Ok(None)
    };
    Ok((
        read(&["model"])?,
        read(&["reasoningEffort", "reasoning_effort", "effort"])?,
    ))
}

/// `hub.command.session_config` (D-03): validate, record per-session modes in
/// runner memory, and answer with a receipt. Mapping to the adapter happens on
/// the next turn (spawn-per-turn adapters); warnings name unmappable modes.
/// Runner-local `model` / `reasoningEffort` extensions are recorded too.
async fn handle_session_config(shared: &Arc<Shared>, raw_params: Value) {
    let params: SessionConfigCommandParams = match serde_json::from_value(raw_params.clone()) {
        Ok(params) => params,
        Err(err) => {
            tracing::warn!(error = %err, "invalid hub.command.session_config params");
            reject_unparsed_command(
                shared,
                &raw_params,
                "invalid_params",
                format!("invalid session_config params: {err}"),
            )
            .await;
            return;
        }
    };
    if let Err(err) = validate_command_id(&params.command_id) {
        tracing::warn!(
            command_id = %params.command_id,
            message = %err.message,
            "hub.command.session_config has an invalid commandId; receipt not sent"
        );
        return;
    }
    let (model_ext, effort_ext) = match extract_model_extension(&raw_params) {
        Ok(ext) => ext,
        Err(err) => {
            tracing::warn!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                code = %err.code,
                message = %err.message,
                "hub.command.session_config model extension rejected"
            );
            send_receipt(&shared.outbox, &params.command_id, "rejected", Some(err)).await;
            return;
        }
    };
    let agent = known_agent(shared, &params.session_id);
    let runner = match session_runner(shared, &params.session_id, &agent) {
        Ok(runner) => runner,
        Err(err) => {
            tracing::warn!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                error = %err,
                "session_config cannot be applied: no adapter for the session's agent"
            );
            send_receipt(
                &shared.outbox,
                &params.command_id,
                "failed",
                Some(RpcError::new("agent_unsupported", err)),
            )
            .await;
            return;
        }
    };
    // Mode vocabularies are keyed by the kind of agent that runs the turn.
    let flavor = runner.adapter_name().to_string();
    let has_modes = params.permission_mode.is_some() || params.interaction_mode.is_some();
    let config = if has_modes {
        match validate_session_config(&params, &flavor) {
            Ok(config) => config,
            Err(err) => {
                tracing::warn!(
                    command_id = %params.command_id,
                    session_id = %params.session_id,
                    code = %err.code,
                    message = %err.message,
                    "hub.command.session_config rejected"
                );
                send_receipt(&shared.outbox, &params.command_id, "rejected", Some(err)).await;
                return;
            }
        }
    } else {
        if let Err(err) = validate_session_id(&params.session_id) {
            send_receipt(&shared.outbox, &params.command_id, "rejected", Some(err)).await;
            return;
        }
        if model_ext.is_none() && effort_ext.is_none() {
            send_receipt(
                &shared.outbox,
                &params.command_id,
                "rejected",
                Some(RpcError::new(
                    "invalid_params",
                    "at least one of permissionMode, interactionMode or model is required",
                )),
            )
            .await;
            return;
        }
        SessionConfigState::default()
    };
    let active_turn = lock_or_recover(&shared.active).contains_key(&params.session_id);
    if has_modes {
        runner.apply_session_config(config.clone());
    }
    if model_ext.is_some() || effort_ext.is_some() {
        runner.apply_model_config(model_ext.clone(), effort_ext.clone());
    }
    let warnings = session_config_warnings(&flavor, &config);
    if warnings.is_empty() {
        tracing::info!(
            command_id = %params.command_id,
            session_id = %params.session_id,
            adapter = flavor,
            permission_mode = ?config.permission_mode,
            interaction_mode = ?config.interaction_mode,
            model = ?model_ext,
            reasoning_effort = ?effort_ext,
            active_turn,
            "hub.command.session_config applied (takes effect on the next turn)"
        );
    } else {
        for warning in &warnings {
            tracing::warn!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                adapter = flavor,
                active_turn,
                warning = %warning,
                "hub.command.session_config recorded with mapping limitation"
            );
        }
    }
    send_receipt(&shared.outbox, &params.command_id, "applied", None).await;
}

/// `hub.command.goal` (D-05): apply to the runner's local goal state machine.
/// The hub appends the canonical `goal.command` + `goal.updated`/`goal.cleared`
/// events itself (§12.2), so the runner only tracks/executes and never
/// re-emits those canonical events.
async fn handle_goal_command(shared: &Arc<Shared>, raw_params: Value) {
    let params: GoalCommandParams = match serde_json::from_value(raw_params.clone()) {
        Ok(params) => params,
        Err(err) => {
            tracing::warn!(error = %err, "invalid hub.command.goal params");
            reject_unparsed_command(
                shared,
                &raw_params,
                "invalid_params",
                format!("invalid goal params: {err}"),
            )
            .await;
            return;
        }
    };
    if let Err(err) = validate_command_id(&params.command_id) {
        tracing::warn!(
            command_id = %params.command_id,
            message = %err.message,
            "hub.command.goal has an invalid commandId; receipt not sent"
        );
        return;
    }
    let command = match validate_goal_command(&params) {
        Ok(command) => command,
        Err(err) => {
            tracing::warn!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                code = %err.code,
                message = %err.message,
                "hub.command.goal rejected"
            );
            send_receipt(&shared.outbox, &params.command_id, "rejected", Some(err)).await;
            return;
        }
    };
    let agent = known_agent(shared, &params.session_id);
    let runner = match session_runner(shared, &params.session_id, &agent) {
        Ok(runner) => runner,
        Err(err) => {
            tracing::warn!(command_id = %params.command_id, session_id = %params.session_id, error = %err, "goal cannot be applied: no adapter for the session's agent");
            send_receipt(
                &shared.outbox,
                &params.command_id,
                "failed",
                Some(RpcError::new("agent_unsupported", err)),
            )
            .await;
            return;
        }
    };
    match runner.apply_goal_command(&command) {
        Ok(()) => {
            tracing::info!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                action = command.action.as_str(),
                adapter = runner.agent(),
                "hub.command.goal applied to runner state (canonical goal.* events belong to the hub)"
            );
            send_receipt(&shared.outbox, &params.command_id, "applied", None).await;
        }
        Err(err) => {
            tracing::warn!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                action = command.action.as_str(),
                code = %err.code,
                message = %err.message,
                "hub.command.goal rejected"
            );
            send_receipt(&shared.outbox, &params.command_id, "rejected", Some(err)).await;
        }
    }
}

/// `hub.command.plan_response` (D-06): record the decision. Approve relaxes
/// plan mode and emits `session.mode.changed` so the hub session columns stay
/// in sync (§12.1); reject carries feedback into the next prompt. The hub owns
/// `plan.updated{status}` — the runner never re-emits it.
async fn handle_plan_response(shared: &Arc<Shared>, raw_params: Value) {
    let params: PlanResponseCommandParams = match serde_json::from_value(raw_params.clone()) {
        Ok(params) => params,
        Err(err) => {
            tracing::warn!(error = %err, "invalid hub.command.plan_response params");
            reject_unparsed_command(
                shared,
                &raw_params,
                "invalid_params",
                format!("invalid plan_response params: {err}"),
            )
            .await;
            return;
        }
    };
    if let Err(err) = validate_command_id(&params.command_id) {
        tracing::warn!(
            command_id = %params.command_id,
            message = %err.message,
            "hub.command.plan_response has an invalid commandId; receipt not sent"
        );
        return;
    }
    let response = match validate_plan_response(&params) {
        Ok(response) => response,
        Err(err) => {
            tracing::warn!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                code = %err.code,
                message = %err.message,
                "hub.command.plan_response rejected"
            );
            send_receipt(&shared.outbox, &params.command_id, "rejected", Some(err)).await;
            return;
        }
    };
    let agent = known_agent(shared, &params.session_id);
    let runner = match session_runner(shared, &params.session_id, &agent) {
        Ok(runner) => runner,
        Err(err) => {
            tracing::warn!(command_id = %params.command_id, session_id = %params.session_id, error = %err, "plan_response cannot be applied: no adapter for the session's agent");
            send_receipt(
                &shared.outbox,
                &params.command_id,
                "failed",
                Some(RpcError::new("agent_unsupported", err)),
            )
            .await;
            return;
        }
    };
    match runner.apply_plan_response(&response) {
        Ok(outcome) => {
            if outcome.has_mode_change() {
                let native_item_id = format!("plan-response:{}", params.command_id);
                let event = runner.build_session_event(
                    BerryEventPayload::SessionModeChanged {
                        mode: None,
                        permission_mode: outcome.permission_mode.clone(),
                        interaction_mode: outcome.interaction_mode.clone(),
                    },
                    Some(native_item_id.as_str()),
                );
                emit_runner_event(&shared.outbox, event).await;
            }
            tracing::info!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                plan_id = %response.plan_id,
                decision = %response.decision.as_str(),
                has_feedback = response.feedback.is_some(),
                permission_mode = ?outcome.permission_mode,
                interaction_mode = ?outcome.interaction_mode,
                adapter = runner.agent(),
                "hub.command.plan_response applied (canonical plan.updated belongs to the hub)"
            );
            send_receipt(&shared.outbox, &params.command_id, "applied", None).await;
        }
        Err(err) => {
            tracing::warn!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                plan_id = %params.plan_id,
                code = %err.code,
                message = %err.message,
                "hub.command.plan_response rejected"
            );
            send_receipt(&shared.outbox, &params.command_id, "rejected", Some(err)).await;
        }
    }
}

/// Best-effort terminal id from an unparsed params object (for error reports).
fn raw_terminal_id(params: &Value) -> &str {
    params
        .get("terminalId")
        .and_then(Value::as_str)
        .unwrap_or("")
}

/// The agent a session runs on, as far as this connection knows: the one its
/// runner was built for, else the runner's default. For a command that
/// carries no session details (`session_config`, `goal`, `plan_response`) and
/// a session the runner has not been told about yet.
fn known_agent(shared: &Shared, session_id: &str) -> String {
    lock_or_recover(&shared.sessions)
        .get(session_id)
        .map(|runner| runner.agent().to_string())
        .unwrap_or_else(|| shared.registry.default_agent().to_string())
}

/// Get or create the per-session [`TurnRunner`] for `agent` (holds the
/// agent's adapter, event seq counters and the runtime command state). A
/// runner kept for another agent is replaced, and does not carry the native
/// session id over: one belongs to the agent that made it.
fn session_runner(
    shared: &Arc<Shared>,
    session_id: &str,
    agent: &str,
) -> Result<Arc<TurnRunner>, String> {
    let adapter = shared.registry.adapter(agent)?;
    let mut sessions = lock_or_recover(&shared.sessions);
    if let Some(runner) = sessions.get(session_id)
        && runner.agent() == agent
    {
        return Ok(runner.clone());
    }
    let mut runner = TurnRunner::new(session_id.to_string(), adapter)
        .with_agent(agent)
        .with_permissions(shared.permissions.clone())
        .with_questions(shared.questions.clone())
        .with_default_model(shared.config.model.clone())
        .with_turn_files_dir(shared.turn_files_dir.clone());
    if let Some(state) = &shared.state {
        runner = runner.with_state(state.clone());
    }
    if let Some(processes) = &shared.processes {
        runner = runner.with_processes(processes.clone());
    }
    if shared.config.turn_timeout_ms > 0 {
        runner =
            runner.with_turn_timeout(Some(Duration::from_millis(shared.config.turn_timeout_ms)));
    }
    // D7 (S-06 / A-04): explicitly pass `None` when `turn_stall_ms == 0` so
    // `TurnRunner::new`'s default 180s watcher is actually disabled and Hub
    // remains the single stall authority (no dual notices).
    runner = runner.with_turn_stall(
        (shared.config.turn_stall_ms > 0)
            .then(|| Duration::from_millis(shared.config.turn_stall_ms)),
        DEFAULT_STALL_MAX_NOTICES,
    );
    if shared.config.stream_hold_ms > 0 {
        runner = runner.with_stream_hold(Duration::from_millis(shared.config.stream_hold_ms));
    }
    // H-08: the agent's own session id is handed up to the hub, which keeps
    // it for the session and answers — a session's first message waits for
    // that answer when the adapter can (ACP), so that no message is ever
    // sent on a native session nobody could record.
    let binder_shared = shared.clone();
    let binder_session_id = session_id.to_string();
    runner = runner.with_native_session_binder(NativeSessionBinder::new(move |native| {
        let shared = binder_shared.clone();
        let session_id = binder_session_id.clone();
        Box::pin(async move {
            let answer = ask_hub(
                &shared,
                methods::RUNNER_SESSION_STATE,
                json!({"sessionId": session_id, "nativeSessionId": native}),
                NATIVE_BIND_TIMEOUT,
            )
            .await?;
            if let Some(err) = answer.error {
                return Err(format!("{}: {}", err.code, err.message));
            }
            Ok(())
        })
    }));
    // H-12: the effort a turn really ran with is told the same way, and the
    // hub keeps it for the session — so the picker shows the level the agent
    // took, not the one it refused.
    let reporter_shared = shared.clone();
    let reporter_session_id = session_id.to_string();
    runner = runner.with_effort_reporter(EffortReporter::new(move |effort| {
        let shared = reporter_shared.clone();
        let session_id = reporter_session_id.clone();
        Box::pin(async move {
            let answer = ask_hub(
                &shared,
                methods::RUNNER_SESSION_STATE,
                json!({"sessionId": session_id, "reasoningEffort": effort}),
                NATIVE_BIND_TIMEOUT,
            )
            .await?;
            if let Some(err) = answer.error {
                return Err(format!("{}: {}", err.code, err.message));
            }
            Ok(())
        })
    }));
    let runner = Arc::new(runner);
    sessions.insert(session_id.to_string(), runner.clone());
    Ok(runner)
}

/// Apply what the hub states about a session with a prompt — its modes, model
/// and reasoning effort — so the turn runs as the session is configured even
/// on a connection that never saw the commands that set them. Only what is
/// stated is applied; a mode this agent does not have is left out with a note.
fn apply_prompt_session(runner: &TurnRunner, session_id: &str, session: &PromptSession) {
    // H-08: the native session id the hub keeps for this session is the one
    // to resume on, whichever runner of the machine this is; when the hub
    // keeps none, what this runner kept is tried and handed up before the
    // session's message goes.
    runner.state_native_session(session.native_session_id.as_deref());
    if session.permission_mode.is_some() || session.interaction_mode.is_some() {
        let params = SessionConfigCommandParams {
            command_id: String::new(),
            session_id: session_id.to_string(),
            permission_mode: session.permission_mode.clone(),
            interaction_mode: session.interaction_mode.clone(),
            model: None,
            reasoning_effort: None,
        };
        match validate_session_config(&params, runner.adapter_name()) {
            Ok(config) => runner.apply_session_config(config),
            Err(err) => tracing::warn!(
                session_id,
                agent = runner.agent(),
                message = %err.message,
                "session modes from the hub do not apply to this agent; left as they were"
            ),
        }
    }
    runner.apply_prompt_model_config(session.model.clone(), session.reasoning_effort.clone());
    // How the agent reaches the model this turn (E-08): stated afresh with
    // every prompt, so a session that changed its model — or a hub that
    // gained a gateway's key — runs the next turn on what is true now.
    runner.apply_model_launch(session.model_launch.clone(), session.relay.clone());
    runner.apply_prompt_bot(session.bot.clone());
    runner.apply_prompt_tools(session.tools.clone());
}

fn spawn_prompt(shared: Arc<Shared>, params: PromptCommandParams) {
    let stated = params.session.clone().unwrap_or_default();
    let turn_runner = session_runner(
        &shared,
        &params.session_id,
        &match shared.registry.agent_for(stated.agent.as_deref()) {
            Ok(agent) => agent,
            // The hub does not send a session on an agent this runner did not
            // offer; this is a stale offer or an older hub. The turn is
            // answered, not dropped, so the client sees why nothing ran.
            Err(err) => {
                tracing::warn!(session_id = %params.session_id, error = %err, "prompt for an agent this runner does not serve");
                return fail_prompt(shared, params, err);
            }
        },
    );
    let runner = match turn_runner {
        Ok(runner) => runner,
        Err(err) => {
            tracing::warn!(session_id = %params.session_id, error = %err, "prompt for an agent whose adapter cannot be built");
            return fail_prompt(shared, params, err);
        }
    };
    if let Some(session) = &params.session {
        apply_prompt_session(&runner, &params.session_id, session);
    }
    run_prompt(shared, params, runner);
}

/// Answer a prompt that cannot run with a failed turn that says why.
fn fail_prompt(shared: Arc<Shared>, params: PromptCommandParams, reason: String) {
    // The session's runner shapes the events if it has one; otherwise the
    // default agent's, which is there whenever the runner is up at all.
    let existing = lock_or_recover(&shared.sessions)
        .get(&params.session_id)
        .cloned();
    let runner = match existing {
        Some(runner) => runner,
        None => {
            match session_runner(&shared, &params.session_id, shared.registry.default_agent()) {
                Ok(runner) => runner,
                Err(err) => {
                    tracing::error!(command_id = %params.command_id, error = %err, "no adapter to report a failed turn with");
                    return;
                }
            }
        }
    };
    let outbox = shared.outbox.clone();
    let command_id = params.command_id.clone();
    let turn_id = runner.turn_id_for_params(params.turn_id.as_deref(), params.turn_number);
    tokio::spawn(async move {
        runner
            .fail_prompt(&turn_id, reason, |event| {
                let outbox = outbox.clone();
                async move { emit_runner_event(&outbox, event).await }
            })
            .await;
        send_receipt(
            &outbox,
            &command_id,
            "failed",
            Some(RpcError::new(
                "agent_unsupported",
                "the session's agent is not served by this runner",
            )),
        )
        .await;
    });
}

fn run_prompt(shared: Arc<Shared>, params: PromptCommandParams, runner: Arc<TurnRunner>) {
    let cancel = CancellationToken::new();
    let turn_id = runner.turn_id_for_params(params.turn_id.as_deref(), params.turn_number);
    let previous = {
        let mut active = lock_or_recover(&shared.active);
        // A newer prompt supersedes any previous turn for the same session.
        active.insert(
            params.session_id.clone(),
            ActiveRun {
                token: cancel.clone(),
                turn_id: turn_id.clone(),
            },
        )
    };
    if let Some(prev) = previous
        && prev.token != cancel
    {
        tracing::info!(
            session_id = %params.session_id,
            "new prompt supersedes an active turn; cancelling previous turn"
        );
        prev.token.cancel();
    }
    let cwd = params
        .cwd
        .as_ref()
        .map(PathBuf::from)
        .or_else(|| shared.config.cwd.clone());
    let command_id = params.command_id.clone();
    let session_id = params.session_id.clone();
    let prompt = params.prompt;
    let requested_attachments = params.attachments.clone().unwrap_or_default();
    let history = params
        .session
        .as_ref()
        .and_then(|session| session.history.clone())
        .unwrap_or_default();
    let session_lock = {
        let mut locks = lock_or_recover(&shared.session_locks);
        locks
            .entry(session_id.clone())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };

    // The hub is told this session's turn as soon as the prompt is accepted
    // by this runner: not after a session lock, a global permit or an
    // attachment download — a reconnect or an upgrade in that window must
    // see the turn as running, not idle.
    let prompt_client_message_id = params
        .client_message_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    shared.note_running(
        &session_id,
        &turn_id,
        crate::turn::now_ms(),
        params.client_message_id.clone(),
    );

    let task_shared = shared.clone();
    let handle = tokio::spawn(async move {
        // H-16 per-session serialization: at most one turn per session runs
        // at a time. A superseding prompt cancelled the previous token above,
        // so this wait is short; a cancel while waiting skips the adapter.
        let _session_guard = tokio::select! {
            guard = session_lock.lock() => Some(guard),
            _ = cancel.cancelled() => None,
        };
        // H-16 global concurrency limit: turns beyond
        // BERRY_RUNNER_MAX_CONCURRENT_TURNS queue (FIFO) for a permit. A
        // cancel while queued drops the permit wait and runs an already
        // cancelled turn (emits turn.started + turn.ended cancelled).
        let _permit = match task_shared.semaphore.clone() {
            Some(sem) => tokio::select! {
                permit = sem.acquire_owned() => permit.ok(),
                _ = cancel.cancelled() => None,
            },
            None => None,
        };
        let outbox = task_shared.outbox.clone();
        let emit_outbox = outbox.clone();
        let emit = move |event: BerryEvent| {
            let outbox = emit_outbox.clone();
            async move { emit_runner_event(&outbox, event).await }
        };
        // The prompt's attachments, on this machine for the turn. One that
        // could not be had is said in the session; the turn goes on without it.
        let attachments = if requested_attachments.is_empty() {
            Vec::new()
        } else {
            let (had, missed) = crate::attachments::fetch(
                &task_shared.config.hub_url,
                task_shared.config.state_dir.as_deref(),
                &session_id,
                &turn_id,
                &requested_attachments,
            )
            .await;
            for missed in missed {
                emit(runner.build_event(
                    &turn_id,
                    crate::adapter::AdapterEvent::new(BerryEventPayload::Notice {
                        severity: Some("warning".to_string()),
                        title: None,
                        description: None,
                        message: Some(format!("attachment {missed}")),
                        code: None,
                        source: None,
                        data: None,
                        in_transcript: None,
                    }),
                ))
                .await;
            }
            had
        };
        let outcome = runner
            .run_prompt_with_emitter(
                turn_id.clone(),
                prompt,
                attachments,
                history,
                cwd,
                cancel.clone(),
                emit,
            )
            .await;
        crate::attachments::remove_turn(
            task_shared.config.state_dir.as_deref(),
            &session_id,
            &turn_id,
        );

        let (state, error) = match outcome.outcome.as_str() {
            "completed" | "cancelled" => ("applied", None),
            _ => {
                let code = if outcome.stop_reason.as_deref() == Some("timeout") {
                    "turn_timeout"
                } else {
                    "turn_failed"
                };
                (
                    "failed",
                    Some(RpcError::new(
                        code,
                        outcome
                            .error
                            .clone()
                            .unwrap_or_else(|| "turn failed".to_string()),
                    )),
                )
            }
        };
        // Record non-cancelled completed prompts in the local dedup table so
        // reconnect replays after a lost receipt cannot run the prompt twice;
        // cancelled turns (e.g. cut by a `resume` upgrade) stay runnable.
        if outcome.outcome != "cancelled"
            && let Some(cmid) = prompt_client_message_id.as_deref()
        {
            lock_or_recover(&task_shared.prompt_dedup).record(&session_id, cmid);
        }
        send_receipt(&outbox, &command_id, state, error).await;
        // Only now is the turn over for an upgrade: its events and receipt
        // are queued to the hub and the session is free again.
        task_shared.forget_running(&session_id, &turn_id);
        {
            let mut active = lock_or_recover(&task_shared.active);
            let same = active
                .get(&session_id)
                .map(|current| current.token == cancel)
                .unwrap_or(false);
            if same {
                active.remove(&session_id);
            }
        }
    });
    let mut tasks = lock_or_recover(&shared.tasks);
    tasks.retain(|h| !h.is_finished());
    tasks.push(handle);
}

#[cfg(test)]
mod socket_writer_tests {
    use super::*;
    use std::pin::Pin;
    use std::task::{Context, Poll};

    /// The hub's end of a socket nobody reads from: never ready, never failing.
    struct NobodyReading;

    impl futures_util::Sink<Message> for NobodyReading {
        type Error = std::convert::Infallible;

        fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            Poll::Pending
        }

        fn start_send(self: Pin<&mut Self>, _: Message) -> Result<(), Self::Error> {
            Ok(())
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            Poll::Pending
        }

        fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            Poll::Pending
        }
    }

    /// The hub's end of a socket that is read: every frame is taken at once
    /// and kept.
    #[derive(Default)]
    struct ReadsAll(Arc<Mutex<Vec<String>>>);

    impl futures_util::Sink<Message> for ReadsAll {
        type Error = std::convert::Infallible;

        fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            Poll::Ready(Ok(()))
        }

        fn start_send(self: Pin<&mut Self>, message: Message) -> Result<(), Self::Error> {
            let taken = match message {
                Message::Text(text) => text.to_string(),
                Message::Close(_) => "<Close>".to_string(),
                other => format!("<{:?}>", other),
            };
            lock_or_recover(&self.0).push(taken);
            Ok(())
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            Poll::Ready(Ok(()))
        }

        fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn a_frame_nobody_takes_ends_the_writer_after_the_wait() {
        let (tx, rx) = mpsc::channel::<String>(4);
        tx.try_send("first".to_string()).unwrap();
        drop(tx);
        let wait = Duration::from_millis(80);
        let started = Instant::now();
        let ended = tokio::time::timeout(
            Duration::from_secs(5),
            socket_writer(NobodyReading, rx, wait, CancellationToken::new()),
        )
        .await
        .expect("the writer does not wait on a hub that takes nothing");
        let err = ended.expect_err("a frame that cannot go out ends the writer");
        assert!(
            err.contains("a queued frame: the hub took no frame off the socket for 80 ms"),
            "{err}"
        );
        assert!(
            started.elapsed() >= wait,
            "it waited the wait, no longer by much"
        );
    }

    #[tokio::test]
    async fn a_hub_that_reads_gets_every_frame_in_order_and_the_writer_ends_with_the_queue() {
        let (tx, rx) = mpsc::channel::<String>(8);
        let taken = Arc::new(Mutex::new(Vec::new()));
        let writer = tokio::spawn(socket_writer(
            ReadsAll(taken.clone()),
            rx,
            Duration::from_secs(60),
            CancellationToken::new(),
        ));
        let count = 300;
        for n in 0..count {
            tx.send(format!("frame {n}")).await.unwrap();
        }
        drop(tx);
        tokio::time::timeout(Duration::from_secs(5), writer)
            .await
            .expect("the writer ends with the queue")
            .expect("the writer task")
            .expect("every frame went out");
        let taken = lock_or_recover(&taken).clone();
        let expected: Vec<String> = (0..count).map(|n| format!("frame {n}")).collect();
        assert_eq!(taken, expected);
    }

    #[tokio::test]
    async fn asked_to_close_the_writer_sends_what_is_queued_then_a_close() {
        let (tx, rx) = mpsc::channel::<String>(8);
        for n in 0..3 {
            tx.try_send(format!("frame {n}")).unwrap();
        }
        // The sending side stays open: a frame produced after the close was
        // asked for is not waited for.
        let taken = Arc::new(Mutex::new(Vec::new()));
        let close = CancellationToken::new();
        close.cancel();
        tokio::time::timeout(
            Duration::from_secs(5),
            socket_writer(ReadsAll(taken.clone()), rx, Duration::from_secs(60), close),
        )
        .await
        .expect("the writer ends once it has closed")
        .expect("every queued frame and the close went out");
        let taken = lock_or_recover(&taken).clone();
        assert_eq!(taken, vec!["frame 0", "frame 1", "frame 2", "<Close>"]);
    }

    #[tokio::test]
    async fn a_socket_that_fails_says_so_and_one_that_takes_the_frame_says_nothing() {
        struct Closed;

        impl futures_util::Sink<Message> for Closed {
            type Error = &'static str;

            fn poll_ready(
                self: Pin<&mut Self>,
                _: &mut Context<'_>,
            ) -> Poll<Result<(), Self::Error>> {
                Poll::Ready(Err("connection reset"))
            }

            fn start_send(self: Pin<&mut Self>, _: Message) -> Result<(), Self::Error> {
                Err("connection reset")
            }

            fn poll_flush(
                self: Pin<&mut Self>,
                _: &mut Context<'_>,
            ) -> Poll<Result<(), Self::Error>> {
                Poll::Ready(Err("connection reset"))
            }

            fn poll_close(
                self: Pin<&mut Self>,
                _: &mut Context<'_>,
            ) -> Poll<Result<(), Self::Error>> {
                Poll::Ready(Err("connection reset"))
            }
        }

        let wait = Duration::from_secs(60);
        let err = send_on_socket(
            &mut Closed,
            Message::Pong(Vec::new().into()),
            wait,
            "a pong",
        )
        .await
        .expect_err("a failed socket");
        assert_eq!(err, "a pong: ws send failed: connection reset");
        let taken = ReadsAll::default();
        send_on_socket(
            &mut { taken },
            Message::Text("hello".into()),
            wait,
            "runner.hello",
        )
        .await
        .expect("a hub that reads takes the frame");
    }
}
