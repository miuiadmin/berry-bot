//! Per-session turn runner: drives an [`AgentAdapter`] for one prompt and
//! stamps every emitted event with the unified `BerryEvent` envelope.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use berry_protocol::{
    BERRY_EVENT_SCHEMA_VERSION, BerryEvent, BerryEventPayload, ErrorRecord, EventIdInput,
    EventSource, GoalStatus, Origin, RpcError, SourceKind, derive_event_id,
};
use tokio::sync::mpsc;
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
use crate::util::lock_or_recover;

/// Default maximum number of turn-stall notices emitted per turn.
pub const DEFAULT_STALL_MAX_NOTICES: usize = 3;

/// Wall-clock milliseconds since the Unix epoch.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Key into [`TurnRunner::revisions`]: `(turn_id, event_type, native_item_id)`.
type RevisionKey = (String, String, Option<String>);

/// Owns one session's adapter and monotonic counters.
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
    /// Per `(turn_id, event_type, native_item_id)` occurrence counter mapped
    /// into `EventIdInput.revision`, so repeated deltas of the same item get
    /// distinct derived ids while first occurrences stay deterministic.
    revisions: Mutex<HashMap<RevisionKey, i64>>,
    /// Runner-side per-session state driven by hub commands (`session_config`,
    /// `goal`, `plan_response`) and folded provider goal/plan events.
    runtime: Mutex<SessionRuntimeState>,
    /// H-08: persisted native session id (resume) cache.
    native_session_id: Mutex<Option<String>>,
    /// H-08: optional persistent state store.
    state: Option<Arc<StateStore>>,
    /// H-12: runner-wide default model (`--model` / `BERRY_RUNNER_MODEL`).
    default_model: Option<String>,
    /// H-16: per-turn timeout (`None` = disabled).
    turn_timeout: Option<Duration>,
    /// H-16: turn-stall notice threshold (`None` = disabled).
    turn_stall: Option<Duration>,
    stall_max_notices: usize,
    /// H-16: child process tracker.
    processes: Option<Arc<ProcessTracker>>,
    /// H-08: how a native session id is handed up to the hub, which keeps it
    /// for the session and answers (`runner.session.state`).
    native_session_binder: Option<NativeSessionBinder>,
    /// H-12: how the effort a turn really ran with is told to the hub.
    effort_reporter: Option<EffortReporter>,
    /// H-08: whether the hub keeps this session's native id — it said so with
    /// the last prompt, or a hand-up was answered.
    native_bound: Arc<AtomicBool>,
    /// H-08: whether a hand-up is under way (one at a time).
    native_handing_up: Arc<AtomicBool>,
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
            revisions: Mutex::new(HashMap::new()),
            runtime: Mutex::new(SessionRuntimeState::default()),
            native_session_id: Mutex::new(None),
            state: None,
            default_model: None,
            turn_timeout: None,
            turn_stall: None,
            stall_max_notices: DEFAULT_STALL_MAX_NOTICES,
            processes: None,
            native_session_binder: None,
            effort_reporter: None,
            native_bound: Arc::new(AtomicBool::new(false)),
            native_handing_up: Arc::new(AtomicBool::new(false)),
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

    /// Turn stall notice watchdog (H-16).
    pub fn with_turn_stall(mut self, stall: Option<Duration>, max_notices: usize) -> Self {
        self.turn_stall = stall.filter(|d| !d.is_zero());
        self.stall_max_notices = max_notices.max(1);
        self
    }

    /// Child-process tracker (H-16).
    pub fn with_processes(mut self, processes: Arc<ProcessTracker>) -> Self {
        self.processes = Some(processes);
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
                self.native_bound.store(true, Ordering::SeqCst);
            }
            None => {
                self.native_bound.store(false, Ordering::SeqCst);
            }
        }
    }

    /// Whether the hub keeps this session's native id.
    pub fn native_session_bound(&self) -> bool {
        self.native_bound.load(Ordering::SeqCst)
    }

    /// What the adapter of this turn needs to hand a native id up before it
    /// sends the session's message: nothing when the hub already keeps the id
    /// or when there is no one to ask.
    fn binder_for_turn(&self) -> Option<NativeSessionBinder> {
        if self.native_session_bound() {
            return None;
        }
        let binder = self.native_session_binder.clone()?;
        let bound = self.native_bound.clone();
        let handing_up = self.native_handing_up.clone();
        Some(NativeSessionBinder::new(move |native| {
            let binder = binder.clone();
            let bound = bound.clone();
            let handing_up = handing_up.clone();
            Box::pin(async move {
                if bound.load(Ordering::SeqCst) {
                    return Ok(());
                }
                if handing_up.swap(true, Ordering::SeqCst) {
                    return Err("the session's id is already being handed up".to_string());
                }
                let result = binder.bind(native).await;
                handing_up.store(false, Ordering::SeqCst);
                if result.is_ok() {
                    bound.store(true, Ordering::SeqCst);
                }
                result
            })
        }))
    }

    /// An adapter that learns the id only once the message is on its way
    /// cannot wait for the hub's answer: the id is handed up in the
    /// background, and the next turn finds it on record or hands it up again.
    fn hand_up_in_background(&self, native: &str) {
        if let Some(binder) = self.binder_for_turn() {
            let native = native.to_string();
            tokio::spawn(async move {
                if let Err(reason) = binder.bind(native).await {
                    tracing::warn!(
                        reason = %reason,
                        "the session's native id could not be handed up to the hub; it is kept on this runner and handed up again next turn"
                    );
                }
            });
        }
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

    /// Record runner-local model / reasoning effort overrides (H-12).
    pub fn apply_model_config(&self, model: Option<String>, reasoning_effort: Option<String>) {
        lock_or_recover(&self.runtime).apply_model_config(model, reasoning_effort);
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
            last_source_seq: self.source_seq.load(Ordering::SeqCst),
            ..SessionState::new(&self.session_id)
        };
        drop(runtime);
        if let Err(err) = store.save(&state) {
            tracing::warn!(session_id = %self.session_id, error = %err, "failed to persist runner session state");
        }
        Some(state)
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

    /// Allocate the next turn id for this session.
    pub fn next_turn_id(&self) -> String {
        let n = self.turn_counter.fetch_add(1, Ordering::SeqCst) + 1;
        format!("turn_{n}")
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
        let native_session_id = self.native_session_id();
        let event_id = derive_event_id(&EventIdInput {
            session_id: &self.session_id,
            agent: Some(agent),
            native_session_id: native_session_id.as_deref(),
            native_turn_id: None,
            native_item_id,
            event_type: payload.type_name(),
            revision: None,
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
                backend: Some(agent.to_string()),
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
    fn build_event(&self, turn_id: &str, ev: AdapterEvent) -> BerryEvent {
        let seq = self.source_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let agent = self.adapter.name();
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
        let revision = {
            let key = (
                turn_id.to_string(),
                ev.payload.type_name().to_string(),
                ev.native_item_id.clone(),
            );
            let mut revisions = lock_or_recover(&self.revisions);
            let count = revisions.entry(key).or_insert(0);
            let rev = if *count == 0 { None } else { Some(*count) };
            *count += 1;
            rev
        };
        let event_id = derive_event_id(&EventIdInput {
            session_id: &self.session_id,
            agent: Some(agent),
            native_session_id: native_session_id.as_deref(),
            native_turn_id: Some(native_turn_id.as_str()),
            native_item_id: ev.native_item_id.as_deref(),
            event_type: ev.payload.type_name(),
            revision,
        });
        let channel = ev.channel.unwrap_or_else(|| default_channel(&ev.payload));
        let timestamp = now_ms();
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
                backend: Some(agent.to_string()),
                native_session_id,
                native_turn_id: Some(native_turn_id),
                native_item_id: ev.native_item_id,
                agent_id: ev.agent_id,
                parent_agent_id: ev.parent_agent_id,
                ..Default::default()
            },
            parent_event_id: None,
            correlation_id: None,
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
        self.run_prompt_with_emitter(turn_id, prompt, cwd, cancel, move |event| {
            emit(event);
            std::future::ready(())
        })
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
    /// - turn stall (`with_turn_stall`): when the adapter emits no event for
    ///   the configured interval, emits at most `stall_max_notices` `notice`
    ///   events (`severity: "warning"`); it never cancels the turn.
    pub async fn run_prompt_with_emitter<F, Fut>(
        &self,
        turn_id: String,
        prompt: String,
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
                    }),
                );
                emit(ended).await;
                self.persist_state(cwd.as_deref());
                return outcome;
            }
        }

        let (session_config, goal, model_launch, relay, bind_native_session, report_effort) = {
            let runtime = lock_or_recover(&self.runtime);
            (
                runtime.config.clone(),
                runtime.goal.clone(),
                runtime.model_launch.clone(),
                runtime.relay.clone(),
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
            goal,
            native_session_id: self.native_session_id(),
            model,
            reasoning_effort: self.effective_reasoning_effort(),
            model_launch,
            relay,
            bind_native_session,
            report_effort,
            processes: self.processes.clone(),
        };
        let (tx, mut rx) = mpsc::unbounded_channel::<AdapterEvent>();
        let adapter = self.adapter.clone();
        let task_ctx = ctx.clone();
        let mut handle = tokio::spawn(async move { adapter.run_turn(task_ctx, prompt, tx).await });

        let timeout_deadline = self.turn_timeout.map(|d| tokio::time::Instant::now() + d);
        let mut timed_out = false;
        let mut hard_deadline: Option<tokio::time::Instant> = None;
        let stall_interval = self.turn_stall;
        let mut stall_notices = 0usize;
        let mut last_activity = tokio::time::Instant::now();
        let mut next_stall = stall_interval.map(|d| last_activity + d);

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
                    stall_notices += 1;
                    let silent_ms = last_activity.elapsed().as_millis() as u64;
                    let notice = self.build_event(
                        &turn_id,
                        AdapterEvent::new(BerryEventPayload::Notice {
                            severity: Some("warning".into()),
                            title: Some("agent silent".into()),
                            description: None,
                            message: Some(format!(
                                "agent silent for {}s while the turn is still open",
                                silent_ms / 1000
                            )),
                        }),
                    );
                    emit(notice).await;
                    next_stall = if stall_notices < self.stall_max_notices {
                        Some(tokio::time::Instant::now() + stall_interval.unwrap_or(Duration::from_secs(180)))
                    } else {
                        None
                    };
                }
                maybe = rx.recv() => match maybe {
                    Some(ev) => {
                        last_activity = tokio::time::Instant::now();
                        if let Some(interval) = stall_interval {
                            next_stall = Some(last_activity + interval);
                            if stall_notices < self.stall_max_notices {
                                // Keep the notice cadence pinned to the interval.
                            }
                        }
                        let event = self.build_event(&turn_id, ev);
                        emit(event).await;
                    }
                    None => {
                        break match handle.await {
                            Ok(o) => o,
                            Err(e) => AdapterOutcome::failed(format!("adapter task failed: {e}")),
                        };
                    }
                },
                res = &mut handle => {
                    while let Ok(ev) = rx.try_recv() {
                        let event = self.build_event(&turn_id, ev);
                        emit(event).await;
                    }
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
        let duration_ms = started_at.elapsed().as_millis() as i64;
        let ended = self.build_event(
            &turn_id,
            AdapterEvent::new(BerryEventPayload::TurnEnded {
                outcome: outcome.outcome.clone(),
                stop_reason: outcome.stop_reason.clone(),
                num_turns: outcome.num_turns,
                duration_ms: Some(duration_ms),
                error: outcome.error.clone(),
            }),
        );
        emit(ended).await;
        self.persist_state(cwd.as_deref());
        outcome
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
