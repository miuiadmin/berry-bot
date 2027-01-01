//! Shared hub state: store, config, online runners and per-session subscribers.
//!
//! Lock discipline: never hold a `RwLock` guard across an `.await` on I/O or a
//! channel send. Snapshot senders under the lock, drop the guard, then send.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use berry_protocol::{
    BerryEvent, HubEventNotification, HubSnapshotRequired, ModelInfo, RpcError, methods,
};
use berry_store::Store;
use rand::RngCore;
use serde_json::Value;
use serde_json::json;
use tokio::sync::{Mutex, Notify, RwLock, mpsc, oneshot};

use crate::auth::AuthRateLimiter;
use crate::blobs::BlobStore;
use crate::catalog::{CatalogError, load_model_catalog};
use crate::config::Config;
use crate::http_guard::HttpRateLimiter;
use crate::model_catalog::{CatalogError as ModelCatalogError, ModelCatalog};
use crate::model_keys::KeyCipher;
use crate::notify::Notifier;
use crate::relay::{PriceTable, RelayBreaker, RelayCallSlots, RelayLimits, RelayRoutes};
use crate::terminal::TerminalHandle;
use crate::ws_util::notification;

/// Bounded buffer for each subscription's event queue.
pub const SUBSCRIBER_BUFFER: usize = 256;
/// Bounded buffer for a connection's outgoing frame queue.
pub const CONNECTION_BUFFER: usize = 256;

/// Handle to one live runner WS connection.
#[derive(Clone, Debug)]
pub struct RunnerHandle {
    pub conn_id: u64,
    /// Wall-clock ms when this connection was made. A runner that changed its
    /// build starts again, so this also says for how long it has been on that
    /// build — the clock of the canary rule in `runner_builds`.
    pub connected_at_ms: i64,
    pub tx: mpsc::Sender<String>,
    /// Berry 2.1 (`2.1-W2-02`): dedicated high-priority outbound lane for
    /// cross-machine model relay (`hub.relay_open`, `hub.relay_req_chunk`,
    /// `hub.relay_close`) drained ahead of standard traffic in the biased WS
    /// writer loop to eliminate head-of-line TTFT stalls.
    pub relay_tx: mpsc::Sender<String>,
    /// Notified (with a stored permit) when this connection is replaced.
    pub shutdown: Arc<Notify>,
    /// Machine namespace asserted by the runner in `runner.hello`
    /// (normalized, default `"default"`). Used to bind sessions to the
    /// connection's namespace (M-03).
    pub namespace: String,
    /// The agents this runner offered in `capabilities.agents`. `None` when it
    /// offered no list, in which case every agent is taken as supported.
    pub agents: Option<Vec<String>>,
    /// Whether the runner said in its hello which turns it is still running
    /// (`activeTurns` present): such a runner keeps its turns across a
    /// reconnect, so what it runs is not assumed lost when the connection
    /// drops — it is settled against its next hello.
    pub keeps_turns: bool,
    /// Whether the runner said in its hello that it makes model calls for
    /// the hub (`relaysModelCalls`): a gateway the hub itself cannot reach is
    /// then called through it.
    pub relays: bool,
    /// Whether the runner said in its hello that it answers `hub.local`
    /// (`capabilities.localReads`): what a working directory holds is asked
    /// of it. One that did not is not asked, and not waited for.
    pub local: bool,
    /// Whether the runner said in its hello that it can steer a running turn
    /// (`capabilities.steer`) instead of only cancelling it.
    pub steers: bool,
    /// The agents whose adapter can steer (`capabilities.steeringAgents`),
    /// when the runner said; `None` for an older runner (DSH only).
    pub steering_agents: Option<Vec<String>>,
    /// Whether the runner takes pushed embedded model gateway routes
    /// (`hub.gateway.configure`, 2.2-W1-08 / P10).
    pub gateway_routes: bool,
    /// How many turns this runner executes at once, when it advertised a
    /// limit (`capabilities.maxConcurrentTurns`). `None` means the runner
    /// predates hub-owned admission or runs without a limit.
    pub max_concurrent_turns: Option<u32>,
    /// Whether the runner sends an `accepted` receipt when it takes a prompt
    /// (`capabilities.acceptedReceipt`): until it arrives the prompt's message
    /// stays `sent`, not `dispatched`.
    pub awaits_prompt_receipt: bool,
    /// Whether the runner said in its hello that it takes the body of a
    /// model call compressed (`capabilities.relayBodyZstd`).
    pub relay_zstd: bool,
    /// The build the runner said it is on (`capabilities.buildSha256`), when
    /// it said: what the machines API shows beside it, resolved against the
    /// builds the hub keeps (`runner_builds::builds_of_connected`).
    pub build_sha256: Option<String>,
}

impl RunnerHandle {
    /// Whether this runner can run `agent`. A session with no agent is sent
    /// as the runner's own default, and a runner that offered no list of
    /// agents is taken as able to run any.
    /// Whether this runner can take a prompt into a running turn of `flavor`'s
    /// session right now: it must advertise `hub.steer` and its adapter for
    /// that flavor must implement it. An older runner that did not name its
    /// steering agents is taken as steering DSH only (the one endpoint that
    /// ever worked there).
    pub fn can_steer_for(&self, flavor: Option<&str>) -> bool {
        if !self.steers {
            return false;
        }
        let Some(flavor) = flavor.map(str::trim).filter(|flavor| !flavor.is_empty()) else {
            return false;
        };
        match &self.steering_agents {
            Some(agents) => agents.iter().any(|agent| agent == flavor),
            None => flavor == "dsh",
        }
    }

    pub fn supports_agent(&self, agent: Option<&str>) -> bool {
        let (Some(agents), Some(agent)) = (
            self.agents.as_deref(),
            agent.map(str::trim).filter(|a| !a.is_empty()),
        ) else {
            return true;
        };
        agents.iter().any(|offered| offered == agent)
    }
}

/// One client subscription: a bounded event queue plus a handle to the owning
/// connection's outgoing queue (used to push `hub.snapshot-required`).
#[derive(Clone)]
pub struct Subscriber {
    pub tx: mpsc::Sender<String>,
    pub conn_tx: mpsc::Sender<String>,
}

#[derive(Debug, Clone)]
pub struct CommandMeta {
    pub session_id: Option<String>,
    pub kind: String,
}

/// In-memory read cache of a session's currently active turn. The row of
/// record is the session's (`sessions.active_turn_id` and friends, migration
/// 0022); this map mirrors it and is hydrated from the store at hub start.
#[derive(Debug, Clone, Default)]
pub struct ActiveTurn {
    /// The turn's identity: the hub-assigned id from dispatch time on, or
    /// the runner's own when a turn arrived without one.
    pub turn_id: Option<String>,
    /// Wall-clock ms when the turn actually started (`started` true). A
    /// dispatch placeholder has no start time yet and keeps this 0 until
    /// `turn.started` arrives, so no timer ever runs from hand-off time.
    pub started_at_ms: i64,
    /// Hand-off clock for the queued-wait notice (never exposed as turn start).
    pub waiting_since_ms: i64,
    /// The machine whose runner executes this turn. Kept on the entry so
    /// the admission scheduler counts machine slots without a second map.
    pub machine_id: Option<String>,
    /// Command id of the prompt that started this active turn (when dispatched
    /// by the hub).
    pub command_id: Option<String>,
    /// The prompt's own message row, for the turn's `turn.started` to note
    /// that the agent took it. Cleared once noted.
    pub prompt_message_id: Option<String>,
    /// True once `turn.started` was observed (or a reconnecting runner
    /// reported the turn as running); false for the placeholder installed at
    /// dispatch while the runner has not said it began.
    pub started: bool,
    /// The connection the prompt was handed to — or, for a turn a runner
    /// reported in its hello, the connection that reported it. `None` when
    /// the hub did not hand it out on any live connection: a turn restored
    /// from a session row at start, or one that began with no placeholder.
    ///
    /// A runner's hello clears what was handed to another connection, and
    /// keeps what went to its own since it registered: that used to be
    /// cleared too, and the turn's `turn.started` then had no prompt to note
    /// as taken — so at the runner's next start the prompt was handed out
    /// and run a second time (2026-12-29).
    pub conn_id: Option<u64>,
}

