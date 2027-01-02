//! Runtime configuration for `berry-hub`, read from the process environment.

use std::env;
use std::fmt;
use std::path::PathBuf;

use crate::blobs::DEFAULT_BLOB_DIR;
use crate::notify::NotifyConfig;

/// Default lifetime of a user access token issued by `POST /api/v1/auth/login`
/// when `BERRY_AUTH_TOKEN_TTL_DAYS` is unset or invalid.
pub const DEFAULT_AUTH_TOKEN_TTL_DAYS: u64 = 30;
/// Default maximum authentication attempts (login / register, per username)
/// allowed inside one rate-limit window.
pub const DEFAULT_AUTH_RATE_LIMIT_MAX: u64 = 20;
/// Default authentication rate-limit window in milliseconds (5 minutes).
pub const DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS: u64 = 300_000;
/// Default maximum live terminals per client connection (M-05).
pub const DEFAULT_TERMINAL_MAX_PER_CONN: u64 = 4;
/// Default maximum live terminals per session (M-05).
pub const DEFAULT_TERMINAL_MAX_PER_SESSION: u64 = 4;
/// Default maximum live terminals per machine/runner (M-05).
pub const DEFAULT_TERMINAL_MAX_PER_MACHINE: u64 = 16;
/// Default terminal idle timeout in milliseconds (15 minutes); `0` disables.
pub const DEFAULT_TERMINAL_IDLE_TIMEOUT_MS: u64 = 900_000;
/// Default: how long a terminal no page is attached to is kept for a page
/// that comes back (10 minutes); `0` keeps it until the idle timeout.
pub const DEFAULT_TERMINAL_DETACHED_TIMEOUT_MS: u64 = 600_000;
/// Default global HTTP request budget per caller per minute (M-08); `0` disables.
pub const DEFAULT_HTTP_RATE_LIMIT_PER_MIN: u64 = 600;
/// Default burst budget per caller per second (M-08); `0` = no second-level cap.
pub const DEFAULT_HTTP_RATE_LIMIT_BURST: u64 = 100;
/// Default maximum queued prompts per session (M-10); `0` = unlimited.
pub const DEFAULT_QUEUE_MAX_PER_SESSION: u64 = 100;
/// Default maximum events a fork may copy (M-10); `0` = unlimited. A long
/// session holds tens of thousands (every streamed delta is one), and the
/// old hub forked any of them; the bound keeps an enormous copy from running
/// away, it does not keep long sessions from being forked.
pub const DEFAULT_FORK_MAX_EVENTS: u64 = 100_000;
/// Default retention window in days (0 = disabled, M-10).
pub const DEFAULT_RETENTION_DAYS: u64 = 0;
/// Default retention for browser `type=web` telemetry in days (14). These are
/// high-volume, low-value-after-the-fact diagnostics that must not grow the
/// table forever when the general retention sweep is off (default 0).
pub const DEFAULT_TELEMETRY_WEB_RETENTION_DAYS: u64 = 14;
/// Default retention sweep interval (1 hour, M-10).
pub const DEFAULT_RETENTION_SWEEP_MS: u64 = 3_600_000;
/// Default age after which a settled stream's delta rows are pruned (24 h);
/// `0` disables delta pruning (`BERRY_HUB_DELTA_TTL_HOURS`).
pub const DEFAULT_DELTA_TTL_HOURS: u64 = 24;
/// Default maximum auth tokens kept per user (L-01); `0` = unlimited.
pub const DEFAULT_AUTH_MAX_TOKENS_PER_USER: u64 = 20;
/// Default session-task scheduler interval (5 s, C-06/H-14).
pub const DEFAULT_SESSION_TASKS_TICK_MS: u64 = 5_000;
/// Default interval of the look that brings every machine's runner to the
/// newest build kept for it (2 min); `0` leaves upgrading to administrators.
pub const DEFAULT_RUNNER_UPGRADE_TICK_MS: u64 = 120_000;
/// Twice a runner's own three minutes: a runner that speaks of a silent turn
/// has done so by then (`turn_notices.rs`).
pub const DEFAULT_HUB_TURN_STALL_MS: u64 = 360_000;

/// `BERRY_HUB_UPGRADE_CUT_QUIET_MS`: ten minutes without a word from the
/// agent is a turn nobody is driving, to an upgrade's `stalled` mode.
pub const DEFAULT_UPGRADE_CUT_QUIET_MS: u64 = 600_000;
/// The agent renames the session at the end of every turn unless the hub is
/// told otherwise (`BERRY_HUB_AUTO_TITLE_PER_TURN`): what the old hub ran
/// with, and what keeps a list saying what each conversation is about now.
pub const DEFAULT_AUTO_TITLE_PER_TURN: bool = true;
/// Default soak of the canary rule (30 min): a platform's newest build goes
/// to one runner of that platform first and to the rest only after that
/// runner has been on it this long; `0` sends it to every runner at once.
pub const DEFAULT_RUNNER_UPGRADE_SOAK_MS: u64 = 30 * 60 * 1000;
/// How long one frame may take to go out on a connection's socket
/// (`BERRY_HUB_SOCKET_WRITE_WAIT_MS`) before the connection is taken for
/// dead. A peer that is reading takes a frame at once; one that has taken
/// none for this long is not there any more: the connection went half-open —
/// a NAT or a VPN dropped it without telling either end — and the stack
/// keeps retransmitting to it for about fifteen minutes before it says so.
///
/// On 2026-12-29 a machine was listed online for fifteen minutes, answered
/// nothing, and its events reached the hub that late, all at once. The hub's
/// writer to it waited in one such write; the queue behind that write filled;
/// and with it everything the hub did on that connection waited too — the
/// loop reading it included, whose "silent for 45 s" check lives there.
pub const DEFAULT_SOCKET_WRITE_WAIT_MS: u64 = 20_000;
/// Default maximum uploaded file size in bytes (25 MiB, F-01).
pub const DEFAULT_MAX_UPLOAD_BYTES: u64 = 25 * 1024 * 1024;
/// `BERRY_BLOB_MAX_TOTAL_BYTES` default: `0` = no hard cap (production sets 15 GiB).
pub const DEFAULT_BLOB_MAX_TOTAL_BYTES: u64 = 0;
/// Default chunked upload chunk size in bytes (4 MiB, F-01).
pub const DEFAULT_UPLOAD_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
/// Hard upper bound for `BERRY_UPLOAD_CHUNK_BYTES` (8 MiB, F-01).
pub const MAX_UPLOAD_CHUNK_BYTES: u64 = 8 * 1024 * 1024;
/// Default MIME allow-list used when `BERRY_UPLOAD_MIME_ALLOWLIST` is unset
/// (F-01). Entries are exact `type/subtype` values or `type/*` wildcards.
pub const DEFAULT_UPLOAD_MIME_ALLOWLIST: &[&str] = &[
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
    "application/pdf",
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/json",
    "application/zip",
    "application/octet-stream",
    "audio/*",
    "video/*",
];
/// Default maximum attachments per prompt (F-05); `0` = unlimited.
pub const DEFAULT_MAX_ATTACHMENTS_PER_PROMPT: u64 = 10;
/// Default maximum total attachment size per prompt in bytes (100 MiB, F-05);
/// `0` = unlimited.
pub const DEFAULT_MAX_ATTACHMENT_BYTES_PER_PROMPT: u64 = 100 * 1024 * 1024;
/// Default maximum attachments per scratchlist entry (F-03); `0` = unlimited.
pub const DEFAULT_MAX_SCRATCHLIST_ATTACHMENTS: u64 = 20;
/// Default maximum directory entries returned by `GET /api/v1/agent/directory`
/// (G-11).
pub const DEFAULT_DIRECTORY_MAX_ENTRIES: u64 = 500;
/// Hard upper bound for `BERRY_DIRECTORY_MAX_ENTRIES`.
pub const MAX_DIRECTORY_MAX_ENTRIES: u64 = 10_000;
/// Default lifetime of a one-time bind code in milliseconds (5 minutes, G-12).
pub const DEFAULT_BIND_CODE_TTL_MS: u64 = 300_000;
/// Default max telemetry events accepted in one `POST /telemetry/events` batch
/// (G-14).
pub const DEFAULT_TELEMETRY_MAX_BATCH: u64 = 100;
/// Hard upper bound for `BERRY_TELEMETRY_MAX_BATCH`.
pub const MAX_TELEMETRY_MAX_BATCH: u64 = 500;
/// Default age (days) used by `POST /maintenance/prune` when the request
/// gives neither `olderThanMs` nor `days` and `BERRY_RETENTION_DAYS` is 0.
pub const DEFAULT_MAINTENANCE_DEFAULT_DAYS: u64 = 30;
/// Default VAPID subject (`BERRY_VAPID_SUBJECT` unset): the contact every Web
/// Push is signed for.
/// Model relay (Track 3-C): time the hub waits for the gateway's first byte
/// before failing a call (default 60 s; clamped 5 s..30 min).
pub const DEFAULT_RELAY_FIRST_BYTE_TIMEOUT_MS: u64 = 60_000;
/// Model relay: longest silence allowed once a stream started (default 300 s;
/// clamped 1 s..1 h). Per-source overrides can be added later; a slow-thinking
/// model may need a larger value.
pub const DEFAULT_RELAY_STREAM_IDLE_TIMEOUT_MS: u64 = 300_000;
/// Model relay: how long an already-started stream may keep running after the
/// hub receives its stop signal (default 0 = end at once; clamped 0..10 min).
pub const DEFAULT_RELAY_DRAIN_MS: u64 = 0;
/// Model relay: idle lifetime of a session's relay token (default 12 h).
pub const DEFAULT_RELAY_TOKEN_IDLE_MS: u64 = 12 * 60 * 60 * 1000;
/// Model relay: scrub cloud infrastructure details from error response bodies
/// (default on; see `sanitize_upstream_error_text`).
pub const DEFAULT_RELAY_SCRUB_ERROR_BODIES: bool = true;
/// Model relay: consecutive provider failures that open a source's circuit
/// breaker (default 5; 0 disables the breaker).
pub const DEFAULT_RELAY_BREAKER_FAILURES: u64 = 5;
/// Model relay: how long an open circuit breaker refuses calls (default 30 s).
pub const DEFAULT_RELAY_BREAKER_COOLDOWN_MS: u64 = 30_000;

