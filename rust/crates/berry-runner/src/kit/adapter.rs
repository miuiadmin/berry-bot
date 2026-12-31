//! Agent adapter abstraction + adapter spec parsing.

use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use berry_protocol::{BerryEventPayload, Channel};
use futures_util::future::BoxFuture;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::acp::AcpAdapter;
use crate::claude::ClaudeAdapter;
use crate::codex::CodexAdapter;
use crate::commands::{SessionConfigState, TrackedGoal};
use crate::config::PermissionMode;
use crate::permission::PermissionBroker;
use crate::pi::PiAdapter;
use crate::question::QuestionBroker;

/// Per-turn context handed to an adapter.
#[derive(Debug, Clone)]
pub struct TurnContext {
    pub session_id: String,
    pub turn_id: String,
    pub cwd: Option<PathBuf>,
    pub cancel: CancellationToken,
    /// Shared pending-permission table. Adapters in `defer` mode register a
    /// waiter here and the hub connection resolves it.
    pub permissions: Option<Arc<PermissionBroker>>,
    /// Shared pending-question table. ACP adapters register a waiter for each
    /// agent elicitation/question and the hub connection resolves it via
    /// `hub.command.respond_question`.
    pub questions: Option<Arc<QuestionBroker>>,
    /// Snapshot of the session's configured modes at turn start (from
    /// `hub.command.session_config`). Adapters map this onto their own mode
    /// surface on a best-effort basis; unsupported mappings are logged and
    /// never fail the turn.
    pub session_config: SessionConfigState,
    /// The prompt's attachments as they are on this machine for the turn
    /// (`attachments.rs`): the agent is told of them by path, and an ACP
    /// agent that takes images is given them as content blocks.
    pub attachments: Vec<crate::attachments::PromptAttachment>,
    /// The conversation the hub states before the prompt (`history.rs`): the
    /// turns a session kept before the agent begins a native session of its
    /// own. Empty when the agent resumes its own session.
    pub history: Vec<berry_protocol::PromptHistory>,
    /// Snapshot of the runner-tracked goal at turn start (from
    /// `hub.command.goal` or provider goal events). Codex replays it through
    /// `thread/goal/set` on the new thread; other adapters ignore it.
    pub goal: Option<TrackedGoal>,
    /// H-08: the native agent session id to resume this session on (Claude
    /// `--resume`, ACP `session/resume` or `session/load`, Codex
    /// `thread/resume`, Pi `--session`): the one the hub keeps for the
    /// session, else the one this runner kept. `None` starts a fresh native
    /// session.
    pub native_session_id: Option<String>,
    /// H-08: how an adapter that learns a native session id *before* it sends
    /// the session's message hands it up and waits for the hub to say it is
    /// on record; absent when the hub already keeps this session's id (it
    /// stated it with the prompt), or when the runner has no one to ask.
    pub bind_native_session: Option<NativeSessionBinder>,
    /// H-12: how an adapter tells the hub which reasoning effort a turn
    /// really ran with, when the agent could not be given the one the session
    /// asked for (dsh clamps `max` to the model's highest). Absent when the
    /// runner has no one to tell.
    pub report_effort: Option<EffortReporter>,
    /// H-12: effective model override for this turn (session override, else
    /// runner `--model`/`BERRY_RUNNER_MODEL`).
    pub model: Option<String>,
    /// H-12: effective reasoning effort override (runner-local extension).
    pub reasoning_effort: Option<String>,
    /// E-08: how the hub said the agent reaches the session's model this
    /// turn, and the session's relay token for the gateways it reaches
    /// through the hub. Adapters that take a model gateway use it
    /// (`crate::model_launch`); the others ignore it.
    pub model_launch: Option<berry_protocol::ModelLaunchPlan>,
    pub relay: Option<berry_protocol::RelayGrant>,
    /// G-05: the bot whose home chat this session is, with the token its
    /// tools call the hub with; `None` for an ordinary session.
    pub bot: Option<berry_protocol::BotLaunch>,
    /// B-07: the session's own tools as the hub stated them with the prompt
    /// — `change_title` and the token it calls the hub with — for an agent
    /// without a title of its own; `None` for a bot's home chat and for an
    /// agent that renames itself.
    pub tools: Option<berry_protocol::SessionTools>,
    /// The session's git worktree, as the hub stated it with the prompt
    /// (`PromptSession.worktree`); adapters export the legacy
    /// `BERRY_WORKTREE_*` variables into the agent's environment when set.
    pub worktree: Option<berry_protocol::WorktreeInfo>,
    /// H-16: child-process tracker used by adapters to record spawned agent
    /// pids for orphan cleanup.
    pub processes: Option<Arc<crate::process::ProcessTracker>>,
    /// Where the files of this turn for its agent are written — Claude
    /// Code's settings file, dsh's overlay and bridges: fresh per turn and
    /// gone when it is over, outside every session's working directory
    /// ([`crate::turn_files`]).
    pub turn_files_dir: PathBuf,
    /// Adapter-owned scratch kept in the session's persisted state: read at
    /// turn start, written back so it survives turns and runner restarts
    /// (Claude's cumulative-usage baseline, MF-04).
    pub scratch: Option<AdapterScratch>,
}