/// A runner's hello that names the turns it still runs, waiting for its
/// `runner.spool_drained` after the offline spool replay: the turns it does
/// not name are settled at that signal.
#[derive(Debug, Clone)]
pub struct PendingSpoolDrain {
    pub machine_id: String,
    /// Sessions whose turns the hello named: their turns stay open.
    pub alive: Vec<String>,
    /// Sessions whose background tasks the hello named (their own turns plus
    /// warm sessions with jobs still running outside any turn).
    pub background_alive: Vec<String>,
    pub connected_at: i64,
}

/// A turn whose runner's connection went away while it ran, and when.
#[derive(Debug, Clone)]
pub struct SuspendedTurn {
    pub turn: ActiveTurn,
    pub since_ms: i64,
}

/// A prompt the hub handed out, of which it has not heard the turn's
/// `turn.started`.
#[derive(Debug, Clone)]
pub struct HandedOut {
    pub message_id: String,
    pub at_ms: i64,
}

/// A request the hub made of a runner over its socket, waiting for the
/// frame that carries its id.
type PendingRunnerRequests =
    Arc<std::sync::Mutex<HashMap<String, oneshot::Sender<Result<Value, RpcError>>>>>;

/// One-shot 30s stream ticket bound to `(caller, path, session_id?)`
/// (Berry 2.1 `2.1-W0-03` / A-07).
#[derive(Debug, Clone)]
pub struct StreamTicketEntry {
    pub caller: crate::auth::Caller,
    pub path: String,
    pub session_id: Option<String>,
    pub expires_at: i64,
}

pub const STREAM_TICKET_TTL_MS: i64 = 30_000;
const MAX_STREAM_TICKETS: usize = 4_096;

/// Cloneable application state shared by all handlers.
pub type McpApprovalMap = HashMap<(String, String), (i64, Option<String>)>;

