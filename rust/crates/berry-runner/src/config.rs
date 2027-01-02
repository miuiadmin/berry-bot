//! CLI (clap derive) and environment configuration.

use std::path::PathBuf;
use std::str::FromStr;

use clap::{Args, Parser, Subcommand, ValueEnum};

pub const DEFAULT_HEARTBEAT_MS: u64 = 15_000;

/// How the ACP adapter answers agent `session/request_permission` reverse
/// requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum, Default)]
#[value(rename_all = "kebab-case")]
pub enum PermissionMode {
    /// Immediately select the first `allow_once`/`allow_always` option (else
    /// the first option) and report `resolvedBy: "runner_auto"`.
    Auto,
    /// Emit `permission.requested` and wait for a client decision relayed as
    /// `hub.command.respond_permission` (default).
    #[default]
    Defer,
}

impl FromStr for PermissionMode {
    type Err = String;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "auto" => Ok(PermissionMode::Auto),
            "defer" => Ok(PermissionMode::Defer),
            other => Err(format!(
                "invalid permission mode `{other}` (expected auto or defer)"
            )),
        }
    }
}

impl std::fmt::Display for PermissionMode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PermissionMode::Auto => write!(f, "auto"),
            PermissionMode::Defer => write!(f, "defer"),
        }
    }
}

#[derive(Debug, Clone, Parser)]
#[command(
    name = "berry-bot runtime",
    version = env!("CARGO_PKG_VERSION"),
    about = "Berry Bot Runtime: executes agent turns for a Berry hub"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Clone, Subcommand)]
pub enum Command {
    /// Connect to a Berry hub and serve prompt commands.
    Run(RunArgs),
    /// Diagnose environment, config, agent executables and hub connectivity.
    Doctor(DoctorArgs),
    /// Manage locally stored hub URL + runner token (0600 file).
    Auth(AuthArgs),
    /// Print the runner version.
    Version(VersionArgs),
    /// Query local agent transcript usage (Claude / Codex / Pi).
    Usage(UsageArgs),
    /// Entry point that delegates to `berry-importer` (or explains it).
    Import(ImportArgs),
    /// A session's scheduled and repeating tasks, asked of the hub.
    Task(TaskArgs),
    /// Atomically roll back this runner executable to its `<exe>.prev` backup (`RC-P4`).
    Rollback,
}

/// `berry-runner task list|pause|resume`: a client of the hub's task API,
/// with a client token (never a runner token).
#[derive(Debug, Clone, Args)]
pub struct TaskArgs {
    /// Hub URL, e.g. https://berry.example (default `BERRY_API_URL`, then the
    /// stored auth's hub).
    #[arg(long)]
    pub hub: Option<String>,
    /// Client token (default `BERRY_CLIENT_TOKEN`, `BERRY_CLI_TOKEN`; the
    /// value is never printed).
    #[arg(long)]
    pub token: Option<String>,
    /// State directory whose stored auth names the hub.
    #[arg(long = "state-dir")]
    pub state_dir: Option<PathBuf>,
    /// Print machine-readable JSON.
    #[arg(long)]
    pub json: bool,
    #[command(subcommand)]
    pub command: TaskCommand,
}

#[derive(Debug, Clone, Subcommand)]
pub enum TaskCommand {
    /// List tasks — of one session, or of every session.
    List {
        #[arg(long)]
        session: Option<String>,
    },
    /// Pause a task.
    Pause { task_id: String },
    /// Resume a task.
    Resume { task_id: String },
}