/// Adapter-owned scratch the runner keeps in the session's persisted state
/// (`TurnRunner::persist_state`). A cheap cloneable view over the runner's
/// map: `get` reads, `set` writes (the runner persists at turn end).
type ScratchGetter = Arc<dyn Fn(&str) -> Option<serde_json::Value> + Send + Sync>;
type ScratchSetter = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

#[derive(Clone)]
pub struct AdapterScratch {
    get_fn: ScratchGetter,
    set_fn: ScratchSetter,
}

impl std::fmt::Debug for AdapterScratch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AdapterScratch")
    }
}

impl AdapterScratch {
    pub fn new(
        get_fn: impl Fn(&str) -> Option<serde_json::Value> + Send + Sync + 'static,
        set_fn: impl Fn(&str, serde_json::Value) + Send + Sync + 'static,
    ) -> Self {
        Self {
            get_fn: Arc::new(get_fn),
            set_fn: Arc::new(set_fn),
        }
    }

    pub fn get(&self, key: &str) -> Option<serde_json::Value> {
        (self.get_fn)(key)
    }

    pub fn set(&self, key: &str, value: serde_json::Value) {
        (self.set_fn)(key, value);
    }
}

/// Hands the agent's own session id of a session up to the hub and waits
/// until the hub says it is on record (H-08): a message is never sent on a
/// native session that could not be recorded, for then the next turn could
/// not resume it. `Err` says why it could not be recorded.
#[derive(Clone)]
pub struct NativeSessionBinder(
    Arc<dyn Fn(String) -> BoxFuture<'static, Result<(), String>> + Send + Sync>,
);

impl std::fmt::Debug for NativeSessionBinder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("NativeSessionBinder")
    }
}

impl NativeSessionBinder {
    pub fn new<F>(bind: F) -> Self
    where
        F: Fn(String) -> BoxFuture<'static, Result<(), String>> + Send + Sync + 'static,
    {
        Self(Arc::new(bind))
    }

    /// Hand `native_session_id` up for the session of the turn.
    pub async fn bind(&self, native_session_id: String) -> Result<(), String> {
        (self.0)(native_session_id).await
    }
}

/// Tells the hub the reasoning effort a turn ran with, so that the session
/// shows the one that took and not the one that was refused (H-12). `Err`
/// says why the hub could not be told.
#[derive(Clone)]
pub struct EffortReporter(
    Arc<dyn Fn(String) -> BoxFuture<'static, Result<(), String>> + Send + Sync>,
);

impl std::fmt::Debug for EffortReporter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("EffortReporter")
    }
}

impl EffortReporter {
    pub fn new<F>(report: F) -> Self
    where
        F: Fn(String) -> BoxFuture<'static, Result<(), String>> + Send + Sync + 'static,
    {
        Self(Arc::new(report))
    }

    /// Tell the hub the session ran with `effort`.
    pub async fn report(&self, effort: String) -> Result<(), String> {
        (self.0)(effort).await
    }
}

impl TurnContext {
    /// Record a spawned agent child pid (H-16 orphan tracking). No-op when no
    /// state directory is configured.
    pub fn register_child_named(&self, pid: Option<u32>, agent: &str) {
        if let (Some(pid), Some(tracker)) = (pid, self.processes.as_ref()) {
            tracker.track(pid, &self.session_id, agent, &self.turn_id);
        }
    }

    /// Remove a child pid record after the child exited.
    pub fn unregister_child(&self, pid: Option<u32>) {
        if let (Some(pid), Some(tracker)) = (pid, self.processes.as_ref()) {
            tracker.untrack(pid);
        }
    }
}