#[derive(Clone)]
pub struct AppState {
    pub store: Store,
    pub config: Arc<Config>,
    /// Model catalog snapshot loaded once from `config.model_catalog_file`
    /// (or the built-in list). Shared read-only across handlers.
    pub model_catalog_models: Arc<Vec<ModelInfo>>,
    pub model_catalog_source: String,
    pub model_catalog_updated_at: Option<i64>,
    pub runners: Arc<RwLock<HashMap<String, RunnerHandle>>>,
    pub subscribers: Arc<RwLock<HashMap<String, HashMap<u64, Subscriber>>>>,
    pub commands: Arc<RwLock<HashMap<String, CommandMeta>>>,
    /// Per-session active turn tracking (in-memory; lost on hub restart).
    pub active_turns: Arc<RwLock<HashMap<String, ActiveTurn>>>,
    /// Old turn ids that were superseded by a steer/cancel race: their
    /// `turn.ended` must not clear the newer active turn or trigger dispatch.
    pub stale_turns: Arc<RwLock<HashMap<String, Vec<String>>>>,
    /// Turns a runner was running when its connection went away, by session.
    /// A runner that keeps its turns names them in its next `runner.hello`
    /// and they are put back; one it does not name is ended from the hub's
    /// side (`queue::dispatch_queue_for_machine`), as is any left here for
    /// longer than the hub waits (`queue::SUSPENDED_TURN_MAX_MS`).
    pub suspended_turns: Arc<RwLock<HashMap<String, SuspendedTurn>>>,
    /// The runs of "restart every session" this hub started (in memory).
    pub session_restarts: Arc<crate::session_restarts::RestartRuns>,
    /// For a runner connection whose hello named its running turns and that
    /// promises a `runner.spool_drained` signal: what the signal settles,
    /// keyed by connection id. A connection in here is handed no prompt
    /// until its signal comes ([`AppState::is_replaying_spool`]).
    pub awaiting_spool_drain: Arc<std::sync::Mutex<HashMap<u64, PendingSpoolDrain>>>,
    /// The prompts the hub handed out, by session and by the turn it numbered
    /// for each, of which it has not heard the `turn.started`. A turn is
    /// tracked by `active_turns` while its connection is up; a connection
    /// that goes takes its unaccepted prompt back — which the runner may have
    /// accepted all the same, its receipt going with the connection — and
    /// with the placeholder goes the only note of which prompt the turn runs.
    /// The turn's `turn.started`, heard later in a replay, finds it here.
    /// Kept no longer than a day.
    pub handed_out: Arc<std::sync::Mutex<HashMap<(String, String), HandedOut>>>,
    /// For each session's active turn: the turn id and when its prompt was
    /// sent (the prompt row's `created_at`, read at `turn.started`) — the
    /// prompt start of the hub-side first-live metric (`residual-latency-9`).
    #[allow(clippy::type_complexity)]
    pub turn_prompt_at: Arc<std::sync::Mutex<HashMap<String, (Option<String>, i64)>>>,
    /// The turn whose first live delta was already noted, by session: the
    /// `turn.first_live` observation is written once per turn, never per delta.
    pub turn_first_live_seen: Arc<std::sync::Mutex<HashMap<String, String>>>,
    /// The turns a client itself asked to stop (a cancel, a steer, a
    /// deliver-now), by session: the turn's id when the hub knew it, and when
    /// the request came. The ending of such a turn is told of nowhere —
    /// whoever asked is in the session and knows
    /// ([`crate::queue::turn_stopped_by_client`]).
    #[allow(clippy::type_complexity)]
    pub client_stopped_turns: Arc<std::sync::Mutex<HashMap<String, (Option<String>, i64)>>>,
    /// Grants with which runners fetch the attachments of the prompts they
    /// were sent, by the hash of the token (in memory; they live minutes).
    pub file_grants: Arc<std::sync::Mutex<HashMap<String, crate::files::FileGrant>>>,
    /// Short-lived single-file download tickets for native browser/mobile
    /// downloads without passing bearer tokens in query strings (P10).
    pub download_tickets: Arc<std::sync::Mutex<HashMap<String, crate::files::DownloadTicket>>>,
    /// Grants with which runners fetch the builds of themselves they were sent
    /// to, by the hash of the token (in memory; they live minutes).
    pub build_grants: Arc<std::sync::Mutex<HashMap<String, crate::runner_builds::BuildGrant>>>,
    /// Flipped to `true` when the process starts a graceful shutdown: long-lived
    /// connections (WebSockets, SSE) close cleanly instead of being cut off
    /// when systemd replaces the binary.
    pub shutdown: Arc<tokio::sync::watch::Sender<bool>>,
    /// Per-session FIFO prompt queues live in the `session_prompt_queue` table
    /// (durable across hub restarts); there is deliberately no in-memory copy.
    /// Serializes queue/active-turn transitions (enqueue, cancel, steer,
    /// dispatch-next) so state checks and mutations stay consistent. Never held
    /// while holding the `active_turns` / `stale_turns` guards across an await
    /// (the data locks are only held for short synchronous sections).
    pub queue_gate: Arc<Mutex<()>>,
    /// Live terminal / PTY sessions keyed by `terminalId` (in-memory; lost on
    /// hub restart). The lock is a short synchronous `std::sync::Mutex`:
    /// guards are never held across an `.await` and sends use `try_send`.
    pub terminals: Arc<std::sync::Mutex<HashMap<String, TerminalHandle>>>,
    /// Per scope, the bot changes not told of yet (`list_changes`).
    pub bot_changes: Arc<std::sync::Mutex<crate::list_changes::BotChanges>>,
    /// What happens one at a time for the bots (see [`crate::bots::BotGates`]).
    pub bot_gates: Arc<crate::bots::BotGates>,
    /// What the hub waits for on a bot's behalf (see [`crate::receipts`]).
    pub receipts: Arc<crate::receipts::ReceiptTracker>,
    /// The token each bot home chat's tools call the hub with, and when it
    /// ends (`bots::tool_token`). The plain token is kept here only.
    pub session_tokens: Arc<tokio::sync::Mutex<HashMap<String, (String, i64)>>>,
    /// Held while a look that brings runners to builds runs, so two looks
    /// never send one runner to a build twice at once (`runner_builds`).
    pub upgrade_look: Arc<tokio::sync::Mutex<()>>,
    /// Best-effort outbound notifier (webhook / Telegram / ServerChan);
    /// `None` when no notification sink is configured.
    pub notifier: Option<Arc<Notifier>>,
    /// What Web Push did since the hub started (`GET /api/v1/notify/status`).
    pub push_tally: crate::push::PushTally,
    /// Local content-addressed blob store for uploaded files (F-01/F-04).
    pub blobs: Arc<BlobStore>,
    /// Per-username login/register rate limiter.
    pub auth_rate_limit: Arc<AuthRateLimiter>,
    /// Global per-caller HTTP rate limiter (M-08).
    pub http_rate_limit: Arc<HttpRateLimiter>,
    /// Per-second status counts for the alerts' 5xx-ratio check (alerts.rs).
    pub http_metrics: Arc<crate::alerts::HttpMetrics>,
    /// The model catalog — gateways with their sealed keys, models, and what
    /// each machine uses — with the session relay tokens minted from it
    /// (E-07, E-08, H-12). Empty until [`AppState::load_model_catalog`].
    pub model_catalog: Arc<ModelCatalog>,
    /// The relay's own rate limiters (the router's guard leaves its path to them).
    pub relay_limits: Arc<RelayLimits>,
    /// Client the relay calls gateways with: no client-level timeout (each
    /// phase is timed by the relay), no redirects, no decompression — the
    /// gateway's bytes go to the caller as they came.
    pub relay_http: reqwest::Client,
    /// Requests the hub sent a runner (e.g. `hub.collect`), awaiting their
    /// answers, by request id.
    pub runner_rpc: PendingRunnerRequests,
    /// Model calls machines are making for the hub (`hub.relay_open`), by
    /// call id. A short synchronous `std::sync::Mutex`: guards are never
    /// held across an `.await`, and pieces go in with `try_send`.
    pub relay_calls: RelayCallSlots,
    /// The gateways the hub found it cannot reach itself, and until when it
    /// holds that; such a gateway is called through a machine.
    pub relay_routes: Arc<RelayRoutes>,
    /// Track 3-D: per-source circuit breakers (derived, in memory).
    pub relay_breaker: Arc<RelayBreaker>,
    /// Track 3-D: optional model price table for relay cost estimates.
    pub relay_prices: Arc<PriceTable>,
    /// What the session-task scheduler remembers between ticks (C-06, H-14).
    /// A short synchronous `std::sync::Mutex`: never held across an `.await`.
    pub task_runtime: std::sync::Arc<std::sync::Mutex<crate::session_tasks::TaskRuntime>>,
    /// When each reasoning stream of a session first showed its text, read
    /// from the log once per hub life (a transcript read places a thinking
    /// block by it). A short synchronous `std::sync::Mutex`.
    pub stream_starts: Arc<crate::transcript::StreamStarts>,
    /// The highest turn number the hub handed a session's runner with a
    /// prompt (in memory; seeded from the log after a restart). A restarted
    /// runner numbers turns again from 1, and every id it gives a turn's
    /// answer and thinking is made from that number. Held across the seed
    /// read, so two prompts of one session are never handed one number.
    pub turn_numbers: Arc<tokio::sync::Mutex<HashMap<String, u64>>>,
    /// Clients told when the sessions of a scope change — the rows of a
    /// session list ([`crate::list_changes`]): per scope, by subscription id
    /// (in memory; lost on hub restart).
    pub list_watchers: Arc<
        RwLock<
            HashMap<crate::list_changes::ListScope, HashMap<u64, crate::list_changes::ListWatcher>>,
        >,
    >,
    /// What changed in a scope's sessions since its watchers were last told.
    /// A short synchronous `std::sync::Mutex`: never held across an `.await`.
    pub list_changes: Arc<std::sync::Mutex<crate::list_changes::ListChanges>>,
    /// Wakes the teller of list changes.
    pub list_changes_wake: Arc<Notify>,
    /// Whether the teller of list changes runs: the first watcher starts it.
    pub list_teller_running: Arc<AtomicBool>,
    /// Machines currently draining for a graceful `drain-then-upgrade` runner
    /// swap (`machine_id -> expires_at_ms`). Bounded by [`DEFAULT_DRAIN_LEASE_MS`]
    /// so a multi-session host with long-running sibling turns can never starve
    /// idle sessions indefinitely.
    pub draining_machines: Arc<std::sync::Mutex<HashMap<String, i64>>>,
    /// Per-machine connection handshake state driven by the zero-I/O
    /// `berry_domain::transition_handshake` state machine (Wave 1/2).
    pub runner_handshakes: Arc<std::sync::Mutex<HashMap<String, berry_domain::HandshakeState>>>,
    /// Server-side one-shot MCP tool approval grants (`(session_id, tool_name) -> expires_at_ms`),
    /// minted only by authenticated human callers (never by request headers; P0 S-01 / A-01).
    pub mcp_approvals: Arc<std::sync::Mutex<McpApprovalMap>>,
    /// One-shot 30s stream tickets keyed by SHA-256 of ticket secret (`2.1-W0-03`).
    pub stream_tickets: Arc<std::sync::Mutex<HashMap<String, StreamTicketEntry>>>,
    /// Sliding 1-hour peer-spawn timestamps per parent session (P0 S-02 / A-02 quota).
    pub peer_spawn_history: Arc<std::sync::Mutex<HashMap<String, Vec<i64>>>>,
    /// Serializes `prompt.wait_changed` recomputation per session (striped
    /// `tokio::sync::Mutex`): change-only compare + append stays atomic, and
    /// callers inside `queue_gate` never deadlock (a sync takes only its stripe).
    pub prompt_wait_stripes: Arc<Vec<tokio::sync::Mutex<()>>>,
    /// Sessions currently announced as having a waiting prompt (`session_id ->
    /// last touched ms`), bounded; the periodic sweep clears stale waits.
    pub prompt_wait_sessions: Arc<std::sync::Mutex<HashMap<String, i64>>>,
    /// In-memory prompt-redelivery attempt counts (`session_id:message_id ->
    /// (attempts, at_ms)`), like the legacy `queuedRedeliveries` map: feeds the
    /// optional `attempts` of a `dispatching` wait. Bounded and TTL-pruned.
    pub prompt_redelivery_attempts: Arc<std::sync::Mutex<HashMap<String, (u32, i64)>>>,
    /// Per-session last visible turn progress timestamp (ms, D7 / S-06 / A-04).
    /// Updated only on user-visible output/tool/plan events — NEVER reset by
    /// thinking-only deltas or usage ticks so thinking loops trigger stall watch.
    pub last_visible_progress: Arc<std::sync::Mutex<HashMap<String, i64>>>,
    /// Each session's namespace as the hub last saw it (in memory): a journal
    /// event knows its session, not its namespace.
    pub session_namespaces: Arc<RwLock<HashMap<String, String>>>,
    /// Per-session unified notice derivation state (W5-6 E3): keeps error↔switch
    /// merges, compaction duration, rate-limit windows and overflow thresholds
    /// stateful across events. Hydrated lazily from recent events on first use.
    /// A short synchronous `std::sync::Mutex`; never held across an `.await`.
    pub notice_states: Arc<std::sync::Mutex<HashMap<String, berry_domain::NoticeState>>>,
    /// Wakes the notice-outbox worker when a newly enqueued notice should be
    /// delivered immediately instead of waiting for the next 2 s tick.
    pub notice_wake: Arc<Notify>,
    /// Cumulative count of subscriber frames dropped due to bounded-queue
    /// backpressure (`TrySendError::Full`, Berry 2.1 `2.1-W3-02` `/metrics`).
    pub broadcast_dropped_total: Arc<AtomicU64>,
    next_sub_id: Arc<AtomicU64>,
    next_conn_id: Arc<AtomicU64>,
    id_counter: Arc<AtomicU64>,
}