/// `BERRY_RELAY_MAX_INFLIGHT` (default 128): global in-flight relay calls.
pub const DEFAULT_RELAY_MAX_INFLIGHT: usize = 128;
pub const DEFAULT_VAPID_SUBJECT: &str = "mailto:admin@berry.ucyy.cn";

/// Web Push: what the hub signs its pushes with — `BERRY_VAPID_PRIVATE_KEY`
/// (32 bytes, base64url, unpadded; the public key a browser subscribes with
/// is made from it) and `BERRY_VAPID_SUBJECT`, the contact pushes are signed
/// for. Without a key the hub sends no Web Push and answers 404
/// `push_not_configured` when a browser asks for the key.
#[derive(Clone, Default)]
pub struct PushConfig {
    pub private_key: Option<String>,
    pub subject: Option<String>,
}

/// Default Android package name for FCM `restricted_package_name`.
pub const DEFAULT_FCM_ANDROID_PACKAGE: &str = "com.berry.bot";

impl fmt::Debug for PushConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // The private key signs every push; it is never printed.
        f.debug_struct("PushConfig")
            .field(
                "private_key",
                &self.private_key.as_ref().map(|_| "<redacted>"),
            )
            .field("subject", &self.subject)
            .finish()
    }
}

impl PushConfig {
    fn from_env() -> Self {
        Self {
            private_key: env_non_empty("BERRY_VAPID_PRIVATE_KEY"),
            subject: env_non_empty("BERRY_VAPID_SUBJECT"),
        }
    }

    /// Whether the hub is given a key to sign pushes with.
    pub fn enabled(&self) -> bool {
        self.private_key.is_some()
    }

    /// The contact pushes are signed for.
    pub fn subject(&self) -> &str {
        self.subject.as_deref().unwrap_or(DEFAULT_VAPID_SUBJECT)
    }
}

/// Effective native push transport for one platform.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NativePushTransport {
    Off,
    Relay,
    Fcm,
    Apns,
}

/// Native push (FCM / APNs, `berry-push-v1` E2E, optional relay) configuration
/// (Berry 2.2 `2.2-W2-04`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativePushConfig {
    /// `BERRY_ANDROID_PUSH`: `auto` (default: fcm when a service account is
    /// configured, else relay when a relay URL is set, else off), `fcm`,
    /// `relay` or `off`.
    pub android_mode: String,
    /// `BERRY_IOS_PUSH`: `relay`, `apns` or `off` (default `off`).
    pub ios_mode: String,
    /// `BERRY_PUSH_RELAY_URL`: relay base URL (`https://push.hapi.run`).
    pub relay_url: Option<String>,
    /// `FCM_SERVICE_ACCOUNT_PATH`: Firebase service account JSON for direct FCM v1.
    pub fcm_service_account_path: Option<String>,
    /// `FCM_ANDROID_PACKAGE`: restricted package name of FCM messages
    /// (default `com.berry.bot`).
    pub fcm_android_package: String,
    /// `APNS_KEY_P8_PATH`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_BUNDLE_ID`,
    /// `APNS_ENV` (`production` default, or `sandbox`).
    pub apns_key_p8_path: Option<String>,
    pub apns_key_id: Option<String>,
    pub apns_team_id: Option<String>,
    pub apns_bundle_id: Option<String>,
    pub apns_env: String,
    /// `BERRY_FCM_API_BASE` / `BERRY_APNS_BASE_URL`: endpoint overrides for
    /// tests and self-hosted gateways (defaults: Google FCM v1 / Apple APNs).
    pub fcm_api_base: Option<String>,
    pub apns_base_url: Option<String>,
}

impl Default for NativePushConfig {
    fn default() -> Self {
        Self {
            android_mode: "auto".to_string(),
            ios_mode: "off".to_string(),
            relay_url: None,
            fcm_service_account_path: None,
            fcm_android_package: DEFAULT_FCM_ANDROID_PACKAGE.to_string(),
            apns_key_p8_path: None,
            apns_key_id: None,
            apns_team_id: None,
            apns_bundle_id: None,
            apns_env: "production".to_string(),
            fcm_api_base: None,
            apns_base_url: None,
        }
    }
}

impl NativePushConfig {
    fn from_env() -> Self {
        Self {
            android_mode: env_non_empty("BERRY_ANDROID_PUSH")
                .unwrap_or_else(|| "auto".to_string())
                .to_ascii_lowercase(),
            ios_mode: env_non_empty("BERRY_IOS_PUSH")
                .unwrap_or_else(|| "off".to_string())
                .to_ascii_lowercase(),
            relay_url: env_non_empty("BERRY_PUSH_RELAY_URL")
                .map(|url| url.trim_end_matches('/').to_string()),
            fcm_service_account_path: env_non_empty("FCM_SERVICE_ACCOUNT_PATH"),
            fcm_android_package: env_non_empty("FCM_ANDROID_PACKAGE")
                .unwrap_or_else(|| DEFAULT_FCM_ANDROID_PACKAGE.to_string()),
            apns_key_p8_path: env_non_empty("APNS_KEY_P8_PATH"),
            apns_key_id: env_non_empty("APNS_KEY_ID"),
            apns_team_id: env_non_empty("APNS_TEAM_ID"),
            apns_bundle_id: env_non_empty("APNS_BUNDLE_ID"),
            apns_env: env_non_empty("APNS_ENV")
                .unwrap_or_else(|| "production".to_string())
                .to_ascii_lowercase(),
            fcm_api_base: env_non_empty("BERRY_FCM_API_BASE")
                .map(|url| url.trim_end_matches('/').to_string()),
            apns_base_url: env_non_empty("BERRY_APNS_BASE_URL")
                .map(|url| url.trim_end_matches('/').to_string()),
        }
    }

    /// Direct FCM is configured (service account file path given).
    pub fn fcm_configured(&self) -> bool {
        self.fcm_service_account_path.is_some()
    }

    /// Direct APNs is configured (key + ids + bundle given).
    pub fn apns_configured(&self) -> bool {
        self.apns_key_p8_path.is_some()
            && self.apns_key_id.is_some()
            && self.apns_team_id.is_some()
            && self.apns_bundle_id.is_some()
    }

    /// The Android transport in effect (`auto` resolves from what is configured).
    pub fn android_transport(&self) -> NativePushTransport {
        match self.android_mode.as_str() {
            "off" => NativePushTransport::Off,
            "relay" => {
                if self.relay_url.is_some() {
                    NativePushTransport::Relay
                } else {
                    NativePushTransport::Off
                }
            }
            "fcm" => {
                if self.fcm_configured() {
                    NativePushTransport::Fcm
                } else {
                    NativePushTransport::Off
                }
            }
            // auto (and anything unknown)
            _ => {
                if self.fcm_configured() {
                    NativePushTransport::Fcm
                } else if self.relay_url.is_some() {
                    NativePushTransport::Relay
                } else {
                    NativePushTransport::Off
                }
            }
        }
    }

    /// The iOS transport in effect.
    pub fn ios_transport(&self) -> NativePushTransport {
        match self.ios_mode.as_str() {
            "apns" => {
                if self.apns_configured() {
                    NativePushTransport::Apns
                } else {
                    NativePushTransport::Off
                }
            }
            "relay" => {
                if self.relay_url.is_some() {
                    NativePushTransport::Relay
                } else {
                    NativePushTransport::Off
                }
            }
            _ => NativePushTransport::Off,
        }
    }

    /// Whether any native push transport is usable.
    pub fn enabled(&self) -> bool {
        self.android_transport() != NativePushTransport::Off
            || self.ios_transport() != NativePushTransport::Off
    }
}

/// Runner WebSocket credential mode (`BERRY_RUNNER_AUTH_MODE`, 2.2-W0-02).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RunnerAuthMode {
    /// Accept both the legacy shared `BERRY_RUNNER_TOKEN` and per-machine
    /// machine-bound tokens (rolling migration default).
    #[default]
    Dual,
    /// Accept only valid per-machine tokens bound to `X-Berry-Machine-Id`;
    /// the shared runner token is refused for runner sockets.
    PerMachine,
}

impl RunnerAuthMode {
    /// Parse `BERRY_RUNNER_AUTH_MODE` (`dual` default; `per_machine` opts in).
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(|v| v.trim().to_ascii_lowercase()).as_deref() {
            Some("per_machine" | "per-machine") => Self::PerMachine,
            Some("dual") | None => Self::Dual,
            Some(other) => {
                tracing::warn!(value = %other, "unknown BERRY_RUNNER_AUTH_MODE; using dual");
                Self::Dual
            }
        }
    }
}

