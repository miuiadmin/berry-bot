//! Per-session turn runner: drives an [`AgentAdapter`] for one prompt and
//! stamps every emitted event with the unified `BerryEvent` envelope.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use berry_protocol::{
    BERRY_EVENT_SCHEMA_VERSION, BerryEvent, BerryEventPayload, ErrorRecord, EventIdInput,
    EventSource, GoalStatus, Origin, RpcError, SourceKind, derive_event_id,
};
use tokio::sync::mpsc;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::adapter::{
    AdapterEvent, AdapterOutcome, AgentAdapter, EffortReporter, NativeSessionBinder, TurnContext,
    default_channel,
};
use crate::commands::{
    PlanApplyOutcome, SessionConfigState, SessionRuntimeState, TrackedGoal, ValidatedGoalCommand,
    ValidatedPlanResponse, prompt_with_plan_feedback,
};
use crate::permission::PermissionBroker;
use crate::process::ProcessTracker;
use crate::question::QuestionBroker;
use crate::state::{PersistedGoal, SessionState, StateStore};
use crate::turn_notices::{stall_due, stall_wait};
use crate::util::lock_or_recover;

/// Default maximum number of turn-stall notices emitted per turn.
pub const DEFAULT_STALL_MAX_NOTICES: usize = crate::turn_notices::STALL_MAX_NOTICES;

/// A line the runner says itself, kept in the conversation ([`crate::turn_notices`]).
fn said_line(code: &'static str, severity: &'static str, message: String) -> AdapterEvent {
    AdapterEvent::new(BerryEventPayload::Notice {
        severity: Some(severity.into()),
        title: None,
        description: None,
        message: Some(message),
        code: Some(code.into()),
        source: Some("runner".into()),
        data: None,
        in_transcript: Some(true),
    })
}

/// Wall-clock milliseconds since the Unix epoch.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// This runner process's own life, told apart from every earlier one.
///
/// A restarted runner numbers a session's turns again from `turn_1`, and an
/// event's id is derived from what the event is about — its turn's id among
/// it. Without a part that changes with the process, the `turn.started` and
/// `turn.ended` of the new life's first turns would carry the ids of turns
/// long over, and the hub, which keeps each id once, would drop them: the
/// session would look mid-turn for ever, and no prompt of it be taken.
/// Within one life the ids stay deterministic, so a resent event is still
/// recognised as the same event.
pub(crate) fn incarnation() -> &'static str {
    static INCARNATION: OnceLock<String> = OnceLock::new();
    INCARNATION.get_or_init(|| format!("{}-{}", std::process::id(), now_ms()))
}

/// Owns one session's adapter and monotonic counters.
/// Default `correlationId` for payload families tied to a native entity.
pub fn default_correlation(payload: &BerryEventPayload) -> Option<String> {
    use BerryEventPayload::*;
    match payload {
        ToolStarted { tool }
        | ToolUpdated { tool }
        | ToolOutput { tool }
        | ToolDiff { tool }
        | ToolCompleted { tool }
        | ToolFailed { tool }
        | ToolCancelled { tool } => Some(tool.call_id.clone()),
        PermissionRequested { request } => request.tool_call_id.clone(),
        QuestionRequested { question } => question.tool_call_id.clone(),
        SubagentStarted { subagent }
        | SubagentUpdated { subagent }
        | SubagentCompleted { subagent }
        | SubagentFailed { subagent }
        | SubagentCancelled { subagent } => subagent.tool_call_id.clone(),
        _ => None,
    }
}

pub struct TurnRunner {
    session_id: String,
    adapter: Arc<dyn AgentAdapter>,
    /// The agent the session runs on, as the hub names it. Usually the
    /// adapter's own name; a `mock:` spec is an ACP adapter serving `mock`.
    agent: String,
    permissions: Option<Arc<PermissionBroker>>,
    questions: Option<Arc<QuestionBroker>>,
    /// `source_seq`: session-level, starts at 1, increments per event.
    source_seq: AtomicI64,
    turn_counter: AtomicU64,
    /// This process's life ([`incarnation`]), told apart in every event id.
    incarnation: String,
    /// Turn ids the hub assigned (unique across the session's log and every
    /// runner life). Their event ids are derived from the id itself; a local
    /// fallback turn keeps the runner life in its id.
    hub_turns: Mutex<HashSet<String>>,
    /// Runner-side per-session state driven by hub commands (`session_config`,
    /// `goal`, `plan_response`) and folded provider goal/plan events.
    runtime: Mutex<SessionRuntimeState>,
    /// H-08: persisted native session id (resume) cache.
    native_session_id: Mutex<Option<String>>,
    /// Adapter-owned scratch persisted in the session state (see
    /// `AdapterScratch`).
    adapter_scratch: Arc<Mutex<std::collections::BTreeMap<String, serde_json::Value>>>,
    /// H-08: optional persistent state store.
    state: Option<Arc<StateStore>>,
    /// H-12: runner-wide default model (`--model` / `BERRY_RUNNER_MODEL`).
    default_model: Option<String>,
    /// H-16: per-turn timeout (`None` = disabled).
    turn_timeout: Option<Duration>,
    /// H-16: turn-stall notice threshold (`None` = disabled); on by default.
    turn_stall: Option<Duration>,
    /// How often a silence is said again after its first notice.
    stall_repeat: Duration,
    /// How long the pieces of one stream are held to leave as one event
    /// (`ZERO` = off; the runner's config sets it — [`Self::with_stream_hold`]).
    stream_hold: Duration,
    stall_max_notices: usize,
    /// H-16: child process tracker.
    processes: Option<Arc<ProcessTracker>>,
    /// Where the files of a turn for its agent are written
    /// ([`crate::turn_files`]): the runner's state, or this user's
    /// temporary directory for a turn run on its own.
    turn_files_dir: PathBuf,
    /// H-08: how a native session id is handed up to the hub, which keeps it
    /// for the session and answers (`runner.session.state`).
    native_session_binder: Option<NativeSessionBinder>,
    /// H-12: how the effort a turn really ran with is told to the hub.
    effort_reporter: Option<EffortReporter>,
    /// H-08: this session's hand-ups of its native id — one at a time — and
    /// whether the hub keeps the id.
    native_hand_up: NativeHandUp,
}

/// The hub's answer to a hand-up of a native session id.
type NativeAnswer = Result<(), String>;

/// What a session asking to hand its native id up finds (H-08).
enum HandUp {
    /// The hub keeps the id: nothing to hand up.
    Bound,
    /// Another hand-up of this session is on its way: its answer, when it comes.
    OnItsWay(watch::Receiver<Option<NativeAnswer>>),
    /// This call's to make, and the channel its answer goes out on.
    ToMake(watch::Sender<Option<NativeAnswer>>),
}

/// A session's hand-ups of its native id to the hub (H-08): one at a time.
/// The hub keeps an id it was handed (it said so with a prompt, or it took a
/// hand-up), and a session whose hand-up was refused hands it up again.
#[derive(Clone, Default)]
struct NativeHandUp {
    bound: Arc<AtomicBool>,
    /// The hand-up under way and the channel its answer goes out on.
    under_way: Arc<Mutex<Option<watch::Sender<Option<NativeAnswer>>>>>,
}

impl NativeHandUp {
    fn is_bound(&self) -> bool {
        self.bound.load(Ordering::SeqCst)
    }

    fn mark_bound(&self) {
        self.bound.store(true, Ordering::SeqCst);
    }

    fn mark_unbound(&self) {
        self.bound.store(false, Ordering::SeqCst);
    }

    /// Look at the session's hand-ups: the hub has the id, or one is on its
    /// way, or this call's to make — claimed here, in one step, so that two
    /// calls never both find it free.
    fn claim(&self) -> HandUp {
        let mut under_way = lock_or_recover(&self.under_way);
        if self.is_bound() {
            return HandUp::Bound;
        }
        match under_way.as_ref() {
            Some(sender) => HandUp::OnItsWay(sender.subscribe()),
            None => {
                let (sender, _) = watch::channel(None);
                *under_way = Some(sender.clone());
                HandUp::ToMake(sender)
            }
        }
    }

    /// Close a hand-up this runner made: the hub keeps the id when it took
    /// it, whoever waited for the hand-up hears the answer, and the next one
    /// may start.
    fn settle(
        &self,
        sender: watch::Sender<Option<NativeAnswer>>,
        answer: NativeAnswer,
    ) -> NativeAnswer {
        if answer.is_ok() {
            self.mark_bound();
        }
        lock_or_recover(&self.under_way).take();
        let _ = sender.send_replace(Some(answer.clone()));
        answer
    }

    /// Hand `native` up and wait for the hub's answer, as a turn must before
    /// it sends the session's message. A hand-up already on its way is waited
    /// for: when the hub takes that id this one needs nothing, and when it
    /// does not, this one is made after it.
    async fn waiting(&self, binder: NativeSessionBinder, native: String) -> NativeAnswer {
        loop {
            match self.claim() {
                HandUp::Bound => return Ok(()),
                HandUp::OnItsWay(mut answer) => {
                    while answer.borrow().is_none() {
                        if answer.changed().await.is_err() {
                            break;
                        }
                    }
                }
                HandUp::ToMake(sender) => {
                    return self.settle(sender, binder.bind(native.clone()).await);
                }
            }
        }
    }