impl AppState {
    /// Build state, loading the model catalog from `config.model_catalog_file`
    /// (or built-ins). An unreadable/invalid catalog file returns
    /// [`CatalogError`] so startup can fail fast.
    pub fn new(store: Store, config: Config) -> Result<Self, CatalogError> {
        store.set_notice_outbox_enabled(config.notice_planner);
        let catalog = load_model_catalog(config.model_catalog_file.as_deref())?;
        let notifier = Notifier::from_config(&config.notify).map(Arc::new);
        // Precompute the dummy password hash once at startup so unknown-user
        // logins take the same single Argon2 verification as wrong passwords.
        crate::auth::warm_password_dummy();
        let auth_rate_limit = Arc::new(AuthRateLimiter::new(
            config.auth_rate_limit_max,
            config.auth_rate_limit_window_ms,
        ));
        let http_rate_limit = Arc::new(HttpRateLimiter::new(
            config.http_rate_limit_per_min,
            config.http_rate_limit_burst,
        ));
        let blobs = Arc::new(BlobStore::new(config.blob_dir.clone()));
        let model_catalog = Arc::new(
            ModelCatalog::new(
                store.clone(),
                Arc::new(KeyCipher::from_secret(config.secret_key.as_deref())),
                config.public_url.clone(),
            )
            .map(|catalog| catalog.with_token_idle_ms(config.relay_token_idle_ms))
            .map_err(|err| CatalogError(err.to_string()))?,
        );
        let relay_breaker = Arc::new(RelayBreaker::new(
            config.relay_breaker_failures,
            config.relay_breaker_cooldown_ms,
        ));
        let relay_prices = Arc::new(
            match PriceTable::from_json(config.relay_model_prices_json.as_deref()) {
                Ok(table) => table,
                Err(err) => {
                    tracing::warn!(
                        error = %err,
                        "BERRY_RELAY_MODEL_PRICES_JSON is invalid; relay cost will be null"
                    );
                    PriceTable::default()
                }
            },
        );
        let relay_http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            // Connecting is its own, short wait: a gateway the hub has no
            // way to must not hold a call for the whole first-byte time
            // before a machine takes it over.
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|err| CatalogError(format!("relay http client: {err}")))?;
        Ok(Self {
            store,
            config: Arc::new(config),
            model_catalog_models: Arc::new(catalog.models),
            model_catalog_source: catalog.source,
            model_catalog_updated_at: catalog.updated_at,
            runners: Arc::new(RwLock::new(HashMap::new())),
            subscribers: Arc::new(RwLock::new(HashMap::new())),
            commands: Arc::new(RwLock::new(HashMap::new())),
            active_turns: Arc::new(RwLock::new(HashMap::new())),
            stale_turns: Arc::new(RwLock::new(HashMap::new())),
            suspended_turns: Arc::new(RwLock::new(HashMap::new())),
            session_restarts: Arc::new(crate::session_restarts::RestartRuns::default()),
            awaiting_spool_drain: Arc::new(std::sync::Mutex::new(HashMap::new())),
            handed_out: Arc::new(std::sync::Mutex::new(HashMap::new())),
            turn_prompt_at: Arc::new(std::sync::Mutex::new(HashMap::new())),
            turn_first_live_seen: Arc::new(std::sync::Mutex::new(HashMap::new())),
            client_stopped_turns: Arc::new(std::sync::Mutex::new(HashMap::new())),
            file_grants: Arc::new(std::sync::Mutex::new(HashMap::new())),
            download_tickets: Arc::new(std::sync::Mutex::new(HashMap::new())),
            build_grants: Arc::new(std::sync::Mutex::new(HashMap::new())),
            queue_gate: Arc::new(Mutex::new(())),
            shutdown: Arc::new(tokio::sync::watch::channel(false).0),
            terminals: Arc::new(std::sync::Mutex::new(HashMap::new())),
            bot_changes: Arc::new(std::sync::Mutex::new(HashMap::new())),
            bot_gates: Arc::new(crate::bots::BotGates::default()),
            receipts: Arc::new(crate::receipts::ReceiptTracker::new()),
            session_tokens: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            upgrade_look: Arc::new(tokio::sync::Mutex::new(())),
            notifier,
            push_tally: crate::push::PushTally::default(),
            blobs,
            auth_rate_limit,
            http_rate_limit,
            http_metrics: Arc::new(crate::alerts::HttpMetrics::default()),
            model_catalog,
            relay_limits: Arc::new(RelayLimits::new()),
            relay_http,
            runner_rpc: Arc::new(std::sync::Mutex::new(HashMap::new())),
            relay_calls: Arc::new(std::sync::Mutex::new(HashMap::new())),
            relay_routes: Arc::new(RelayRoutes::default()),
            relay_breaker,
            relay_prices,
            task_runtime: std::sync::Arc::new(std::sync::Mutex::new(
                crate::session_tasks::TaskRuntime::default(),
            )),
            stream_starts: Arc::new(crate::transcript::StreamStarts::default()),
            turn_numbers: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            list_watchers: Arc::new(RwLock::new(HashMap::new())),
            list_changes: Arc::new(std::sync::Mutex::new(HashMap::new())),
            list_changes_wake: Arc::new(Notify::new()),
            list_teller_running: Arc::new(AtomicBool::new(false)),
            draining_machines: Arc::new(std::sync::Mutex::new(HashMap::new())),
            runner_handshakes: Arc::new(std::sync::Mutex::new(HashMap::new())),
            mcp_approvals: Arc::new(std::sync::Mutex::new(HashMap::new())),
            stream_tickets: Arc::new(std::sync::Mutex::new(HashMap::new())),
            peer_spawn_history: Arc::new(std::sync::Mutex::new(HashMap::new())),
            last_visible_progress: Arc::new(std::sync::Mutex::new(HashMap::new())),
            prompt_wait_stripes: Arc::new((0..64).map(|_| tokio::sync::Mutex::new(())).collect()),
            prompt_wait_sessions: Arc::new(std::sync::Mutex::new(HashMap::new())),
            prompt_redelivery_attempts: Arc::new(std::sync::Mutex::new(HashMap::new())),
            session_namespaces: Arc::new(RwLock::new(HashMap::new())),
            notice_states: Arc::new(std::sync::Mutex::new(HashMap::new())),
            notice_wake: Arc::new(Notify::new()),
            next_sub_id: Arc::new(AtomicU64::new(1)),
            next_conn_id: Arc::new(AtomicU64::new(1)),
            id_counter: Arc::new(AtomicU64::new(0)),
            broadcast_dropped_total: Arc::new(AtomicU64::new(0)),
        })
    }

    /// Read the model catalog from the store (and fail on a key this hub's
    /// secret cannot open). Call once before serving.
    pub async fn load_model_catalog(&self) -> Result<(), ModelCatalogError> {
        self.model_catalog.load_from_store().await
    }

    /// Put the sessions that hold a live turn back into the in-memory cache.
    /// The row is the authority (migration 0022): a hub that starts again
    /// knows what each session is running before any runner hello arrives,
    /// so a prompt posted meanwhile queues behind the turn instead of being
    /// handed to a runner that would supersede it. Call once before serving.
    pub async fn hydrate_active_turns(&self) {
        match self.store.list_sessions_with_active_turn().await {
            Ok(rows) => {
                let mut guard = self.active_turns.write().await;
                for row in rows {
                    let started = row.active_turn_started_at.is_some();
                    let started_at_ms = row.active_turn_started_at.unwrap_or(0);
                    guard.entry(row.session_id).or_insert(ActiveTurn {
                        turn_id: Some(row.active_turn_id),
                        // A placeholder has no truthful start time; never
                        // fabricate one from `sessions.updated_at`, which any
                        // event moves. The real start arrives with
                        // `turn.started` (or the runner's hello).
                        started_at_ms,
                        // Restored placeholder: its wait starts now, never at 0.
                        waiting_since_ms: if started {
                            started_at_ms
                        } else {
                            crate::state::now_ms()
                        },
                        machine_id: row.machine_id.filter(|m| !m.trim().is_empty()),
                        command_id: row.dispatched_command_id,
                        prompt_message_id: row.active_prompt_message_id,
                        started,
                        conn_id: None,
                    });
                }
            }
            Err(err) => {
                tracing::warn!(error = %err, "failed to hydrate active turns from the sessions rows");
            }
        }
    }

    pub fn next_sub_id(&self) -> u64 {
        self.next_sub_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Mint a 30s single-use stream ticket bound to `(caller, path, session_id)`.
    pub fn mint_stream_ticket(
        &self,
        caller: crate::auth::Caller,
        path: String,
        session_id: Option<String>,
    ) -> (String, i64) {
        let ticket = crate::auth::generate_token();
        let hash = crate::auth::sha256_hex(&ticket);
        let now = now_ms();
        let expires_at = now.saturating_add(STREAM_TICKET_TTL_MS);
        let mut guard = self
            .stream_tickets
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.retain(|_, entry| entry.expires_at > now);
        if guard.len() >= MAX_STREAM_TICKETS
            && let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, entry)| entry.expires_at)
                .map(|(k, _)| k.clone())
        {
            guard.remove(&oldest_key);
        }
        guard.insert(
            hash,
            StreamTicketEntry {
                caller,
                path,
                session_id,
                expires_at,
            },
        );
        (ticket, expires_at)
    }

    /// Atomically consume a one-shot stream ticket. Returns `401 ticket_expired`
    /// when missing/expired/reused (allowing clients to distinguish ticket
    /// re-minting from full logout) and `403 ticket_scope_mismatch` on path or
    /// session mismatch.
    pub fn consume_stream_ticket(
        &self,
        ticket: &str,
        expected_path: &str,
        expected_session_id: Option<&str>,
    ) -> Result<crate::auth::Caller, crate::error::ApiError> {
        let hash = crate::auth::sha256_hex(ticket.trim());
        let now = now_ms();
        let entry = {
            let mut guard = self
                .stream_tickets
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.remove(&hash)
        };
        let Some(entry) = entry else {
            return Err(crate::error::ApiError::new(
                axum::http::StatusCode::UNAUTHORIZED,
                "ticket_expired",
                "stream ticket is missing, expired, or already consumed",
            ));
        };
        if entry.expires_at <= now {
            return Err(crate::error::ApiError::new(
                axum::http::StatusCode::UNAUTHORIZED,
                "ticket_expired",
                "stream ticket has expired",
            ));
        }
        if entry.path != expected_path
            || (expected_session_id.is_some() && entry.session_id.as_deref() != expected_session_id)
        {
            return Err(crate::error::ApiError::forbidden(
                "ticket_scope_mismatch",
                "stream ticket is not valid for this endpoint or session",
            ));
        }
        Ok(entry.caller)
    }

    pub fn next_conn_id(&self) -> u64 {
        self.next_conn_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Whether connection `conn_id` said hello and has not said yet that its
    /// offline spool is drained: what the runner did while the two were
    /// apart is still on its way, and the hub has not heard what became of
    /// the prompts it handed out before. Such a connection is handed no
    /// prompt until it does.
    pub fn is_replaying_spool(&self, conn_id: u64) -> bool {
        self.awaiting_spool_drain
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .contains_key(&conn_id)
    }

    /// Maximum time a `drain` runner upgrade may hold new prompts on a busy
    /// multi-session host before automatically releasing and flushing queues.
    pub const DEFAULT_DRAIN_LEASE_MS: i64 = 180_000;

    /// Set a bounded drain lease for `machine_id` (`duration_ms <= 0` clears).
    pub fn set_machine_draining_for(&self, machine_id: &str, duration_ms: i64) {
        let mut guard = self
            .draining_machines
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if duration_ms > 0 {
            guard.insert(machine_id.to_string(), now_ms().saturating_add(duration_ms));
        } else {
            guard.remove(machine_id);
        }
    }

    /// Mark or clear `machine_id` as draining for a graceful `drain` runner upgrade.
    pub fn set_machine_draining(&self, machine_id: &str, draining: bool) {
        self.set_machine_draining_for(
            machine_id,
            if draining {
                Self::DEFAULT_DRAIN_LEASE_MS
            } else {
                0
            },
        );
    }

    /// Remove `machine_id`'s drain lease if it has expired; returns `true`
    /// when an expired lease was cleared (caller should flush queued prompts).
    pub fn clear_expired_machine_drain(&self, machine_id: &str) -> bool {
        let mut guard = self
            .draining_machines
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(&deadline) = guard.get(machine_id)
            && now_ms() >= deadline
        {
            guard.remove(machine_id);
            return true;
        }
        false
    }

    /// When `machine_id`'s drain lease ends (epoch ms) — `None` when it holds
    /// none, or holds one that ran out already (which is let go of here, as
    /// [`Self::is_machine_draining`] does). What the machine's answer says of
    /// a hold, so an operator sees why its prompts wait.
    pub fn machine_drain_deadline(&self, machine_id: &str) -> Option<i64> {
        let mut guard = self
            .draining_machines
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match guard.get(machine_id).copied() {
            Some(deadline) if now_ms() < deadline => Some(deadline),
            Some(_) => {
                guard.remove(machine_id);
                None
            }
            None => None,
        }
    }

    /// Whether `machine_id` currently holds an unexpired drain lease.
    /// Automatically evicts expired leases so idle sessions can never starve.
    pub fn is_machine_draining(&self, machine_id: &str) -> bool {
        let mut guard = self
            .draining_machines
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match guard.get(machine_id).copied() {
            Some(deadline) if now_ms() < deadline => true,
            Some(_) => {
                guard.remove(machine_id);
                false
            }
            None => false,
        }
    }

    /// Drive `machine_id`'s connection handshake state via `berry-domain`'s
    /// pure finite state machine (`transition_handshake`).
    pub fn advance_runner_handshake(
        &self,
        machine_id: &str,
        event: berry_domain::HandshakeEvent,
    ) -> Vec<berry_domain::HandshakeAction> {
        let mut guard = self
            .runner_handshakes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let prev = guard
            .get(machine_id)
            .cloned()
            .unwrap_or(berry_domain::HandshakeState::Connecting);
        let (next, actions) = berry_domain::transition_handshake(prev, event);
        if guard.len() >= 4096 {
            guard.clear();
        }
        guard.insert(machine_id.to_string(), next);
        actions
    }

    /// Mint a short-lived server-side one-shot approval grant for `(session_id, tool_name)`.
    pub fn grant_mcp_approval(&self, session_id: &str, tool_name: &str, ttl_ms: i64) {
        self.grant_mcp_approval_bound(session_id, tool_name, ttl_ms, None);
    }

    /// Mint a short-lived server-side one-shot approval grant optionally bound
    /// to the exact `args_sha256` digest of the approved arguments (`2.1-W2-01`
    /// TOCTOU parameter-swap protection).
    pub fn grant_mcp_approval_bound(
        &self,
        session_id: &str,
        tool_name: &str,
        ttl_ms: i64,
        args_sha256: Option<String>,
    ) {
        let now = now_ms();
        let mut guard = self
            .mcp_approvals
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.retain(|_, (exp, _)| *exp > now);
        if guard.len() >= 4096 {
            guard.clear();
        }
        guard.insert(
            (session_id.to_string(), tool_name.to_string()),
            (
                now.saturating_add(ttl_ms.clamp(1_000, 300_000)),
                args_sha256
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty()),
            ),
        );
    }

    /// Verify and atomically consume a server-side approval grant for `(session_id, tool_name)`.
    pub fn consume_mcp_approval(&self, session_id: &str, tool_name: &str) -> bool {
        self.consume_mcp_approval_bound(session_id, tool_name, None)
    }

    /// Verify and atomically consume a server-side approval grant. If the grant
    /// was bound to an `args_sha256`, the caller's actual `actual_args_sha256`
    /// MUST match; a mismatch leaves the grant unconsumed and returns `false`.
    pub fn consume_mcp_approval_bound(
        &self,
        session_id: &str,
        tool_name: &str,
        actual_args_sha256: Option<&str>,
    ) -> bool {
        let now = now_ms();
        let mut guard = self
            .mcp_approvals
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let key = (session_id.to_string(), tool_name.to_string());
        let Some((exp, bound_sha)) = guard.get(&key) else {
            return false;
        };
        if *exp <= now {
            guard.remove(&key);
            return false;
        }
        if let Some(expected) = bound_sha.as_deref() {
            let matched = actual_args_sha256
                .map(|s| s.trim().to_ascii_lowercase())
                .is_some_and(|got| got == expected);
            if !matched {
                return false;
            }
        }
        guard.remove(&key);
        true
    }

    /// Per-parent-session sliding 1-hour `spawn_peer` quota (P0 S-02 / A-02).
    pub const MAX_PEER_SPAWNS_PER_HOUR: usize = 5;

    /// Record a peer spawn for `parent_session_id`; returns `false` if the
    /// sliding 1-hour quota is already exhausted.
    pub fn try_record_peer_spawn(&self, parent_session_id: &str) -> bool {
        let now = now_ms();
        let cutoff = now.saturating_sub(3_600_000);
        let mut guard = self
            .peer_spawn_history
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.len() >= 4096 {
            guard.retain(|_, list| {
                list.retain(|&ts| ts > cutoff);
                !list.is_empty()
            });
        }
        let list = guard.entry(parent_session_id.to_string()).or_default();
        list.retain(|&ts| ts > cutoff);
        if list.len() >= Self::MAX_PEER_SPAWNS_PER_HOUR {
            return false;
        }
        list.push(now);
        true
    }

    /// Whether `payload` counts as visible turn progress under D7 (S-06 / A-04).
    /// Thinking-only deltas, thinking usage ticks, and background churn do NOT
    /// reset the stall clock.
    pub fn is_visible_progress_payload(payload: &berry_protocol::BerryEventPayload) -> bool {
        use berry_protocol::BerryEventPayload as P;
        matches!(
            payload,
            P::TurnStarted { .. }
                | P::MessageDelta { .. }
                | P::MessageSettled { .. }
                | P::ToolStarted { .. }
                // Adapters report live progress as tool.updated: Claude's
                // 30s tool_progress heartbeat, Codex/ACP update snapshots.
                // It is work the person can see, unlike thinking ticks.
                | P::ToolUpdated { .. }
                | P::ToolOutput { .. }
                | P::ToolDiff { .. }
                | P::ToolCompleted { .. }
                | P::ToolCancelled { .. }
                | P::PlanUpdated { .. }
                | P::GoalUpdated { .. }
                | P::PermissionRequested { .. }
                | P::QuestionRequested { .. }
                | P::SubagentStarted { .. }
                | P::SubagentUpdated { .. }
                | P::SubagentCompleted { .. }
                | P::WorkflowStarted { .. }
                | P::WorkflowUpdated { .. }
                | P::WorkflowCompleted { .. }
        )
    }

    /// Update (or clear on `TurnEnded`) the per-session visible-progress clock.
    pub fn record_visible_progress(
        &self,
        session_id: &str,
        payload: &berry_protocol::BerryEventPayload,
        timestamp_ms: i64,
    ) {
        if matches!(payload, berry_protocol::BerryEventPayload::TurnEnded { .. }) {
            self.last_visible_progress
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(session_id);
            return;
        }
        if Self::is_visible_progress_payload(payload) {
            const MAX_VISIBLE_PROGRESS_ENTRIES: usize = 4_096;
            let mut guard = self
                .last_visible_progress
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.len() >= MAX_VISIBLE_PROGRESS_ENTRIES
                && !guard.contains_key(session_id)
                && let Some(oldest_key) = guard
                    .iter()
                    .min_by_key(|(_, ts)| **ts)
                    .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest_key);
            }
            let entry = guard.entry(session_id.to_string()).or_insert(timestamp_ms);
            if timestamp_ms > *entry {
                *entry = timestamp_ms;
            }
        }
    }

    pub fn last_visible_progress_at(&self, session_id: &str) -> Option<i64> {
        self.last_visible_progress
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(session_id)
            .copied()
    }

    /// The mutex stripe that serializes prompt-wait recomputation for a session.
    pub fn prompt_wait_stripe(&self, session_id: &str) -> &tokio::sync::Mutex<()> {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        session_id.hash(&mut hasher);
        let index = (hasher.finish() as usize) % self.prompt_wait_stripes.len();
        &self.prompt_wait_stripes[index]
    }

    /// Note that the hub handed a prompt over again because no agent took it
    /// (its queued row was restored): bumps the session-side redelivery count.
    pub fn note_prompt_redelivery(&self, session_id: &str, message_id: &str) {
        const TTL_MS: i64 = 24 * 60 * 60 * 1000;
        const MAX_ENTRIES: usize = 4_096;
        let now = now_ms();
        let mut guard = self
            .prompt_redelivery_attempts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.len() >= MAX_ENTRIES {
            guard.retain(|_, (_, at)| now.saturating_sub(*at) < TTL_MS);
        }
        let entry = guard
            .entry(format!("{session_id}:{message_id}"))
            .or_insert((0, now));
        entry.0 = entry.0.saturating_add(1);
        entry.1 = now;
    }

    /// The most times the hub handed one of the session's prompts over again
    /// because no agent took it (max across the session's live entries).
    pub fn prompt_redelivery_attempts(&self, session_id: &str) -> u32 {
        let prefix = format!("{session_id}:");
        self.prompt_redelivery_attempts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .iter()
            .filter(|(key, _)| key.starts_with(&prefix))
            .map(|(_, (attempts, _))| *attempts)
            .max()
            .unwrap_or(0)
    }

    /// Remember (or forget) a session whose prompt wait is currently announced.
    pub fn note_prompt_wait_session(&self, session_id: &str, waiting: bool) {
        const MAX_ENTRIES: usize = 4_096;
        let now = now_ms();
        let mut guard = self
            .prompt_wait_sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !waiting {
            guard.remove(session_id);
            return;
        }
        if guard.len() >= MAX_ENTRIES
            && !guard.contains_key(session_id)
            && let Some(oldest) = guard
                .iter()
                .min_by_key(|(_, at)| **at)
                .map(|(key, _)| key.clone())
        {
            guard.remove(&oldest);
        }
        guard.insert(session_id.to_string(), now);
    }

    /// Sessions currently announced as having a waiting prompt.
    pub fn prompt_wait_session_ids(&self) -> Vec<String> {
        self.prompt_wait_sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .keys()
            .cloned()
            .collect()
    }

    /// Note the prompt handed out under `turn_id`, until its `turn.started`
    /// is heard. What has been in for a day is let go of here.
    pub fn note_handed_out(&self, session_id: &str, turn_id: &str, message_id: &str) {
        let mut handed = self
            .handed_out
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let now = now_ms();
        let before = now - crate::queue::UNTAKEN_PROMPT_MAX_AGE_MS;
        handed.retain(|_, handed| handed.at_ms > before);
        handed.insert(
            (session_id.to_string(), turn_id.to_string()),
            HandedOut {
                message_id: message_id.to_string(),
                at_ms: now,
            },
        );
    }

    /// The prompt handed out under `turn_id`, if the hub has not heard of
    /// that turn yet; forgotten on the way out.
    pub fn take_handed_out(&self, session_id: &str, turn_id: &str) -> Option<String> {
        self.handed_out
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&(session_id.to_string(), turn_id.to_string()))
            .map(|handed| handed.message_id)
    }

    /// Generate a short unique id with a prefix and an unpredictable random
    /// suffix (8 random bytes, hex). Used for session / message / command /
    /// terminal ids so clients cannot predict or pre-claim them.
    pub fn gen_id(&self, prefix: &str) -> String {
        let n = self.id_counter.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let mut random = [0u8; 8];
        rand::rngs::OsRng.fill_bytes(&mut random);
        format!(
            "{prefix}_{:x}{:x}{:x}{}",
            nanos,
            std::process::id(),
            n,
            hex::encode(random)
        )
    }
}