/// Environment-driven hub configuration.
#[derive(Clone)]
pub struct Config {
    /// `BERRY_HUB_BIND` (default `127.0.0.1:8787`).
    pub bind: String,
    /// `BERRY_HUB_MYSQL_URL` (required).
    pub mysql_url: String,
    /// `BERRY_RUNNER_TOKEN` (falls back to `BERRY_HUB_TOKEN`). When absent,
    /// runner endpoints reject every request with 401.
    pub runner_token: Option<String>,
    /// `BERRY_RUNNER_AUTH_MODE` (`dual` default, `per_machine`).
    pub runner_auth_mode: RunnerAuthMode,
    /// PEM public keys accepted for `X-Berry-Ota-Manifest` Ed25519 signatures
    /// (`2.2-W2-02`). Production defaults to the embedded release key; tests
    /// may set an empty vec to exercise unsigned fixture manifests.
    pub ota_public_keys: Vec<String>,
    /// `BERRY_CLIENT_TOKEN` (falls back to `BERRY_HUB_TOKEN`). Static admin
    /// token: when absent, no static admin credential exists (user tokens from
    /// `auth_tokens` still authenticate; anonymous requests still get 401).
    pub client_token: Option<String>,
    /// `BERRY_HUB_VERSION` (default crate version).
    pub hub_version: String,
    /// `BERRY_AUTH_TOKEN_TTL_DAYS` (default 30 days).
    pub auth_token_ttl_days: u64,
    /// `BERRY_AUTH_RATE_LIMIT_MAX` (default 20): max login/register attempts
    /// per username per window.
    pub auth_rate_limit_max: u64,
    /// `BERRY_AUTH_RATE_LIMIT_WINDOW_MS` (default 300000 = 5 minutes).
    pub auth_rate_limit_window_ms: u64,
    /// `BERRY_TERMINAL_SHELL` (optional). When set, the hub sends this fixed
    /// shell path to runners on every `terminal.open`; clients can never
    /// choose a shell. When unset, the hub sends `null` and the runner falls
    /// back to its own `$SHELL` / `/bin/sh`.
    pub terminal_shell: Option<String>,
    /// `BERRY_TERMINAL_MAX_PER_CONN` (default 4): live terminals per client
    /// connection (M-05).
    pub terminal_max_per_conn: u64,
    /// `BERRY_TERMINAL_MAX_PER_SESSION` (default 4): live terminals per
    /// session (M-05).
    pub terminal_max_per_session: u64,
    /// `BERRY_TERMINAL_MAX_PER_MACHINE` (default 16): live terminals per
    /// machine / runner connection (M-05).
    pub terminal_max_per_machine: u64,
    /// `BERRY_TERMINAL_IDLE_TIMEOUT_MS` (default 900000 = 15 min): close live
    /// terminals idle for this long; `0` disables the sweeper (M-05).
    pub terminal_idle_timeout_ms: u64,
    /// `BERRY_TERMINAL_DETACHED_TIMEOUT_MS` (default 600000 = 10 min): a
    /// terminal no page is attached to — the page's connection dropped, it
    /// did not close the terminal — is kept this long for a page that comes
    /// back, then closed; `0` keeps it until the idle timeout takes it.
    pub terminal_detached_timeout_ms: u64,
    /// `BERRY_HUB_SOCKET_WRITE_WAIT_MS` (default
    /// [`DEFAULT_SOCKET_WRITE_WAIT_MS`]): how long one frame may take to go
    /// out on a connection's socket before the connection is taken for dead.
    pub socket_write_wait_ms: u64,
    /// `BERRY_HTTP_RATE_LIMIT_PER_MIN` (default 600): global HTTP requests per
    /// caller per 60s window; `0` disables the global limiter (M-08).
    pub http_rate_limit_per_min: u64,
    /// `BERRY_HTTP_RATE_LIMIT_BURST` (default 100): per-caller requests per
    /// 1s sub-window; `0` disables the burst cap (M-08).
    pub http_rate_limit_burst: u64,
    /// `BERRY_QUEUE_MAX_PER_SESSION` (default 100): max queued prompts per
    /// session; `0` = unlimited (M-10).
    pub queue_max_per_session: u64,
    /// `BERRY_FORK_MAX_EVENTS` (default 100000): max events a fork may copy;
    /// `0` = unlimited (M-10).
    pub fork_max_events: u64,
    /// `BERRY_RETENTION_DAYS` (default 0 = disabled): retention window for
    /// old-epoch events and old command rows (M-10).
    pub retention_days: u64,
    /// `BERRY_RETENTION_SWEEP_MS` (default 3600000 = 1h): how often the
    /// retention sweeper runs when `retention_days > 0`.
    pub retention_sweep_ms: u64,
    /// `BERRY_TELEMETRY_WEB_RETENTION_DAYS` (default 14; `0` disables):
    /// retention for client-reported `type=web` diagnostics, swept hourly
    /// independently of `BERRY_RETENTION_DAYS`.
    pub telemetry_web_retention_days: u64,
    /// `BERRY_HUB_DELTA_TTL_HOURS` (default 24; `0` disables): streaming
    /// delta rows (`message.delta`/`thinking.delta`) of settled streams older
    /// than this are pruned from the current epoch too.
    pub delta_ttl_hours: u64,
    /// `BERRY_SESSION_TASKS_TICK_MS` (default 5000): how often the
    /// session-task scheduler looks at due tasks and their unsettled
    /// prompts; `0` disables the scheduler (C-06, H-14).
    pub session_tasks_tick_ms: u64,
    /// `BERRY_RUNNER_UPGRADE_TICK_MS` (default 120000): how often the hub
    /// brings every connected runner to the newest build kept for its
    /// platform — never interrupting a turn, so the runner changes when it
    /// is idle; `0` disables it and leaves upgrading to administrators.
    pub runner_upgrade_tick_ms: u64,
    /// `BERRY_HUB_TURN_STALL_MS` (default 360000): how long a turn may stay
    /// open and quiet, on a runner that has not said so itself, before the hub
    /// says it as a line of the conversation — then every five minutes, six
    /// times at most; a turn waiting on the person is not silent. `0` disables
    /// it (`turn_notices.rs`).
    pub hub_turn_stall_ms: u64,
    /// `BERRY_HUB_UPGRADE_CUT_QUIET_MS` (default 600000): the `stalled` mode
    /// of an upgrade cuts only the turns nobody is driving — started, not
    /// waiting on the person, and with no word from the agent this long — and
    /// leaves a turn at work alone (the build is staged for its runner
    /// instead). `0` cuts nothing, as `idle` (`runner_builds.rs`).
    pub upgrade_cut_quiet_ms: u64,
    /// `BERRY_HUB_AUTO_TITLE_PER_TURN` (default on): an agent that renames
    /// through a tool (Claude) is told to rewrite the session title at the end
    /// of every turn; off, only when the goal changes substantially
    /// (`session_tools.rs`).
    pub auto_title_per_turn: bool,
    /// `BERRY_RUNNER_UPGRADE_SOAK_MS` (default 1800000): the canary rule of
    /// that look. A platform's newest build is sent to one runner of the
    /// platform first and to the others only after that runner has been on
    /// it this long — a runner that changed its build starts again, so the
    /// age of its connection is the clock. `0` sends it to every runner at
    /// once. An administrator's own `upgrade-runner` is never held back.
    pub runner_upgrade_soak_ms: u64,
    /// `BERRY_RUNNER_CANARY_MACHINES` (comma-separated machine ids; empty =
    /// the runner of a platform whose connection is the oldest goes first):
    /// the machines a platform's newest build goes to first.
    pub runner_canary_machines: Vec<String>,
    /// `BERRY_ALLOWED_ORIGINS` (comma-separated; empty = no Origin check).
    /// When set, `/api/*` and the three WS upgrade endpoints reject a request
    /// carrying a non-matching `Origin` header with 403 `origin_not_allowed`
    /// (L-15). Requests without an `Origin` header pass.
    pub allowed_origins: Vec<String>,
    /// `BERRY_AUTH_MAX_TOKENS_PER_USER` (default 20): newest tokens kept per
    /// user on login; older rows are deleted; `0` = unlimited (L-01).
    pub auth_max_tokens_per_user: u64,
    /// `BERRY_MODEL_CATALOG_FILE` (optional JSON catalog path). When unset,
    /// the hub serves the built-in model catalog (`source = "builtin"`).
    /// Tests can set this field directly to inject a catalog file.
    pub model_catalog_file: Option<PathBuf>,
    /// Outbound notification sinks (`BERRY_NOTIFY_WEBHOOK_URL`,
    /// `BERRY_TELEGRAM_*`, `BERRY_SERVERCHAN_*`, `BERRY_NOTIFY_*`). Unset
    /// options disable that sink.
    pub notify: NotifyConfig,
    /// Web Push (`BERRY_VAPID_*`): off without a private key.
    pub push: PushConfig,
    /// Native push (FCM / APNs / relay, `BERRY_ANDROID_PUSH`, `BERRY_IOS_PUSH`,
    /// `FCM_SERVICE_ACCOUNT_PATH`, `APNS_*`, `BERRY_PUSH_RELAY_URL`): off
    /// without a configured transport.
    pub native_push: NativePushConfig,
    /// `BERRY_NOTICE_PLANNER` (default true): the unified W5-6 notification
    /// planner/outbox owns notify-worthy NoticeRecords. Set to `0`/`off` to
    /// disable the planner/outbox pipeline; the legacy in-memory notify/push
    /// fan-out was removed in W0-01.
    pub notice_planner: bool,
    /// `BERRY_BLOB_DIR` (default `./data/blobs`, relative to the hub process
    /// cwd): root directory for content-addressed file blobs (F-04).
    pub blob_dir: PathBuf,
    /// `BERRY_MAX_UPLOAD_BYTES` (default 25 MiB): maximum accepted upload /
    /// chunked-upload total size (F-01).
    pub max_upload_bytes: u64,
    /// `BERRY_BLOB_MAX_TOTAL_BYTES` (default `0` = unlimited): hard cap on
    /// the total bytes of content-addressed blobs under `blob_dir` (P11 /
    /// `2.2-W2-07`). When a new blob would exceed it, expired unpinned files
    /// are reclaimed first; still over quota answers 507 `blob_quota_exceeded`.
    pub blob_max_total_bytes: u64,
    /// `BERRY_UPLOAD_CHUNK_BYTES` (default 4 MiB; clamped to
    /// `MAX_UPLOAD_CHUNK_BYTES`): advertised chunk size for chunked uploads.
    pub upload_chunk_bytes: u64,
    /// `BERRY_UPLOAD_MIME_ALLOWLIST` (comma-separated `type/subtype` or
    /// `type/*` wildcards; unset = `DEFAULT_UPLOAD_MIME_ALLOWLIST`, `*` =
    /// allow any syntactically valid MIME type).
    pub upload_mime_allowlist: Vec<String>,
    /// `BERRY_MAX_ATTACHMENTS_PER_PROMPT` (default 10; `0` = unlimited):
    /// maximum attachment refs on one prompt (F-05).
    pub max_attachments_per_prompt: u64,
    /// `BERRY_MAX_ATTACHMENT_BYTES_PER_PROMPT` (default 100 MiB; `0` =
    /// unlimited): maximum summed attachment size on one prompt (F-05).
    pub max_attachment_bytes_per_prompt: u64,
    /// `BERRY_MAX_SCRATCHLIST_ATTACHMENTS` (default 20; `0` = unlimited):
    /// maximum attachment refs on one scratchlist entry (F-03).
    pub max_scratchlist_attachments: u64,
    /// `BERRY_SECRET_KEY` (optional): the secret the gateways' keys are sealed
    /// with in the store — 32 bytes in base64, or any other text. Unset, the
    /// hub seals no key (sessions then reach a gateway only with a key the
    /// machine itself holds); a hub started without it on a catalog that holds
    /// keys refuses to start.
    pub secret_key: Option<String>,
    /// `BERRY_SECRET_KEY_PREVIOUS` (comma-separated, same format as
    /// `BERRY_SECRET_KEY`): key-ring predecessors that only open records
    /// sealed before a rotation; they never seal new keys or derive tokens.
    pub secret_key_previous: Vec<String>,
    /// `BERRY_KEYRING_WRITE_V1` (`1/true/on/yes`): seal new records in the
    /// `v1||kid` format; off writes the legacy `nonce||ciphertext` format.
    /// Reading always accepts both.
    pub keyring_write_v1: bool,
    /// `BERRY_PUBLIC_URL` (optional): public base URL of this hub, used to
    /// build `bindUri` values (`berry://bind?hub=<url>&code=<code>`). Unset
    /// omits the `hub` parameter.
    pub public_url: Option<String>,
    /// `BERRY_DIRECTORY_ROOTS` (`:`-separated directory roots, G-11). Empty
    /// (default) disables `GET /api/v1/agent/directory` (403
    /// `directory_disabled`).
    pub directory_roots: Vec<PathBuf>,
    /// `BERRY_DIRECTORY_MAX_ENTRIES` (default 500; clamped to 1..=10000):
    /// maximum entries returned per directory listing (G-11).
    pub directory_max_entries: u64,
    /// `BERRY_BIND_CODE_TTL_MS` (default 300000 = 5 minutes): lifetime of a
    /// one-time bind code (G-12).
    pub bind_code_ttl_ms: u64,
    /// `BERRY_TELEMETRY_MAX_BATCH` (default 100; clamped to 1..=500): max
    /// events per `POST /api/v1/telemetry/events` request (G-14).
    pub telemetry_max_batch: u64,
    /// `BERRY_MAINTENANCE_DEFAULT_DAYS` (default 30): default prune age in
    /// days when the prune request carries neither `olderThanMs` nor `days`
    /// and `BERRY_RETENTION_DAYS` is 0 (G-13).
    pub maintenance_default_days: u64,
    /// `BERRY_RELAY_FIRST_BYTE_TIMEOUT_MS` (default 60000; 5 s..30 min).
    pub relay_first_byte_timeout_ms: u64,
    /// `BERRY_RELAY_STREAM_IDLE_TIMEOUT_MS` (default 300000; 1 s..1 h).
    pub relay_stream_idle_timeout_ms: u64,
    /// `BERRY_RELAY_DRAIN_MS` (default 0 = end in-flight streams at once;
    /// 0..10 min).
    pub relay_drain_ms: u64,
    /// `BERRY_RELAY_TOKEN_IDLE_MS` (default 12 h; 1 min..24 h).
    pub relay_token_idle_ms: u64,
    /// `BERRY_RELAY_SCRUB_ERROR_BODIES` (default on).
    pub relay_scrub_error_bodies: bool,
    /// `BERRY_RELAY_BREAKER_FAILURES` (default 5; 0 disables).
    pub relay_breaker_failures: u64,
    /// `BERRY_RELAY_BREAKER_COOLDOWN_MS` (default 30000; 1 s..1 h).
    pub relay_breaker_cooldown_ms: u64,
    /// `BERRY_RELAY_MAX_INFLIGHT` (default 128): global in-flight relay calls.
    pub relay_max_inflight: usize,
    /// `BERRY_RELAY_MODEL_PRICES_JSON` (optional JSON object: model name →
    /// `{inputUsdPerMillion, outputUsdPerMillion, cacheReadUsdPerMillion,
    /// cacheWriteUsdPerMillion}`). Unset: relay calls record usage but no cost.
    pub relay_model_prices_json: Option<String>,
}