#[derive(Debug, Clone, Args, Default)]
pub struct RunArgs {
    /// Hub WebSocket URL, e.g. ws://127.0.0.1:8787/ws/v1/runtime
    #[arg(long)]
    pub hub: Option<String>,
    /// Runner bearer token (falls back to BERRY_RUNNER_TOKEN, then stored auth).
    #[arg(long)]
    pub token: Option<String>,
    /// Stable machine id reported in `runner.hello`. Defaults to
    /// `BERRY_MACHINE_ID`, then the machine id of an old Berry installation on
    /// this machine, then the host name.
    #[arg(long = "machine-id")]
    pub machine_id: Option<String>,
    /// Agent spec: `acp:<cmd> [args...]`, `mock:<path>`, `claude`, `codex`,
    /// `pi[:<cmd> [args...]]`, or a declarative ACP flavor (`<flavor>`,
    /// `<flavor>:<cmd> [args...]`, `<flavor> [extra args...]`; e.g. `dsh`,
    /// `cursor`, `opencode`, `kimi`, `hermes`, `grok`, `zcode`, `copilot`, `agy`).
    #[arg(long)]
    pub agent: Option<String>,
    /// Default working directory for turns.
    #[arg(long)]
    pub cwd: Option<PathBuf>,
    /// Heartbeat interval in milliseconds (default 15000).
    #[arg(long = "heartbeat-ms")]
    pub heartbeat_ms: Option<u64>,
    /// ACP permission handling: `auto` (auto-allow) or `defer` (wait for the
    /// client; default).
    #[arg(long, value_enum)]
    pub permissions: Option<PermissionMode>,
    /// Namespace reported in `runner.hello` (env `BERRY_RUNNER_NAMESPACE`;
    /// default: hub-side `"default"`).
    #[arg(long)]
    pub namespace: Option<String>,
    /// Default model override for turns (env `BERRY_RUNNER_MODEL`). Adapters
    /// map it to `--model` (Claude/Pi), `thread/start|resume`/`turn/start`
    /// (Codex) or a best-effort `session/set_model` (ACP).
    #[arg(long)]
    pub model: Option<String>,
    /// State directory for session persistence (native session ids, model,
    /// cwd, goal) and child-process records. Equivalent to
    /// `BERRY_RUNNER_STATE_DIR`; unset disables persistence.
    #[arg(long = "state-dir")]
    pub state_dir: Option<PathBuf>,
    /// Offline event spool directory (default `<state_dir>/spool`, env
    /// `BERRY_RUNNER_SPOOL_DIR`). Unset with no state dir disables the spool.
    #[arg(long = "spool-dir")]
    pub spool_dir: Option<PathBuf>,
    /// Turn timeout in milliseconds (0 = disabled; env
    /// `BERRY_RUNNER_TURN_TIMEOUT_MS`).
    #[arg(long = "turn-timeout-ms")]
    pub turn_timeout_ms: Option<u64>,
    /// Turn stall notice threshold in milliseconds (0 = disabled; env
    /// `BERRY_RUNNER_TURN_STALL_MS`). Unset: three minutes, then every five,
    /// six times at most ([`crate::turn_notices`]).
    #[arg(long = "turn-stall-ms")]
    pub turn_stall_ms: Option<u64>,
    /// How long the pieces of one stream are held to leave as one event, in
    /// milliseconds (0 = off; env `BERRY_RUNNER_STREAM_HOLD_MS`). Unset: a
    /// tenth of a second ([`crate::stream_hold`]).
    #[arg(long = "stream-hold-ms")]
    pub stream_hold_ms: Option<u64>,
    /// Maximum concurrent turns across sessions (default 4, 0 = unlimited;
    /// env `BERRY_RUNNER_MAX_CONCURRENT_TURNS`).
    #[arg(long = "max-concurrent-turns")]
    pub max_concurrent_turns: Option<usize>,
}

#[derive(Debug, Clone, Args, Default)]
pub struct DoctorArgs {
    /// Hub URL to probe (falls back to env / stored auth).
    #[arg(long)]
    pub hub: Option<String>,
    /// Runner token (presence is checked; the value is never printed).
    #[arg(long)]
    pub token: Option<String>,
    /// State directory to inspect.
    #[arg(long = "state-dir")]
    pub state_dir: Option<PathBuf>,
    /// Agent spec to validate (default `BERRY_AGENT_SPEC` or `claude`).
    #[arg(long)]
    pub agent: Option<String>,
    /// TCP connect timeout for the hub check in milliseconds (default 3000).
    #[arg(long = "timeout-ms", default_value_t = 3000)]
    pub timeout_ms: u64,
    /// Print a machine-readable JSON report.
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Clone, Args, Default)]
pub struct AuthArgs {
    #[command(subcommand)]
    pub command: Option<AuthCommand>,
    /// State directory holding `auth.json` (default `BERRY_RUNNER_STATE_DIR`
    /// then `~/.berry`).
    #[arg(long = "state-dir", global = true)]
    pub state_dir: Option<PathBuf>,
}