/// Send a request to a runner and await its answer, or give up after
/// `timeout`. A runner of a build that does not know `method` answers an
/// error (`method_not_found`), which is returned as such.
pub async fn runner_request(
    state: &AppState,
    handle: &RunnerHandle,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, RpcError> {
    let started = std::time::Instant::now();
    let id = state.gen_id("rq");
    let (tx, rx) = oneshot::channel();
    state
        .runner_rpc
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(id.clone(), tx);
    let frame = json!({"id": id, "method": method, "params": params});
    let lane = if method.starts_with("hub.relay_") {
        &handle.relay_tx
    } else {
        &handle.tx
    };
    if let Err(err) = crate::http::send_command_frame(lane, &frame).await {
        state
            .runner_rpc
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&id);
        crate::rpc_metrics::observe(method, "unreachable", started.elapsed().as_secs_f64());
        return Err(RpcError::new("runner-unreachable", err.message));
    }
    let answer = tokio::time::timeout(timeout, rx).await;
    let result = match answer {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err(RpcError::new(
            "runner-disconnected",
            "the runner went away before it answered",
        )),
        Err(_) => {
            state
                .runner_rpc
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&id);
            Err(RpcError::new(
                "timeout",
                "the runner did not answer in time",
            ))
        }
    };
    let outcome = match &result {
        Ok(_) => "ok",
        Err(err) if err.code == "timeout" => "timeout",
        Err(err) if err.code == "runner-disconnected" => "disconnected",
        Err(err) if err.code == "runner-unreachable" => "unreachable",
        Err(_) => "error",
    };
    crate::rpc_metrics::observe(method, outcome, started.elapsed().as_secs_f64());
    result
}