impl fmt::Debug for Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Never print bearer tokens or other secret-bearing fields.
        f.debug_struct("Config")
            .field("bind", &self.bind)
            .field("mysql_url", &"<redacted>")
            .field(
                "runner_token",
                &self.runner_token.as_ref().map(|_| "<redacted>"),
            )
            .field("runner_auth_mode", &self.runner_auth_mode)
            .field(
                "client_token",
                &self.client_token.as_ref().map(|_| "<redacted>"),
            )
            .field("hub_version", &self.hub_version)
            .field("auth_token_ttl_days", &self.auth_token_ttl_days)
            .field("auth_rate_limit_max", &self.auth_rate_limit_max)
            .field("auth_rate_limit_window_ms", &self.auth_rate_limit_window_ms)
            .field("terminal_shell", &self.terminal_shell)
            .field("terminal_max_per_conn", &self.terminal_max_per_conn)
            .field("terminal_max_per_session", &self.terminal_max_per_session)
            .field("terminal_max_per_machine", &self.terminal_max_per_machine)
            .field("terminal_idle_timeout_ms", &self.terminal_idle_timeout_ms)
            .field(
                "terminal_detached_timeout_ms",
                &self.terminal_detached_timeout_ms,
            )
            .field("socket_write_wait_ms", &self.socket_write_wait_ms)
            .field("http_rate_limit_per_min", &self.http_rate_limit_per_min)
            .field("http_rate_limit_burst", &self.http_rate_limit_burst)
            .field("queue_max_per_session", &self.queue_max_per_session)
            .field("fork_max_events", &self.fork_max_events)
            .field("retention_days", &self.retention_days)
            .field("retention_sweep_ms", &self.retention_sweep_ms)
            .field(
                "telemetry_web_retention_days",
                &self.telemetry_web_retention_days,
            )
            .field("delta_ttl_hours", &self.delta_ttl_hours)
            .field("session_tasks_tick_ms", &self.session_tasks_tick_ms)
            .field("runner_upgrade_tick_ms", &self.runner_upgrade_tick_ms)
            .field("hub_turn_stall_ms", &self.hub_turn_stall_ms)
            .field("upgrade_cut_quiet_ms", &self.upgrade_cut_quiet_ms)
            .field("auto_title_per_turn", &self.auto_title_per_turn)
            .field("runner_upgrade_soak_ms", &self.runner_upgrade_soak_ms)
            .field("runner_canary_machines", &self.runner_canary_machines)
            .field("allowed_origins", &self.allowed_origins)
            .field("auth_max_tokens_per_user", &self.auth_max_tokens_per_user)
            .field("model_catalog_file", &self.model_catalog_file)
            .field("notify", &self.notify)
            .field("push", &self.push)
            .field("notice_planner", &self.notice_planner)
            .field("blob_dir", &self.blob_dir)
            .field("max_upload_bytes", &self.max_upload_bytes)
            .field("blob_max_total_bytes", &self.blob_max_total_bytes)
            .field("upload_chunk_bytes", &self.upload_chunk_bytes)
            .field("upload_mime_allowlist", &self.upload_mime_allowlist)
            .field(
                "max_attachments_per_prompt",
                &self.max_attachments_per_prompt,
            )
            .field(
                "max_attachment_bytes_per_prompt",
                &self.max_attachment_bytes_per_prompt,
            )
            .field(
                "max_scratchlist_attachments",
                &self.max_scratchlist_attachments,
            )
            .field("public_url", &self.public_url)
            .field("directory_roots", &self.directory_roots)
            .field("directory_max_entries", &self.directory_max_entries)
            .field("bind_code_ttl_ms", &self.bind_code_ttl_ms)
            .field("telemetry_max_batch", &self.telemetry_max_batch)
            .field("maintenance_default_days", &self.maintenance_default_days)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfigError {
    MissingMysqlUrl,
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ConfigError::MissingMysqlUrl => write!(f, "BERRY_HUB_MYSQL_URL is required"),
        }
    }
}

impl std::error::Error for ConfigError {}