#[derive(Debug, Clone, Subcommand)]
pub enum AuthCommand {
    /// Store hub URL + runtime token (0600) for `berry-bot runtime run`.
    Login {
        /// Hub WebSocket URL.
        #[arg(long)]
        hub: String,
        /// Runner bearer token.
        #[arg(long)]
        token: String,
    },
    /// Show whether credentials are stored (token value is never shown).
    Status {
        /// Print JSON.
        #[arg(long)]
        json: bool,
    },
    /// Exchange a shared runner token for a per-machine credential bound to
    /// this machine id (2.2-W0-02), then store it in `auth.json`.
    Enroll {
        /// Hub WebSocket URL (e.g. wss://hub.example/ws/v1/runtime).
        #[arg(long)]
        hub: String,
        /// Existing shared runner token (or static admin token).
        #[arg(long)]
        token: String,
        /// This machine's id (also sent as `X-Berry-Machine-Id` on connect).
        #[arg(long = "machine-id")]
        machine_id: String,
        /// Namespace (defaults to the machine's namespace, else `default`).
        #[arg(long)]
        namespace: Option<String>,
    },
    /// Remove stored credentials.
    Logout,
}

#[derive(Debug, Clone, Args, Default)]
pub struct VersionArgs {
    /// Print JSON `{"name","version"}`.
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Clone, Args, Default)]
pub struct UsageArgs {
    /// Transcript root(s): `<dir>` (auto-detect agent) or `<agent>=<dir>`
    /// (`claude`, `codex`, `pi`). Repeatable; when omitted the default local
    /// roots (`~/.claude/projects`, `~/.codex/sessions`,
    /// `~/.pi/agent/sessions`) are scanned.
    #[arg(long = "root")]
    pub roots: Vec<String>,
    /// Only include usage at/after this time: `24h`, `7d`, `YYYY-MM-DD`,
    /// ISO-8601, or epoch seconds/milliseconds.
    #[arg(long)]
    pub since: Option<String>,
    /// Restrict to an agent (`claude`, `codex`, `pi`). Repeatable.
    #[arg(long = "agent")]
    pub agents: Vec<String>,
    /// Print JSON instead of a table.
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Clone, Args, Default)]
pub struct ImportArgs {
    /// Override the importer binary path (default `BERRY_IMPORTER_BIN`, then
    /// `berry-importer` next to this binary or on `PATH`).
    #[arg(long = "importer-bin")]
    pub importer_bin: Option<String>,
    /// Arguments forwarded verbatim to `berry-importer`.
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    pub args: Vec<String>,
}

/// Resolved runner configuration.
/// Resolve the ordered, deduplicated list of Hub URLs for multi-hub failover
/// (`BERRY_HUB_URLS`, Berry 2.1 `2.1-W3-05` / `RC-M10`). Always begins with
/// `primary` so explicit `--hub` / `BERRY_HUB_URL` remains the preferred route.
pub fn resolve_hub_urls(primary: &str, raw_fallbacks: Option<&str>) -> Vec<String> {
    let mut out = Vec::new();
    let p = primary.trim();
    if !p.is_empty() {
        out.push(p.to_string());
    }
    if let Some(raw) = raw_fallbacks {
        for part in raw.split([',', ';', '\n']) {
            let u = part.trim();
            if !u.is_empty() && !out.iter().any(|existing| existing == u) {
                out.push(u.to_string());
            }
        }
    }
    out
}