    /// Hand `native` up without waiting, as an adapter that learned the id
    /// only once the message was on its way needs: the hub's answer comes
    /// later, and the next turn finds the id on record or hands it up again.
    /// A hand-up already on its way stands for this one — such an adapter
    /// names the id on every event it emits, and they all carry the same id.
    fn in_background(&self, binder: NativeSessionBinder, native: String, session_id: String) {
        let HandUp::ToMake(sender) = self.claim() else {
            return;
        };
        let hand_up = self.clone();
        tokio::spawn(async move {
            if let Err(reason) = hand_up.settle(sender, binder.bind(native).await) {
                tracing::warn!(
                    session_id = %session_id,
                    reason = %reason,
                    "the session's native id could not be handed up to the hub; it is kept on this runner and handed up again next turn"
                );
            }
        });
    }
}

impl TurnRunner {
    pub fn new(session_id: impl Into<String>, adapter: Arc<dyn AgentAdapter>) -> Self {
        let agent = adapter.name().to_string();
        Self {
            session_id: session_id.into(),
            adapter,
            agent,
            permissions: None,
            questions: None,
            source_seq: AtomicI64::new(0),
            turn_counter: AtomicU64::new(0),
            incarnation: incarnation().to_string(),
            hub_turns: Mutex::new(HashSet::new()),
            runtime: Mutex::new(SessionRuntimeState::default()),
            native_session_id: Mutex::new(None),
            adapter_scratch: Arc::new(Mutex::new(Default::default())),
            state: None,
            default_model: None,
            turn_timeout: None,
            turn_stall: Some(crate::turn_notices::STALL_FIRST),
            stall_repeat: crate::turn_notices::STALL_REPEAT,
            stall_max_notices: DEFAULT_STALL_MAX_NOTICES,
            stream_hold: Duration::ZERO,
            processes: None,
            turn_files_dir: crate::turn_files::under(None),
            native_session_binder: None,
            effort_reporter: None,
            native_hand_up: NativeHandUp::default(),
        }
    }

    /// Attach the persistent state store and restore any saved session state
    /// (native session id, modes, model, goal, source seq). A native session
    /// id belongs to the agent that made it, so one saved under another agent
    /// — the session was moved to a different agent — is not restored.
    pub fn with_state(mut self, store: Arc<StateStore>) -> Self {
        if let Some(saved) = store.load(&self.session_id) {
            let saved_native_for_log = saved.native_session_id.clone();
            let saved_model_for_log = saved.model.clone();
            let same_agent = saved
                .agent
                .as_deref()
                .is_none_or(|agent| agent == self.agent);
            if let Some(native) = saved
                .native_session_id
                .clone()
                .filter(|s| !s.trim().is_empty())
            {
                if same_agent {
                    *lock_or_recover(&self.native_session_id) = Some(native);
                } else {
                    tracing::info!(
                        session_id = %self.session_id,
                        saved_agent = ?saved.agent,
                        agent = self.adapter.name(),
                        "saved native session id belongs to another agent; starting a native session afresh"
                    );
                }
            }
            *lock_or_recover(&self.adapter_scratch) = saved.adapter_scratch;
            {
                let mut runtime = lock_or_recover(&self.runtime);
                runtime.config.permission_mode = saved.permission_mode;
                runtime.config.interaction_mode = saved.interaction_mode;
                runtime.model = saved.model;
                runtime.reasoning_effort = saved.reasoning_effort;
                if let Some(goal) = saved.goal {
                    let status = goal
                        .status
                        .as_deref()
                        .and_then(|s| {
                            serde_json::from_value::<GoalStatus>(serde_json::json!(s)).ok()
                        })
                        .unwrap_or(GoalStatus::Active);
                    runtime.goal = Some(TrackedGoal {
                        objective: goal.objective,
                        token_budget: goal.token_budget,
                        status,
                        updated_at: goal.updated_at.unwrap_or(0),
                    });
                }
            }
            if saved.last_source_seq > 0 {
                self.source_seq
                    .store(saved.last_source_seq, Ordering::SeqCst);
            }
            tracing::info!(
                session_id = %self.session_id,
                native_session_id = ?saved_native_for_log,
                model = ?saved_model_for_log,
                "restored persisted runner session state"
            );
        }
        self.state = Some(store);
        self
    }

    /// Runner-wide default model (`--model` / `BERRY_RUNNER_MODEL`).
    pub fn with_default_model(mut self, model: Option<String>) -> Self {
        self.default_model = model.filter(|m| !m.trim().is_empty());
        self
    }

    /// Per-turn timeout watchdog (H-16).
    pub fn with_turn_timeout(mut self, timeout: Option<Duration>) -> Self {
        self.turn_timeout = timeout.filter(|d| !d.is_zero());
        self
    }

    /// Turn stall notice watchdog (H-16). On by default (three minutes, then
    /// every five, six times); `None` turns it off, an interval moves the first
    /// notice (the repeat never grows shorter than five minutes), and the
    /// number caps the notices of one turn.
    /// Hold the pieces of one stream for `window` so that they leave as one
    /// event ([`crate::stream_hold`]); a zero window holds nothing, which is
    /// how a turn runner starts.
    pub fn with_stream_hold(mut self, window: Duration) -> Self {
        self.stream_hold = window;
        self
    }

    pub fn with_turn_stall(mut self, stall: Option<Duration>, max_notices: usize) -> Self {
        self.turn_stall = stall.filter(|d| !d.is_zero());
        self.stall_repeat = self.stall_repeat.max(self.turn_stall.unwrap_or_default());
        self.stall_max_notices = max_notices.max(1);
        self
    }

    /// The stall watch's whole cadence: the first notice's threshold, the
    /// repeat, and the cap.
    pub fn with_stall_pacing(
        mut self,
        first: Duration,
        repeat: Duration,
        max_notices: usize,
    ) -> Self {
        self.turn_stall = (!first.is_zero()).then_some(first);
        self.stall_repeat = repeat;
        self.stall_max_notices = max_notices.max(1);
        self
    }

    /// Child-process tracker (H-16).
    pub fn with_processes(mut self, processes: Arc<ProcessTracker>) -> Self {
        self.processes = Some(processes);
        self
    }