/// Spawn the hub's periodic background tasks: the terminal sweeper (M-05
/// idle timeout and E-10 detached timeout, when either is on) and the data-retention sweeper
/// (M-10, when `retention_days > 0`). Must be called from inside a tokio
/// runtime (`main` and the test hub harness call it right after building
/// [`AppState`]).
pub fn spawn_background_tasks(state: &AppState) {
    // The terminal sweeper serves both timeouts; it ticks at the pace of
    // the shorter one that is on.
    let terminal_timeouts = [
        state.config.terminal_idle_timeout_ms,
        state.config.terminal_detached_timeout_ms,
    ];
    if let Some(shortest) = terminal_timeouts.into_iter().filter(|ms| *ms > 0).min() {
        let interval = crate::terminal::sweep_interval(shortest);
        crate::terminal::spawn_terminal_idle_sweeper(state.clone(), interval);
    }
    // The turns that stay open and quiet on a runner that does not say so.
    crate::turn_notices::spawn(state.clone());
    // A bot left half-made by the hub that stopped is failed, once.
    let bots_state = state.clone();
    tokio::spawn(async move { crate::bots::sweep(&bots_state).await });
    // What a previous process left waiting is waited for again; then the
    // slow look, for the turns whose end the hub does not see.
    let receipts_state = state.clone();
    tokio::spawn(async move {
        receipts_state.receipts.load(&receipts_state).await;
        crate::receipts::spawn_sweeper(receipts_state);
    });
    if state.config.retention_days > 0 {
        spawn_retention_sweeper(state.clone());
    }
    if state.config.telemetry_web_retention_days > 0 {
        spawn_web_telemetry_pruner(state.clone());
    }
    if state.config.delta_ttl_hours > 0 {
        spawn_delta_pruner(state.clone());
    }
    // The relay's records keep their own retention, whatever the data
    // retention is set to: calls for a week, tokens past their idle life.
    spawn_relay_pruner(state.clone());
    spawn_catalog_reloader(state.clone());
    crate::model_catalog_http::spawn_catalog_probes(state.clone());
    spawn_leftover_prompt_sweeper(state.clone());
    crate::queue::spawn_queue_reconciler(state.clone());
    if state.config.session_tasks_tick_ms > 0 {
        crate::session_tasks::spawn(state.clone());
    }
    // Every connected runner is brought to the newest build kept for it, by
    // the clock (`0` leaves that to administrators).
    crate::runner_builds::spawn_runner_upgrades(state.clone());
    // The hub's notifier may need a machine to reach the Bot API for it.
    if let Some(notifier) = state.notifier.as_ref() {
        // A copy without the notifier itself, so the two do not keep each other alive.
        let mut relay_state = state.clone();
        relay_state.notifier = None;
        notifier.attach_hub(relay_state);
    }
    // Offline runners, prompts nobody took, unpaired turns, event lag, 5xx.
    crate::alerts::spawn(state.clone());
    // Unified derived-notice outbox worker (W5-6 E3).
    crate::notice_planner::spawn_worker(state.clone());
}