/// Resolve the ordered, deduplicated list of workspace root directories
/// reported in `runner.hello` (`BERRY_WORKSPACE_ROOTS`, Berry 2.1 `RC-M8`).
pub fn resolve_workspace_roots(raw: Option<&str>, cwd: Option<&std::path::Path>) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(raw) = raw {
        for part in raw.split([',', ';', '\n']) {
            let p = part.trim();
            if !p.is_empty() && !out.iter().any(|existing| existing == p) {
                out.push(p.to_string());
            }
        }
    }
    if out.is_empty()
        && let Some(dir) = cwd.and_then(|p| p.to_str()).map(str::trim)
        && !dir.is_empty()
    {
        out.push(dir.to_string());
    }
    out
}

#[derive(Debug, Clone)]
pub struct RunnerConfig {
    pub hub_url: String,
    pub token: String,
    pub machine_id: String,
    /// The spec of the agent this runner is started for (`--agent` /
    /// `BERRY_AGENT_SPEC`).
    pub agent_spec: String,
    /// Further per-agent specs (`BERRY_AGENT_SPEC_<AGENT>`), so one process can
    /// be told how to launch several agents.
    pub agent_specs: Vec<(String, String)>,
    pub cwd: Option<PathBuf>,
    pub heartbeat_ms: u64,
    pub permissions: PermissionMode,
    pub namespace: Option<String>,
    /// Default model override applied to every turn unless a per-session
    /// override is stored in session state / received via `session_config`.
    pub model: Option<String>,
    /// Persistent state directory (`None` = persistence disabled).
    pub state_dir: Option<PathBuf>,
    /// Offline spool directory (`None` = spool disabled).
    pub spool_dir: Option<PathBuf>,
    pub spool_max_events: usize,
    pub spool_max_bytes: usize,
    /// Session state expiry in ms (`0` = never expire).
    pub state_ttl_ms: i64,
    /// Per-turn timeout in ms (`0` = disabled).
    pub turn_timeout_ms: u64,
    /// Turn stall notice threshold in ms (`0` = disabled; unset
    /// [`DEFAULT_TURN_STALL_MS`]).
    pub turn_stall_ms: u64,
    /// How long the pieces of one stream are held to leave as one event
    /// (`0` = off; unset [`DEFAULT_STREAM_HOLD_MS`]). See [`crate::stream_hold`].
    pub stream_hold_ms: u64,
    /// Global concurrent-turn limit (`0` = unlimited).
    pub max_concurrent_turns: usize,
    /// How long one frame may take to go out on the hub socket before the
    /// connection is taken for dead ([`DEFAULT_SOCKET_WRITE_WAIT_MS`]).
    pub socket_write_wait_ms: u64,
}

impl RunnerConfig {
    /// Where the files a turn writes for its agent go
    /// ([`crate::turn_files`]): under the state directory when there is one.
    pub fn turn_files_dir(&self) -> PathBuf {
        crate::turn_files::under(self.state_dir.as_deref())
    }

    /// Where what outlives a turn but is no session state is kept — the
    /// sessions' "always allow" rules: the state directory, or — a runner
    /// run without one — the user's default one.
    pub fn rules_dir(&self) -> Option<PathBuf> {
        self.state_dir
            .clone()
            .or_else(crate::state::home_default_state_dir)
    }
}

impl Default for RunnerConfig {
    fn default() -> Self {
        Self {
            hub_url: String::new(),
            token: String::new(),
            machine_id: String::new(),
            agent_spec: "claude".to_string(),
            agent_specs: Vec::new(),
            cwd: None,
            heartbeat_ms: DEFAULT_HEARTBEAT_MS,
            permissions: PermissionMode::default(),
            namespace: None,
            model: None,
            state_dir: None,
            spool_dir: None,
            spool_max_events: crate::spool::DEFAULT_SPOOL_MAX_EVENTS,
            spool_max_bytes: crate::spool::DEFAULT_SPOOL_MAX_BYTES,
            state_ttl_ms: crate::state::DEFAULT_STATE_TTL_MS,
            turn_timeout_ms: DEFAULT_TURN_TIMEOUT_MS,
            turn_stall_ms: DEFAULT_TURN_STALL_MS,
            stream_hold_ms: DEFAULT_STREAM_HOLD_MS,
            max_concurrent_turns: DEFAULT_MAX_CONCURRENT_TURNS,
            socket_write_wait_ms: DEFAULT_SOCKET_WRITE_WAIT_MS,
        }
    }
}