/// One observable occurrence produced by an adapter. The runner fills the
/// envelope (`event_id`, `session_id`, `turn_id`, `timestamp`, `source_seq`,
/// `source`, `channel`, `origin`).
#[derive(Debug, Clone)]
pub struct AdapterEvent {
    pub payload: BerryEventPayload,
    pub native_item_id: Option<String>,
    pub native_turn_id: Option<String>,
    pub channel: Option<Channel>,
    /// Subagent attribution: set on events produced inside a subagent
    /// (Claude sidechain `parent_tool_use_id`, Codex child thread, ...).
    pub agent_id: Option<String>,
    pub parent_agent_id: Option<String>,
    /// H-08: native agent session id learned for this turn, stamped onto
    /// `BerryEvent.source.nativeSessionId` and persisted by the runner.
    pub native_session_id: Option<String>,
    /// Native frame/event name that produced this event (`system/init`,
    /// `item/completed`, `session/update:tool_call`, ...).
    pub native_type: Option<String>,
    /// Native event time (epoch ms) when the frame carries one; the runner
    /// otherwise stamps `now_ms()`.
    pub timestamp: Option<i64>,
    /// Native sub-kind phase (Codex agentMessage `commentary`/`final_answer`).
    pub phase: Option<String>,
    /// Native relationship to another event (`parentEventId`), e.g. a tool
    /// result's call, a permission's tool call.
    pub parent_event_id: Option<String>,
    pub correlation_id: Option<String>,
    pub model: Option<String>,
    pub provider: Option<String>,
}

impl AdapterEvent {
    pub fn new(payload: BerryEventPayload) -> Self {
        Self {
            payload,
            native_item_id: None,
            native_turn_id: None,
            channel: None,
            agent_id: None,
            parent_agent_id: None,
            native_session_id: None,
            native_type: None,
            timestamp: None,
            phase: None,
            parent_event_id: None,
            correlation_id: None,
            model: None,
            provider: None,
        }
    }

    pub fn with_item(mut self, item: impl Into<String>) -> Self {
        self.native_item_id = Some(item.into());
        self
    }

    pub fn with_channel(mut self, channel: Channel) -> Self {
        self.channel = Some(channel);
        self
    }

    /// Attribute this event to a subagent (source.agent_id/parent_agent_id).
    pub fn with_agent(mut self, agent_id: Option<String>, parent_agent_id: Option<String>) -> Self {
        self.agent_id = agent_id;
        self.parent_agent_id = parent_agent_id;
        self
    }

    pub fn with_native_session_id(mut self, native_session_id: Option<String>) -> Self {
        self.native_session_id = native_session_id;
        self
    }

    /// Native frame/event name for provenance (`system/init`, ...).
    pub fn with_native_type(mut self, native_type: impl Into<String>) -> Self {
        self.native_type = Some(native_type.into());
        self
    }

    /// Native event timestamp (epoch ms).
    pub fn with_timestamp(mut self, timestamp: i64) -> Self {
        self.timestamp = Some(timestamp);
        self
    }

    pub fn with_phase(mut self, phase: impl Into<String>) -> Self {
        self.phase = Some(phase.into());
        self
    }

    pub fn with_correlation(mut self, correlation_id: impl Into<String>) -> Self {
        self.correlation_id = Some(correlation_id.into());
        self
    }

    pub fn with_model(mut self, model: impl Into<String>) -> Self {
        self.model = Some(model.into());
        self
    }
}

/// Cloneable adapter event sender that stamps every event with the native
/// agent session id known so far (H-08). Adapters call
/// [`EventSink::set_native_session_id`] once they learn the agent's session id
/// (ACP `session/new|load`, Claude `system/init`, Codex `thread/start|resume`,
/// Pi `get_state`).
#[derive(Clone)]
pub struct EventSink {
    tx: mpsc::UnboundedSender<AdapterEvent>,
    native_session_id: Arc<std::sync::Mutex<Option<String>>>,
    /// When set, events go synchronously to whichever turn is attached; a
    /// kept warm process reuses this sink across turns without a queue.
    redirect: Option<Arc<std::sync::Mutex<EventRedirect>>>,
}

/// Where a persistent sink's events go now, and the durable-status events
/// (notices, background/compaction/subagent goals) that arrived while no turn
/// was attached — flushed when the next turn starts.
pub struct EventRedirect {
    target: Option<EventSink>,
    pending: Vec<AdapterEvent>,
}

impl EventRedirect {
    pub fn new(target: Option<EventSink>) -> Self {
        Self {
            target,
            pending: Vec::new(),
        }
    }

