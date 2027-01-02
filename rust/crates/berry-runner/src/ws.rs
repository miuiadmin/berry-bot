//! WebSocket client for the hub runner channel.
//!
//! Wire protocol (Berry protocol v1):
//! - → `runner.hello` (RpcRequest, id `hello-1`) then wait for its RpcResponse
//! - → `runner.heartbeat` (RpcNotification, params `{machineId, capabilities:{hostHealth}}`) every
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
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use berry_protocol::protocol::methods;
use berry_protocol::{
    AnyFrame, RpcNotification, RpcRequest, RunnerActiveTurn, RunnerEventBatch, RunnerHello,
};
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{Value, json};

use crate::ws_commands::handle_incoming;
use tokio::sync::{Semaphore, mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_util::sync::CancellationToken;

use crate::config::RunnerConfig;
use crate::permission::PermissionBroker;
use crate::process::{ProcessTracker, reap_orphans};
use crate::question::QuestionBroker;
use crate::registry::AgentRegistry;
use crate::relay_calls::RelayCallManager;
use crate::spool::{Outbox, SPOOL_MAX_BATCH, Spool};
use crate::state::StateStore;
use crate::terminal::TerminalManager;
use crate::turn::TurnRunner;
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
pub(crate) struct Shared {
    pub(crate) config: RunnerConfig,
    /// What this machine serves and the adapter for each agent; a session's
    /// own `agent` picks the one that runs it.
    pub(crate) registry: Arc<AgentRegistry>,
    /// Spool-aware outbound sink (H-09): events are appended to the offline
    /// spool before live delivery and replayed after reconnect.
    pub(crate) outbox: Arc<Outbox>,
    pub(crate) sessions: Mutex<HashMap<String, Arc<TurnRunner>>>,
    pub(crate) active: Mutex<HashMap<String, ActiveRun>>,
    /// Per-session turn serialization (H-16).
    pub(crate) session_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Spawned prompt task handles (joined when the runner stops, so late
    /// events reach the spool first).
    pub(crate) tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    /// The turns running right now, by session: what the hub is told of in
    /// `runner.hello` so it keeps queuing prompts behind them.
    pub(crate) running: Mutex<HashMap<String, RunningTurn>>,
    /// Global concurrent-turn limit (H-16); `None` = unlimited.
    pub(crate) semaphore: Option<Arc<Semaphore>>,
    /// H-08 persisted session state store (`None` = disabled).
    pub(crate) state: Option<Arc<StateStore>>,
    /// H-16 spawned-agent child tracker (`None` = disabled).
    pub(crate) processes: Option<Arc<ProcessTracker>>,
    pub(crate) permissions: Arc<PermissionBroker>,
    pub(crate) questions: Arc<QuestionBroker>,
    /// Where the files of a turn for its agent are written
    /// ([`crate::turn_files`]).
    pub(crate) turn_files_dir: PathBuf,
    /// PTYs belong to the connection their output goes out on: a new
    /// connection gets a new manager, the old one's PTYs are closed.
    pub(crate) terminals: RwLock<Arc<TerminalManager>>,
    /// What this runner asked of the hub (H-08: a native session id handed
    /// up), waiting for its answer by request id and, while the connection
    /// is down, for a connection to carry the question.
    pub(crate) asks: Mutex<HashMap<String, oneshot::Sender<AnyFrame>>>,
    pub(crate) next_ask_id: AtomicU64,
    /// Model calls made for the hub (`hub.relay_open`), by call id.
    pub(crate) relay_calls: Arc<RelayCallManager>,
    /// This runtime's embedded model gateway (`hub.gateway.configure` pushes
    /// its routes and keys); `None` when the gateway is turned off.
    pub(crate) gateway: Option<Arc<crate::model_gateway::GatewayState>>,
    /// Bounded local deduplication table of non-cancelled completed prompts
    /// (`(session_id, client_message_id)`) persisted atomically beside the
    /// spool (Wave 3 / Constitution G3).
    pub(crate) prompt_dedup: Mutex<crate::prompt_dedup::PromptDedup>,
    /// Cancelled when this process is to end for an upgrade or restart. The
    /// connection loop drains what is queued and leaves; `run_forever`
    /// settles and flushes before returning so the supervisor starts the new
    /// build only after this one is done cleanly.
    pub(crate) shutdown: CancellationToken,
    /// A/B drain switch (`P12`): the hub cut this generation out of new
    /// traffic; finish turns already in flight and then exit.
    pub(crate) draining: AtomicBool,
}

/// The turn this runner has in flight for a session: the token that cancels
/// it and the hub's turn id, so a late cancel aimed at an earlier turn does
/// not stop this one.
#[derive(Clone)]
pub(crate) struct ActiveRun {
    pub(crate) token: CancellationToken,
    pub(crate) turn_id: String,
}

/// One turn a prompt task is running, for [`RunnerHello::active_turns`].
pub(crate) struct RunningTurn {
    turn_id: String,
    started_at_ms: i64,
    prompt_message_id: Option<String>,
}

impl Shared {
    fn build(
        config: &RunnerConfig,
        outbox: Arc<Outbox>,
        shutdown: CancellationToken,
        gateway: Option<Arc<crate::model_gateway::GatewayState>>,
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
            gateway,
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
            draining: AtomicBool::new(false),
        }))
    }

    pub(crate) fn terminals(&self) -> Arc<TerminalManager> {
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
    pub(crate) fn note_running(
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

    pub(crate) fn forget_running(&self, session_id: &str, turn_id: &str) {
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
    pub(crate) fn is_idle(&self) -> bool {
        lock_or_recover(&self.running).is_empty()
            && lock_or_recover(&self.active).is_empty()
            && self.registry.background_sessions().is_empty()
            && self.outbox.is_quiet()
    }

    pub(crate) fn is_draining(&self) -> bool {
        self.draining.load(Ordering::SeqCst)
    }

    /// Enter A/B drain: stop accepting new prompts, wait until every in-flight
    /// turn (and its outbound spool) is settled, then ask the process to exit.
    /// The shim reaps this retiring child and keeps the new active generation.
    pub(crate) fn begin_drain(self: &Arc<Self>) {
        if self.draining.swap(true, Ordering::SeqCst) {
            return;
        }
        let shared = self.clone();
        tokio::spawn(async move {
            loop {
                if !shared.is_draining() || shared.shutdown.is_cancelled() {
                    return;
                }
                if shared.is_idle() {
                    // Let the last receipt/event settle before shutting down.
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    if shared.is_idle() {
                        tracing::info!(
                            "A/B drain complete: no running turns left; exiting retiring generation"
                        );
                        shared.shutdown.cancel();
                        return;
                    }
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        });
    }

    /// A failed candidate cutover returned this generation to active service:
    /// clear the drain flag so new prompts are accepted again and the drain
    /// watcher exits without shutting the process down.
    pub(crate) fn resume_active(&self) {
        self.draining.store(false, Ordering::SeqCst);
        tracing::info!(
            slot = ?crate::ab::current_slot().map(|slot| slot.as_str()),
            generation = ?crate::ab::current_generation(),
            "hub.resume received: returning this generation to active service"
        );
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
pub(crate) const NATIVE_BIND_TIMEOUT: Duration = Duration::from_secs(10);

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
pub(crate) async fn ask_hub(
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
pub(crate) async fn send_json<T: Serialize>(outbox: &Arc<Outbox>, value: &T) -> bool {
    match serde_json::to_string(value) {
        Ok(text) => outbox.send_raw(text).await,
        Err(err) => {
            tracing::warn!(error = %err, "failed to serialize outbound frame");
            false
        }
    }
}

fn build_url(config: &RunnerConfig) -> String {
    // 2.2-W0-02: auth travels in Authorization: Bearer; never in the URL.
    config.hub_url.clone()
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
pub(crate) async fn send_on_socket<S>(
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
pub(crate) async fn socket_writer<S>(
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
    let gateway = crate::model_gateway::spawn_in_background(config.state_dir.as_deref());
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
    let shared = Shared::build(&config, outbox.clone(), shutdown.clone(), gateway)?;
    let hub_urls = crate::config::resolve_hub_urls(
        &config.hub_url,
        std::env::var("BERRY_HUB_URLS").ok().as_deref(),
    );
    let mut failover = crate::hub_failover::HubFailoverManager::new(hub_urls);
    let mut wait = INITIAL_BACKOFF;
    loop {
        if shutdown.is_cancelled() {
            break;
        }
        let mut attempt_config = config.clone();
        if let Some(active_url) = failover.active_url() {
            attempt_config.hub_url = active_url.to_string();
        }
        let started = std::time::Instant::now();
        let result = run_once_inner(&attempt_config, Some(&shutdown), &shared).await;
        if !shutdown.is_cancelled() {
            match &result {
                Ok(()) => {
                    tracing::warn!(hub = %attempt_config.hub_url, "hub connection closed; reconnecting");
                }
                Err(err) => {
                    tracing::warn!(hub = %attempt_config.hub_url, error = %err, "hub connection failed; reconnecting");
                }
            }
            let hub_closed =
                matches!(&result, Err(err) if err.starts_with("hub closed connection"));
            let now = std::time::Instant::now();
            if hub_closed {
                // The hub shuts down on purpose before a swap and reconnects
                // are expected right away; do not carry a backoff earned by
                // an earlier failure into the restart.
                wait = CLEAN_CLOSE_BACKOFF;
            } else if started.elapsed() >= STABLE_CONNECTION {
                wait = INITIAL_BACKOFF;
            }
            if let crate::hub_failover::FailoverDecision::Switched { to_idx, .. } =
                failover.record_attempt(started.elapsed(), STABLE_CONNECTION, hub_closed, now)
            {
                tracing::info!(
                    next_hub = failover.active_url().unwrap_or(""),
                    candidate_index = to_idx,
                    total_hubs = failover.total(),
                    "failing over to next configured Hub URL"
                );
            } else if failover.on_backup() {
                let healthy = failover.probe_primary_health().await;
                if matches!(
                    failover.record_primary_probe(healthy, std::time::Instant::now()),
                    crate::hub_failover::FailoverDecision::Switched { to_idx: 0, .. }
                ) {
                    tracing::info!(
                        primary_hub = failover.active_url().unwrap_or(""),
                        "primary Hub healthy; failing back to primary URL"
                    );
                }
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
    let shared = Shared::build(config, outbox.clone(), shutdown.clone(), None)?;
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
    // The turn-scoped ToolTransport calls the hub's tool API from this
    // machine. Said here, where every way of running the runner passes —
    // `run_forever` included — so every turn sees the origin of the hub this
    // connection actually reached.
    crate::tool_transport::set_hub_url(&config.hub_url);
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
    // 2.2-W0-02: per-machine credentials bind to this runner identity.
    if !config.machine_id.trim().is_empty()
        && let Ok(value) = HeaderValue::from_str(config.machine_id.trim())
    {
        request.headers_mut().insert("X-Berry-Machine-Id", value);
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
    let steering_agents = shared.registry.steering_agents();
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
                    // This runner's embedded model gateway takes route+key
                    // pushes from the hub without a restart (`2.2-W1-08`).
                    gateway_routes: true,
                    // A/B runners under berry-shim can install signed
                    // `tar.zst` packages carrying berry-runner + berry CLI.
                    ota_tar_zstd: crate::ab::enabled(),
                    // Dual-key rotation (`2.2-W2-02`): fingerprints of the
                    // embedded legacy key plus any transition key(s) this
                    // build/runtime trusts, so the hub never sends a build
                    // this runner cannot verify.
                    ota_pubkeys: Some(crate::ota_verify::trusted_pubkey_fingerprints()),
                    // This runner answers `hub.local`: what its working
                    // directories hold (skills, files, Git) for the page.
                    local_reads: true,
                    // The adapters that can put a prompt into a running turn's
                    // next step (codex `turn/steer`, pi `steer`, DSH's ACP
                    // steer endpoint); `hub.steer` is offered only to these.
                    steer: !steering_agents.is_empty(),
                    steering_agents: Some(steering_agents),
                    // A model call the hub hands over may come with its body
                    // compressed (`bodyZstdB64`): it is megabytes of text.
                    relay_body_zstd: true,
                    // This runner opens a separate `/ws/v1/runner-relay`
                    // WebSocket for relay frames (`2.2-W1-04`), keeping the
                    // control connection free of multi-megabyte relay frames.
                    separate_relay_ws: true,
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
                    // Hub-owned admission: the hub keeps prompts in its
                    // durable queue while this many turns are running instead
                    // of handing over one that would wait invisibly here.
                    max_concurrent_turns: (config.max_concurrent_turns > 0)
                        .then_some(config.max_concurrent_turns as u32),
                    platform: Some(
                        match std::env::consts::OS {
                            "macos" => "darwin",
                            "windows" => "win32",
                            other => other,
                        }
                        .to_string(),
                    ),
                    extra: {
                        let mut map = serde_json::Map::new();
                        let roots = crate::config::resolve_workspace_roots(
                            std::env::var("BERRY_WORKSPACE_ROOTS").ok().as_deref(),
                            config.cwd.as_deref(),
                        );
                        if !roots.is_empty() {
                            map.insert("workspaceRoots".to_string(), serde_json::json!(roots));
                        }
                        let health = crate::host_health::sample(
                            config.cwd.as_deref().map(std::path::Path::new),
                        );
                        map.insert("hostHealth".to_string(), health.to_json());
                        if let Ok(stamp) =
                            serde_json::to_value(crate::upgrade::runtime_build_stamp())
                        {
                            map.insert("runtimeBuild".to_string(), stamp);
                        }
                        // A/B auto-rollback coordination: the hub accepts the
                        // restored previous good generation as active again
                        // instead of treating it as a stale connection.
                        if let Some(from) = crate::ab::rollback_from_generation() {
                            map.insert(
                                "rollbackFromGeneration".to_string(),
                                serde_json::json!(from),
                            );
                        }
                        map
                    },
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
                slot: crate::ab::current_slot().map(|slot| slot.as_str().to_string()),
                generation: crate::ab::current_generation(),
                role: if shared.is_draining() {
                    Some("draining".to_string())
                } else {
                    crate::ab::enabled().then(|| crate::ab::current_role().as_str().to_string())
                },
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
                        return Ok(frame.result.unwrap_or(Value::Null));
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
                        return Ok(frame.result.unwrap_or(Value::Null));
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
    let welcome = match hello_result {
        Ok(Ok(welcome)) => welcome,
        Ok(Err(e)) => return Err(e),
        Err(_) => return Err("runner.hello timed out".into()),
    };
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

    // A hub that declared `separateRelayWs` in its welcome gets a second
    // authenticated relay WebSocket in parallel with this control loop.
    // An older hub (or a fake one without the capability) keeps relay
    // frames on this connection, so mixed-version rollouts stay up.
    let relay_cancel = CancellationToken::new();
    let mut relay_task = crate::relay_link::hub_supports_separate_relay(&welcome).then(|| {
        tokio::spawn(crate::relay_link::run(
            shared.clone(),
            config.clone(),
            relay_cancel.clone(),
        ))
    });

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
    relay_cancel.cancel();
    if let Some(task) = relay_task.as_mut()
        && tokio::time::timeout(Duration::from_secs(1), &mut *task)
            .await
            .is_err()
    {
        task.abort();
    }
    drop(relay_task);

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

/// Whether an inbound frame proves the hub's connection loop is alive:
/// its periodic `hub.ping`, an RPC response to something this runner asked,
/// or a welcome. Hub-initiated commands/requests (`hub.command.*`,
/// `hub.collect`, `hub.local`, ...) are queued by other hub tasks through the
/// surviving writer and must not renew liveness — otherwise a hub whose
/// reader loop died looks healthy forever (2026-12-30).
fn hub_frame_proves_alive(text: &str) -> bool {
    let Ok(frame) = serde_json::from_str::<AnyFrame>(text) else {
        return false;
    };
    match frame.method.as_deref() {
        None => true,
        Some(method) => method == methods::HUB_PING || method == methods::HUB_WELCOME,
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
                        let mut proves_hub_alive = false;
                        match msg {
                            Message::Text(text) => {
                                proves_hub_alive = hub_frame_proves_alive(&text);
                                handle_incoming(text.as_str(), shared).await;
                            }
                            Message::Binary(bytes) => {
                                if let Ok(text) = std::str::from_utf8(&bytes) {
                                    proves_hub_alive = hub_frame_proves_alive(text);
                                    handle_incoming(text, shared).await;
                                }
                            }
                            // A ping is answered while it is being read
                            // (tungstenite puts the pong on the wire itself).
                            Message::Ping(_) | Message::Pong(_) => proves_hub_alive = true,
                            Message::Close(_) => {
                                return Err("hub closed connection".into());
                            }
                            _ => {}
                        }
                        // Time this runner spent handling the frame is not the
                        // hub being silent. Only frames the hub's own loop
                        // emits (hub.ping, RPC responses, control ping/pong)
                        // renew liveness: commands and hub.collect requests are
                        // written by other tasks and kept flowing in 2026-12-30
                        // while the hub's reader loop was dead, masking the
                        // connection for 11 minutes.
                        if proves_hub_alive {
                            last_rx = Instant::now();
                        }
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
                let health = crate::host_health::sample(
                    shared.config.cwd.as_deref().map(std::path::Path::new),
                );
                let notif = RpcNotification {
                    method: methods::RUNNER_HEARTBEAT.to_string(),
                    params: Some(json!({
                        "machineId": shared.config.machine_id,
                        "capabilities": { "hostHealth": health.to_json() },
                    })),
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

#[cfg(test)]
mod socket_writer_tests {
    use super::*;

    #[test]
    fn only_hub_loop_frames_prove_the_hub_is_alive() {
        // The hub loop's own ping and RPC responses prove its reader is alive.
        assert!(hub_frame_proves_alive(
            r#"{"method":"hub.ping","params":{}}"#
        ));
        assert!(hub_frame_proves_alive(r#"{"id":"r1","result":{}}"#));
        // Commands and requests are queued through the surviving writer by
        // other hub tasks; they kept arriving while the reader was dead.
        assert!(!hub_frame_proves_alive(
            r#"{"method":"hub.command.cancel","params":{"sessionId":"s"}}"#
        ));
        assert!(!hub_frame_proves_alive(
            r#"{"id":"c1","method":"hub.collect","params":{}}"#
        ));
        assert!(!hub_frame_proves_alive("not json"));
    }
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