/// A hub that is reading takes a frame off the socket at once. One that has
/// taken none for this long is not there any more: the connection went
/// half-open — a NAT or a VPN dropped it without telling either end — and
/// the stack keeps retransmitting to it for about fifteen minutes before it
/// says so. On 2026-12-29 Host B's events reached the hub that
/// late, all at once: the runner's one loop was waiting in that write, and
/// its "hub silent for 45 s" watch could not fire from inside it.
pub const DEFAULT_SOCKET_WRITE_WAIT_MS: u64 = 20_000;

/// Default global concurrent turn limit.
pub const DEFAULT_MAX_CONCURRENT_TURNS: usize = 8;

fn env_u64_opt(name: &str, raw: &str) -> Result<u64, String> {
    raw.trim()
        .parse::<u64>()
        .map_err(|_| format!("invalid {name}: {raw}"))
}

/// Resolve the permission mode with precedence: CLI flag > env > default
/// (`defer`).
fn resolve_permissions(
    cli: Option<PermissionMode>,
    env_raw: Option<&str>,
) -> Result<PermissionMode, String> {
    if let Some(mode) = cli {
        return Ok(mode);
    }
    match env_raw {
        Some(raw) => raw
            .parse::<PermissionMode>()
            .map_err(|err| format!("invalid BERRY_RUNNER_PERMISSIONS: {err}")),
        None => Ok(PermissionMode::default()),
    }
}

impl RunnerConfig {
    /// Resolve configuration: explicit CLI args win, then environment
    /// variables, then stored auth (`auth.json` in the state dir), then
    /// defaults — from the process's environment.
    pub fn from_args(args: RunArgs) -> Result<Self, String> {
        Self::from_args_in(args, &|name: &str| std::env::var(name).ok())
    }