    pub fn attach(&mut self, target: EventSink) {
        self.target = Some(target.clone());
        for event in self.pending.drain(..) {
            target.send(event);
        }
    }

    pub fn detach(&mut self) {
        self.target = None;
    }

    pub fn clear(&mut self) {
        self.target = None;
        self.pending.clear();
    }
}

/// Whether an event said while a warm process is idle should wait for the
/// next turn: durable status, never a live answer delta or tool frame.
fn keep_while_idle(payload: &BerryEventPayload) -> bool {
    payload.durable_while_idle()
}

impl EventSink {
    pub fn new(tx: mpsc::UnboundedSender<AdapterEvent>) -> Self {
        Self {
            tx,
            native_session_id: Arc::new(std::sync::Mutex::new(None)),
            redirect: None,
        }
    }

    /// A sink whose current destination can be swapped between turns.
    pub fn redirected(target: Arc<std::sync::Mutex<EventRedirect>>) -> Self {
        let (tx, _unused) = mpsc::unbounded_channel();
        Self {
            tx,
            native_session_id: Arc::new(std::sync::Mutex::new(None)),
            redirect: Some(target),
        }
    }

    /// Record the native session id; subsequent events carry it.
    pub fn set_native_session_id(&self, id: impl Into<String>) {
        let id = id.into();
        let id = id.trim();
        if !id.is_empty() {
            *crate::util::lock_or_recover(&self.native_session_id) = Some(id.to_string());
        }
    }

    pub fn native_session_id(&self) -> Option<String> {
        crate::util::lock_or_recover(&self.native_session_id).clone()
    }

    /// Send one adapter event (stamped with the known native session id).
    /// Returns `false` when the receiver (the turn) has already closed.
    pub fn send(&self, mut event: AdapterEvent) -> bool {
        if let Some(redirect) = &self.redirect {
            if event.native_session_id.is_none() {
                event.native_session_id = self.native_session_id();
            }
            let mut redirect = crate::util::lock_or_recover(redirect);
            if let Some(target) = redirect.target.clone() {
                return target.send(event);
            }
            if keep_while_idle(&event.payload) {
                if redirect.pending.len() >= 256 {
                    redirect.pending.remove(0);
                }
                redirect.pending.push(event);
            }
            return false;
        }
        if event.native_session_id.is_none() {
            event.native_session_id = self.native_session_id();
        }
        self.tx.send(event).is_ok()
    }
}

/// Normalized outcome of one turn.
#[derive(Debug, Clone, Default)]
pub struct AdapterOutcome {
    /// `completed` | `failed` | `cancelled`
    pub outcome: String,
    pub stop_reason: Option<String>,
    pub num_turns: Option<u32>,
    pub error: Option<String>,
}

impl AdapterOutcome {
    pub fn completed(stop_reason: Option<String>) -> Self {
        Self {
            outcome: "completed".into(),
            stop_reason,
            num_turns: None,
            error: None,
        }
    }

    pub fn cancelled(stop_reason: Option<String>) -> Self {
        Self {
            outcome: "cancelled".into(),
            stop_reason,
            num_turns: None,
            error: None,
        }
    }

    pub fn failed(error: impl Into<String>) -> Self {
        Self {
            outcome: "failed".into(),
            stop_reason: None,
            num_turns: None,
            error: Some(error.into()),
        }
    }
}

#[async_trait]
pub trait AgentAdapter: Send + Sync {
    fn name(&self) -> &'static str;
    /// Concrete backend identity for `source.backend` (`claude-stream-json`,
    /// `codex-app-server`, `dsh-acp`, `pi-rpc`, ...). Defaults to `name`.
    fn backend(&self) -> &'static str {
        self.name()
    }
    /// Forget anything cached for a session the hub dropped.
    fn forget_session(&self, _session_id: &str) {}
    /// Sessions this adapter still has a background task running for, even
    /// with no turn on them (a warm process keeps its jobs across turns).
    /// The hub keeps those sessions' background tasks alive across a
    /// reconnect when the runner's hello names them.
    fn background_sessions(&self) -> Vec<String> {
        Vec::new()
    }
    /// Put a prompt into the running turn's next step (DSH's `agent.steer`).
    /// Err with a reason when this adapter has no live steer channel; the hub
    /// then falls back to cancelling and starting a new turn.
    async fn steer(&self, _session_id: &str, _prompt: &str) -> Result<(), String> {
        Err("steering is not supported by this adapter".to_string())
    }
    async fn run_turn(
        &self,
        ctx: TurnContext,
        prompt: String,
        events: mpsc::UnboundedSender<AdapterEvent>,
    ) -> AdapterOutcome;
}