/// A prompt row that reads `queued` with no row in the durable queue will
/// never be dispatched, and is said to be `lost`
/// (`queue::sweep_leftover_prompts`) so nobody waits on it for ever. The
/// first pass is at start, before any client is served.
fn spawn_leftover_prompt_sweeper(state: AppState) {
    tokio::spawn(async move {
        loop {
            match crate::queue::sweep_leftover_prompts(&state).await {
                Ok(0) => {}
                Ok(count) => tracing::info!(count, "prompts with no queue row marked lost"),
                Err(err) => tracing::warn!(error = %err, "leftover prompt sweep failed"),
            }
            tokio::time::sleep(Duration::from_secs(60)).await;
        }
    });
}

/// The importer writes the catalog's tables beside the hub (the old hub's
/// catalog is brought over while both run): every half minute the hub takes
/// what was stored since its own last write.
fn spawn_catalog_reloader(state: AppState) {
    tokio::spawn(async move {
        loop {
            match state.model_catalog.reload_if_stored_newer().await {
                Ok(true) => {}
                Ok(false) => {}
                Err(err) => tracing::warn!(error = %err, "model catalog reload check failed"),
            }
            tokio::time::sleep(Duration::from_secs(30)).await;
        }
    });
}

fn spawn_relay_pruner(state: AppState) {
    tokio::spawn(async move {
        loop {
            match state.model_catalog.prune(now_ms()).await {
                Ok((calls, tokens)) if calls > 0 || tokens > 0 => {
                    tracing::info!(calls, tokens, "relay retention sweep")
                }
                Ok(_) => {}
                Err(err) => tracing::warn!(error = %err, "relay retention sweep failed"),
            }
            tokio::time::sleep(Duration::from_secs(3600)).await;
        }
    });
}

/// Streaming deltas of settled streams older than `delta_ttl_hours` are dead
/// weight (a single long thinking turn is tens of thousands of rows): prune
/// them from the current epoch too, shortly after start and hourly after that.
fn spawn_delta_pruner(state: AppState) {
    tokio::spawn(async move {
        // Let a fresh process finish coming up (runners reconnect, pages load)
        // before the first sweep touches the database.
        tokio::time::sleep(Duration::from_secs(30)).await;
        let ttl_ms = state
            .config
            .delta_ttl_hours
            .saturating_mul(3_600_000)
            .min(i64::MAX as u64) as i64;
        loop {
            let cutoff = now_ms().saturating_sub(ttl_ms);
            match state.store.prune_settled_deltas(cutoff).await {
                Ok(0) => {}
                Ok(deleted) => tracing::info!(deleted, "settled stream deltas pruned"),
                Err(err) => tracing::warn!(error = %err, "settled delta prune failed"),
            }
            tokio::time::sleep(Duration::from_secs(3600)).await;
        }
    });
}