    /// [`Self::from_args`] with the environment handed in: every variable
    /// the runner reads is `env`'s to answer, so a configuration resolves
    /// the same whatever process resolves it.
    pub fn from_args_in(
        args: RunArgs,
        env: &dyn Fn(&str) -> Option<String>,
    ) -> Result<Self, String> {
        let env_nonempty = |name: &str| env(name).filter(|v| !v.trim().is_empty());
        let state_dir = crate::state::resolve_state_dir_with(args.state_dir.as_deref(), env);
        // Stored auth fallback only when the state dir is explicitly set or the
        // default `~/.berry-runner/auth.json` exists.
        let stored_auth =
            crate::state::resolve_state_dir_or_default_with(args.state_dir.as_deref(), env)
                .and_then(|dir| crate::auth::load_auth(&dir));
        let hub_url = args
            .hub
            .filter(|v| !v.trim().is_empty())
            .or_else(|| env_nonempty("BERRY_HUB_URL"))
            .or_else(|| stored_auth.as_ref().map(|a| a.hub_url.clone()))
            .ok_or_else(|| "missing --hub (or BERRY_HUB_URL)".to_string())?;
        let token = args
            .token
            .filter(|v| !v.trim().is_empty())
            .or_else(|| env_nonempty("BERRY_RUNNER_TOKEN"))
            .or_else(|| env_nonempty("BERRY_HUB_TOKEN"))
            .or_else(|| stored_auth.as_ref().map(|a| a.token.clone()))
            .ok_or_else(|| "missing --token (or BERRY_RUNNER_TOKEN)".to_string())?;
        let machine_id = crate::machine_id::resolve(
            args.machine_id.as_deref(),
            env_nonempty("BERRY_MACHINE_ID").as_deref(),
        )?;
        tracing::info!(
            machine_id = %machine_id.id,
            from = %machine_id.source.describe(),
            "machine id resolved"
        );
        let machine_id = machine_id.id;
        let agent_spec = args
            .agent
            .or_else(|| env_nonempty("BERRY_AGENT_SPEC"))
            .unwrap_or_else(|| "claude".to_string());
        let agent_specs = crate::registry::env_specs_in(env);
        let cwd = args
            .cwd
            .or_else(|| env_nonempty("BERRY_AGENT_CWD").map(PathBuf::from));
        let heartbeat_ms = match args.heartbeat_ms {
            Some(ms) => ms,
            None => match env_nonempty("BERRY_RUNNER_HEARTBEAT_MS") {
                Some(raw) => raw
                    .parse::<u64>()
                    .map_err(|_| format!("invalid BERRY_RUNNER_HEARTBEAT_MS: {raw}"))?,
                None => DEFAULT_HEARTBEAT_MS,
            },
        };
        let permissions = resolve_permissions(
            args.permissions,
            env_nonempty("BERRY_RUNNER_PERMISSIONS").as_deref(),
        )?;
        let namespace = args
            .namespace
            .map(|ns| ns.trim().to_string())
            .filter(|ns| !ns.is_empty())
            .or_else(|| env_nonempty("BERRY_RUNNER_NAMESPACE"));
        let model = args
            .model
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty())
            .or_else(|| env_nonempty("BERRY_RUNNER_MODEL"));
        let spool_dir = crate::spool::resolve_spool_dir_with(
            args.spool_dir.as_deref(),
            state_dir.as_deref(),
            env,
        );
        let spool_max_events = crate::spool::resolve_spool_max_events(
            env_nonempty(crate::spool::SPOOL_MAX_EVENTS_ENV).as_deref(),
        );
        let spool_max_bytes = crate::spool::resolve_spool_max_bytes(
            env_nonempty(crate::spool::SPOOL_MAX_BYTES_ENV).as_deref(),
        );
        let state_ttl_ms = match env_nonempty(crate::state::STATE_TTL_ENV) {
            Some(raw) => raw
                .trim()
                .parse::<i64>()
                .ok()
                .filter(|v| *v >= 0)
                .ok_or_else(|| format!("invalid {}: {raw}", crate::state::STATE_TTL_ENV))?,
            None => crate::state::DEFAULT_STATE_TTL_MS,
        };
        let turn_timeout_ms = match args.turn_timeout_ms {
            Some(ms) => ms,
            None => match env_nonempty(TURN_TIMEOUT_MS_ENV) {
                Some(raw) => env_u64_opt(TURN_TIMEOUT_MS_ENV, &raw)?,
                None => DEFAULT_TURN_TIMEOUT_MS,
            },
        };
        let turn_stall_ms = match args.turn_stall_ms {
            Some(ms) => ms,
            None => match env_nonempty(TURN_STALL_MS_ENV) {
                Some(raw) => env_u64_opt(TURN_STALL_MS_ENV, &raw)?,
                None => DEFAULT_TURN_STALL_MS,
            },
        };
        let stream_hold_ms = match args.stream_hold_ms {
            Some(ms) => ms,
            None => match env_nonempty(STREAM_HOLD_MS_ENV) {
                Some(raw) => env_u64_opt(STREAM_HOLD_MS_ENV, &raw)?,
                None => DEFAULT_STREAM_HOLD_MS,
            },
        };
        let max_concurrent_turns = match args.max_concurrent_turns {
            Some(n) => n,
            None => match env_nonempty(MAX_CONCURRENT_TURNS_ENV) {
                Some(raw) => raw
                    .trim()
                    .parse::<usize>()
                    .map_err(|_| format!("invalid {MAX_CONCURRENT_TURNS_ENV}: {raw}"))?,
                None => DEFAULT_MAX_CONCURRENT_TURNS,
            },
        };
        Ok(Self {
            hub_url,
            token,
            machine_id,
            agent_spec,
            agent_specs,
            cwd,
            heartbeat_ms,
            permissions,
            namespace,
            model,
            state_dir,
            spool_dir,
            spool_max_events,
            spool_max_bytes,
            state_ttl_ms,
            turn_timeout_ms,
            turn_stall_ms,
            stream_hold_ms,
            max_concurrent_turns,
            socket_write_wait_ms: DEFAULT_SOCKET_WRITE_WAIT_MS,
        })
    }
}