/// Default channel for a payload when the adapter does not override it.
///
/// - message / thinking / tool / plan / usage -> `Transcript`
/// - turn.* / goal (except `goal.command`) / session.mode -> `State`
/// - permission / question / goal.command -> `Control`
pub fn default_channel(payload: &BerryEventPayload) -> Channel {
    payload.default_channel()
}

/// Parse an agent spec into a boxed adapter using the default permission
/// mode (`defer`).
///
/// Supported specs:
/// - `acp:<command> [args...]` — ACP JSON-RPC agent over stdio (whitespace split)
/// - `mock:<path> [args...]` — alias of `acp:<path> ...`
/// - `<flavor>` — declarative ACP flavor from [`crate::flavors`] (e.g. `dsh`,
///   `cursor`, `opencode`, `kimi`, `hermes`, `grok`, `zcode`, `copilot`, `agy`)
/// - `<flavor>:<command> [args...]` — flavor env with a full argv override
/// - `<flavor> [extra args...]` — flavor default argv plus extra args
/// - `claude` — Claude Code CLI stream-json (`BERRY_CLAUDE_PATH` overrides binary)
/// - `codex` / `codex:<command> [args...]` — Codex app-server over JSONL stdio
///   (`BERRY_CODEX_APP_SERVER_BIN` overrides the default `codex` binary)
/// - `pi` / `pi:<command> [args...]` — Pi RPC JSONL over stdio
///   (`BERRY_PI_PATH` / `BERRY_PI_COMMAND` override the default `pi` binary)
///
/// Flavor adapters report `name() == <flavor key>` (so `event.source.agent`
/// is the flavor key, e.g. `dsh`); raw `acp:`/`mock:` specs stay `acp`.
pub fn adapters_from_spec(spec: &str) -> Result<Box<dyn AgentAdapter>, String> {
    adapters_from_spec_with_permissions(spec, PermissionMode::default())
}

/// Like [`adapters_from_spec`] but with an explicit ACP permission mode.
pub fn adapters_from_spec_with_permissions(
    spec: &str,
    permissions: PermissionMode,
) -> Result<Box<dyn AgentAdapter>, String> {
    let spec = spec.trim();
    if spec.is_empty() {
        return Err("empty agent spec".into());
    }
    if let Some(rest) = spec.strip_prefix("acp:") {
        let parts = split_command(rest)?;
        return Ok(Box::new(AcpAdapter::with_permission_mode(
            parts,
            permissions,
        )));
    }
    if let Some(rest) = spec.strip_prefix("mock:") {
        let parts = split_command(rest)?;
        return Ok(Box::new(AcpAdapter::with_permission_mode(
            parts,
            permissions,
        )));
    }
    if spec == "claude" || spec.starts_with("claude ") || spec.starts_with("claude:") {
        return Ok(Box::new(
            ClaudeAdapter::from_spec(spec).with_permission_mode(permissions),
        ));
    }
    if spec == "codex" || spec.starts_with("codex ") || spec.starts_with("codex:") {
        return Ok(Box::new(CodexAdapter::from_spec(spec)?));
    }
    if spec == "pi" || spec.starts_with("pi ") || spec.starts_with("pi:") {
        return Ok(Box::new(PiAdapter::from_spec(spec)?));
    }
    if let Some(parsed) = crate::flavors::match_flavor_spec(spec) {
        let (flavor, argv) = parsed?;
        let adapter = AcpAdapter::with_permission_mode(argv, permissions).with_flavor(flavor.key);
        return Ok(Box::new(adapter));
    }
    Err(format!("unknown agent spec: {spec}"))
}

/// The agent a spec serves: the name a session's `agent` must carry for this
/// runner to be given it. A runner process runs one adapter, so it offers
/// exactly one agent — `mock:…` serves `mock`, `acp:…` serves `acp`, `claude`,
/// `codex` and `pi` (with or without a command) serve their own name, and a
/// flavor serves its key. `None` for a spec that is none of these; such a
/// runner offers nothing in particular and fails on its first turn instead.
pub fn agent_of_spec(spec: &str) -> Option<&str> {
    let spec = spec.trim();
    if let Some(rest) = spec.strip_prefix("acp:")
        && !rest.trim().is_empty()
    {
        return Some("acp");
    }
    if let Some(rest) = spec.strip_prefix("mock:")
        && !rest.trim().is_empty()
    {
        return Some("mock");
    }
    for name in ["claude", "codex", "pi"] {
        if spec == name
            || spec.starts_with(&format!("{name} "))
            || spec.starts_with(&format!("{name}:"))
        {
            return Some(name);
        }
    }
    match crate::flavors::match_flavor_spec(spec)? {
        Ok((flavor, _)) => Some(flavor.key),
        Err(_) => None,
    }
}