/// Browser diagnostics (`type=web`) have their own bounded lifetime even when
/// general data retention is off: pruned hourly, from one pass at start.
fn spawn_web_telemetry_pruner(state: AppState) {
    tokio::spawn(async move {
        let ttl_ms = state
            .config
            .telemetry_web_retention_days
            .saturating_mul(86_400_000)
            .min(i64::MAX as u64) as i64;
        loop {
            let cutoff = now_ms().saturating_sub(ttl_ms);
            match state.store.prune_web_telemetry(cutoff).await {
                Ok(0) => {}
                Ok(deleted) => tracing::info!(deleted, "web telemetry pruned"),
                Err(err) => tracing::warn!(error = %err, "web telemetry prune failed"),
            }
            tokio::time::sleep(Duration::from_secs(3600)).await;
        }
    });
}

fn spawn_retention_sweeper(state: AppState) {
    tokio::spawn(async move {
        let sweep_ms = state.config.retention_sweep_ms.max(1);
        let days_ms = state
            .config
            .retention_days
            .saturating_mul(86_400_000)
            .min(i64::MAX as u64) as i64;
        loop {
            let cutoff = now_ms().saturating_sub(days_ms);
            match state.store.prune_old_data(cutoff).await {
                Ok(report) => tracing::info!(
                    events = report.events,
                    commands = report.commands,
                    auth_tokens = report.auth_tokens,
                    retention_days = state.config.retention_days,
                    "retention sweep pruned stale rows"
                ),
                Err(err) => tracing::warn!(error = %err, "retention sweep failed"),
            }
            tokio::time::sleep(Duration::from_millis(sweep_ms)).await;
        }
    });
}

/// Current wall-clock milliseconds since the Unix epoch.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Remove one subscription (if present), returning it.
pub async fn remove_subscription(
    state: &AppState,
    session_id: &str,
    sub_id: u64,
) -> Option<Subscriber> {
    let mut guard = state.subscribers.write().await;
    let removed = guard.get_mut(session_id).and_then(|m| m.remove(&sub_id));
    let empty = guard.get(session_id).map(|m| m.is_empty()).unwrap_or(false);
    if empty {
        guard.remove(session_id);
    }
    removed
}

/// Broadcast one newly appended event to all subscribers of `session_id`.
///
/// Never blocks: each subscriber gets a non-blocking `try_send`; a full or
/// closed queue drops that subscription and (for a full queue) attempts to
/// push `hub.snapshot-required` onto the owning connection.
///
/// An event that changes what a list's row of the session shows is also noted
/// for the clients told of a scope's sessions ([`crate::list_changes`]), with
/// or without subscribers of this session.
pub async fn broadcast_event(state: &AppState, session_id: &str, event: &BerryEvent) {
    crate::list_changes::note_event(state, session_id, event.payload.type_name()).await;
    // Snapshot live subscribers FIRST so background sessions with zero viewers
    // pay ZERO JSON serialization cost (Berry 2.1 `2.1-W2-03`).
    let subscribers: Vec<(u64, Subscriber)> = {
        let guard = state.subscribers.read().await;
        match guard.get(session_id) {
            Some(map) if !map.is_empty() => {
                map.iter().map(|(id, sub)| (*id, sub.clone())).collect()
            }
            _ => return,
        }
    };
    let params = match serde_json::to_value(HubEventNotification {
        session_id: session_id.to_string(),
        event: event.clone(),
    }) {
        Ok(p) => p,
        Err(err) => {
            tracing::warn!(error = %err, "failed to serialize hub.event params");
            return;
        }
    };
    let frame = match serde_json::to_string(&notification(methods::HUB_EVENT, params)) {
        Ok(s) => s,
        Err(err) => {
            tracing::warn!(error = %err, "failed to serialize hub.event frame");
            return;
        }
    };

    for (sub_id, sub) in subscribers {
        match sub.tx.try_send(frame.clone()) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => {
                state
                    .broadcast_dropped_total
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if let Some(removed) = remove_subscription(state, session_id, sub_id).await {
                    let snap = notification(
                        methods::HUB_SNAPSHOT_REQUIRED,
                        serde_json::to_value(HubSnapshotRequired {
                            session_id: session_id.to_string(),
                            reason: "subscriber_lagged".to_string(),
                        })
                        .unwrap_or_else(|_| json!({"sessionId": session_id})),
                    );
                    if let Ok(text) = serde_json::to_string(&snap) {
                        let _ = removed.conn_tx.try_send(text);
                    }
                }
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                let _ = remove_subscription(state, session_id, sub_id).await;
            }
        }
    }
}

/// Broadcast `hub.snapshot-required` to every live subscriber of
/// `session_id` (WS clients and SSE streams alike). Best-effort and never
/// blocks: the frame is non-blockingly queued on each owning connection.
///
/// For a WS client `conn_tx` is the connection's control queue (a small
/// queue written ahead of the data queue, so a full data queue cannot swallow
/// this notice); for an SSE stream it is the control queue, where the SSE
/// driver translates the frame into `event: snapshot-required` and ends the
/// stream.
pub async fn broadcast_snapshot_required(state: &AppState, session_id: &str, reason: &str) {
    let params = match serde_json::to_value(HubSnapshotRequired {
        session_id: session_id.to_string(),
        reason: reason.to_string(),
    }) {
        Ok(p) => p,
        Err(err) => {
            tracing::warn!(error = %err, "failed to serialize hub.snapshot-required params");
            return;
        }
    };
    let frame = match serde_json::to_string(&notification(methods::HUB_SNAPSHOT_REQUIRED, params)) {
        Ok(s) => s,
        Err(err) => {
            tracing::warn!(error = %err, "failed to serialize hub.snapshot-required frame");
            return;
        }
    };

    // Snapshot senders under the read lock, then release before sending.
    let subscribers: Vec<Subscriber> = {
        let guard = state.subscribers.read().await;
        guard
            .get(session_id)
            .map(|map| map.values().cloned().collect())
            .unwrap_or_default()
    };

    for sub in subscribers {
        if let Err(err) = sub.conn_tx.try_send(frame.clone()) {
            tracing::debug!(
                error = %err,
                session_id = %session_id,
                "dropped hub.snapshot-required notification"
            );
        }
    }
}

#[cfg(test)]
mod drain_lease_tests {
    use super::*;

    #[test]
    fn expired_drain_lease_auto_releases_and_evicts() {
        let leases: Arc<std::sync::Mutex<HashMap<String, i64>>> =
            Arc::new(std::sync::Mutex::new(HashMap::new()));
        leases
            .lock()
            .unwrap()
            .insert("m1".to_string(), now_ms() - 1_000);
        // Mirror is_machine_draining expiry rule:
        let active = {
            let mut g = leases.lock().unwrap();
            match g.get("m1").copied() {
                Some(deadline) if now_ms() < deadline => true,
                Some(_) => {
                    g.remove("m1");
                    false
                }
                None => false,
            }
        };
        assert!(!active, "expired drain lease must not hold prompts");
        assert!(leases.lock().unwrap().is_empty(), "stale lease evicted");
    }

    #[test]
    fn thinking_only_events_do_not_count_as_visible_progress() {
        use berry_protocol::BerryEventPayload as P;
        let thinking: P = serde_json::from_value(serde_json::json!({
            "type": "thinking.delta",
            "stream": {"streamId": "s1", "kind": "reasoning"},
            "delta": "hmm",
            "offset": 0
        }))
        .unwrap();
        let usage_thinking: P = serde_json::from_value(serde_json::json!({
            "type": "usage.thinking",
            "tokens": 100
        }))
        .unwrap();
        let msg: P = serde_json::from_value(serde_json::json!({
            "type": "message.delta",
            "stream": {"streamId": "m1", "kind": "text"},
            "delta": "hello",
            "offset": 0
        }))
        .unwrap();
        let tool_progress: P = serde_json::from_value(serde_json::json!({
            "type": "tool.updated",
            "tool": {
                "callId": "call_bash_1",
                "name": "Bash",
                "status": "in_progress",
                "progress": { "elapsedSeconds": 30, "heartbeat": true }
            }
        }))
        .unwrap();
        assert!(!AppState::is_visible_progress_payload(&thinking));
        assert!(!AppState::is_visible_progress_payload(&usage_thinking));
        assert!(AppState::is_visible_progress_payload(&msg));
        assert!(AppState::is_visible_progress_payload(&tool_progress));
    }
}