/// Env override for the per-turn timeout (ms; 0 = disabled).
pub const TURN_TIMEOUT_MS_ENV: &str = "BERRY_RUNNER_TURN_TIMEOUT_MS";
/// A turn is ended and its agent cancelled after this long unless configured
/// otherwise: a safety net for an agent that never says it is done. No turn of
/// a working agent is this long; a stuck one otherwise stays open until a
/// person cancels it.
pub const DEFAULT_TURN_TIMEOUT_MS: u64 = 4 * 60 * 60 * 1000;
/// Env override for the turn stall notice threshold (ms; 0 = disabled).
pub const TURN_STALL_MS_ENV: &str = "BERRY_RUNNER_TURN_STALL_MS";
/// D7 (Hub-Only Stall Authority): Hub's `turn_stall` watch (6 min / repeat 5 min)
/// is the single authoritative silence watchdog. Runner-side stall notices default
/// to off (`0`) to prevent dual notices; operators may still opt in via
/// `BERRY_RUNNER_TURN_STALL_MS`.
pub const DEFAULT_TURN_STALL_MS: u64 = 0;

/// Env override for how long a stream's pieces are held to leave as one
/// event (ms; 0 = off).
pub const STREAM_HOLD_MS_ENV: &str = "BERRY_RUNNER_STREAM_HOLD_MS";
/// [`crate::stream_hold::STREAM_HOLD`] in milliseconds.
pub const DEFAULT_STREAM_HOLD_MS: u64 = crate::stream_hold::STREAM_HOLD.as_millis() as u64;
/// Env override for the global concurrent-turn limit (0 = unlimited).
pub const MAX_CONCURRENT_TURNS_ENV: &str = "BERRY_RUNNER_MAX_CONCURRENT_TURNS";
/// Env override for the default model.
pub const MODEL_ENV: &str = "BERRY_RUNNER_MODEL";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_mode_parsing() {
        assert_eq!(
            "auto".parse::<PermissionMode>().unwrap(),
            PermissionMode::Auto
        );
        assert_eq!(
            "defer".parse::<PermissionMode>().unwrap(),
            PermissionMode::Defer
        );
        assert_eq!(
            " Defer ".parse::<PermissionMode>().unwrap(),
            PermissionMode::Defer
        );
        assert!("bogus".parse::<PermissionMode>().is_err());
        assert_eq!(PermissionMode::default(), PermissionMode::Defer);
    }

    #[test]
    fn permissions_precedence_cli_over_env_over_default() {
        assert_eq!(
            resolve_permissions(None, None).unwrap(),
            PermissionMode::Defer
        );
        assert_eq!(
            resolve_permissions(None, Some("auto")).unwrap(),
            PermissionMode::Auto
        );
        assert_eq!(
            resolve_permissions(Some(PermissionMode::Defer), Some("auto")).unwrap(),
            PermissionMode::Defer
        );
        assert_eq!(
            resolve_permissions(Some(PermissionMode::Auto), Some("defer")).unwrap(),
            PermissionMode::Auto
        );
        assert!(resolve_permissions(None, Some("nope")).is_err());
    }

    #[test]
    fn resolve_hub_urls_preserves_primary_and_deduplicates_fallbacks() {
        assert_eq!(
            resolve_hub_urls(
                "https://primary.example",
                Some(
                    " https://backup1.example , https://primary.example ; https://backup2.example "
                )
            ),
            vec![
                "https://primary.example".to_string(),
                "https://backup1.example".to_string(),
                "https://backup2.example".to_string(),
            ]
        );
        assert_eq!(
            resolve_hub_urls("https://only.example", None),
            vec!["https://only.example".to_string()]
        );
    }

    #[test]
    fn resolve_workspace_roots_deduplicates_env_and_falls_back_to_cwd() {
        assert_eq!(
            resolve_workspace_roots(
                Some(" /code/a , /code/b ; /code/a "),
                Some(std::path::Path::new("/fallback"))
            ),
            vec!["/code/a".to_string(), "/code/b".to_string()]
        );
        assert_eq!(
            resolve_workspace_roots(None, Some(std::path::Path::new("/workspace"))),
            vec!["/workspace".to_string()]
        );
    }
}