    /// Where the files of a turn for its agent are written
    /// ([`crate::turn_files`]): the runner's state when it has one.
    pub fn with_turn_files_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.turn_files_dir = dir.into();
        self
    }

    /// Tell the hub, through `reporter`, which reasoning effort a turn ran
    /// with when it was not the one the session asked for (H-12).
    pub fn with_effort_reporter(mut self, reporter: EffortReporter) -> Self {
        self.effort_reporter = Some(reporter);
        self
    }

    /// Hand native session ids up to the hub through `binder` (H-08): the
    /// hub keeps the id for the session, so that any runner of the machine
    /// resumes it.
    pub fn with_native_session_binder(mut self, binder: NativeSessionBinder) -> Self {
        self.native_session_binder = Some(binder);
        self
    }

    /// What the hub said about the session's native id with a prompt: the id
    /// it keeps is the one to resume on, and it need not be handed up again;
    /// when it keeps none, what this runner kept is tried and has to be
    /// handed up before the session's message is sent.
    pub fn state_native_session(&self, native: Option<&str>) {
        let native = native.map(str::trim).filter(|native| !native.is_empty());
        match native {
            Some(native) => {
                let mut cached = lock_or_recover(&self.native_session_id);
                if cached.as_deref() != Some(native) {
                    tracing::info!(
                        session_id = %self.session_id,
                        native_session_id = native,
                        "the hub keeps another native session id for this session; resuming that one"
                    );
                    *cached = Some(native.to_string());
                }
                self.native_hand_up.mark_bound();
            }
            None => {
                self.native_hand_up.mark_unbound();
            }
        }
    }

    /// Whether the hub keeps this session's native id.
    pub fn native_session_bound(&self) -> bool {
        self.native_hand_up.is_bound()
    }

    /// What the adapter of this turn needs to hand a native id up before it
    /// sends the session's message: nothing when the hub already keeps the id
    /// or when there is no one to ask.
    fn binder_for_turn(&self) -> Option<NativeSessionBinder> {
        let binder = self.native_session_binder.clone()?;
        let hand_up = self.native_hand_up.clone();
        Some(NativeSessionBinder::new(move |native| {
            let binder = binder.clone();
            let hand_up = hand_up.clone();
            Box::pin(async move { hand_up.waiting(binder, native).await })
        }))
    }

    /// An adapter that learns the id only once the message is on its way
    /// cannot wait for the hub's answer: the id is handed up in the
    /// background, and the next turn finds it on record or hands it up again.
    fn hand_up_in_background(&self, native: &str) {
        let Some(binder) = self.native_session_binder.clone() else {
            return;
        };
        let session_id = self.session_id.clone();
        self.native_hand_up
            .in_background(binder, native.to_string(), session_id);
    }

    pub fn native_session_id(&self) -> Option<String> {
        lock_or_recover(&self.native_session_id).clone()
    }

    /// The agent this session runs on (the adapter's name).
    pub fn agent(&self) -> &str {
        &self.agent
    }

    /// The adapter's own name: the kind of agent that runs the turn, which
    /// is what mode vocabularies are keyed by.
    pub fn adapter_name(&self) -> &'static str {
        self.adapter.name()
    }

    /// Name the agent differently from the adapter's own name: the
    /// session's agent as the hub knows it.
    pub fn with_agent(mut self, agent: &str) -> Self {
        self.agent = agent.to_string();
        self
    }

    /// Effective model for the next turn: session override else runner default.
    pub fn effective_model(&self) -> Option<String> {
        let runtime = lock_or_recover(&self.runtime);
        runtime.model.clone().or_else(|| self.default_model.clone())
    }

    /// Effective reasoning effort override (runner-local `session_config`
    /// extension / persisted state).
    pub fn effective_reasoning_effort(&self) -> Option<String> {
        lock_or_recover(&self.runtime).reasoning_effort.clone()
    }

    /// Record how the hub said the agent reaches the session's model (with
    /// the last prompt), replacing what an earlier prompt said.
    pub fn apply_model_launch(
        &self,
        launch: Option<berry_protocol::ModelLaunchPlan>,
        relay: Option<berry_protocol::RelayGrant>,
    ) {
        let mut runtime = lock_or_recover(&self.runtime);
        runtime.model_launch = launch;
        runtime.relay = relay;
    }

    /// Record the bot this session is the home chat of, as the last prompt
    /// stated it (G-05).
    pub fn apply_prompt_bot(&self, bot: Option<berry_protocol::BotLaunch>) {
        lock_or_recover(&self.runtime).bot = bot;
    }

    /// Record the session's own tools, as the last prompt stated them
    /// (B-07).
    pub fn apply_prompt_tools(&self, tools: Option<berry_protocol::SessionTools>) {
        lock_or_recover(&self.runtime).tools = tools;
    }

    /// Record the session's git worktree, as the last prompt stated it
    /// (RC-M7): adapters export its `BERRY_WORKTREE_*` variables.
    pub fn apply_prompt_worktree(&self, worktree: Option<berry_protocol::WorktreeInfo>) {
        lock_or_recover(&self.runtime).worktree = worktree;
    }

    /// Record runner-local model / reasoning effort overrides (H-12).
    pub fn apply_model_config(&self, model: Option<String>, reasoning_effort: Option<String>) {
        lock_or_recover(&self.runtime).apply_model_config(model, reasoning_effort);
        self.persist_state(None);
    }

    /// Apply the model/effort a prompt's `PromptSession` states: the hub is
    /// authoritative, so a missing effort clears the remembered level.
    pub fn apply_prompt_model_config(
        &self,
        model: Option<String>,
        reasoning_effort: Option<String>,
    ) {
        lock_or_recover(&self.runtime).apply_prompt_model_config(model, reasoning_effort);
        self.persist_state(None);
    }

    /// Persist a snapshot of the session state (no-op when persistence is
    /// disabled). Returns the snapshot.
    pub fn persist_state(&self, cwd: Option<&Path>) -> Option<SessionState> {
        let store = self.state.as_ref()?;
        let existing = store.load(&self.session_id);
        let runtime = lock_or_recover(&self.runtime);
        let state = SessionState {
            session_id: self.session_id.clone(),
            native_session_id: self.native_session_id(),
            agent: Some(self.agent.clone()),
            cwd: cwd
                .map(|p| p.to_string_lossy().to_string())
                .or_else(|| existing.as_ref().and_then(|e| e.cwd.clone())),
            model: runtime.model.clone().or_else(|| self.default_model.clone()),
            reasoning_effort: runtime.reasoning_effort.clone(),
            permission_mode: runtime.config.permission_mode.clone(),
            interaction_mode: runtime.config.interaction_mode.clone(),
            goal: runtime.goal.as_ref().map(|goal| PersistedGoal {
                objective: goal.objective.clone(),
                token_budget: goal.token_budget,
                status: Some(
                    serde_json::to_value(goal.status)
                        .ok()
                        .and_then(|v| v.as_str().map(String::from))
                        .unwrap_or_else(|| "active".to_string()),
                ),
                updated_at: Some(goal.updated_at),
            }),
            adapter_scratch: lock_or_recover(&self.adapter_scratch).clone(),
            last_source_seq: self.source_seq.load(Ordering::SeqCst),
            ..SessionState::new(&self.session_id)
        };
        drop(runtime);
        if let Err(err) = store.save(&state) {
            tracing::warn!(session_id = %self.session_id, error = %err, "failed to persist runner session state");
        }
        Some(state)
    }

    /// A/B handoff fence (`P12`): persist the session state (fsync'd by
    /// `atomic_write_json`) and durably hand the native session id to the Hub
    /// before `turn.ended` is emitted, so the next generation resuming this
    /// session never reads a half-written native id or transcript pointer.
    async fn flush_before_turn_end(&self, cwd: Option<&Path>) {
        self.persist_state(cwd);
        if !crate::ab::enabled() {
            return;
        }
        if let (Some(binder), Some(native)) =
            (self.native_session_binder.clone(), self.native_session_id())
            && !self.native_hand_up.is_bound()
            && tokio::time::timeout(
                std::time::Duration::from_secs(2),
                self.native_hand_up.waiting(binder, native),
            )
            .await
            .is_err()
        {
            tracing::warn!(
                session_id = %self.session_id,
                "native session id hand-up timed out before turn.ended"
            );
        }
    }

    /// Record a newly discovered native session id (persists + hook).
    fn observe_native_session_id(&self, native: &str) {
        let native = native.trim();
        if native.is_empty() {
            return;
        }
        let changed = {
            let mut cached = lock_or_recover(&self.native_session_id);
            if cached.as_deref() == Some(native) {
                false
            } else {
                *cached = Some(native.to_string());
                true
            }
        };
        if changed {
            tracing::info!(
                session_id = %self.session_id,
                native_session_id = native,
                agent = self.adapter.name(),
                "native agent session id recorded"
            );
            self.persist_state(None);
        }
        // The hub keeps it too, unless it already does (H-08).
        self.hand_up_in_background(native);
    }

    /// Attach the shared permission broker handed to adapters via
    /// [`TurnContext::permissions`].
    pub fn with_permissions(mut self, permissions: Arc<PermissionBroker>) -> Self {
        self.permissions = Some(permissions);
        self
    }

    /// Attach the shared question broker handed to adapters via
    /// [`TurnContext::questions`].
    pub fn with_questions(mut self, questions: Arc<QuestionBroker>) -> Self {
        self.questions = Some(questions);
        self
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn adapter(&self) -> &Arc<dyn AgentAdapter> {
        &self.adapter
    }

    /// Which life of the runner this is, for a test that needs two of them.
    #[cfg(test)]
    pub(crate) fn with_incarnation(mut self, incarnation: impl Into<String>) -> Self {
        self.incarnation = incarnation.into();
        self
    }

    /// Allocate the next turn id for this session.
    pub fn next_turn_id(&self) -> String {
        let n = self.turn_counter.fetch_add(1, Ordering::SeqCst) + 1;
        format!("turn_{n}")
    }

    /// The id of a turn the hub numbered ([`PromptCommandParams::turn_number`]):
    /// that number, unless it is not above this life's own count — so two
    /// turns the runner has at once never share an id either. A hub that sent
    /// none leaves the runner's own numbering.
    ///
    /// Every id a turn's answer and thinking carry is made from the turn's
    /// number (`msg-turn_7`, `think-turn_7`), and the hub keeps one message
    /// row per such id: with each runner life counting again from 1, the
    /// answer of a new life's first turn was filed as — and wrote over — the
    /// first turn's answer of every life before it. The hub, which holds the
    /// session's whole log, numbers past all of it.
    pub fn turn_id_for(&self, hub_number: Option<u64>) -> String {
        let own = self.turn_counter.fetch_add(1, Ordering::SeqCst) + 1;
        let n = match hub_number {
            Some(hub) if hub > own => {
                self.turn_counter.store(hub, Ordering::SeqCst);
                hub
            }
            _ => own,
        };
        format!("turn_{n}")
    }

    /// The turn id for a prompt: the hub-assigned `turn_id` when present (and
    /// valid), else the legacy hub number / local counter. A hub turn is
    /// remembered so its event ids need no per-life suffix.
    pub fn turn_id_for_params(&self, hub_turn_id: Option<&str>, hub_number: Option<u64>) -> String {
        if let Some(id) = hub_turn_id.map(str::trim).filter(|id| {
            !id.is_empty()
                && id.chars().count() <= 128
                && id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        }) {
            lock_or_recover(&self.hub_turns).insert(id.to_string());
            // A hub `turn_<n>` also moves the runner's own count past n, so
            // a later prompt without a hub id cannot land on a number the
            // session's log already holds.
            if let Some(n) = id
                .strip_prefix("turn_")
                .and_then(|rest| rest.parse::<u64>().ok())
            {
                let _ = self.turn_id_for(Some(n));
            }
            return id.to_string();
        }
        self.turn_id_for(hub_number)
    }

    fn is_hub_turn(&self, turn_id: &str) -> bool {
        lock_or_recover(&self.hub_turns).contains(turn_id)
    }

    /// Merge a validated `hub.command.session_config` into the session state.
    /// The change is picked up by the next turn (adapters are spawned per
    /// turn); a command received while a turn is active waits for that next
    /// turn.
    pub fn apply_session_config(&self, update: SessionConfigState) {
        let mut runtime = lock_or_recover(&self.runtime);
        runtime.apply_config(&update);
        tracing::info!(
            session_id = %self.session_id,
            adapter = self.adapter.name(),
            permission_mode = ?runtime.config.permission_mode,
            interaction_mode = ?runtime.config.interaction_mode,
            model = ?runtime.model,
            reasoning_effort = ?runtime.reasoning_effort,
            "session_config recorded; applies to the next turn (spawn-per-turn adapters)"
        );
        drop(runtime);
        self.persist_state(None);
    }

    /// Snapshot of the session mode configuration.
    pub fn session_config(&self) -> SessionConfigState {
        lock_or_recover(&self.runtime).config.clone()
    }

    /// Apply a validated `hub.command.goal` to the local state machine.
    pub fn apply_goal_command(&self, command: &ValidatedGoalCommand) -> Result<(), RpcError> {
        let mut runtime = lock_or_recover(&self.runtime);
        let result = runtime.apply_goal(command, now_ms());
        tracing::info!(
            session_id = %self.session_id,
            command = command.action.as_str(),
            tracked_goal = ?runtime.goal,
            adapter = self.adapter.name(),
            "goal command applied to runner state (canonical goal.* events are owned by the hub)"
        );
        drop(runtime);
        self.persist_state(None);
        result
    }

    /// Currently tracked goal (if any).
    pub fn tracked_goal(&self) -> Option<TrackedGoal> {
        lock_or_recover(&self.runtime).goal.clone()
    }

    /// Apply a validated `hub.command.plan_response`. Returns the mode change
    /// (if any) that the ws layer must sync with `session.mode.changed`.
    pub fn apply_plan_response(
        &self,
        response: &ValidatedPlanResponse,
    ) -> Result<PlanApplyOutcome, RpcError> {
        let mut runtime = lock_or_recover(&self.runtime);
        let outcome = runtime.apply_plan_response(response, now_ms())?;
        tracing::info!(
            session_id = %self.session_id,
            plan_id = %response.plan_id,
            decision = response.decision.as_str(),
            has_feedback = response.feedback.is_some(),
            permission_mode = ?runtime.config.permission_mode,
            interaction_mode = ?runtime.config.interaction_mode,
            "plan_response recorded (canonical plan.updated is owned by the hub)"
        );
        drop(runtime);
        self.persist_state(None);
        Ok(outcome)
    }

    /// Last tracked plan id + status (for tests/diagnostics).
    pub fn tracked_plan(&self) -> Option<(String, Option<String>)> {
        lock_or_recover(&self.runtime)
            .last_plan
            .as_ref()
            .map(|plan| (plan.plan_id.clone(), plan.status.clone()))
    }

    fn take_pending_plan_feedback(&self) -> Option<String> {
        lock_or_recover(&self.runtime).pending_plan_feedback.take()
    }

    /// Build a runner-originated state event outside a turn (used for the
    /// `session.mode.changed` sync after a plan approval relaxes plan mode).
    pub fn build_session_event(
        &self,
        payload: BerryEventPayload,
        native_item_id: Option<&str>,
    ) -> BerryEvent {
        let seq = self.source_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let agent = self.adapter.name();
        let backend = self.adapter.backend();
        let native_session_id = self.native_session_id();
        let event_id = derive_event_id(&EventIdInput {
            session_id: &self.session_id,
            agent: Some(agent),
            native_session_id: native_session_id.as_deref(),
            // No turn to tell this life by, so the life itself stands in.
            native_turn_id: Some(self.incarnation.as_str()),
            native_item_id,
            event_type: payload.type_name(),
            revision: Some(seq),
        });
        let channel = default_channel(&payload);
        BerryEvent {
            schema_version: BERRY_EVENT_SCHEMA_VERSION,
            event_id,
            session_id: self.session_id.clone(),
            turn_id: None,
            epoch: None,
            seq: None,
            timestamp: now_ms(),
            source_seq: Some(seq),
            ingested_at: None,
            source: EventSource {
                kind: SourceKind::Agent,
                agent: Some(agent.to_string()),
                backend: Some(backend.to_string()),
                native_session_id,
                native_item_id: native_item_id.map(String::from),
                ..Default::default()
            },
            parent_event_id: None,
            correlation_id: None,
            channel,
            origin: Some(Origin::Live),
            payload,
        }
    }

    /// Stamp an adapter event with the unified `BerryEvent` envelope.
    pub(crate) fn build_event(&self, turn_id: &str, ev: AdapterEvent) -> BerryEvent {
        let seq = self.source_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let agent = self.adapter.name();
        let backend = self.adapter.backend();
        if let Some(native) = ev.native_session_id.as_deref() {
            self.observe_native_session_id(native);
        }
        let native_session_id = ev
            .native_session_id
            .clone()
            .or_else(|| self.native_session_id());
        let native_turn_id = ev
            .native_turn_id
            .clone()
            .unwrap_or_else(|| turn_id.to_string());
        // The event's own monotonic sequence is its revision: every event of
        // the runner has a distinct identity, and a hub-assigned turn id is
        // unique across the session's whole log (so no per-life suffix is
        // needed). A locally numbered fallback turn keeps the life in its id.
        let id_turn = if self.is_hub_turn(turn_id) {
            turn_id.to_string()
        } else {
            format!("{native_turn_id}@{}", self.incarnation)
        };
        let event_id = derive_event_id(&EventIdInput {
            session_id: &self.session_id,
            agent: Some(agent),
            native_session_id: native_session_id.as_deref(),
            native_turn_id: Some(id_turn.as_str()),
            native_item_id: ev.native_item_id.as_deref(),
            event_type: ev.payload.type_name(),
            revision: Some(seq),
        });
        let channel = ev.channel.unwrap_or_else(|| default_channel(&ev.payload));
        let timestamp = ev.timestamp.unwrap_or_else(now_ms);
        // Central model stamping (W5-6): errors, compaction, config and
        // turn-end events all carry the effective model even when the
        // native frame itself did not name one.
        let effective_model = ev.model.clone().or_else(|| self.effective_model());
        let correlation_id = ev
            .correlation_id
            .or_else(|| default_correlation(&ev.payload));
        {
            let mut runtime = lock_or_recover(&self.runtime);
            runtime.observe_payload(&ev.payload, timestamp);
        }
        BerryEvent {
            schema_version: BERRY_EVENT_SCHEMA_VERSION,
            event_id,
            session_id: self.session_id.clone(),
            turn_id: Some(turn_id.to_string()),
            epoch: None,
            seq: None,
            timestamp,
            source_seq: Some(seq),
            ingested_at: None,
            source: EventSource {
                kind: SourceKind::Agent,
                agent: Some(agent.to_string()),
                backend: Some(backend.to_string()),
                native_session_id,
                native_turn_id: Some(native_turn_id),
                native_item_id: ev.native_item_id,
                agent_id: ev.agent_id,
                parent_agent_id: ev.parent_agent_id,
                native_type: ev.native_type,
                model: effective_model,
                provider: ev.provider,
                phase: ev.phase,
                ..Default::default()
            },
            parent_event_id: ev.parent_event_id,
            correlation_id,
            channel,
            origin: Some(Origin::Live),
            payload: ev.payload,
        }
    }

    /// Run one prompt turn. Emits `turn.started`, every adapter event, then
    /// `turn.ended` in order through `emit`, and returns the adapter outcome.
    pub async fn run_prompt<F>(
        &self,
        turn_id: String,
        prompt: String,
        cwd: Option<PathBuf>,
        cancel: CancellationToken,
        mut emit: F,
    ) -> AdapterOutcome
    where
        F: FnMut(BerryEvent),
    {
        self.run_prompt_with_emitter(
            turn_id,
            prompt,
            Vec::new(),
            Vec::new(),
            cwd,
            cancel,
            move |event| {
                emit(event);
                std::future::ready(())
            },
        )
        .await
    }

    /// Like [`TurnRunner::run_prompt`], but the emitter may await (e.g. when
    /// sending frames into a bounded outbound queue). Events are emitted in
    /// the same order.
    ///
    /// H-16 watchdogs:
    /// - per-turn timeout (`with_turn_timeout`): cancels the adapter child
    ///   token, emits `error.occurred` (kind `timeout`, code `turn_timeout`)
    ///   then `turn.ended` with outcome `failed` + `stopReason: "timeout"`;
    /// - turn stall (`with_turn_stall`, on by default): when the adapter
    ///   emits no event for three minutes — then every five — emits at most
    ///   `stall_max_notices` notices kept in the conversation
    ///   ([`crate::turn_notices`]); a turn waiting on the person is not
    ///   silent, and it never cancels the turn. A turn that ends on anything
    ///   but a text reply is said to have ended, and on what.
    #[allow(clippy::too_many_arguments)]
    pub async fn run_prompt_with_emitter<F, Fut>(
        &self,
        turn_id: String,
        prompt: String,
        attachments: Vec<crate::attachments::PromptAttachment>,
        history: Vec<berry_protocol::PromptHistory>,
        cwd: Option<PathBuf>,
        cancel: CancellationToken,
        mut emit: F,
    ) -> AdapterOutcome
    where
        F: FnMut(BerryEvent) -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        let started_at = Instant::now();
        // A rejected plan's feedback is carried into the next prompt once.
        let prompt = match self.take_pending_plan_feedback() {
            Some(feedback) => prompt_with_plan_feedback(&prompt, &feedback),
            None => prompt,
        };
        let model = self.effective_model();
        let started = self.build_event(
            &turn_id,
            AdapterEvent::new(BerryEventPayload::TurnStarted {
                trigger: Some("user_prompt".into()),
                started_modes: None,
                model: model.clone(),
                attempt: None,
            }),
        );
        emit(started).await;

        // H-01 defence in depth: validate a working directory that will be
        // used to spawn the agent against BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS.
        // When the env var is unset this is a no-op (default behaviour kept).
        if let Some(cwd_path) = cwd.as_deref() {
            let policy = crate::util::CwdPolicy::from_env();
            if let Err(message) = policy.check(cwd_path, false) {
                let error_event = self.build_event(
                    &turn_id,
                    AdapterEvent::new(BerryEventPayload::ErrorOccurred {
                        error: ErrorRecord {
                            id: format!("err-{turn_id}"),
                            kind: "provider_error".into(),
                            message: message.clone(),
                            ..Default::default()
                        },
                    }),
                );
                emit(error_event).await;
                let outcome = AdapterOutcome::failed(message);
                let duration_ms = started_at.elapsed().as_millis() as i64;
                let ended = self.build_event(
                    &turn_id,
                    AdapterEvent::new(BerryEventPayload::TurnEnded {
                        outcome: outcome.outcome.clone(),
                        stop_reason: outcome.stop_reason.clone(),
                        num_turns: outcome.num_turns,
                        duration_ms: Some(duration_ms),
                        error: outcome.error.clone(),

                        error_id: None,
                        error_kind: None,
                        exit_code: None,
                        signal: None,
                    }),
                );
                self.flush_before_turn_end(cwd.as_deref()).await;
                emit(ended).await;
                return outcome;
            }
        }

        let (
            session_config,
            goal,
            model_launch,
            relay,
            bot,
            tools,
            worktree,
            bind_native_session,
            report_effort,
        ) = {
            let runtime = lock_or_recover(&self.runtime);
            (
                runtime.config.clone(),
                runtime.goal.clone(),
                runtime.model_launch.clone(),
                runtime.relay.clone(),
                runtime.bot.clone(),
                runtime.tools.clone(),
                runtime.worktree.clone(),
                self.binder_for_turn(),
                self.effort_reporter.clone(),
            )
        };
        let adapter_cancel = cancel.child_token();
        let ctx = TurnContext {
            session_id: self.session_id.clone(),
            turn_id: turn_id.clone(),
            cwd: cwd.clone(),
            cancel: adapter_cancel.clone(),
            permissions: self.permissions.clone(),
            questions: self.questions.clone(),
            session_config,
            attachments,
            history,
            goal,
            native_session_id: self.native_session_id(),
            model,
            reasoning_effort: self.effective_reasoning_effort(),
            model_launch,
            relay,
            bot,
            tools,
            worktree,
            bind_native_session,
            report_effort,
            processes: self.processes.clone(),
            turn_files_dir: self.turn_files_dir.clone(),
            scratch: Some(crate::adapter::AdapterScratch::new(
                {
                    let scratch = self.adapter_scratch.clone();
                    move |key| lock_or_recover(&scratch).get(key).cloned()
                },
                {
                    let scratch = self.adapter_scratch.clone();
                    move |key, value| {
                        lock_or_recover(&scratch).insert(key.to_string(), value);
                    }
                },
            )),
        };
        let (tx, mut rx) = mpsc::unbounded_channel::<AdapterEvent>();
        let adapter = self.adapter.clone();
        let task_ctx = ctx.clone();
        let mut handle = tokio::spawn(async move { adapter.run_turn(task_ctx, prompt, tx).await });

        let timeout_deadline = self.turn_timeout.map(|d| tokio::time::Instant::now() + d);
        let mut timed_out = false;
        let mut hard_deadline: Option<tokio::time::Instant> = None;
        let stall_first = self.turn_stall;
        let stall_repeat = self.stall_repeat;
        let mut stall_notices = 0usize;
        let mut last_activity = tokio::time::Instant::now();
        // Armed by the shared rule; when it fires, the rule is asked again.
        let mut next_stall =
            stall_first.map(|first| last_activity + stall_wait(0, first, stall_repeat));
        let mut last_said: Option<tokio::time::Instant> = None;
        // A question or a permission is on screen: the turn waits on the person.
        let mut waiting_held = false;
        let mut reading = crate::turn_notices::TurnEndReading::Nothing;
        let mut first_live_ms: Option<i64> = None;
        // The pieces of a stream may wait here for a moment and leave as one
        // (`stream_hold`); what is held goes out before anything that
        // happened after it, and before the turn's end.
        let usage_hold = if self.stream_hold.is_zero() {
            Duration::ZERO
        } else {
            self.stream_hold
                .max(crate::stream_hold::USAGE_THINKING_HOLD)
        };
        let mut held =
            crate::stream_hold::StreamHold::with_usage_window(self.stream_hold, usage_hold);
        macro_rules! let_go {
            ($events:expr) => {
                for ev in $events {
                    let event = self.build_event(&turn_id, ev);
                    emit(event).await;
                }
            };
        }

        let outcome = loop {
            let stall_fired = next_stall.is_some() && stall_notices < self.stall_max_notices;
            let timeout_ready = timeout_deadline.is_some() && !timed_out;
            let hard_ready = hard_deadline.is_some();
            tokio::select! {
                biased;
                _ = tokio::time::sleep_until(hard_deadline.unwrap_or_else(tokio::time::Instant::now)), if hard_ready => {
                    tracing::warn!(
                        session_id = %self.session_id,
                        turn_id = %turn_id,
                        "adapter did not stop after timeout cancel; aborting task"
                    );
                    handle.abort();
                    let _ = handle.await;
                    let_go!(held.release());
                    break AdapterOutcome::failed("turn timed out; adapter aborted");
                }
                _ = tokio::time::sleep_until(timeout_deadline.unwrap_or_else(tokio::time::Instant::now)), if timeout_ready => {
                    timed_out = true;
                    hard_deadline = Some(tokio::time::Instant::now() + Duration::from_secs(5));
                    tracing::warn!(
                        session_id = %self.session_id,
                        turn_id = %turn_id,
                        timeout_ms = self.turn_timeout.map(|d| d.as_millis() as u64).unwrap_or(0),
                        "turn timeout watchdog fired; cancelling agent child"
                    );
                    adapter_cancel.cancel();
                }
                _ = tokio::time::sleep_until(next_stall.unwrap_or_else(tokio::time::Instant::now)), if stall_fired => {
                    let now = tokio::time::Instant::now();
                    if self.waits_on_person().await {
                        // Silence while somebody reads is not the agent stuck;
                        // it is counted again from the moment they answer.
                        waiting_held = true;
                        next_stall = Some(now + crate::turn_notices::STALL_RECHECK);
                    } else {
                        if waiting_held {
                            waiting_held = false;
                            last_activity = now;
                        } else if let Some(first) = stall_first {
                            // The rule both watches go by, asked with this
                            // turn's clock.
                            let silent_ms = last_activity.elapsed().as_millis() as u64;
                            let since_line_ms =
                                last_said.map(|at| at.elapsed().as_millis() as u64);
                            if stall_due(
                                silent_ms,
                                since_line_ms,
                                stall_notices,
                                false,
                                first,
                                stall_repeat,
                            )
                            .is_some()
                            {
                                stall_notices += 1;
                                last_said = Some(now);
                                let last = stall_notices >= self.stall_max_notices;
                                let agent = crate::turn_notices::agent_label(&self.agent);
                                let notice = self.build_event(
                                    &turn_id,
                                    said_line(
                                        crate::turn_notices::STALL_CODE,
                                        "warning",
                                        crate::turn_notices::stall_notice(&agent, silent_ms, last),
                                    ),
                                );
                                // Flush held stream pieces before emitting the
                                // stall notice so chronological order holds.
                                let_go!(held.release());
                                // The runner has spoken in this turn: its end is not news.
                                reading = crate::turn_notices::TurnEndReading::Spoke;
                                emit(notice).await;
                            }
                        }
                        next_stall = if stall_notices >= self.stall_max_notices {
                            None
                        } else {
                            stall_first.map(|first| {
                                now + stall_wait(stall_notices, first, stall_repeat)
                            })
                        };
                    }
                }
                _ = tokio::time::sleep_until(held.due().unwrap_or_else(tokio::time::Instant::now)), if !held.is_empty() => {
                    // Release items whose own window has elapsed (text at 100ms,
                    // usage.thinking throttled to 1000ms).
                    let_go!(held.release_due(tokio::time::Instant::now()));
                }
                maybe = rx.recv() => match maybe {
                    Some(ev) => {
                        if first_live_ms.is_none()
                            && matches!(
                                ev.payload,
                                BerryEventPayload::MessageDelta { .. }
                                    | BerryEventPayload::ThinkingDelta { .. }
                                    | BerryEventPayload::MessageSnapshot { .. }
                                    | BerryEventPayload::ThinkingSnapshot { .. }
                            )
                        {
                            let ms = started_at.elapsed().as_millis() as i64;
                            first_live_ms = Some(ms);
                            tracing::info!(
                                session_id = %self.session_id,
                                turn_id = %turn_id,
                                first_live_ms = ms,
                                kind = ev.payload.type_name(),
                                "turn first live event"
                            );
                        }
                        last_activity = tokio::time::Instant::now();
                        waiting_held = false;
                        // Once one line has been said in this turn, the next
                        // silence is worth a repeat, not a first.
                        next_stall = stall_first.map(|first| {
                            last_activity + stall_wait(stall_notices, first, stall_repeat)
                        });
                        reading.observe(&ev.payload);
                        let_go!(held.offer(ev, tokio::time::Instant::now()));
                    }
                    None => {
                        let_go!(held.release());
                        break match handle.await {
                            Ok(o) => o,
                            Err(e) => AdapterOutcome::failed(format!("adapter task failed: {e}")),
                        };
                    }
                },
                res = &mut handle => {
                    while let Ok(ev) = rx.try_recv() {
                        if first_live_ms.is_none()
                            && matches!(
                                ev.payload,
                                BerryEventPayload::MessageDelta { .. }
                                    | BerryEventPayload::ThinkingDelta { .. }
                                    | BerryEventPayload::MessageSnapshot { .. }
                                    | BerryEventPayload::ThinkingSnapshot { .. }
                            )
                        {
                            first_live_ms = Some(started_at.elapsed().as_millis() as i64);
                        }
                        reading.observe(&ev.payload);
                        let_go!(held.offer(ev, tokio::time::Instant::now()));
                    }
                    let_go!(held.release());
                    break match res {
                        Ok(o) => o,
                        Err(e) => AdapterOutcome::failed(format!("adapter task failed: {e}")),
                    };
                }
            }
        };

        let mut outcome = if outcome.outcome.is_empty() {
            AdapterOutcome::failed("adapter returned an empty outcome")
        } else {
            outcome
        };
        if timed_out {
            let timeout_ms = self.turn_timeout.map(|d| d.as_millis() as u64).unwrap_or(0);
            let message = format!("turn timed out after {timeout_ms}ms");
            let error_event = self.build_event(
                &turn_id,
                AdapterEvent::new(BerryEventPayload::ErrorOccurred {
                    error: ErrorRecord {
                        id: format!("err-timeout-{turn_id}"),
                        kind: "timeout".into(),
                        code: Some("turn_timeout".into()),
                        message: message.clone(),
                        ..Default::default()
                    },
                }),
            );
            emit(error_event).await;
            outcome = AdapterOutcome {
                outcome: "failed".into(),
                stop_reason: Some("timeout".into()),
                num_turns: outcome.num_turns,
                error: Some(message),
            };
        }
        // A turn that ended on anything but a text reply says so, unless the
        // person stopped it or it failed (that is on screen already).
        if !timed_out
            && !cancel.is_cancelled()
            && outcome.outcome == "completed"
            && outcome.error.is_none()
            && let Some(line) = crate::turn_notices::turn_end_notice(
                &crate::turn_notices::agent_label(&self.agent),
                &reading,
            )
        {
            let notice = self.build_event(
                &turn_id,
                said_line(crate::turn_notices::TURN_END_CODE, "info", line),
            );
            emit(notice).await;
        }
        let duration_ms = started_at.elapsed().as_millis() as i64;
        let ended = self.build_event(
            &turn_id,
            AdapterEvent::new(BerryEventPayload::TurnEnded {
                outcome: outcome.outcome.clone(),
                stop_reason: outcome.stop_reason.clone(),
                num_turns: outcome.num_turns,
                duration_ms: Some(duration_ms),
                error: outcome.error.clone(),

                error_id: None,
                error_kind: None,
                exit_code: None,
                signal: None,
            }),
        );
        self.flush_before_turn_end(cwd.as_deref()).await;
        emit(ended).await;
        outcome
    }

    /// Whether the agent is waiting on the person — a permission or a question
    /// of this session is pending — which is no silence of the agent's.
    async fn waits_on_person(&self) -> bool {
        let permission = match &self.permissions {
            Some(broker) => broker.waiting_on(&self.session_id).await,
            None => false,
        };
        permission
            || match &self.questions {
                Some(broker) => broker.waiting_on(&self.session_id).await,
                None => false,
            }
    }

    /// Report a turn that cannot be started — no agent on this machine runs
    /// the session — the way any other failure is: `turn.started`,
    /// `error.occurred`, `turn.ended` (failed). Returns the failed outcome.
    pub async fn fail_prompt<F, Fut>(
        &self,
        turn_id: &str,
        message: String,
        mut emit: F,
    ) -> AdapterOutcome
    where
        F: FnMut(BerryEvent) -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        let started = self.build_event(
            turn_id,
            AdapterEvent::new(BerryEventPayload::TurnStarted {
                trigger: Some("user_prompt".into()),
                started_modes: None,
                model: self.effective_model(),
                attempt: None,
            }),
        );
        emit(started).await;
        let error_event = self.build_event(
            turn_id,
            AdapterEvent::new(BerryEventPayload::ErrorOccurred {
                error: ErrorRecord {
                    id: format!("err-{turn_id}"),
                    kind: "agent_unavailable".into(),
                    code: Some("agent_unsupported".into()),
                    retryable: Some(false),
                    message: message.clone(),
                    ..Default::default()
                },
            }),
        );
        emit(error_event).await;
        let outcome = AdapterOutcome::failed(message);
        let ended = self.build_event(
            turn_id,
            AdapterEvent::new(BerryEventPayload::TurnEnded {
                outcome: outcome.outcome.clone(),
                stop_reason: outcome.stop_reason.clone(),
                num_turns: outcome.num_turns,
                duration_ms: Some(0),
                error: outcome.error.clone(),

                error_id: None,
                error_kind: None,
                exit_code: None,
                signal: None,
            }),
        );
        emit(ended).await;
        outcome
    }
}