fn split_command(rest: &str) -> Result<Vec<String>, String> {
    let parts: Vec<String> = rest.split_whitespace().map(|s| s.to_string()).collect();
    if parts.is_empty() {
        return Err("agent spec is missing a command after prefix".into());
    }
    Ok(parts)
}

#[cfg(test)]
mod spec_agent_tests {
    use super::agent_of_spec;

    #[test]
    fn a_spec_serves_exactly_the_agent_it_names() {
        assert_eq!(
            agent_of_spec("mock:/bin/mock-agent --delay-ms 150"),
            Some("mock")
        );
        assert_eq!(agent_of_spec("acp:/bin/agent --profile x"), Some("acp"));
        assert_eq!(agent_of_spec("claude"), Some("claude"));
        assert_eq!(agent_of_spec(" claude --model m "), Some("claude"));
        assert_eq!(agent_of_spec("claude:/bin/claude"), Some("claude"));
        assert_eq!(agent_of_spec("codex"), Some("codex"));
        assert_eq!(agent_of_spec("codex:/bin/mock-codex"), Some("codex"));
        assert_eq!(agent_of_spec("pi:/bin/mock-pi"), Some("pi"));
        assert_eq!(agent_of_spec("dsh"), Some("dsh"));
        assert_eq!(agent_of_spec("dsh --profile acp"), Some("dsh"));
        assert_eq!(agent_of_spec("berry"), Some("berry"));
        assert_eq!(agent_of_spec("cursor:/bin/cursor acp"), Some("cursor"));
    }

    #[test]
    fn a_spec_that_is_no_agent_serves_none() {
        assert_eq!(agent_of_spec(""), None);
        assert_eq!(agent_of_spec("claudeish"), None);
        assert_eq!(agent_of_spec("mock:"), None);
        assert_eq!(agent_of_spec("dsh:"), None);
        assert_eq!(agent_of_spec("unknown-agent"), None);
        assert_eq!(agent_of_spec("/usr/local/bin/agent"), None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_channels() {
        let p = BerryEventPayload::MessageDelta {
            stream: berry_protocol::StreamRef::text("s"),
            offset: 0,
            delta: "x".into(),
            revision: None,
        };
        assert_eq!(default_channel(&p), Channel::Transcript);
        let p = BerryEventPayload::TurnStarted {
            trigger: None,
            started_modes: None,
            model: None,
            attempt: None,
        };
        assert_eq!(default_channel(&p), Channel::State);
        let p = BerryEventPayload::PermissionResolved {
            request_id: "r".into(),
            option_id: None,
            outcome: "denied".into(),
            resolved_by: None,
        };
        assert_eq!(default_channel(&p), Channel::Control);
    }

    #[test]
    fn spec_parsing() {
        assert_eq!(
            adapters_from_spec("acp:foo --bar baz").unwrap().name(),
            "acp"
        );
        assert_eq!(
            adapters_from_spec("mock:/bin/echo hi").unwrap().name(),
            "acp"
        );
        assert_eq!(adapters_from_spec("claude").unwrap().name(), "claude");
        assert_eq!(adapters_from_spec("codex").unwrap().name(), "codex");
        assert_eq!(
            adapters_from_spec("codex:/bin/fake --flag").unwrap().name(),
            "codex"
        );
        assert!(adapters_from_spec("codex:").is_err());
        assert_eq!(adapters_from_spec("pi").unwrap().name(), "pi");
        assert_eq!(
            adapters_from_spec("pi:/bin/fake --flag").unwrap().name(),
            "pi"
        );
        assert!(adapters_from_spec("pi:").is_err());
        // Declarative ACP flavors: name() is the flavor key.
        assert_eq!(adapters_from_spec("dsh").unwrap().name(), "dsh");
        assert_eq!(
            adapters_from_spec("cursor:/bin/fake acp").unwrap().name(),
            "cursor"
        );
        assert!(adapters_from_spec("dsh:").is_err());
        assert!(adapters_from_spec("").is_err());
        assert!(adapters_from_spec("acp:").is_err());
        assert!(adapters_from_spec("unknown-thing").is_err());
    }
}