fn env_non_empty(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

impl Config {
    /// Build configuration from the process environment.
    pub fn from_env() -> Result<Self, ConfigError> {
        let bind = env_non_empty("BERRY_HUB_BIND").unwrap_or_else(|| "127.0.0.1:8787".to_string());
        let mysql_url = env_non_empty("BERRY_HUB_MYSQL_URL").ok_or(ConfigError::MissingMysqlUrl)?;
        let hub_token = env_non_empty("BERRY_HUB_TOKEN");
        let runner_token = env_non_empty("BERRY_RUNNER_TOKEN").or_else(|| hub_token.clone());
        let runner_auth_mode =
            RunnerAuthMode::parse(env_non_empty("BERRY_RUNNER_AUTH_MODE").as_deref());
        let ota_public_keys = match env_non_empty("BERRY_OTA_PUBLIC_KEY_FILES") {
            Some(files) => {
                let loaded: Vec<String> = files
                    .split(',')
                    .map(str::trim)
                    .filter(|path| !path.is_empty())
                    .filter_map(|path| match std::fs::read_to_string(path) {
                        Ok(pem) => Some(pem),
                        Err(err) => {
                            tracing::warn!(path, error = %err, "could not read OTA public key file");
                            None
                        }
                    })
                    .collect();
                if loaded.is_empty() {
                    vec![crate::runner_packages::DEFAULT_OTA_PUBLIC_KEY_PEM.to_string()]
                } else {
                    loaded
                }
            }
            None => vec![crate::runner_packages::DEFAULT_OTA_PUBLIC_KEY_PEM.to_string()],
        };
        let client_token = env_non_empty("BERRY_CLIENT_TOKEN").or(hub_token);
        let hub_version = env_non_empty("BERRY_HUB_VERSION")
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
        let auth_token_ttl_days = parse_ttl_days(env_non_empty("BERRY_AUTH_TOKEN_TTL_DAYS"));
        let auth_rate_limit_max = parse_positive_u64(
            env_non_empty("BERRY_AUTH_RATE_LIMIT_MAX"),
            DEFAULT_AUTH_RATE_LIMIT_MAX,
        );
        let auth_rate_limit_window_ms = parse_positive_u64(
            env_non_empty("BERRY_AUTH_RATE_LIMIT_WINDOW_MS"),
            DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
        );
        let terminal_shell = env_non_empty("BERRY_TERMINAL_SHELL");
        let terminal_max_per_conn = parse_positive_u64(
            env_non_empty("BERRY_TERMINAL_MAX_PER_CONN"),
            DEFAULT_TERMINAL_MAX_PER_CONN,
        );
        let terminal_max_per_session = parse_positive_u64(
            env_non_empty("BERRY_TERMINAL_MAX_PER_SESSION"),
            DEFAULT_TERMINAL_MAX_PER_SESSION,
        );
        let terminal_max_per_machine = parse_positive_u64(
            env_non_empty("BERRY_TERMINAL_MAX_PER_MACHINE"),
            DEFAULT_TERMINAL_MAX_PER_MACHINE,
        );
        let terminal_idle_timeout_ms = parse_non_negative_u64(
            env_non_empty("BERRY_TERMINAL_IDLE_TIMEOUT_MS"),
            DEFAULT_TERMINAL_IDLE_TIMEOUT_MS,
        );
        let terminal_detached_timeout_ms = parse_non_negative_u64(
            env_non_empty("BERRY_TERMINAL_DETACHED_TIMEOUT_MS"),
            DEFAULT_TERMINAL_DETACHED_TIMEOUT_MS,
        );
        let socket_write_wait_ms = parse_positive_u64(
            env_non_empty("BERRY_HUB_SOCKET_WRITE_WAIT_MS"),
            DEFAULT_SOCKET_WRITE_WAIT_MS,
        );
        let http_rate_limit_per_min = parse_non_negative_u64(
            env_non_empty("BERRY_HTTP_RATE_LIMIT_PER_MIN"),
            DEFAULT_HTTP_RATE_LIMIT_PER_MIN,
        );
        let http_rate_limit_burst = parse_non_negative_u64(
            env_non_empty("BERRY_HTTP_RATE_LIMIT_BURST"),
            DEFAULT_HTTP_RATE_LIMIT_BURST,
        );
        let queue_max_per_session = parse_non_negative_u64(
            env_non_empty("BERRY_QUEUE_MAX_PER_SESSION"),
            DEFAULT_QUEUE_MAX_PER_SESSION,
        );
        let fork_max_events = parse_non_negative_u64(
            env_non_empty("BERRY_FORK_MAX_EVENTS"),
            DEFAULT_FORK_MAX_EVENTS,
        );
        let retention_days = parse_non_negative_u64(
            env_non_empty("BERRY_RETENTION_DAYS"),
            DEFAULT_RETENTION_DAYS,
        );
        let retention_sweep_ms = parse_positive_u64(
            env_non_empty("BERRY_RETENTION_SWEEP_MS"),
            DEFAULT_RETENTION_SWEEP_MS,
        );
        let telemetry_web_retention_days = parse_non_negative_u64(
            env_non_empty("BERRY_TELEMETRY_WEB_RETENTION_DAYS"),
            DEFAULT_TELEMETRY_WEB_RETENTION_DAYS,
        );
        let delta_ttl_hours = parse_non_negative_u64(
            env_non_empty("BERRY_HUB_DELTA_TTL_HOURS"),
            DEFAULT_DELTA_TTL_HOURS,
        );
        let session_tasks_tick_ms = parse_non_negative_u64(
            env_non_empty("BERRY_SESSION_TASKS_TICK_MS"),
            DEFAULT_SESSION_TASKS_TICK_MS,
        );
        let runner_upgrade_tick_ms = parse_non_negative_u64(
            env_non_empty("BERRY_RUNNER_UPGRADE_TICK_MS"),
            DEFAULT_RUNNER_UPGRADE_TICK_MS,
        );
        let hub_turn_stall_ms = parse_non_negative_u64(
            env_non_empty("BERRY_HUB_TURN_STALL_MS"),
            DEFAULT_HUB_TURN_STALL_MS,
        );
        let upgrade_cut_quiet_ms = parse_non_negative_u64(
            env_non_empty("BERRY_HUB_UPGRADE_CUT_QUIET_MS"),
            DEFAULT_UPGRADE_CUT_QUIET_MS,
        );
        let auto_title_per_turn = parse_on_off(
            env_non_empty("BERRY_HUB_AUTO_TITLE_PER_TURN"),
            DEFAULT_AUTO_TITLE_PER_TURN,
        );
        let runner_upgrade_soak_ms = parse_non_negative_u64(
            env_non_empty("BERRY_RUNNER_UPGRADE_SOAK_MS"),
            DEFAULT_RUNNER_UPGRADE_SOAK_MS,
        );
        let runner_canary_machines =
            parse_machine_list(env_non_empty("BERRY_RUNNER_CANARY_MACHINES"));
        let allowed_origins = parse_allowed_origins(env_non_empty("BERRY_ALLOWED_ORIGINS"));
        let auth_max_tokens_per_user = parse_non_negative_u64(
            env_non_empty("BERRY_AUTH_MAX_TOKENS_PER_USER"),
            DEFAULT_AUTH_MAX_TOKENS_PER_USER,
        );
        let model_catalog_file = parse_catalog_file(env::var("BERRY_MODEL_CATALOG_FILE").ok());
        let notify = NotifyConfig::from_env();
        let push = PushConfig::from_env();
        let native_push = NativePushConfig::from_env();
        let notice_planner = parse_on_off(env_non_empty("BERRY_NOTICE_PLANNER"), true);
        let blob_dir = env_non_empty("BERRY_BLOB_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(DEFAULT_BLOB_DIR));
        let max_upload_bytes = parse_positive_u64(
            env_non_empty("BERRY_MAX_UPLOAD_BYTES"),
            DEFAULT_MAX_UPLOAD_BYTES,
        );
        let blob_max_total_bytes = parse_non_negative_u64(
            env_non_empty("BERRY_BLOB_MAX_TOTAL_BYTES"),
            DEFAULT_BLOB_MAX_TOTAL_BYTES,
        );
        let upload_chunk_bytes = parse_positive_u64(
            env_non_empty("BERRY_UPLOAD_CHUNK_BYTES"),
            DEFAULT_UPLOAD_CHUNK_BYTES,
        )
        .min(MAX_UPLOAD_CHUNK_BYTES);
        let upload_mime_allowlist =
            parse_mime_allowlist(env_non_empty("BERRY_UPLOAD_MIME_ALLOWLIST"));
        let max_attachments_per_prompt = parse_non_negative_u64(
            env_non_empty("BERRY_MAX_ATTACHMENTS_PER_PROMPT"),
            DEFAULT_MAX_ATTACHMENTS_PER_PROMPT,
        );
        let max_attachment_bytes_per_prompt = parse_non_negative_u64(
            env_non_empty("BERRY_MAX_ATTACHMENT_BYTES_PER_PROMPT"),
            DEFAULT_MAX_ATTACHMENT_BYTES_PER_PROMPT,
        );
        let max_scratchlist_attachments = parse_non_negative_u64(
            env_non_empty("BERRY_MAX_SCRATCHLIST_ATTACHMENTS"),
            DEFAULT_MAX_SCRATCHLIST_ATTACHMENTS,
        );
        let secret_key = env_non_empty("BERRY_SECRET_KEY");
        let secret_key_previous: Vec<String> = env_non_empty("BERRY_SECRET_KEY_PREVIOUS")
            .map(|raw| {
                raw.split(',')
                    .map(str::trim)
                    .filter(|item| !item.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let keyring_write_v1 = env_non_empty("BERRY_KEYRING_WRITE_V1").is_some_and(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "on" | "yes"
            )
        });
        let public_url = env_non_empty("BERRY_PUBLIC_URL")
            .map(|value| value.trim_end_matches('/').to_string())
            .filter(|value| !value.is_empty());
        let directory_roots = parse_directory_roots(env_non_empty("BERRY_DIRECTORY_ROOTS"));
        let directory_max_entries = parse_positive_u64(
            env_non_empty("BERRY_DIRECTORY_MAX_ENTRIES"),
            DEFAULT_DIRECTORY_MAX_ENTRIES,
        )
        .min(MAX_DIRECTORY_MAX_ENTRIES);
        let bind_code_ttl_ms = parse_positive_u64(
            env_non_empty("BERRY_BIND_CODE_TTL_MS"),
            DEFAULT_BIND_CODE_TTL_MS,
        );
        let telemetry_max_batch = parse_positive_u64(
            env_non_empty("BERRY_TELEMETRY_MAX_BATCH"),
            DEFAULT_TELEMETRY_MAX_BATCH,
        )
        .min(MAX_TELEMETRY_MAX_BATCH);
        let maintenance_default_days = parse_positive_u64(
            env_non_empty("BERRY_MAINTENANCE_DEFAULT_DAYS"),
            DEFAULT_MAINTENANCE_DEFAULT_DAYS,
        );
        let relay_first_byte_timeout_ms = parse_non_negative_u64(
            env_non_empty("BERRY_RELAY_FIRST_BYTE_TIMEOUT_MS"),
            DEFAULT_RELAY_FIRST_BYTE_TIMEOUT_MS,
        )
        .clamp(5_000, 1_800_000);
        let relay_stream_idle_timeout_ms = parse_non_negative_u64(
            env_non_empty("BERRY_RELAY_STREAM_IDLE_TIMEOUT_MS"),
            DEFAULT_RELAY_STREAM_IDLE_TIMEOUT_MS,
        )
        .clamp(1_000, 3_600_000);
        let relay_drain_ms = parse_non_negative_u64(
            env_non_empty("BERRY_RELAY_DRAIN_MS"),
            DEFAULT_RELAY_DRAIN_MS,
        )
        .min(600_000);
        let relay_token_idle_ms = parse_non_negative_u64(
            env_non_empty("BERRY_RELAY_TOKEN_IDLE_MS"),
            DEFAULT_RELAY_TOKEN_IDLE_MS,
        )
        .clamp(60_000, 86_400_000);
        let relay_scrub_error_bodies = parse_on_off(
            env_non_empty("BERRY_RELAY_SCRUB_ERROR_BODIES"),
            DEFAULT_RELAY_SCRUB_ERROR_BODIES,
        );
        let relay_breaker_failures = parse_non_negative_u64(
            env_non_empty("BERRY_RELAY_BREAKER_FAILURES"),
            DEFAULT_RELAY_BREAKER_FAILURES,
        )
        .min(100);
        let relay_breaker_cooldown_ms = parse_non_negative_u64(
            env_non_empty("BERRY_RELAY_BREAKER_COOLDOWN_MS"),
            DEFAULT_RELAY_BREAKER_COOLDOWN_MS,
        )
        .clamp(1_000, 3_600_000);
        let relay_max_inflight = parse_non_negative_u64(
            env_non_empty("BERRY_RELAY_MAX_INFLIGHT"),
            DEFAULT_RELAY_MAX_INFLIGHT as u64,
        ) as usize;
        let relay_max_inflight = relay_max_inflight.clamp(1, 10_000);
        let relay_model_prices_json = env_non_empty("BERRY_RELAY_MODEL_PRICES_JSON");
        Ok(Self {
            bind,
            mysql_url,
            runner_token,
            runner_auth_mode,
            ota_public_keys,
            client_token,
            hub_version,
            auth_token_ttl_days,
            auth_rate_limit_max,
            auth_rate_limit_window_ms,
            terminal_shell,
            terminal_max_per_conn,
            terminal_max_per_session,
            terminal_max_per_machine,
            terminal_idle_timeout_ms,
            terminal_detached_timeout_ms,
            socket_write_wait_ms,
            http_rate_limit_per_min,
            http_rate_limit_burst,
            queue_max_per_session,
            fork_max_events,
            retention_days,
            retention_sweep_ms,
            telemetry_web_retention_days,
            delta_ttl_hours,
            session_tasks_tick_ms,
            runner_upgrade_tick_ms,
            hub_turn_stall_ms,
            upgrade_cut_quiet_ms,
            auto_title_per_turn,
            runner_upgrade_soak_ms,
            runner_canary_machines,
            allowed_origins,
            auth_max_tokens_per_user,
            model_catalog_file,
            notify,
            push,
            native_push,
            notice_planner,
            blob_dir,
            max_upload_bytes,
            blob_max_total_bytes,
            upload_chunk_bytes,
            upload_mime_allowlist,
            max_attachments_per_prompt,
            max_attachment_bytes_per_prompt,
            max_scratchlist_attachments,
            public_url,
            secret_key,
            secret_key_previous,
            keyring_write_v1,
            directory_roots,
            directory_max_entries,
            bind_code_ttl_ms,
            telemetry_max_batch,
            maintenance_default_days,
            relay_first_byte_timeout_ms,
            relay_stream_idle_timeout_ms,
            relay_drain_ms,
            relay_token_idle_ms,
            relay_scrub_error_bodies,
            relay_breaker_failures,
            relay_breaker_cooldown_ms,
            relay_max_inflight,
            relay_model_prices_json,
        })
    }
}

/// Parse `BERRY_DIRECTORY_ROOTS`: `:`-separated paths, trimmed, blanks
/// ignored. An empty result disables the directory route.
fn parse_directory_roots(raw: Option<String>) -> Vec<PathBuf> {
    raw.map(|value| {
        value
            .split(':')
            .map(str::trim)
            .filter(|part| !part.is_empty())
            .map(PathBuf::from)
            .collect()
    })
    .unwrap_or_default()
}

fn parse_catalog_file(raw: Option<String>) -> Option<PathBuf> {
    raw.map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn parse_ttl_days(raw: Option<String>) -> u64 {
    raw.and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|days| *days > 0)
        .unwrap_or(DEFAULT_AUTH_TOKEN_TTL_DAYS)
}

fn parse_positive_u64(raw: Option<String>, default: u64) -> u64 {
    raw.and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(default)
}

/// A comma-separated list of machine ids: trimmed, without the empty entries.
fn parse_machine_list(raw: Option<String>) -> Vec<String> {
    raw.map(|list| {
        list.split(',')
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .collect()
    })
    .unwrap_or_default()
}

fn parse_non_negative_u64(raw: Option<String>, default: u64) -> u64 {
    raw.and_then(|value| value.trim().parse::<u64>().ok())
        .unwrap_or(default)
}

/// An on/off variable as the old cli read `BERRY_AUTO_TITLE_PER_TURN`: `0`,
/// `false`, `off` and `no` (any case) are off, anything else is on, and no
/// value leaves the default.
fn parse_on_off(raw: Option<String>, default: bool) -> bool {
    match raw {
        None => default,
        Some(value) => !matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "off" | "no"
        ),
    }
}

/// Parse `BERRY_ALLOWED_ORIGINS`: comma-separated origins, trimmed, lowercased
/// and without a trailing slash. Blank entries are ignored.
/// Parse `BERRY_UPLOAD_MIME_ALLOWLIST`: comma-separated, trimmed, lowercased.
/// Unset/empty falls back to the default safe allow-list; `*` allows any valid
/// MIME type (normalized to a single `"*"` entry).
fn parse_mime_allowlist(raw: Option<String>) -> Vec<String> {
    let Some(value) = raw else {
        return DEFAULT_UPLOAD_MIME_ALLOWLIST
            .iter()
            .map(|m| (*m).to_string())
            .collect();
    };
    let entries: Vec<String> = value
        .split(',')
        .map(|mime| mime.trim().to_ascii_lowercase())
        .filter(|mime| !mime.is_empty())
        .collect();
    if entries.iter().any(|mime| mime == "*") {
        return vec!["*".to_string()];
    }
    if entries.is_empty() {
        return DEFAULT_UPLOAD_MIME_ALLOWLIST
            .iter()
            .map(|m| (*m).to_string())
            .collect();
    }
    entries
}

fn parse_allowed_origins(raw: Option<String>) -> Vec<String> {
    raw.map(|value| {
        value
            .split(',')
            .map(|origin| origin.trim().trim_end_matches('/').to_ascii_lowercase())
            .filter(|origin| !origin.is_empty())
            .collect()
    })
    .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_display_is_non_empty() {
        assert!(!ConfigError::MissingMysqlUrl.to_string().is_empty());
    }

    #[test]
    fn ttl_days_parsing_defaults_on_invalid() {
        assert_eq!(parse_ttl_days(None), 30);
        assert_eq!(parse_ttl_days(Some("0".into())), 30);
        assert_eq!(parse_ttl_days(Some("abc".into())), 30);
        assert_eq!(parse_ttl_days(Some(" 7 ".into())), 7);
        assert_eq!(DEFAULT_AUTH_TOKEN_TTL_DAYS, 30);
    }

    #[test]
    fn model_catalog_file_parsing_ignores_blank() {
        assert_eq!(parse_catalog_file(None), None);
        assert_eq!(parse_catalog_file(Some("   ".into())), None);
        assert_eq!(
            parse_catalog_file(Some("  /tmp/models.json ".into())),
            Some(PathBuf::from("/tmp/models.json"))
        );
    }

    #[test]
    fn auth_rate_limit_and_terminal_shell_defaults() {
        assert_eq!(parse_positive_u64(None, 7), 7);
        assert_eq!(parse_positive_u64(Some("0".into()), 7), 7);
        assert_eq!(parse_positive_u64(Some("-1".into()), 7), 7);
        assert_eq!(parse_positive_u64(Some("abc".into()), 7), 7);
        assert_eq!(parse_positive_u64(Some(" 42 ".into()), 7), 42);
        assert_eq!(DEFAULT_AUTH_RATE_LIMIT_MAX, 20);
        assert_eq!(DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS, 300_000);
    }

    #[test]
    fn non_negative_and_origin_parsing() {
        assert_eq!(parse_non_negative_u64(None, 9), 9);
        assert_eq!(parse_non_negative_u64(Some("0".into()), 9), 0);
        assert_eq!(parse_non_negative_u64(Some(" 42 ".into()), 9), 42);
        assert_eq!(parse_non_negative_u64(Some("-1".into()), 9), 9);
        assert_eq!(parse_non_negative_u64(Some("abc".into()), 9), 9);
        assert_eq!(parse_allowed_origins(None), Vec::<String>::new());
        assert_eq!(
            parse_allowed_origins(Some("  ".into())),
            Vec::<String>::new()
        );
        assert_eq!(
            parse_allowed_origins(Some("HTTPS://A.Example/ , ,http://b:8080".into())),
            vec!["https://a.example".to_string(), "http://b:8080".to_string()]
        );
    }

    #[test]
    fn mime_allowlist_parsing_and_wildcard() {
        let defaults = parse_mime_allowlist(None);
        assert!(defaults.contains(&"image/png".to_string()));
        assert!(defaults.contains(&"video/*".to_string()));
        assert_eq!(
            parse_mime_allowlist(Some(" image/* , *, text/plain ".into())),
            vec!["*".to_string()]
        );
        assert_eq!(
            parse_mime_allowlist(Some("image/jpeg".into())),
            vec!["image/jpeg".to_string()]
        );
        assert_eq!(parse_mime_allowlist(Some(" , ".into())), defaults);
    }

    #[test]
    fn runner_auth_mode_parse_defaults_to_dual_and_opts_into_per_machine() {
        assert_eq!(RunnerAuthMode::parse(None), RunnerAuthMode::Dual);
        assert_eq!(RunnerAuthMode::parse(Some("dual")), RunnerAuthMode::Dual);
        assert_eq!(
            RunnerAuthMode::parse(Some(" PER_MACHINE ")),
            RunnerAuthMode::PerMachine
        );
        assert_eq!(
            RunnerAuthMode::parse(Some("per-machine")),
            RunnerAuthMode::PerMachine
        );
        assert_eq!(
            RunnerAuthMode::parse(Some("nonsense")),
            RunnerAuthMode::Dual
        );
    }

    #[test]
    fn debug_redacts_secrets() {
        let config = Config {
            bind: "127.0.0.1:0".to_string(),
            mysql_url: "mysql://user:db-password@127.0.0.1/db".to_string(),
            runner_token: Some("runner-secret-ivory".to_string()),
            runner_auth_mode: RunnerAuthMode::Dual,
            ota_public_keys: Vec::new(),
            client_token: Some("client-secret-ivory".to_string()),
            hub_version: "test".to_string(),
            auth_token_ttl_days: 30,
            auth_rate_limit_max: 20,
            auth_rate_limit_window_ms: 300_000,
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
            telemetry_web_retention_days: DEFAULT_TELEMETRY_WEB_RETENTION_DAYS,
            delta_ttl_hours: DEFAULT_DELTA_TTL_HOURS,
            session_tasks_tick_ms: DEFAULT_SESSION_TASKS_TICK_MS,
            runner_upgrade_tick_ms: DEFAULT_RUNNER_UPGRADE_TICK_MS,
            hub_turn_stall_ms: DEFAULT_HUB_TURN_STALL_MS,
            upgrade_cut_quiet_ms: DEFAULT_UPGRADE_CUT_QUIET_MS,
            auto_title_per_turn: DEFAULT_AUTO_TITLE_PER_TURN,
            runner_upgrade_soak_ms: DEFAULT_RUNNER_UPGRADE_SOAK_MS,
            runner_canary_machines: Vec::new(),
            allowed_origins: Vec::new(),
            auth_max_tokens_per_user: DEFAULT_AUTH_MAX_TOKENS_PER_USER,
            model_catalog_file: None,
            notify: NotifyConfig::default(),
            push: PushConfig::default(),
            native_push: NativePushConfig::default(),
            notice_planner: true,
            blob_dir: PathBuf::from(DEFAULT_BLOB_DIR),
            max_upload_bytes: DEFAULT_MAX_UPLOAD_BYTES,
            blob_max_total_bytes: DEFAULT_BLOB_MAX_TOTAL_BYTES,
            upload_chunk_bytes: DEFAULT_UPLOAD_CHUNK_BYTES,
            upload_mime_allowlist: parse_mime_allowlist(None),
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
            relay_first_byte_timeout_ms: DEFAULT_RELAY_FIRST_BYTE_TIMEOUT_MS,
            relay_stream_idle_timeout_ms: DEFAULT_RELAY_STREAM_IDLE_TIMEOUT_MS,
            relay_drain_ms: DEFAULT_RELAY_DRAIN_MS,
            relay_token_idle_ms: DEFAULT_RELAY_TOKEN_IDLE_MS,
            relay_scrub_error_bodies: DEFAULT_RELAY_SCRUB_ERROR_BODIES,
            relay_breaker_failures: DEFAULT_RELAY_BREAKER_FAILURES,
            relay_breaker_cooldown_ms: DEFAULT_RELAY_BREAKER_COOLDOWN_MS,
            relay_max_inflight: DEFAULT_RELAY_MAX_INFLIGHT,
            relay_model_prices_json: None,
        };
        let rendered = format!("{config:?}");
        assert!(!rendered.contains("runner-secret-ivory"), "{rendered}");
        assert!(!rendered.contains("client-secret-ivory"), "{rendered}");
        assert!(!rendered.contains("db-password"), "{rendered}");
        assert!(rendered.contains("<redacted>"), "{rendered}");
        assert!(rendered.contains("runner_token"), "{rendered}");
        assert!(rendered.contains("client_token"), "{rendered}");
    }

    /// Saves and restores env vars touched by the `from_env` test.
    struct EnvRestore {
        saved: Vec<(&'static str, Option<String>)>,
    }

    impl EnvRestore {
        fn new(keys: &[&'static str]) -> Self {
            Self {
                saved: keys.iter().map(|key| (*key, env::var(key).ok())).collect(),
            }
        }

        fn set(&self, key: &'static str, value: &str) {
            // SAFETY: only this test mutates these keys and it holds
            // `ENV_LOCK` for its whole duration.
            unsafe { env::set_var(key, value) };
        }

        fn remove(&self, key: &'static str) {
            // SAFETY: see `set`.
            unsafe { env::remove_var(key) };
        }
    }

    impl Drop for EnvRestore {
        fn drop(&mut self) {
            for (key, value) in &self.saved {
                // SAFETY: see `set`.
                unsafe {
                    match value {
                        Some(value) => env::set_var(key, value),
                        None => env::remove_var(key),
                    }
                }
            }
        }
    }

    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn from_env_parses_notification_settings() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let restore = EnvRestore::new(&[
            "BERRY_HUB_MYSQL_URL",
            "BERRY_HUB_BIND",
            "BERRY_HUB_TOKEN",
            "BERRY_RUNNER_TOKEN",
            "BERRY_CLIENT_TOKEN",
            "BERRY_HUB_VERSION",
            "BERRY_AUTH_TOKEN_TTL_DAYS",
            "BERRY_AUTH_RATE_LIMIT_MAX",
            "BERRY_AUTH_RATE_LIMIT_WINDOW_MS",
            "BERRY_TERMINAL_SHELL",
            "BERRY_TERMINAL_MAX_PER_CONN",
            "BERRY_TERMINAL_MAX_PER_SESSION",
            "BERRY_TERMINAL_MAX_PER_MACHINE",
            "BERRY_TERMINAL_IDLE_TIMEOUT_MS",
            "BERRY_TERMINAL_DETACHED_TIMEOUT_MS",
            "BERRY_HTTP_RATE_LIMIT_PER_MIN",
            "BERRY_HTTP_RATE_LIMIT_BURST",
            "BERRY_QUEUE_MAX_PER_SESSION",
            "BERRY_FORK_MAX_EVENTS",
            "BERRY_RETENTION_DAYS",
            "BERRY_RETENTION_SWEEP_MS",
            "BERRY_ALLOWED_ORIGINS",
            "BERRY_AUTH_MAX_TOKENS_PER_USER",
            "BERRY_MODEL_CATALOG_FILE",
            "BERRY_NOTIFY_WEBHOOK_URL",
            "BERRY_TELEGRAM_BOT_TOKEN",
            "BERRY_TELEGRAM_CHAT_ID",
            "BERRY_TELEGRAM_API_BASE",
            "BERRY_SERVERCHAN_SENDKEY",
            "BERRY_SERVERCHAN_API_BASE",
            "BERRY_SERVERCHAN_DAILY_CAP",
            "BERRY_NOTIFY_TIMEOUT_MS",
            "BERRY_NOTIFY_TURN_END",
            "BERRY_BLOB_DIR",
            "BERRY_MAX_UPLOAD_BYTES",
            "BERRY_UPLOAD_CHUNK_BYTES",
            "BERRY_UPLOAD_MIME_ALLOWLIST",
            "BERRY_MAX_ATTACHMENTS_PER_PROMPT",
            "BERRY_MAX_ATTACHMENT_BYTES_PER_PROMPT",
            "BERRY_MAX_SCRATCHLIST_ATTACHMENTS",
            "BERRY_PUBLIC_URL",
            "BERRY_DIRECTORY_ROOTS",
            "BERRY_DIRECTORY_MAX_ENTRIES",
            "BERRY_BIND_CODE_TTL_MS",
            "BERRY_TELEMETRY_MAX_BATCH",
            "BERRY_MAINTENANCE_DEFAULT_DAYS",
        ]);

        restore.set("BERRY_HUB_MYSQL_URL", "mysql://user:pass@127.0.0.1/db");
        restore.set("BERRY_NOTIFY_WEBHOOK_URL", "  https://hook.example/notify ");
        restore.set("BERRY_TELEGRAM_BOT_TOKEN", "bot-token-value");
        restore.set("BERRY_TELEGRAM_CHAT_ID", "420148623");
        restore.set("BERRY_TELEGRAM_API_BASE", "  "); // blank -> default
        restore.set("BERRY_SERVERCHAN_SENDKEY", "sct-key");
        restore.set("BERRY_SERVERCHAN_API_BASE", "http://127.0.0.1:9999/");
        restore.set("BERRY_SERVERCHAN_DAILY_CAP", " 3 ");
        restore.set("BERRY_NOTIFY_TIMEOUT_MS", " 1234 ");
        restore.set("BERRY_NOTIFY_TURN_END", " ALL ");
        restore.set("BERRY_AUTH_RATE_LIMIT_MAX", " 7 ");
        restore.set("BERRY_AUTH_RATE_LIMIT_WINDOW_MS", " 1500 ");
        restore.set("BERRY_TERMINAL_SHELL", "  /bin/bash ");
        restore.set("BERRY_TERMINAL_MAX_PER_CONN", "2");
        restore.set("BERRY_TERMINAL_MAX_PER_SESSION", "3");
        restore.set("BERRY_TERMINAL_MAX_PER_MACHINE", "5");
        restore.set("BERRY_TERMINAL_IDLE_TIMEOUT_MS", "12345");
        restore.set("BERRY_TERMINAL_DETACHED_TIMEOUT_MS", "54321");
        restore.set("BERRY_HTTP_RATE_LIMIT_PER_MIN", "900");
        restore.set("BERRY_HTTP_RATE_LIMIT_BURST", "25");
        restore.set("BERRY_QUEUE_MAX_PER_SESSION", "12");
        restore.set("BERRY_FORK_MAX_EVENTS", "50");
        restore.set("BERRY_RETENTION_DAYS", "7");
        restore.set("BERRY_RETENTION_SWEEP_MS", "60000");
        restore.set(
            "BERRY_ALLOWED_ORIGINS",
            " https://App.Example.com/ , http://localhost:3000 ",
        );
        restore.set("BERRY_AUTH_MAX_TOKENS_PER_USER", "9");
        restore.set("BERRY_BLOB_DIR", "  /tmp/berry-blob-test ");
        restore.set("BERRY_MAX_UPLOAD_BYTES", " 123456 ");
        restore.set("BERRY_BLOB_MAX_TOTAL_BYTES", " 2000000 ");
        restore.set("BERRY_UPLOAD_CHUNK_BYTES", " 65536 ");
        restore.set(
            "BERRY_UPLOAD_MIME_ALLOWLIST",
            " Image/PNG , text/plain , image/* ",
        );
        restore.set("BERRY_MAX_ATTACHMENTS_PER_PROMPT", "4");
        restore.set("BERRY_MAX_ATTACHMENT_BYTES_PER_PROMPT", "2048");
        restore.set("BERRY_MAX_SCRATCHLIST_ATTACHMENTS", "6");
        restore.set("BERRY_PUBLIC_URL", " https://hub.example.com/ ");
        restore.set("BERRY_DIRECTORY_ROOTS", " /srv/a : /srv/b ");
        restore.set("BERRY_DIRECTORY_MAX_ENTRIES", "120");
        restore.set("BERRY_BIND_CODE_TTL_MS", "60000");
        restore.set("BERRY_TELEMETRY_MAX_BATCH", "25");
        restore.set("BERRY_MAINTENANCE_DEFAULT_DAYS", "7");
        restore.set("BERRY_HUB_UPGRADE_CUT_QUIET_MS", "123000");

        let config = Config::from_env().expect("config from env");
        assert_eq!(config.auth_rate_limit_max, 7);
        assert_eq!(config.auth_rate_limit_window_ms, 1500);
        assert_eq!(config.terminal_shell.as_deref(), Some("/bin/bash"));
        assert_eq!(config.terminal_max_per_conn, 2);
        assert_eq!(config.terminal_max_per_session, 3);
        assert_eq!(config.terminal_max_per_machine, 5);
        assert_eq!(config.terminal_idle_timeout_ms, 12345);
        assert_eq!(config.terminal_detached_timeout_ms, 54321);
        assert_eq!(config.http_rate_limit_per_min, 900);
        assert_eq!(config.http_rate_limit_burst, 25);
        assert_eq!(config.queue_max_per_session, 12);
        assert_eq!(config.fork_max_events, 50);
        assert_eq!(config.retention_days, 7);
        assert_eq!(config.retention_sweep_ms, 60000);
        assert_eq!(
            config.allowed_origins,
            vec![
                "https://app.example.com".to_string(),
                "http://localhost:3000".to_string()
            ]
        );
        assert_eq!(config.auth_max_tokens_per_user, 9);
        assert_eq!(config.blob_dir, PathBuf::from("/tmp/berry-blob-test"));
        assert_eq!(config.max_upload_bytes, 123456);
        assert_eq!(config.blob_max_total_bytes, 2_000_000);
        assert_eq!(config.upload_chunk_bytes, 65536);
        assert_eq!(
            config.upload_mime_allowlist,
            vec![
                "image/png".to_string(),
                "text/plain".to_string(),
                "image/*".to_string()
            ]
        );
        assert_eq!(config.max_attachments_per_prompt, 4);
        assert_eq!(config.max_attachment_bytes_per_prompt, 2048);
        assert_eq!(config.max_scratchlist_attachments, 6);
        assert_eq!(
            config.public_url.as_deref(),
            Some("https://hub.example.com")
        );
        assert_eq!(
            config.directory_roots,
            vec![PathBuf::from("/srv/a"), PathBuf::from("/srv/b")]
        );
        assert_eq!(config.directory_max_entries, 120);
        assert_eq!(config.bind_code_ttl_ms, 60000);
        assert_eq!(config.telemetry_max_batch, 25);
        assert_eq!(config.maintenance_default_days, 7);
        assert_eq!(config.upgrade_cut_quiet_ms, 123000);
        assert_eq!(
            config.notify.webhook_url.as_deref(),
            Some("https://hook.example/notify")
        );
        assert_eq!(
            config.notify.telegram_bot_token.as_deref(),
            Some("bot-token-value")
        );
        assert_eq!(config.notify.telegram_chat_id.as_deref(), Some("420148623"));
        assert_eq!(config.notify.telegram_api_base, "https://api.telegram.org");
        assert_eq!(config.notify.serverchan_sendkey.as_deref(), Some("sct-key"));
        assert_eq!(config.notify.serverchan_api_base, "http://127.0.0.1:9999/");
        assert_eq!(config.notify.serverchan_daily_cap, 3);
        assert_eq!(config.notify.timeout_ms, 1234);
        assert_eq!(config.notify.turn_end, crate::notify::TurnEndMode::All);
        assert!(config.notify.has_any_sink());

        // Blank values count as unset; invalid timeout/turn-end fall back to
        // defaults.
        restore.set("BERRY_NOTIFY_WEBHOOK_URL", "   ");
        restore.set("BERRY_TELEGRAM_BOT_TOKEN", " ");
        restore.set("BERRY_TELEGRAM_CHAT_ID", " ");
        restore.set("BERRY_TELEGRAM_API_BASE", "");
        restore.set("BERRY_SERVERCHAN_SENDKEY", " ");
        restore.set("BERRY_SERVERCHAN_API_BASE", " ");
        restore.set("BERRY_SERVERCHAN_DAILY_CAP", "nope");
        restore.set("BERRY_NOTIFY_TIMEOUT_MS", "not-a-number");
        restore.set("BERRY_NOTIFY_TURN_END", "");
        restore.set("BERRY_AUTH_RATE_LIMIT_MAX", "0");
        restore.set("BERRY_AUTH_RATE_LIMIT_WINDOW_MS", "nope");
        restore.set("BERRY_TERMINAL_SHELL", "   ");
        restore.set("BERRY_TERMINAL_MAX_PER_CONN", "0");
        restore.set("BERRY_TERMINAL_MAX_PER_SESSION", "nope");
        restore.set("BERRY_TERMINAL_MAX_PER_MACHINE", " ");
        restore.set("BERRY_TERMINAL_IDLE_TIMEOUT_MS", "xyz");
        restore.set("BERRY_TERMINAL_DETACHED_TIMEOUT_MS", "xyz");
        restore.set("BERRY_HTTP_RATE_LIMIT_PER_MIN", "0");
        restore.set("BERRY_HTTP_RATE_LIMIT_BURST", "-5");
        restore.set("BERRY_QUEUE_MAX_PER_SESSION", "abc");
        restore.set("BERRY_FORK_MAX_EVENTS", "");
        restore.set("BERRY_RETENTION_DAYS", "-1");
        restore.set("BERRY_RETENTION_SWEEP_MS", "0");
        restore.set("BERRY_ALLOWED_ORIGINS", " , ");
        restore.set("BERRY_AUTH_MAX_TOKENS_PER_USER", "nope");
        restore.set("BERRY_BLOB_DIR", "   ");
        restore.set("BERRY_MAX_UPLOAD_BYTES", "0");
        restore.set("BERRY_UPLOAD_CHUNK_BYTES", "999999999");
        restore.set("BERRY_UPLOAD_MIME_ALLOWLIST", " , ");
        restore.set("BERRY_MAX_ATTACHMENTS_PER_PROMPT", "nope");
        restore.set("BERRY_MAX_ATTACHMENT_BYTES_PER_PROMPT", "-1");
        restore.set("BERRY_MAX_SCRATCHLIST_ATTACHMENTS", "0");
        restore.set("BERRY_PUBLIC_URL", "   ");
        restore.set("BERRY_DIRECTORY_ROOTS", " : : ");
        restore.set("BERRY_DIRECTORY_MAX_ENTRIES", "999999999");
        restore.set("BERRY_BIND_CODE_TTL_MS", "nope");
        restore.set("BERRY_TELEMETRY_MAX_BATCH", "0");
        restore.set("BERRY_MAINTENANCE_DEFAULT_DAYS", "0");

        let config = Config::from_env().expect("config from env (blank notify)");
        assert_eq!(config.auth_rate_limit_max, DEFAULT_AUTH_RATE_LIMIT_MAX);
        assert_eq!(
            config.auth_rate_limit_window_ms,
            DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS
        );
        assert_eq!(config.terminal_shell, None);
        assert_eq!(config.terminal_max_per_conn, DEFAULT_TERMINAL_MAX_PER_CONN);
        assert_eq!(
            config.terminal_max_per_session,
            DEFAULT_TERMINAL_MAX_PER_SESSION
        );
        assert_eq!(
            config.terminal_max_per_machine,
            DEFAULT_TERMINAL_MAX_PER_MACHINE
        );
        assert_eq!(
            config.terminal_idle_timeout_ms,
            DEFAULT_TERMINAL_IDLE_TIMEOUT_MS
        );
        assert_eq!(
            config.terminal_detached_timeout_ms,
            DEFAULT_TERMINAL_DETACHED_TIMEOUT_MS
        );
        assert_eq!(config.socket_write_wait_ms, DEFAULT_SOCKET_WRITE_WAIT_MS);
        // 0 is a valid explicit value (disables the global limiter).
        assert_eq!(config.http_rate_limit_per_min, 0);
        assert_eq!(config.http_rate_limit_burst, DEFAULT_HTTP_RATE_LIMIT_BURST);
        assert_eq!(config.queue_max_per_session, DEFAULT_QUEUE_MAX_PER_SESSION);
        assert_eq!(config.fork_max_events, DEFAULT_FORK_MAX_EVENTS);
        assert_eq!(config.retention_days, DEFAULT_RETENTION_DAYS);
        assert_eq!(config.retention_sweep_ms, DEFAULT_RETENTION_SWEEP_MS);
        assert!(config.allowed_origins.is_empty());
        assert_eq!(
            config.auth_max_tokens_per_user,
            DEFAULT_AUTH_MAX_TOKENS_PER_USER
        );
        assert_eq!(config.blob_dir, PathBuf::from(DEFAULT_BLOB_DIR));
        assert_eq!(config.max_upload_bytes, DEFAULT_MAX_UPLOAD_BYTES);
        assert_eq!(config.upload_chunk_bytes, MAX_UPLOAD_CHUNK_BYTES);
        assert_eq!(
            config.upload_mime_allowlist,
            DEFAULT_UPLOAD_MIME_ALLOWLIST
                .iter()
                .map(|m| (*m).to_string())
                .collect::<Vec<_>>()
        );
        assert_eq!(
            config.max_attachments_per_prompt,
            DEFAULT_MAX_ATTACHMENTS_PER_PROMPT
        );
        assert_eq!(
            config.max_attachment_bytes_per_prompt,
            DEFAULT_MAX_ATTACHMENT_BYTES_PER_PROMPT
        );
        assert_eq!(config.max_scratchlist_attachments, 0);
        assert_eq!(config.public_url, None);
        assert!(config.directory_roots.is_empty());
        assert_eq!(config.directory_max_entries, MAX_DIRECTORY_MAX_ENTRIES);
        assert_eq!(config.bind_code_ttl_ms, DEFAULT_BIND_CODE_TTL_MS);
        assert_eq!(config.telemetry_max_batch, DEFAULT_TELEMETRY_MAX_BATCH);
        assert_eq!(
            config.maintenance_default_days,
            DEFAULT_MAINTENANCE_DEFAULT_DAYS
        );
        assert_eq!(config.notify.webhook_url, None);
        assert_eq!(config.notify.telegram_bot_token, None);
        assert_eq!(config.notify.telegram_chat_id, None);
        assert_eq!(config.notify.telegram_api_base, "https://api.telegram.org");
        assert_eq!(config.notify.serverchan_sendkey, None);
        assert_eq!(config.notify.serverchan_api_base, "https://sctapi.ftqq.com");
        assert_eq!(config.notify.serverchan_daily_cap, 0);
        assert_eq!(
            config.notify.timeout_ms,
            crate::notify::DEFAULT_NOTIFY_TIMEOUT_MS
        );
        assert_eq!(config.notify.turn_end, crate::notify::TurnEndMode::Failed);
        assert!(!config.notify.has_any_sink());

        // Explicitly remove the notify keys so the restore path is exercised
        // with genuine "unset" rather than blank strings.
        restore.remove("BERRY_NOTIFY_WEBHOOK_URL");
        restore.remove("BERRY_TELEGRAM_BOT_TOKEN");
        restore.remove("BERRY_TELEGRAM_CHAT_ID");
        restore.remove("BERRY_SERVERCHAN_SENDKEY");
        restore.remove("BERRY_SERVERCHAN_DAILY_CAP");
        let config = Config::from_env().expect("config from env (unset notify)");
        assert!(!config.notify.has_any_sink());
    }
}