#[cfg(test)]
mod command_state_tests {
    use super::*;
    use crate::commands::{
        PlanDecisionKind, SessionConfigState, validate_goal_command, validate_plan_response,
    };
    use async_trait::async_trait;
    use berry_protocol::{
        GoalCommandParams, GoalRecord, GoalStatus, PlanRecord, PlanResponseCommandParams,
    };

    #[derive(Default)]
    struct RecordingAdapter {
        prompts: Mutex<Vec<String>>,
        configs: Mutex<Vec<SessionConfigState>>,
        goals: Mutex<Vec<Option<TrackedGoal>>>,
        emitted: Mutex<Vec<BerryEventPayload>>,
    }

    #[async_trait]
    impl AgentAdapter for RecordingAdapter {
        fn name(&self) -> &'static str {
            "acp"
        }

        async fn run_turn(
            &self,
            ctx: TurnContext,
            prompt: String,
            events: mpsc::UnboundedSender<AdapterEvent>,
        ) -> AdapterOutcome {
            self.prompts.lock().unwrap().push(prompt);
            self.configs.lock().unwrap().push(ctx.session_config);
            self.goals.lock().unwrap().push(ctx.goal);
            for payload in self.emitted.lock().unwrap().drain(..) {
                let _ = events.send(AdapterEvent::new(payload));
            }
            AdapterOutcome::completed(Some("end_turn".into()))
        }
    }

    #[tokio::test]
    async fn plan_feedback_is_injected_once_and_config_is_snapshotted() {
        let adapter = Arc::new(RecordingAdapter::default());
        let runner = TurnRunner::new("sess-1", adapter.clone());
        runner.apply_session_config(SessionConfigState {
            permission_mode: Some("plan".into()),
            interaction_mode: None,
            ..Default::default()
        });
        runner
            .apply_goal_command(
                &validate_goal_command(&GoalCommandParams {
                    command_id: "cmd-goal".into(),
                    session_id: "sess-1".into(),
                    command: "set".into(),
                    objective: Some("ship it".into()),
                    token_budget: Some(10),
                })
                .unwrap(),
            )
            .expect("goal set");

        let rejection = validate_plan_response(&PlanResponseCommandParams {
            command_id: "cmd-plan".into(),
            session_id: "sess-1".into(),
            plan_id: "acp-plan-sess-1".into(),
            decision: "reject".into(),
            feedback: Some("add tests".into()),
        })
        .unwrap();
        runner.apply_plan_response(&rejection).expect("reject");

        let mut events = Vec::new();
        runner
            .run_prompt(
                "turn_1".into(),
                "continue".into(),
                None,
                CancellationToken::new(),
                |ev| events.push(ev),
            )
            .await;
        runner
            .run_prompt(
                "turn_2".into(),
                "next".into(),
                None,
                CancellationToken::new(),
                |ev| events.push(ev),
            )
            .await;

        let prompts = adapter.prompts.lock().unwrap().clone();
        assert_eq!(prompts.len(), 2);
        assert!(prompts[0].starts_with("continue"));
        assert!(prompts[0].contains("add tests"));
        assert_eq!(prompts[1], "next");
        let configs = adapter.configs.lock().unwrap().clone();
        assert_eq!(configs[0].permission_mode.as_deref(), Some("plan"));
        let goals = adapter.goals.lock().unwrap().clone();
        assert_eq!(goals[0].as_ref().unwrap().objective, "ship it");
        assert_eq!(goals[0].as_ref().unwrap().token_budget, Some(10));
    }

    #[tokio::test]
    async fn provider_goal_and_plan_events_update_tracked_state() {
        let adapter = Arc::new(RecordingAdapter::default());
        adapter.emitted.lock().unwrap().extend([
            BerryEventPayload::GoalUpdated {
                goal: GoalRecord {
                    goal_id: "thread-1".into(),
                    objective: "provider goal".into(),
                    status: GoalStatus::Complete,
                    token_budget: Some(5),
                    updated_at: Some(123),
                    ..Default::default()
                },
            },
            BerryEventPayload::PlanUpdated {
                plan: PlanRecord {
                    plan_id: "acp-plan-sess-1".into(),
                    kind: Some("proposed_plan".into()),
                    ..Default::default()
                },
            },
        ]);
        let runner = TurnRunner::new("sess-1", adapter);
        let mut events = Vec::new();
        runner
            .run_prompt(
                "turn_1".into(),
                "hi".into(),
                None,
                CancellationToken::new(),
                |ev| events.push(ev),
            )
            .await;
        let goal = runner.tracked_goal().expect("goal tracked from provider");
        assert_eq!(goal.objective, "provider goal");
        assert_eq!(goal.status, GoalStatus::Complete);
        assert_eq!(
            runner.tracked_plan(),
            Some(("acp-plan-sess-1".to_string(), None))
        );
        let _ = PlanDecisionKind::Approve;
    }

    #[test]
    fn session_event_envelope_is_valid() {
        let adapter = Arc::new(RecordingAdapter::default());
        let runner = TurnRunner::new("sess-1", adapter);
        let event = runner.build_session_event(
            BerryEventPayload::SessionModeChanged {
                mode: None,
                permission_mode: Some("default".into()),
                interaction_mode: None,
            },
            Some("plan-response:cmd-1"),
        );
        assert!(event.event_id.starts_with("evt_"));
        assert_eq!(event.session_id, "sess-1");
        assert_eq!(event.turn_id, None);
        assert_eq!(event.source_seq, Some(1));
        assert_eq!(event.source.kind, SourceKind::Agent);
        assert_eq!(event.channel, berry_protocol::Channel::State);
    }
}

#[cfg(test)]
mod native_hand_up_tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use tokio::sync::Semaphore;

    /// A hub that takes its time to answer, and takes no id but `taken`.
    fn slow_hub(
        asked: Arc<AtomicUsize>,
        release: Arc<Semaphore>,
        taken: &'static str,
    ) -> NativeSessionBinder {
        NativeSessionBinder::new(move |native: String| {
            let asked = asked.clone();
            let release = release.clone();
            Box::pin(async move {
                asked.fetch_add(1, Ordering::SeqCst);
                // Held to the end of the answer: the hub takes its time.
                let _until_answered = release.acquire().await;
                if native == taken {
                    Ok(())
                } else {
                    Err("store_error: disk full".to_string())
                }
            })
        })
    }

    /// Wait until the hub has been asked `count` times.
    async fn asked(asked: &AtomicUsize, count: usize) {
        for _ in 0..400 {
            if asked.load(Ordering::SeqCst) >= count {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!(
            "the hub was asked {} times, not {count}",
            asked.load(Ordering::SeqCst)
        );
    }

    #[tokio::test]
    async fn a_native_id_is_handed_up_once_at_a_time_and_whoever_waits_hears_that_answer() {
        let hand_up = NativeHandUp::default();
        let asks = Arc::new(AtomicUsize::new(0));
        let release = Arc::new(Semaphore::new(0));
        let binder = slow_hub(asks.clone(), release.clone(), "native-1");

        // An adapter naming the id on three events in a row: one hand-up.
        for _ in 0..3 {
            hand_up.in_background(binder.clone(), "native-1".to_string(), "sess-1".to_string());
        }
        // A turn that must have the answer before it sends waits for the
        // hand-up on its way; it does not ask again.
        let waiter = tokio::spawn({
            let (hand_up, binder) = (hand_up.clone(), binder.clone());
            async move { hand_up.waiting(binder, "native-1".to_string()).await }
        });
        asked(&asks, 1).await;
        tokio::task::yield_now().await;
        assert_eq!(asks.load(Ordering::SeqCst), 1, "one hand-up at a time");
        assert!(!hand_up.is_bound());
        release.add_permits(1);
        assert_eq!(waiter.await.unwrap(), Ok(()));
        assert!(hand_up.is_bound());
        // The hub keeps the id: nothing more is asked of it.
        hand_up.in_background(binder.clone(), "native-1".to_string(), "sess-1".to_string());
        assert_eq!(
            hand_up
                .waiting(binder.clone(), "native-1".to_string())
                .await,
            Ok(())
        );
        assert_eq!(asks.load(Ordering::SeqCst), 1);
        // The hub says it keeps nothing for the session: the next turn hands
        // the id up again.
        hand_up.mark_unbound();
        release.add_permits(1);
        assert_eq!(
            hand_up
                .waiting(binder.clone(), "native-1".to_string())
                .await,
            Ok(())
        );
        assert_eq!(asks.load(Ordering::SeqCst), 2);

        // A hub that refuses: a turn waiting on a hand-up on its way hears
        // that refusal, then makes its own — which is refused in its turn.
        let refused = NativeHandUp::default();
        let release = Arc::new(Semaphore::new(0));
        let binder = slow_hub(asks.clone(), release.clone(), "native-1");
        let first = tokio::spawn({
            let (refused, binder) = (refused.clone(), binder.clone());
            async move { refused.waiting(binder, "native-2".to_string()).await }
        });
        asked(&asks, 3).await;
        let second = tokio::spawn({
            let (refused, binder) = (refused.clone(), binder.clone());
            async move { refused.waiting(binder, "native-2".to_string()).await }
        });
        tokio::task::yield_now().await;
        assert_eq!(
            asks.load(Ordering::SeqCst),
            3,
            "the second waits for the first"
        );
        release.add_permits(1);
        assert_eq!(
            first.await.unwrap(),
            Err("store_error: disk full".to_string())
        );
        asked(&asks, 4).await;
        assert!(!refused.is_bound());
        release.add_permits(1);
        assert_eq!(
            second.await.unwrap(),
            Err("store_error: disk full".to_string())
        );
    }
}

#[cfg(test)]
mod event_id_tests {
    use super::*;
    use crate::adapter::{AdapterEvent, AdapterOutcome};
    use berry_protocol::StreamRef;

    /// An adapter that is never asked to run: only the runner's own events
    /// are looked at.
    struct Idle;

    #[async_trait::async_trait]
    impl AgentAdapter for Idle {
        fn name(&self) -> &'static str {
            "idle"
        }

        async fn run_turn(
            &self,
            _ctx: TurnContext,
            _prompt: String,
            _events: mpsc::UnboundedSender<AdapterEvent>,
        ) -> AdapterOutcome {
            unreachable!("the adapter is not asked to run")
        }
    }

    fn started(runner: &TurnRunner, turn_id: &str) -> String {
        runner
            .build_event(
                turn_id,
                AdapterEvent::new(BerryEventPayload::TurnStarted {
                    trigger: Some("user_prompt".into()),
                    started_modes: None,
                    model: None,
                    attempt: None,
                }),
            )
            .event_id
    }

    #[test]
    fn the_same_turn_number_in_another_life_of_the_runner_is_another_event() {
        // A restarted runner numbers its turns again; the hub keeps each id
        // once, so the new life's `turn.started` must not be the old one's.
        let first = TurnRunner::new("sess-1", Arc::new(Idle)).with_incarnation("life-1");
        let again = TurnRunner::new("sess-1", Arc::new(Idle)).with_incarnation("life-2");
        assert_eq!(first.next_turn_id(), again.next_turn_id());
        let (a, b) = (started(&first, "turn_1"), started(&again, "turn_1"));
        assert_ne!(a, b, "two lives told the same event");
        for id in [&a, &b] {
            assert!(id.starts_with("evt_") && id.len() == 36, "shape: {id}");
        }
        // Within one life the turn's number still tells its events apart.
        assert_ne!(started(&again, "turn_2"), b);
        // The event itself still names its turn as it is.
        let event = again.build_event(
            "turn_1",
            AdapterEvent::new(BerryEventPayload::TurnStarted {
                trigger: None,
                started_modes: None,
                model: None,
                attempt: None,
            }),
        );
        assert_eq!(event.turn_id.as_deref(), Some("turn_1"));
        assert_eq!(event.source.native_turn_id.as_deref(), Some("turn_1"));
    }

    #[test]
    fn a_turn_the_hub_numbered_takes_its_number_and_never_one_below_its_own() {
        let runner = TurnRunner::new("sess-1", Arc::new(Idle));
        // A hub that numbers past the log: the new life's first turn is not
        // `turn_1` again.
        assert_eq!(runner.turn_id_for(Some(7)), "turn_7");
        // Its count moved with it.
        assert_eq!(runner.turn_id_for(None), "turn_8");
        // A number below what this life already reached is not taken: two
        // turns it runs at once keep different ids.
        assert_eq!(runner.turn_id_for(Some(3)), "turn_9");
        assert_eq!(runner.turn_id_for(Some(12)), "turn_12");
    }

    #[test]
    fn a_hub_assigned_turn_keeps_its_identity_in_every_life() {
        // The hub holds the session's whole log and hands each turn an id
        // that no other turn, in this life or any other, carries. The runner
        // takes it as it is for the turn, its answer/thinking ids and its
        // events: two lives given the same id produce the same event ids for
        // the same events (a retry is the same event), and neither invents
        // `@<life>` or counts a number of its own.
        let first = TurnRunner::new("sess-1", Arc::new(Idle)).with_incarnation("life-1");
        let again = TurnRunner::new("sess-1", Arc::new(Idle)).with_incarnation("life-2");
        assert_eq!(
            first.turn_id_for_params(Some("turn_17"), Some(17)),
            "turn_17"
        );
        assert_eq!(
            again.turn_id_for_params(Some("turn_17"), Some(17)),
            "turn_17"
        );
        assert_eq!(started(&first, "turn_17"), started(&again, "turn_17"));
        let event = first.build_event(
            "turn_17",
            AdapterEvent::new(BerryEventPayload::TurnStarted {
                trigger: None,
                started_modes: None,
                model: None,
                attempt: None,
            }),
        );
        assert_eq!(event.turn_id.as_deref(), Some("turn_17"));
        assert_eq!(event.source.native_turn_id.as_deref(), Some("turn_17"));
        // The hub's id wins over the runner's own count, even below it.
        let below = TurnRunner::new("sess-1", Arc::new(Idle));
        assert_eq!(below.turn_id_for(None), "turn_1");
        assert_eq!(below.turn_id_for_params(Some("turn_3"), Some(3)), "turn_3");
        assert_eq!(below.turn_id_for(None), "turn_4");
        // An id the hub would not send is not taken; the runner's own stands.
        assert_eq!(
            below.turn_id_for_params(Some("../../etc/passwd"), Some(9)),
            "turn_9"
        );
    }

    #[test]
    fn every_event_of_a_turn_is_its_own_identity() {
        // The event's monotonic sequence separates repeated events of the
        // same shape (a second delta of the same item), and a hub-assigned
        // turn needs no occurrence counter or life suffix to do it.
        let runner = TurnRunner::new("sess-1", Arc::new(Idle)).with_incarnation("life-1");
        runner.turn_id_for_params(Some("turn_5"), Some(5));
        let delta = || {
            let mut ev = AdapterEvent::new(BerryEventPayload::MessageDelta {
                stream: StreamRef::text("msg-turn_5"),
                offset: 0,
                delta: "x".into(),
                revision: None,
            });
            ev.native_item_id = Some("msg-turn_5".into());
            ev
        };
        let a = runner.build_event("turn_5", delta()).event_id;
        let b = runner.build_event("turn_5", delta()).event_id;
        assert_ne!(a, b, "two events of one turn shared an id");
        assert!(a.starts_with("evt_") && a.len() == 36, "shape: {a}");
    }
}

/// The hold, through a whole turn: what the adapter streams in pieces is what
/// the hub is sent joined, in order, and never kept past the turn's end.
#[cfg(test)]
mod stream_hold_tests {
    use super::*;
    use crate::adapter::{AdapterEvent, AdapterOutcome};

    /// Streams thinking in pieces, a usage event before each, `gap` between
    /// one piece and the next.
    struct Dribble {
        pieces: Vec<&'static str>,
        gap: Duration,
        after: Option<BerryEventPayload>,
    }

    #[async_trait::async_trait]
    impl AgentAdapter for Dribble {
        fn name(&self) -> &'static str {
            "dribble"
        }

        async fn run_turn(
            &self,
            _ctx: TurnContext,
            _prompt: String,
            events: mpsc::UnboundedSender<AdapterEvent>,
        ) -> AdapterOutcome {
            let mut offset = 0u64;
            for (n, piece) in self.pieces.iter().enumerate() {
                let _ = events.send(AdapterEvent::new(BerryEventPayload::UsageThinking {
                    tokens: n as i64 + 1,
                    delta: Some(1),
                    model: None,
                }));
                let _ = events.send(AdapterEvent::new(BerryEventPayload::ThinkingDelta {
                    stream: berry_protocol::StreamRef {
                        stream_id: "think_1".into(),
                        kind: berry_protocol::StreamKind::Reasoning,
                    },
                    offset,
                    delta: (*piece).into(),
                    revision: Some(1),
                }));
                offset += piece.chars().count() as u64;
                tokio::time::sleep(self.gap).await;
            }
            if let Some(payload) = self.after.clone() {
                let _ = events.send(AdapterEvent::new(payload));
            }
            AdapterOutcome::completed(Some("end_turn".into()))
        }
    }

    fn notice() -> BerryEventPayload {
        BerryEventPayload::Notice {
            severity: None,
            title: None,
            description: None,
            message: Some("halfway".into()),
            code: None,
            source: None,
            data: None,
            in_transcript: None,
        }
    }

    async fn streamed(runner: &TurnRunner) -> Vec<BerryEvent> {
        let mut events = Vec::new();
        runner
            .run_prompt(
                "turn_1".into(),
                "hi".into(),
                None,
                CancellationToken::new(),
                |event| events.push(event),
            )
            .await;
        events
    }

    fn thinking_deltas(events: &[BerryEvent]) -> Vec<(u64, String)> {
        events
            .iter()
            .filter_map(|event| match &event.payload {
                BerryEventPayload::ThinkingDelta { offset, delta, .. } => {
                    Some((*offset, delta.clone()))
                }
                _ => None,
            })
            .collect()
    }

    const PIECES: [&str; 9] = [
        "We ", "need ", "to ", "look ", "at ", "how ", "it ", "all ", "fits",
    ];

    #[tokio::test]
    async fn the_pieces_of_a_stream_leave_as_one_event_when_they_come_together() {
        let runner = TurnRunner::new(
            "sess-hold",
            Arc::new(Dribble {
                pieces: PIECES.to_vec(),
                gap: Duration::ZERO,
                after: None,
            }),
        )
        .with_stream_hold(Duration::from_millis(100));
        let events = streamed(&runner).await;

        assert_eq!(
            thinking_deltas(&events),
            [(0, PIECES.concat())],
            "nine pieces in, one event out"
        );
        let usage: Vec<(i64, Option<i64>)> = events
            .iter()
            .filter_map(|event| match &event.payload {
                BerryEventPayload::UsageThinking { tokens, delta, .. } => Some((*tokens, *delta)),
                _ => None,
            })
            .collect();
        assert_eq!(
            usage,
            [(9, Some(9))],
            "nine usage events in, one out: the latest count, the sum of what was added"
        );
        assert_eq!(events.last().unwrap().payload.type_name(), "turn.ended");
    }

    #[tokio::test]
    async fn what_was_held_goes_before_what_came_after_it() {
        let runner = TurnRunner::new(
            "sess-hold",
            Arc::new(Dribble {
                pieces: PIECES[..2].to_vec(),
                gap: Duration::ZERO,
                after: Some(notice()),
            }),
        )
        .with_stream_hold(Duration::from_millis(100));
        let events = streamed(&runner).await;
        let order: Vec<&str> = events
            .iter()
            .map(|event| event.payload.type_name())
            .collect();
        assert_eq!(
            order,
            [
                "turn.started",
                "usage.thinking",
                "thinking.delta",
                "notice",
                "turn.ended",
            ]
        );
    }

    #[tokio::test]
    async fn a_piece_that_comes_after_the_window_is_another_event() {
        // Further apart than the hold: each goes on its own, and the first
        // goes without waiting for the second.
        let runner = TurnRunner::new(
            "sess-hold",
            Arc::new(Dribble {
                pieces: PIECES[..2].to_vec(),
                gap: Duration::from_millis(300),
                after: None,
            }),
        )
        .with_stream_hold(Duration::from_millis(20));
        let events = tokio::time::timeout(Duration::from_secs(5), streamed(&runner))
            .await
            .expect("the window lets a held event go without a next piece");
        assert_eq!(
            thinking_deltas(&events),
            [(0, "We ".into()), (3, "need ".into())]
        );
    }

    #[tokio::test]
    async fn a_turn_runner_holds_nothing_until_it_is_told_to() {
        let runner = TurnRunner::new(
            "sess-hold",
            Arc::new(Dribble {
                pieces: PIECES.to_vec(),
                gap: Duration::ZERO,
                after: None,
            }),
        );
        let events = streamed(&runner).await;
        assert_eq!(thinking_deltas(&events).len(), PIECES.len());
    }
}
