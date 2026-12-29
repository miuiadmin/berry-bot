//! ACP (Agent Client Protocol) adapter: JSON-RPC 2.0 over NDJSON stdin/stdout.
//!
//! One child process is spawned per turn. Requests written by the runner use
//! incrementing JSON numbers as `id`. Responses are matched by stringified
//! id. Reverse requests (`session/request_permission`, and anything else with
//! an `id` + `method`) are answered inline: permission requests follow the
//! configured [`PermissionMode`] — `auto` selects the first `allow_once` /
//! `allow_always` option (else the first option) immediately, while `defer`
//! registers a waiter with the shared [`PermissionBroker`] and awaits a
//! `hub.command.respond_permission` decision, the turn cancel token, or a
//! timeout.
//!
//! Question/elicitation reverse requests (`elicitation/create` — ACP form
//! elicitation — and Cursor's `cursor/ask_question` extension) emit
//! `question.requested`, register a waiter with the shared [`QuestionBroker`]
//! and await a `hub.command.respond_question` answer, the turn cancel token,
//! or a timeout. The agent receives ACP `{"action":"accept","content":...}` /
//! `{"action":"decline"}` / `{"action":"cancel"}` (Cursor gets its nested
//! `{"outcome":{...}}` envelope). Any other reverse request gets JSON-RPC
//! error `-32601`.
//!
//! Cancellation semantics: when `ctx.cancel` fires while `session/prompt` is
//! pending, the runner sends the `session/cancel` notification and waits up to
//! 1 second for the agent to answer the in-flight prompt request; whether or
//! not an answer arrives the outcome is `cancelled` and the child is killed.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine as _;
use berry_protocol::{
    BackgroundTaskRecord, BerryEventPayload, Channel, GoalRecord, GoalStatus, PermissionOption,
    PermissionRequestRecord, PlanEntry, PlanRecord, QuestionRecord, StreamRef, ToolCallRecord,
    ToolKind, ToolStatus, UsageRecord,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

use crate::adapter::{AdapterEvent, AdapterOutcome, AgentAdapter, EventSink, TurnContext};
use crate::config::PermissionMode;
use crate::permission::{PermissionBroker, PermissionDecision};
use crate::question::{QuestionBroker, QuestionDecision};
use crate::util::lock_or_recover;

/// Default time to wait for a client permission decision in `defer` mode.
pub const DEFAULT_PERMISSION_TIMEOUT: Duration = Duration::from_secs(300);
/// Default time to wait for a client's answer to an ACP question/elicitation.
pub const DEFAULT_QUESTION_TIMEOUT: Duration = Duration::from_secs(300);
/// Env override for the question timeout in milliseconds (default 300000).
pub const QUESTION_TIMEOUT_ENV: &str = "BERRY_RUNNER_QUESTION_TIMEOUT_MS";

pub(crate) fn question_timeout_from_env() -> Duration {
    std::env::var(QUESTION_TIMEOUT_ENV)
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|ms| *ms > 0)
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_QUESTION_TIMEOUT)
}

/// Where a live dsh process listens for mid-turn steers.
#[derive(Debug, Clone)]
struct SteerEndpoint {
    native_session_id: String,
    port: u16,
    token: String,
}

pub struct AcpAdapter {
    command: Vec<String>,
    permission_mode: PermissionMode,
    permission_timeout: Duration,
    question_timeout: Duration,
    /// Adapter name reported to `AgentAdapter::name()` (and therefore
    /// `event.source.agent`). `acp` for raw `acp:`/`mock:` specs; the flavor
    /// key for declarative flavor specs (see [`crate::flavors`]).
    name: &'static str,
    /// Flavor key whose env defaults/removals apply when spawning (see
    /// [`crate::flavors::apply_flavor_env`]).
    flavor: Option<&'static str>,
    /// Whether dsh's two sidecar bridges (questions, assistant stream) ride
    /// this adapter: said outright here, else by the launch's shape and the
    /// environment ([`crate::dsh_bridges::wanted`]) when the flavor is dsh.
    dsh_bridges: Option<(bool, bool)>,
    /// Warm dsh processes kept between turns of one session: a new turn on
    /// the same session skips spawning node+dsh and replaying the whole
    /// session log through `session/resume`.
    warm: Mutex<HashMap<String, WarmProcess>>,
    /// Loopback steer endpoints reported by kept dsh stream plugins, by Berry
    /// session id. A warm process owns its endpoint across turns.
    steer_endpoints: Arc<Mutex<HashMap<String, SteerEndpoint>>>,
}

impl AcpAdapter {
    /// Construct with the default permission mode (`defer`).
    pub fn new(command: Vec<String>) -> Self {
        Self::with_permission_mode(command, PermissionMode::Defer)
    }

    pub fn with_permission_mode(command: Vec<String>, permission_mode: PermissionMode) -> Self {
        Self {
            command,
            permission_mode,
            permission_timeout: DEFAULT_PERMISSION_TIMEOUT,
            question_timeout: question_timeout_from_env(),
            name: "acp",
            flavor: None,
            dsh_bridges: None,
            warm: Mutex::new(HashMap::new()),
            steer_endpoints: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Say whether dsh's question bridge and assistant-stream bridge ride
    /// this adapter, whatever its command is.
    pub fn with_dsh_bridges(mut self, questions: bool, stream: bool) -> Self {
        self.dsh_bridges = Some((questions, stream));
        self
    }

    /// Tag this adapter as a declarative ACP flavor: `name()` returns the
    /// flavor key and the flavor's env defaults are applied at spawn.
    pub fn with_flavor(mut self, key: &'static str) -> Self {
        self.flavor = Some(key);
        self.name = key;
        self
    }

    pub fn flavor(&self) -> Option<&'static str> {
        self.flavor
    }

    /// Override the `defer` decision timeout (defaults to 300s).
    pub fn with_permission_timeout(mut self, timeout: Duration) -> Self {
        self.permission_timeout = timeout;
        self
    }

    /// Override the question/elicitation wait timeout (defaults to 300s or
    /// `BERRY_RUNNER_QUESTION_TIMEOUT_MS`).
    pub fn with_question_timeout(mut self, timeout: Duration) -> Self {
        self.question_timeout = timeout;
        self
    }

    pub fn permission_mode(&self) -> PermissionMode {
        self.permission_mode
    }

    pub fn command(&self) -> &[String] {
        &self.command
    }
}

type PendingMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>>;

struct Connection {
    writer: mpsc::UnboundedSender<String>,
    pending: PendingMap,
    next_id: AtomicU64,
}

impl Connection {
    /// Send a JSON-RPC request and await its result.
    async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let key = id.to_string();
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = lock_or_recover(&self.pending);
            pending.insert(key.clone(), tx);
        }
        let frame = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        if self.writer.send(frame.to_string()).is_err() {
            lock_or_recover(&self.pending).remove(&key);
            return Err("agent stdin is closed".into());
        }
        match rx.await {
            Ok(result) => result,
            Err(_) => Err("agent connection closed before responding".into()),
        }
    }

    fn send_value(&self, value: Value) {
        let _ = self.writer.send(value.to_string());
    }

    fn notify(&self, method: &str, params: Value) {
        self.send_value(json!({"jsonrpc": "2.0", "method": method, "params": params}));
    }
}

struct AcpTurnState {
    session_id: String,
    turn_id: String,
    text: String,
    text_settled: bool,
    thinking: String,
    thinking_settled: bool,
    tools: HashMap<String, ToolCallRecord>,
    /// Semantic tool name per call (title/name/rawInput-derived), used by the
    /// goal / workflow / subagent / background projections.
    tool_semantic_names: HashMap<String, String>,
    goal: crate::goal::GoalState,
    workflow: crate::workflow::WorkflowState,
    subagents: crate::subagent::SubagentState,
    background: crate::background::BackgroundState,
    compaction_count: u32,
    diag: crate::diag::DiagState,
    /// dsh says each text cumulatively — in what its stream bridge shows and
    /// in the chunk it commits — so what it says is reconciled with what the
    /// stream said already. The other agents' chunks are said as they come.
    cumulative: bool,
    /// dsh's live stream for the turn (the assistant-stream bridge).
    live: LiveStream,
    /// When each kind of stream notice was said last.
    said_at: HashMap<&'static str, std::time::Instant>,
    /// dsh's compaction in progress, as its notice said of it — for the
    /// canonical compaction events every reader shows as one.
    dsh_compaction: Option<String>,
    dsh_compaction_started_at: Option<std::time::Instant>,
    dsh_compaction_tokens_before: Option<i64>,
    dsh_compaction_trigger: Option<String>,
    /// The error id of the retry currently in flight (resolved when an
    /// answer or tool actually arrives, never merely because a retry began).
    dsh_retry_error_id: Option<String>,
    /// Latest `configOptions` value from `session/new|resume|load` or a
    /// `config_option_update`, in the response shape
    /// (`{"configOptions": [...]}`).
    config_options: Option<Value>,
    /// dsh's exact `turn/end` reason (see `dsh_bridges::Notice::TurnEnd`).
    turn_end_kind: Option<String>,
    turn_end_code: Option<String>,
    turn_end_message: Option<String>,
    turn_end_abort: Option<String>,
    // Latest ACP `usage_update` context figures, kept when provider usage
    // arrives so one payload version does not wipe the other.
    context_tokens: Option<i64>,
    context_window: Option<i64>,
}

impl AcpTurnState {
    fn new(session_id: String, turn_id: String, cumulative: bool) -> Self {
        Self {
            session_id,
            turn_id,
            text: String::new(),
            text_settled: false,
            thinking: String::new(),
            thinking_settled: false,
            tools: HashMap::new(),
            tool_semantic_names: HashMap::new(),
            goal: crate::goal::GoalState::new(),
            workflow: crate::workflow::WorkflowState::new(),
            subagents: crate::subagent::SubagentState::new(),
            background: crate::background::BackgroundState::new(),
            compaction_count: 0,
            diag: crate::diag::DiagState::new(),
            cumulative,
            live: LiveStream::default(),
            said_at: HashMap::new(),
            dsh_compaction: None,
            dsh_compaction_started_at: None,
            dsh_compaction_tokens_before: None,
            dsh_compaction_trigger: None,
            dsh_retry_error_id: None,
            config_options: None,
            turn_end_kind: None,
            turn_end_code: None,
            turn_end_message: None,
            turn_end_abort: None,
            context_tokens: None,
            context_window: None,
        }
    }

    /// The stream of the text shown now. An attempt dsh abandoned (a model
    /// request retried) ends its stream with what it had shown, and what
    /// comes after is another stream — so the turn's answer is never a failed
    /// attempt's half-sentence with the next one's glued on.
    fn text_stream(&self) -> StreamRef {
        StreamRef::text(self.stream_id("msg"))
    }

    fn thinking_stream(&self) -> StreamRef {
        StreamRef::reasoning(self.stream_id("think"))
    }

    fn stream_id(&self, prefix: &str) -> String {
        match self.live.segment {
            0 => format!("{prefix}-{}", self.turn_id),
            segment => format!("{prefix}-{}-{segment}", self.turn_id),
        }
    }

    /// Text the agent committed, on the ACP wire. dsh's is the same text its
    /// live stream showed, at its end: only what the stream did not say yet
    /// is new, whichever channel spoke first (recorded from dsh 0.3.0-rc.5:
    /// the wire first, the bridge's final snapshot and the attempt's end a
    /// moment after).
    fn push_text(&mut self, text: &str, events: &crate::adapter::EventSink) {
        let delta = if self.cumulative {
            self.live.text_committed = true;
            reconcile(self.live.shown(false), text)
        } else {
            text.to_string()
        };
        self.say_text(&delta, events);
        self.live.settle_committed();
    }

    fn push_thinking(&mut self, text: &str, events: &crate::adapter::EventSink) {
        let delta = if self.cumulative {
            self.live.thinking_committed = true;
            reconcile(self.live.shown(true), text)
        } else {
            text.to_string()
        };
        self.say_thinking(&delta, events);
        self.live.settle_committed();
    }

    /// Say `delta` of the answer after what the stream said. A stream's
    /// `offset` counts characters, as every reader of it does: in bytes, text
    /// in Chinese reads as a stream that lost its place.
    fn say_text(&mut self, delta: &str, events: &crate::adapter::EventSink) {
        if delta.is_empty() {
            return;
        }
        let offset = self.text.chars().count() as u64;
        self.text.push_str(delta);
        let _ = events.send(AdapterEvent::new(BerryEventPayload::MessageDelta {
            stream: self.text_stream(),
            offset,
            delta: delta.to_string(),
            revision: Some(1),
        }));
    }

    fn say_thinking(&mut self, delta: &str, events: &crate::adapter::EventSink) {
        if delta.is_empty() {
            return;
        }
        let offset = self.thinking.chars().count() as u64;
        self.thinking.push_str(delta);
        let _ = events.send(AdapterEvent::new(BerryEventPayload::ThinkingDelta {
            stream: self.thinking_stream(),
            offset,
            delta: delta.to_string(),
            revision: Some(1),
        }));
    }

    /// Record a DSH subagent the notices have not introduced yet (a missed
    /// catalog, or a live snapshot that beat the catalog). Nothing happens
    /// when the child is already tracked or has ended.
    fn start_dsh_subagent(
        &mut self,
        child_id: &str,
        label: Option<&str>,
        name: Option<&str>,
        mode: Option<&str>,
        elapsed_ms: Option<f64>,
        events: &crate::adapter::EventSink,
    ) {
        if self.subagents.active.contains_key(child_id) || self.subagents.is_terminal(child_id) {
            return;
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|since| since.as_millis() as i64)
            .unwrap_or(0);
        let started_at = elapsed_ms.map(|ms| now - ms.round() as i64).unwrap_or(now);
        let record = berry_protocol::SubagentRecord {
            agent_id: child_id.to_string(),
            parent_agent_id: None,
            session_id: Some(self.session_id.clone()),
            turn_id: Some(self.turn_id.clone()),
            origin: Some("provider_native".to_string()),
            driver: Some("dsh".to_string()),
            title: label
                .filter(|label| !label.trim().is_empty())
                .or_else(|| name.filter(|name| !name.trim().is_empty()))
                .or(Some("Subagent"))
                .map(String::from),
            agent_type: name.map(String::from),
            model: None,
            status: "running".to_string(),
            mode: mode.map(String::from),
            started_at: Some(started_at),
            provenance: Some("provider_event".to_string()),
            confidence: Some("strong".to_string()),
            ..Default::default()
        };
        for event in self.subagents.start_record(record) {
            let _ = events.send(event);
        }
    }

    /// One event of dsh's assistant-stream bridge: a notice, said at most so
    /// often; a snapshot, which streams what the attempt produced so far; or
    /// an attempt's end.
    /// The retry that was in flight got visible output (or ended): resolve
    /// its error once.
    fn resolve_dsh_retry(&mut self, events: &crate::adapter::EventSink) {
        if let Some(error_id) = self.dsh_retry_error_id.take() {
            let _ = events.send(AdapterEvent::new(BerryEventPayload::ErrorResolved {
                error_id: Some(error_id),
            }));
        }
    }

    fn apply_stream(
        &mut self,
        event: crate::dsh_bridges::StreamEvent,
        events: &crate::adapter::EventSink,
    ) {
        use crate::dsh_bridges::{StreamEvent, notice_message, notice_pacing};
        let now = std::time::Instant::now();
        match event {
            StreamEvent::Notice { notice, .. } => {
                // DSH injects harness material into the model's context as a
                // `user/message` whose source is not `user`: runtime-context,
                // skill-catalog, agent-instructions, tool-jobs, goal rounds,
                // compact checkpoints. That is the harness talking to the
                // model, not the conversation — never a transcript line or a
                // notice the person is shown (MF-19, 2026-12-29).
                if matches!(notice, crate::dsh_bridges::Notice::InjectedMessage { .. }) {
                    if let crate::dsh_bridges::Notice::InjectedMessage { source_kind, .. } = &notice
                    {
                        tracing::debug!(source_kind = %source_kind, "dsh injected message kept out of the transcript");
                    }
                    return;
                }
                let (kind, least) = notice_pacing(&notice);
                if !crate::dsh_bridges::notice_worth_saying_yet(&notice)
                    || self
                        .said_at
                        .get(kind)
                        .is_some_and(|said| now.duration_since(*said) < least)
                {
                    return;
                }
                self.said_at.insert(kind, now);
                // dsh says its compaction as a notice; the canonical events
                // are said of it too, so it is shown as compaction everywhere.
                // A successful end is only the canonical completed event: the
                // failure notice is for an actual error.
                let notice_text = match &notice {
                    crate::dsh_bridges::Notice::ModelRetry {
                        retry,
                        max_retries,
                        delay_ms,
                        code,
                        message,
                        retry_id,
                        provider,
                        retryable,
                        status_code,
                    } => {
                        let error_message = message
                            .clone()
                            .or_else(|| code.clone())
                            .unwrap_or_else(|| "DSH model request failed".to_string());
                        let kind =
                            crate::diag::classify_error_kind(&error_message, code.as_deref());
                        let error_id = match retry_id {
                            Some(id) => format!("dsh-retry-{id}"),
                            None => format!("dsh-retry-{}", self.turn_id),
                        };
                        let error = berry_protocol::ErrorRecord {
                            id: error_id.clone(),
                            kind: kind.to_string(),
                            message: error_message,
                            code: code.clone(),
                            retryable: Some(retryable.unwrap_or(true)),
                            attempt: Some(*retry as u32),
                            max_attempts: Some(*max_retries as u32),
                            source: Some("dsh".to_string()),
                            http_status_code: *status_code,
                            origin: provider.clone(),
                            ..Default::default()
                        };
                        // A later retry for the same failure updates the same
                        // error; a different retry id resolves the earlier one
                        // (its attempt was abandoned and this is a new one).
                        if let Some(previous) = self.dsh_retry_error_id.clone()
                            && previous != error_id
                        {
                            let _ =
                                events.send(AdapterEvent::new(BerryEventPayload::ErrorResolved {
                                    error_id: Some(previous),
                                }));
                        }
                        self.dsh_retry_error_id = Some(error_id.clone());
                        let _ = events.send(AdapterEvent::new(BerryEventPayload::ErrorRetry {
                            error: Some(error),
                            attempt: Some(*retry as u32),
                            max_attempts: Some(*max_retries as u32),
                            retry_after_ms: Some(*delay_ms as i64),
                        }));
                        Some(notice_message(&notice))
                    }
                    crate::dsh_bridges::Notice::CompactionStart {
                        compaction_id,
                        manual,
                    } => {
                        let id = compaction_id.clone().unwrap_or_else(|| {
                            format!(
                                "dsh-compaction-{}",
                                std::time::SystemTime::now()
                                    .duration_since(std::time::UNIX_EPOCH)
                                    .map(|since| since.as_millis())
                                    .unwrap_or(0)
                            )
                        });
                        self.dsh_compaction = Some(id.clone());
                        self.dsh_compaction_started_at = Some(std::time::Instant::now());
                        self.dsh_compaction_tokens_before = None;
                        let trigger = if *manual { "manual" } else { "auto" }.to_string();
                        self.dsh_compaction_trigger = Some(trigger.clone());
                        let _ = events.send(
                            AdapterEvent::new(BerryEventPayload::CompactionStarted {
                                compaction_id: Some(id.clone()),
                                trigger: Some(trigger),
                                tokens_before: None,
                            })
                            .with_item(format!("{id}-start")),
                        );
                        // Only the canonical compaction events are said: a
                        // text notice on top of them is the same sentence
                        // twice in the conversation.
                        None
                    }
                    crate::dsh_bridges::Notice::CompactionEnd {
                        error,
                        compaction_id,
                    } => {
                        let id = compaction_id.clone().or_else(|| self.dsh_compaction.take());
                        if compaction_id.is_some() {
                            self.dsh_compaction = None;
                        }
                        let tokens_before = self.dsh_compaction_tokens_before.take();
                        let trigger = self.dsh_compaction_trigger.take();
                        let duration_ms = self
                            .dsh_compaction_started_at
                            .take()
                            .map(|started| started.elapsed().as_millis() as i64);
                        let ended = if error.is_empty() {
                            BerryEventPayload::CompactionCompleted {
                                compaction_id: id.clone(),
                                tokens_before,
                                tokens_after: None,
                                trigger,
                                duration_ms,
                            }
                        } else {
                            BerryEventPayload::CompactionFailed {
                                compaction_id: id.clone(),
                                error: error.clone(),
                            }
                        };
                        let _ = events.send(
                            AdapterEvent::new(ended)
                                .with_item(format!("{}-end", id.unwrap_or_default())),
                        );
                        // CompactionCompleted / CompactionFailed carry this
                        // line; the text notice would repeat it.
                        None
                    }
                    crate::dsh_bridges::Notice::CompactionSummary {
                        compaction_id,
                        summary,
                        tokens_before,
                        model,
                        provider,
                    } => {
                        let id = compaction_id
                            .clone()
                            .or_else(|| self.dsh_compaction.clone())
                            .unwrap_or_else(|| format!("dsh-compaction-{}", self.turn_id));
                        if tokens_before.is_some() {
                            self.dsh_compaction_tokens_before = *tokens_before;
                        }
                        let _ = model;
                        let _ = provider;
                        let _ = events.send(
                            AdapterEvent::new(BerryEventPayload::CompactionSummary {
                                compaction_id: Some(id.clone()),
                                summary: summary.clone(),
                            })
                            .with_item(id),
                        );
                        None
                    }
                    crate::dsh_bridges::Notice::Usage {
                        input_tokens,
                        output_tokens,
                        total_tokens,
                        cache_read_tokens,
                        cache_write_tokens,
                        reasoning_tokens,
                        turn,
                        step,
                        model,
                    } => {
                        let input = input_tokens.unwrap_or(0);
                        let output = output_tokens.unwrap_or(0);
                        let record = UsageRecord {
                            input_tokens: input,
                            output_tokens: output,
                            total_tokens: total_tokens.or(Some(input + output)),
                            thought_tokens: *reasoning_tokens,
                            cache_read_tokens: *cache_read_tokens,
                            cache_creation_tokens: *cache_write_tokens,
                            context_tokens: self.context_tokens,
                            context_window: self.context_window,
                            model: model.clone(),
                            basis: Some("last_call".to_string()),
                            step: *step,
                            ..Default::default()
                        };
                        let _ = turn;
                        let _ = events.send(AdapterEvent::new(BerryEventPayload::UsageUpdated {
                            usage: record,
                        }));
                        None
                    }
                    crate::dsh_bridges::Notice::RetryStarted { .. } => {
                        // An attempt beginning is not the error ending: the
                        // retry may fail again. Keep the retry error until a
                        // new retry id replaces it, a visible answer/tool
                        // arrives, or the turn ends.
                        None
                    }
                    crate::dsh_bridges::Notice::SubagentStart {
                        child_id,
                        label,
                        mode,
                        name,
                    } => {
                        self.start_dsh_subagent(
                            child_id,
                            label.as_deref(),
                            name.as_deref(),
                            mode.as_deref(),
                            None,
                            events,
                        );
                        None
                    }
                    crate::dsh_bridges::Notice::SubagentEnd {
                        child_id,
                        label,
                        text,
                        outcome,
                    } => {
                        // The catalog notice may have been missed for this
                        // child: record it then close it so it is visible.
                        // One already terminal (a repeated end) is not
                        // reopened.
                        self.start_dsh_subagent(
                            child_id,
                            label.as_deref(),
                            None,
                            None,
                            None,
                            events,
                        );
                        let failed = matches!(
                            outcome.as_deref().map(|o| o.to_ascii_lowercase()),
                            Some(ref o) if o == "failed" || o == "error" || o == "error"
                        );
                        for event in self
                            .subagents
                            .finish_by_id(child_id, text.as_deref(), failed)
                        {
                            let _ = events.send(event);
                        }
                        None
                    }
                    crate::dsh_bridges::Notice::InjectedMessage { .. } => None,
                    crate::dsh_bridges::Notice::ToolResultMeta {
                        call_id,
                        meta,
                        error_name,
                        error_code,
                        error_reason,
                    } => {
                        let _ = error_name;
                        if let Some(mut record) = self.tools.get(call_id).cloned() {
                            if let Some(meta) = meta {
                                record.meta = Some(meta.clone());
                                if record.structured_output.is_none() {
                                    record.structured_output = Some(meta.clone());
                                }
                            }
                            if let Some(code) = error_code {
                                record.status_detail = Some(code.clone());
                                if record.status != ToolStatus::Cancelled {
                                    record.status = ToolStatus::Failed;
                                }
                                record.error =
                                    Some(error_reason.clone().unwrap_or_else(|| code.clone()));
                            } else if let Some(reason) = error_reason {
                                record.error = Some(reason.clone());
                            }
                            self.tools.insert(call_id.clone(), record.clone());
                            let payload = if record.status == ToolStatus::Failed {
                                BerryEventPayload::ToolFailed { tool: record }
                            } else {
                                BerryEventPayload::ToolUpdated { tool: record }
                            };
                            let _ = events.send(
                                AdapterEvent::new(payload)
                                    .with_item(call_id.clone())
                                    .with_native_type("tool/result-meta"),
                            );
                        }
                        None
                    }
                    crate::dsh_bridges::Notice::TurnEnd {
                        reason_kind,
                        reason_code,
                        reason_message,
                        abort_reason,
                        turn,
                    } => {
                        self.turn_end_kind = Some(reason_kind.clone());
                        self.turn_end_code = reason_code.clone();
                        self.turn_end_message = reason_message.clone();
                        self.turn_end_abort = abort_reason.clone();
                        let _ = turn;
                        None
                    }
                    crate::dsh_bridges::Notice::CommandStart {
                        command_id,
                        name,
                        args,
                        source,
                    } => {
                        let _ = events.send(AdapterEvent::new(BerryEventPayload::CommandStarted {
                            command_id: command_id.clone(),
                            name: name.clone(),
                            args: args.clone(),
                            source: source.clone(),
                        }));
                        None
                    }
                    crate::dsh_bridges::Notice::PlanMode { active } => {
                        let _ =
                            events.send(AdapterEvent::new(BerryEventPayload::SessionModeChanged {
                                mode: None,
                                permission_mode: None,
                                interaction_mode: Some(if *active {
                                    "plan".to_string()
                                } else {
                                    "default".to_string()
                                }),
                            }));
                        None
                    }
                    // DSH's todo list is the canonical plan axis: emit it as
                    // plan.updated / plan.removed (the same shape Claude's
                    // TodoWrite takes), not as a plain notice.
                    crate::dsh_bridges::Notice::TodoList { todos } => {
                        let plan_id = format!("dsh-plan-{}", self.session_id);
                        if todos.is_empty() {
                            let _ = events.send(
                                AdapterEvent::new(BerryEventPayload::PlanRemoved {
                                    plan_id: plan_id.clone(),
                                })
                                .with_item(plan_id),
                            );
                        } else {
                            let entries: Vec<PlanEntry> = todos
                                .iter()
                                .map(|todo| PlanEntry {
                                    id: None,
                                    content: todo.content.clone(),
                                    status: todo.status.clone(),
                                    priority: None,
                                    active_form: None,
                                })
                                .collect();
                            let all_completed = entries
                                .iter()
                                .all(|entry| entry.status.as_deref() == Some("completed"));
                            let any_progress = entries.iter().any(|entry| {
                                matches!(
                                    entry.status.as_deref(),
                                    Some("in_progress") | Some("active")
                                )
                            });
                            let status = if all_completed {
                                "completed"
                            } else if any_progress {
                                "in_progress"
                            } else {
                                "pending"
                            };
                            let _ = events.send(
                                AdapterEvent::new(BerryEventPayload::PlanUpdated {
                                    plan: PlanRecord {
                                        plan_id: plan_id.clone(),
                                        kind: Some("todo_list".into()),
                                        status: Some(status.to_string()),
                                        entries: Some(entries),
                                        markdown: None,
                                        source: Some("dsh".into()),
                                        ..Default::default()
                                    },
                                })
                                .with_item(plan_id),
                            );
                        }
                        None
                    }
                    crate::dsh_bridges::Notice::SessionTitle { title } => {
                        let _ = events.send(AdapterEvent::new(
                            BerryEventPayload::SessionTitleChanged {
                                title: title.clone(),
                            },
                        ));
                        None
                    }
                    // DSH jobs (background commands / subagents / workflows)
                    // are the background axis: map them to background.started /
                    // background.finished so a job that settles does not later
                    // show up as background.lost at turn end.
                    crate::dsh_bridges::Notice::JobStarted {
                        job_id,
                        kind,
                        label,
                        started_at_ms,
                        tool_call_id,
                        root_call_id,
                        owner,
                    } => {
                        let raw_kind = kind.as_deref().unwrap_or("background_task");
                        let kind = match raw_kind.to_ascii_lowercase().as_str() {
                            "bash" | "command" | "shell" | "exec" | "pwsh" | "pty-send"
                            | "pty_send" => "command",
                            "subagent" => "subagent",
                            "workflow" => "workflow",
                            "monitor" => "monitor",
                            _ => "background_task",
                        };
                        let task = BackgroundTaskRecord {
                            task_id: job_id.clone(),
                            session_id: Some(self.session_id.clone()),
                            turn_id: Some(self.turn_id.clone()),
                            kind: kind.to_string(),
                            native_kind: Some(kind.to_string()),
                            label: label.clone(),
                            status: "running".to_string(),
                            awaited: Some(false),
                            needs_user_action: Some(false),
                            tool_call_id: tool_call_id.clone().or_else(|| root_call_id.clone()),
                            native_item_id: root_call_id.clone(),
                            run_id: owner.clone(),
                            started_at: *started_at_ms,
                            ..Default::default()
                        };
                        for event in self.background.job_started(task) {
                            let _ = events.send(event);
                        }
                        None
                    }
                    crate::dsh_bridges::Notice::JobSettled {
                        job_id,
                        status,
                        detail,
                        exit_code,
                        finished_at_ms,
                        cause,
                        producer_reported,
                        result,
                    } => {
                        let mapped = match status.as_str() {
                            "completed" => "completed",
                            "killed" => "cancelled",
                            _ => "failed",
                        };
                        let settled_at = finished_at_ms.unwrap_or_else(|| {
                            std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .map(|since| since.as_millis() as i64)
                                .unwrap_or(0)
                        });
                        let _ = producer_reported;
                        if let Some(task) = self.background.tasks.get_mut(job_id) {
                            task.cause = cause.clone();
                            task.result = result.clone();
                        }
                        for event in self.background.finished(
                            job_id,
                            mapped,
                            *exit_code,
                            detail.as_deref().or(result.as_deref()),
                            settled_at,
                        ) {
                            let _ = events.send(event);
                        }
                        None
                    }
                    // DSH's durable goal axis: one canonical GoalRecord for every driver.
                    crate::dsh_bridges::Notice::GoalChange {
                        operation,
                        goal_id,
                        objective,
                        phase,
                        revision,
                        blocked_message,
                        max_goal_rounds,
                        rounds_started,
                        created_at,
                        updated_at,
                        blocked_code,
                    } => {
                        if operation == "clear" {
                            let _ =
                                events.send(AdapterEvent::new(BerryEventPayload::GoalCleared {
                                    goal_id: (!goal_id.is_empty()).then(|| goal_id.clone()),
                                    reason: Some("cleared".to_string()),
                                }));
                        } else if let Some(objective) = objective {
                            let status = match phase.as_deref() {
                                Some("paused") => GoalStatus::Paused,
                                Some("blocked") => GoalStatus::Blocked,
                                Some("complete") => GoalStatus::Complete,
                                _ => GoalStatus::Active,
                            };
                            let now_ms = std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .map(|since| since.as_millis() as i64)
                                .unwrap_or(0);
                            let goal = GoalRecord {
                                goal_id: goal_id.clone(),
                                thread_id: None,
                                turn_id: Some(self.turn_id.clone()),
                                objective: objective.clone(),
                                status,
                                origin: Some("provider_native".to_string()),
                                confidence: Some("strong".to_string()),
                                token_budget: None,
                                tokens_used: None,
                                time_used_seconds: None,
                                iterations: *rounds_started,
                                last_reason: blocked_message.clone(),
                                checks: None,
                                last_check: None,
                                created_at: *created_at,
                                updated_at: Some(updated_at.unwrap_or(now_ms)),
                                max_rounds: *max_goal_rounds,
                                rounds_started: *rounds_started,
                                revision: *revision,
                                blocked_code: blocked_code.clone(),
                                ..Default::default()
                            };
                            let _ = events
                                .send(AdapterEvent::new(BerryEventPayload::GoalUpdated { goal }));
                        }
                        None
                    }
                    crate::dsh_bridges::Notice::SubagentProgress {
                        child_id,
                        label,
                        text,
                        final_msg,
                        elapsed_ms,
                    } => {
                        self.start_dsh_subagent(
                            child_id,
                            label.as_deref(),
                            None,
                            None,
                            *elapsed_ms,
                            events,
                        );
                        if let Some(mut record) = self.subagents.active.get(child_id).cloned() {
                            record.progress = Some(text.clone());
                            record.elapsed_ms = elapsed_ms.map(|v| v as i64);
                            if *final_msg {
                                record.result = (!text.is_empty()).then(|| text.clone());
                            }
                            for event in self.subagents.updated(record) {
                                let _ = events.send(event);
                            }
                        }
                        None
                    }
                    crate::dsh_bridges::Notice::CommandDone {
                        command_id,
                        name,
                        outcome,
                        text,
                        source_event_seq,
                    } => {
                        let _ =
                            events.send(AdapterEvent::new(BerryEventPayload::CommandCompleted {
                                command_id: command_id
                                    .clone()
                                    .unwrap_or_else(|| format!("dsh-cmd-{name}")),
                                name: Some(name.clone()),
                                outcome: outcome.clone(),
                                output: text.clone(),
                                source_event_seq: *source_event_seq,
                            }));
                        Some(notice_message(&notice))
                    }
                    _ => Some(notice_message(&notice)),
                };
                if let Some(text) = notice_text {
                    emit_notice(events, &text);
                }
            }
            StreamEvent::Snapshot {
                attempt_id,
                reasoning,
                text,
                ..
            } => {
                // A visible answer makes an earlier retry or tool notice stale.
                self.said_at.remove("model-retry");
                self.said_at.remove("tool-preparing");
                self.said_at.remove("tool-running");
                if self.live.over || self.live.closed.contains(&attempt_id) {
                    return;
                }
                if self
                    .live
                    .attempt
                    .as_ref()
                    .is_some_and(|attempt| attempt.id != attempt_id)
                {
                    // Another attempt, while the one on hand ended committed
                    // and its committed text is not on hand yet: those are
                    // awaited a moment, and this snapshot with them — a
                    // settled stream must not be paired with the wrong
                    // attempt.
                    if self.live.holding(now) {
                        return;
                    }
                    // Left without its end, or waited for long enough. What
                    // it showed is final and what comes after is another
                    // stream — unless the wire committed a text since, which
                    // is not this attempt's half-sentence to close.
                    if self.live.text_committed {
                        self.live.settle();
                    } else {
                        self.abandon_live_attempt(events);
                    }
                }
                if self.live.attempt.is_none() {
                    // The wire may have committed this attempt's text already,
                    // before the bridge showed any of it: what the stream said
                    // is what was shown of it.
                    let mut late = false;
                    let mut text_shown = if self.live.text_committed {
                        self.text.clone()
                    } else {
                        String::new()
                    };
                    let mut thinking_shown = if self.live.thinking_committed {
                        self.thinking.clone()
                    } else {
                        String::new()
                    };
                    if !self.live.text_committed
                        && !self.live.settled_text.is_empty()
                        && let Some(snapshot) = text.as_deref()
                    {
                        let settled = &self.live.settled_text;
                        if snapshot == settled || snapshot.starts_with(settled) {
                            text_shown = settled.clone();
                            late = snapshot == settled;
                        } else if settled.starts_with(snapshot) {
                            text_shown = settled.clone();
                            late = true;
                        }
                    }
                    if !self.live.thinking_committed
                        && !self.live.settled_thinking.is_empty()
                        && let Some(snapshot) = reasoning.as_deref()
                    {
                        let settled = &self.live.settled_thinking;
                        if snapshot == settled || snapshot.starts_with(settled) {
                            thinking_shown = settled.clone();
                        } else if settled.starts_with(snapshot) {
                            thinking_shown = settled.clone();
                        }
                    }
                    self.live.settled_text.clear();
                    self.live.settled_thinking.clear();
                    self.live.attempt = Some(LiveAttempt {
                        id: attempt_id,
                        text_shown,
                        thinking_shown,
                        late,
                    });
                }
                if let Some(snapshot) = reasoning {
                    let delta = reconcile(self.live.shown(true), &snapshot);
                    if !delta.is_empty()
                        && let Some(attempt) = self.live.attempt.as_mut()
                    {
                        attempt.late = false;
                    }
                    self.say_thinking(&delta, events);
                }
                if let Some(snapshot) = text {
                    let delta = reconcile(self.live.shown(false), &snapshot);
                    if !delta.is_empty()
                        && let Some(attempt) = self.live.attempt.as_mut()
                    {
                        attempt.late = false;
                    }
                    self.say_text(&delta, events);
                }
                // Any visible output of the retried attempt means the retry
                // actually got through: resolve the retry error now rather
                // than leaving "retrying" on screen until the turn ends.
                if !self.live.shown(false).is_empty() || !self.live.shown(true).is_empty() {
                    self.resolve_dsh_retry(events);
                }
            }
            StreamEvent::SteerEndpoint { .. } => {}
            StreamEvent::SubagentSnapshot {
                child_id,
                attempt_id,
                reasoning,
                text,
                ..
            } => {
                // A child the catalog never introduced still gets a record to
                // carry its live text; one whose end already landed stays shut.
                self.start_dsh_subagent(&child_id, None, None, None, None, events);
                for event in self.subagents.update_live(
                    &child_id,
                    Some(&attempt_id),
                    text.as_deref(),
                    reasoning.as_deref(),
                ) {
                    let _ = events.send(event);
                }
            }
            StreamEvent::SubagentTool {
                child_id,
                call_id,
                name,
                input,
                ..
            } => {
                self.start_dsh_subagent(&child_id, None, None, None, None, events);
                let now = crate::turn::now_ms();
                let tool_id = format!("subagent:{child_id}:{call_id}");
                let title = name.clone().filter(|name| !name.trim().is_empty());
                let semantic = acp_canonical_tool(title.as_deref().unwrap_or(""), title.as_deref());
                let record = ToolCallRecord {
                    call_id: tool_id.clone(),
                    native_call_id: Some(call_id.clone()),
                    name: title.clone(),
                    native_name: title.clone(),
                    title,
                    kind: map_tool_name_kind(&semantic),
                    status: ToolStatus::InProgress,
                    input: input.clone(),
                    agent_id: Some(child_id.clone()),
                    started_at: Some(now),
                    ..Default::default()
                };
                self.tools.insert(tool_id.clone(), record.clone());
                let _ = events.send(
                    AdapterEvent::new(BerryEventPayload::ToolStarted { tool: record })
                        .with_item(tool_id),
                );
            }
            StreamEvent::SubagentToolResult {
                child_id,
                call_id,
                is_error,
                output,
                ..
            } => {
                self.start_dsh_subagent(&child_id, None, None, None, None, events);
                let now = crate::turn::now_ms();
                let tool_id = format!("subagent:{child_id}:{call_id}");
                let mut record =
                    self.tools
                        .get(&tool_id)
                        .cloned()
                        .unwrap_or_else(|| ToolCallRecord {
                            call_id: tool_id.clone(),
                            native_call_id: Some(call_id.clone()),
                            agent_id: Some(child_id.clone()),
                            started_at: Some(now),
                            ..Default::default()
                        });
                record.status = if is_error {
                    ToolStatus::Failed
                } else {
                    ToolStatus::Completed
                };
                record.completed_at = Some(now);
                if let Some(output) = output {
                    record.output = Some(Value::String(output.clone()));
                    if is_error {
                        record.error = Some(output);
                    }
                } else if is_error {
                    record.error = Some("tool failed".to_string());
                }
                self.tools.insert(tool_id.clone(), record.clone());
                let payload = if is_error {
                    BerryEventPayload::ToolFailed { tool: record }
                } else {
                    BerryEventPayload::ToolCompleted { tool: record }
                };
                let _ = events.send(AdapterEvent::new(payload).with_item(tool_id));
            }
            StreamEvent::End {
                attempt_id,
                committed,
                ..
            } => {
                let on_hand = self
                    .live
                    .attempt
                    .as_ref()
                    .is_some_and(|attempt| attempt.id == attempt_id);
                if self.live.over || !on_hand {
                    return;
                }
                if committed {
                    // A late snapshot of the stream already settled before a
                    // boundary has nothing new to show: its committed end
                    // must not hold the next attempt for chunks that will
                    // never come.
                    if self
                        .live
                        .attempt
                        .as_ref()
                        .is_some_and(|attempt| attempt.late)
                    {
                        self.live.settle();
                    } else {
                        // Its committed chunks are on the ACP wire, and were
                        // usually said already; if not, snapshots of other
                        // attempts wait for them (see [`LiveStream::holding`]).
                        self.live.end_at = Some(now);
                    }
                } else if !self.live.text_committed {
                    // Failed or cancelled, and never on the ACP wire: what it
                    // showed is final, and what comes after is another stream.
                    self.abandon_live_attempt(events);
                }
                self.live.settle_committed();
            }
        }
    }

    /// The attempt on hand ended without a commit: what it showed is settled
    /// as it is, and a new stream starts for what comes after.
    fn abandon_live_attempt(&mut self, events: &crate::adapter::EventSink) {
        self.live.settle();
        self.flush_streams(events);
        // An abandoned attempt's text is a half-sentence, not a step that
        // was committed before a boundary: the next attempt is a new answer
        // and must not seed from it as if its snapshot merely trailed the
        // wire.
        self.live.settled_text.clear();
        self.live.settled_thinking.clear();
    }

    /// Close the streams open now (thinking, then message). What the agent
    /// says after — the next step's text, past a tool call — is another
    /// stream: one that was settled is never written to again.
    ///
    /// Thinking settles before message so chronological order is preserved and
    /// turn-end classification (`TurnEndReading`) sees the text reply last
    /// instead of flagging a completed answer as "ended without a text reply".
    fn flush_streams(&mut self, events: &crate::adapter::EventSink) {
        let open_text = !self.text.is_empty() && !self.text_settled;
        let open_thinking = !self.thinking.is_empty() && !self.thinking_settled;
        if open_thinking {
            self.thinking_settled = true;
            let _ = events.send(AdapterEvent::new(BerryEventPayload::ThinkingSettled {
                stream: self.thinking_stream(),
                item_id: Some(self.thinking_stream().stream_id),
                final_text: self.thinking.clone(),
                supersedes_stream_id: None,
            }));
        }
        if open_text {
            self.text_settled = true;
            let _ = events.send(AdapterEvent::new(BerryEventPayload::MessageSettled {
                stream: self.text_stream(),
                item_id: Some(self.text_stream().stream_id),
                final_text: self.text.clone(),
                supersedes_stream_id: None,
            }));
        }
        if open_text || open_thinking {
            // Keep what was settled so a bridge snapshot that trails the
            // wire by a whole step cannot replay it on a new stream id.
            if open_text {
                self.live.settled_text = self.text.clone();
            }
            if open_thinking {
                self.live.settled_thinking = self.thinking.clone();
            }
            self.live.segment += 1;
            self.text.clear();
            self.thinking.clear();
            self.text_settled = false;
            self.thinking_settled = false;
            self.live.text_committed = false;
            self.live.thinking_committed = false;
            self.live.said_text.clear();
            self.live.said_thinking.clear();
        }
        // A boundary — a tool call, a plan, the turn's end — ends an attempt
        // that committed but whose chunks never came.
        if self.live.end_at.is_some() {
            self.live.settle();
        }
    }

    /// The turn is over: close what is open, and hear no more of the bridge —
    /// its frames trail the wire, and what they preview was said or never
    /// will be.
    fn finish_streams(&mut self, events: &crate::adapter::EventSink) {
        self.live.over = true;
        self.flush_streams(events);
    }
}

/// dsh's live stream for a turn. The assistant-stream bridge shows an
/// attempt's text and reasoning before dsh commits them, and the committed
/// chunks on the ACP wire must not say them twice. Which channel speaks first
/// is not fixed — the wire is ahead by a moment or by a whole step (recorded
/// from dsh 0.3.0-rc.5: the committed chunks first, the bridge's final
/// snapshot and the attempt's end after them; after a tool call, the first
/// step's end too) — so what was shown of an attempt is kept with it, and a
/// chunk or a snapshot only adds to that. An attempt that fails is not
/// allowed to leave its half-sentence in the answer.
#[derive(Default)]
struct LiveStream {
    /// The attempt whose snapshots feed the stream open now, and what they
    /// showed.
    attempt: Option<LiveAttempt>,
    /// What was said of the stream's text (reasoning) while no attempt is on
    /// hand.
    said_text: String,
    said_thinking: String,
    /// When the attempt on hand ended committed: its committed chunks are on
    /// the ACP wire, and snapshots of other attempts wait for them (see
    /// [`LiveStream::holding`]) — a settled stream must not be paired with
    /// the wrong attempt.
    end_at: Option<std::time::Instant>,
    /// Whether the wire committed a text (its reasoning) in the stream open
    /// now.
    text_committed: bool,
    thinking_committed: bool,
    /// Attempts that are over; a late snapshot of theirs is dropped.
    closed: Vec<String>,
    /// What the previous stream settled before a boundary; a snapshot that
    /// trails the wire by a whole step starts from here instead of replaying
    /// it on the next stream id.
    settled_text: String,
    settled_thinking: String,
    /// The turn is over: the bridge's late frames say nothing.
    over: bool,
    /// How many streams before this one closed within the turn.
    segment: u32,
}

#[derive(Default)]
struct LiveAttempt {
    id: String,
    /// What was said of the attempt, cumulative — by its snapshots and by its
    /// committed chunks alike.
    text_shown: String,
    thinking_shown: String,
    /// This attempt is a late preview of text already settled before a
    /// boundary: it adds nothing and its committed end settles at once.
    late: bool,
}

/// How long snapshots of other attempts wait for the on-hand attempt's
/// committed chunks: they follow within moments, and a turn must not lose its
/// live stream over chunks that never come.
const COMMIT_WAIT: Duration = Duration::from_secs(30);

impl LiveStream {
    /// Whether snapshots of another attempt wait: the one on hand ended
    /// committed and its committed text is not on hand yet — no longer than
    /// [`COMMIT_WAIT`].
    fn holding(&self, now: std::time::Instant) -> bool {
        self.end_at
            .is_some_and(|since| now.duration_since(since) < COMMIT_WAIT)
            && !self.text_committed
    }

    /// The attempt on hand is over: nothing more of it is live.
    fn settle(&mut self) {
        self.closed
            .extend(self.attempt.take().map(|attempt| attempt.id));
        self.end_at = None;
    }

    /// What was said of the stream's text (`reasoning`) so far — with the
    /// attempt on hand when there is one, so that it outlives a boundary;
    /// else of the stream open now.
    fn shown(&mut self, reasoning: bool) -> &mut String {
        match self.attempt.as_mut() {
            Some(attempt) => {
                if reasoning {
                    &mut attempt.thinking_shown
                } else {
                    &mut attempt.text_shown
                }
            }
            None => {
                if reasoning {
                    &mut self.said_thinking
                } else {
                    &mut self.said_text
                }
            }
        }
    }

    /// After a committed text, or after the end of the attempt on hand: the
    /// attempt has given all it had once both came (reasoning comes before
    /// text on the wire, so the text is the last), and the stream's committed
    /// text was its own.
    fn settle_committed(&mut self) {
        if self.end_at.is_some() && self.text_committed {
            self.settle();
            self.text_committed = false;
            self.thinking_committed = false;
        }
    }
}

/// What a cumulative text says beyond what was said already. The reference
/// and the incoming text are one text at two moments — what the live stream
/// showed and what dsh committed, or two snapshots — so the longer is the
/// later: one that extends what was said says its end; one within it is a
/// preview overtaken on the wire and says nothing. Two that are not one text
/// say the boundary they share once, at most.
fn reconcile(said: &mut String, text: &str) -> String {
    if let Some(rest) = text.strip_prefix(said.as_str()) {
        said.push_str(rest);
        return rest.to_string();
    }
    if said.as_str().starts_with(text) {
        return String::new();
    }
    // Not one text at two moments: only what does not repeat the said tail.
    let overlap = suffix_prefix_overlap(said, text);
    let rest: String = text.chars().skip(overlap).collect();
    said.push_str(&rest);
    rest
}

/// The longest suffix of `base` that is a prefix of `next`, in characters.
fn suffix_prefix_overlap(base: &str, next: &str) -> usize {
    let base: Vec<char> = base.chars().collect();
    let next: Vec<char> = next.chars().collect();
    let max = base.len().min(next.len());
    (1..=max)
        .rev()
        .find(|&length| base[base.len() - length..] == next[..length])
        .unwrap_or(0)
}

/// The ACP MCP server list for a session: Berry's stdio bridge
/// (`skill_lookup`, `display_image`, and a bot's tools on its home chat) for
/// **every** ACP flavor — DSH, Copilot and the generic ACP agents alike, so
/// any of them can operate the platform. The bridge serves its local tools
/// without a token; `change_title` is Claude's (the ACP agents hand their own
/// title up as `session.title.changed`). A bot's home chat is given its token
/// as a bot instead.
fn mcp_servers_for(flavor: Option<&'static str>, cwd: &str, ctx: &TurnContext) -> Value {
    let Ok(exe) = std::env::current_exe() else {
        return json!([]);
    };
    if !exe.is_absolute() {
        return json!([]);
    }
    let mut args = vec![
        "mcp-bridge".to_string(),
        "--cwd".to_string(),
        cwd.to_string(),
        "--session".to_string(),
        ctx.session_id.clone(),
    ];
    let mut env: Vec<Value> = vec![json!({
        "name": "BERRY_AGENT",
        "value": flavor.unwrap_or("acp"),
    })];
    if let Some(bot) = ctx.bot.as_ref() {
        args.push("--bot".to_string());
        args.push(bot.id.clone());
        if let Some(origin) = crate::bot_launch::hub_url() {
            env.push(json!({"name": "BERRY_API_URL", "value": origin}));
            for (key, value) in crate::bot_launch::agent_env(bot, &ctx.session_id) {
                env.push(json!({"name": key, "value": value}));
            }
            env.push(json!({"name": "BERRY_SESSION_TOKEN", "value": bot.tool_token}));
        }
    } else if let Some(tools) = ctx.tools.as_ref() {
        // An ordinary ACP session the hub gave its token: the peer / self
        // tools reach the hub. change_title is Claude's (BERRY_TITLE_TOOL=0).
        if let Some(origin) = crate::bot_launch::hub_url().filter(|hub| !hub.is_empty()) {
            env.push(json!({"name": "BERRY_API_URL", "value": origin}));
            env.push(json!({"name": "BERRY_SESSION_ID", "value": ctx.session_id}));
            env.push(json!({"name": "BERRY_SESSION_TOKEN", "value": tools.tool_token}));
            env.push(json!({"name": "BERRY_TITLE_PER_TURN", "value": if tools.title_per_turn { "1" } else { "0" }}));
            env.push(json!({"name": "BERRY_TITLE_TOOL", "value": if tools.title_tool { "1" } else { "0" }}));
        }
    }
    json!([{
        "name": crate::session_tools::MCP_SERVER,
        "command": exe.to_string_lossy(),
        "args": args,
        "env": env
    }])
}

fn id_key(id: &Value) -> String {
    match id {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

pub fn map_kind(kind: Option<&str>) -> ToolKind {
    match kind.map(|k| k.to_ascii_lowercase()).as_deref() {
        Some("read") => ToolKind::Read,
        Some("edit") => ToolKind::Edit,
        Some("write") => ToolKind::Write,
        Some("delete") => ToolKind::Delete,
        Some("move") => ToolKind::Move,
        Some("search") => ToolKind::Search,
        Some("execute") => ToolKind::Execute,
        Some("fetch") => ToolKind::Fetch,
        Some("think") => ToolKind::Think,
        Some("switch_mode") | Some("switchmode") | Some("switch-mode") => ToolKind::SwitchMode,
        _ => ToolKind::Other,
    }
}

pub fn map_status(status: Option<&str>) -> ToolStatus {
    match status.map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("pending") => ToolStatus::Pending,
        Some("in_progress") | Some("inprogress") | Some("in-progress") => ToolStatus::InProgress,
        Some("awaiting_approval") | Some("awaitingapproval") => ToolStatus::AwaitingApproval,
        Some("completed") | Some("complete") => ToolStatus::Completed,
        Some("failed") | Some("error") => ToolStatus::Failed,
        Some("cancelled") | Some("canceled") => ToolStatus::Cancelled,
        Some("interrupted") => ToolStatus::Interrupted,
        Some("unverifiable") => ToolStatus::Unverifiable,
        _ => ToolStatus::Pending,
    }
}

fn emit_error(events: &crate::adapter::EventSink, turn_id: &str, message: &str) {
    let _ = events.send(AdapterEvent::new(BerryEventPayload::ErrorOccurred {
        error: berry_protocol::ErrorRecord {
            id: format!("err-{turn_id}"),
            kind: "provider_error".into(),
            message: message.to_string(),
            ..Default::default()
        },
    }));
}

/// What `session/prompt` is given: the text, with every attachment named by
/// path before it — and, when the agent says it takes images, each inline
/// image after it as a content block, which is then not named a second time.
fn prompt_content(
    prompt: &str,
    history: &[berry_protocol::PromptHistory],
    attachments: &[crate::attachments::PromptAttachment],
    images_ok: bool,
    events: &crate::adapter::EventSink,
) -> Vec<Value> {
    let told = crate::history::with_history(prompt, history);
    let text = crate::attachments::prompt_with_references(&told, attachments, images_ok);
    let mut content = vec![json!({"type": "text", "text": text})];
    if !images_ok {
        return content;
    }
    for attachment in attachments
        .iter()
        .filter(|attachment| crate::attachments::is_inline_image(&attachment.mime))
    {
        match std::fs::read(&attachment.path) {
            Ok(bytes) => {
                let mime = if attachment.mime.eq_ignore_ascii_case("image/jpg") {
                    "image/jpeg".to_string()
                } else {
                    attachment.mime.clone()
                };
                content.push(json!({
                    "type": "image",
                    "data": base64::engine::general_purpose::STANDARD.encode(bytes),
                    "mimeType": mime
                }));
            }
            Err(err) => emit_notice(
                events,
                &format!(
                    "could not attach image {}: {err}",
                    attachment.path.display()
                ),
            ),
        }
    }
    content
}

/// Say something in the session that is neither the agent's nor a failure of
/// the turn — a setting that could not be applied, for instance.
fn emit_notice(events: &crate::adapter::EventSink, message: &str) {
    let _ = events.send(AdapterEvent::new(BerryEventPayload::Notice {
        severity: Some("warning".to_string()),
        title: None,
        description: None,
        message: Some(message.to_string()),
        code: None,
        source: None,
        data: None,
        in_transcript: None,
    }));
}

/// Ask dsh for the session's reasoning effort (H-12): its "thought level" is
/// the config option of category `thought_level`. What the session wants may
/// be more than the model offers, so the model's highest effort is asked for;
/// when the agent answers that it does not know the effort (a list that lags
/// behind a model that just changed), the effort the session has, else the
/// highest other one, is asked for once more.
///
/// Returns the effort that took — `""` for the provider's default — or `None`
/// when "default" was no switch; `Err` says why none could be set.
async fn set_dsh_effort(
    conn: &Connection,
    config: Option<&crate::acp_options::ConfigOptions>,
    session_id: &str,
    wanted: &str,
) -> Result<Option<String>, String> {
    use crate::acp_options::{THOUGHT_LEVEL, is_unknown_effort};
    let option = config
        .and_then(|config| config.of_category(THOUGHT_LEVEL))
        .ok_or_else(|| "the model exposes no reasoning efforts".to_string())?;
    let ask = match option.effort_to_ask(wanted) {
        Ok(None) => return Ok(None),
        Ok(Some(ask)) => ask.to_string(),
        // An option that lists nothing: asked for as it is.
        Err(crate::acp_options::NoChoices) => wanted.to_string(),
    };
    let set = |value: &str| {
        conn.request(
            "session/set_config_option",
            json!({"sessionId": session_id, "configId": option.id, "value": value}),
        )
    };
    match tokio::time::timeout(Duration::from_secs(15), set(&ask)).await {
        Ok(Ok(_)) => Ok(Some(ask)),
        Ok(Err(message)) if !wanted.is_empty() && is_unknown_effort(&message) => {
            match option.effort_instead_of(&ask) {
                Some(fallback) => {
                    match tokio::time::timeout(Duration::from_secs(15), set(fallback)).await {
                        Ok(Ok(_)) => Ok(Some(fallback.to_string())),
                        Ok(Err(err)) => Err(format!("{message}; then {fallback}: {err}")),
                        Err(_) => Err(format!("{message}; then {fallback}: no answer in time")),
                    }
                }
                None => Err(message),
            }
        }
        Ok(Err(message)) => Err(message),
        Err(_) => Err(format!("setting {ask} got no answer in time")),
    }
}

struct ReaderCtx {
    conn: Arc<Connection>,
    events: crate::adapter::EventSink,
    state: Arc<Mutex<AcpTurnState>>,
    pending: PendingMap,
    permission_mode: PermissionMode,
    permissions: Option<Arc<PermissionBroker>>,
    permission_timeout: Duration,
    /// Cancelled when the turn is over (or the parent turn token fires), so
    /// pending permission waiters wake up and answer the agent.
    permission_cancel: CancellationToken,
    questions: Option<Arc<QuestionBroker>>,
    question_timeout: Duration,
    /// Child of the turn token: wakes pending question waiters when the turn
    /// ends or is cancelled.
    question_cancel: CancellationToken,
    /// Adapter/flavor name (`acp`, `dsh`, `cursor`, ...) used as subagent
    /// driver attribution.
    agent_name: &'static str,
    /// Set while the agent is resuming a session it had: what it replays of
    /// the transcript then is history, not this turn's doing.
    receiving_history: Arc<AtomicBool>,
    /// Session cwd for resolving relative paths in permission rules/valve.
    cwd: Option<std::path::PathBuf>,
    /// Session permission mode recorded with/checked against rules.
    session_permission_mode: Option<String>,
}

async fn handle_frame(frame: Value, ctx: &ReaderCtx) {
    let method = frame
        .get("method")
        .and_then(|m| m.as_str())
        .map(String::from);
    let id = frame.get("id").cloned();
    match (method, id) {
        (Some(method), Some(id)) => {
            handle_reverse_request(&method, id, frame.get("params"), ctx).await
        }
        (Some(method), None) => {
            if method == "session/update"
                && let Some(params) = frame.get("params")
            {
                if ctx.receiving_history.load(Ordering::SeqCst) {
                    tracing::debug!(target: "berry_runner::acp", "session/update replayed while resuming, not this turn's");
                    return;
                }
                handle_session_update(params, ctx);
            }
        }
        (None, Some(id)) => {
            let key = id_key(&id);
            let tx = lock_or_recover(&ctx.pending).remove(&key);
            if let Some(tx) = tx {
                if let Some(err) = frame.get("error").filter(|e| !e.is_null()) {
                    let message = err
                        .get("message")
                        .and_then(|m| m.as_str())
                        .map(String::from)
                        .unwrap_or_else(|| err.to_string());
                    let _ = tx.send(Err(message));
                } else {
                    let result = frame.get("result").cloned().unwrap_or(Value::Null);
                    let _ = tx.send(Ok(result));
                }
            }
        }
        (None, None) => {}
    }
}

async fn handle_reverse_request(method: &str, id: Value, params: Option<&Value>, ctx: &ReaderCtx) {
    if method == "session/request_permission" {
        handle_permission(id, params, ctx).await;
    } else if let Some(kind) = question_method(method) {
        handle_question(kind, id, params, ctx).await;
    } else {
        ctx.conn.send_value(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {"code": -32601, "message": "method not supported"}
        }));
    }
}

/// How a deferred permission wait ended.
enum WaitOutcome {
    Decision(Result<PermissionDecision, oneshot::error::RecvError>),
    Cancelled,
    Timeout,
}

fn decision_reason(payload: Option<&Value>) -> String {
    payload
        .and_then(|p| p.get("reason"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("cancelled")
        .to_string()
}

fn build_permission_record(
    request_id: String,
    session_id: String,
    turn_id: String,
    tool_call_id: Option<String>,
    title: Option<String>,
    input: Option<Value>,
    options: Vec<PermissionOption>,
) -> PermissionRequestRecord {
    PermissionRequestRecord {
        request_id,
        session_id: Some(session_id),
        turn_id: Some(turn_id),
        tool_call_id,
        kind: Some("approval".into()),
        title,
        description: None,
        input,
        options,
        outlives_turn: None,
        ..Default::default()
    }
}

async fn handle_permission(id: Value, params: Option<&Value>, ctx: &ReaderCtx) {
    let params = params.cloned().unwrap_or(Value::Null);
    let request_id = format!("perm-{}", id_key(&id));
    let tool_call = params.get("toolCall").cloned().unwrap_or(Value::Null);
    let tool_call_id = tool_call
        .get("toolCallId")
        .and_then(|v| v.as_str())
        .map(String::from);
    let title = tool_call
        .get("title")
        .and_then(|v| v.as_str())
        .map(String::from);
    let input = tool_call.get("rawInput").filter(|v| !v.is_null()).cloned();

    let options: Vec<PermissionOption> = params
        .get("options")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|o| PermissionOption {
                    option_id: o
                        .get("optionId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    name: o
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    kind: o
                        .get("kind")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    description: o
                        .get("description")
                        .and_then(|v| v.as_str())
                        .map(String::from),
                })
                .collect()
        })
        .unwrap_or_default();

    // Some agents (dsh) ask with only a toolCallId: fill the card's title and
    // tool input from the tool call state the agent already reported, so the
    // person deciding sees what the tool is about to do.
    let (session_id, turn_id, title, input) = {
        let state = lock_or_recover(&ctx.state);
        let known = tool_call_id.as_deref().and_then(|id| state.tools.get(id));
        let title = title.or_else(|| {
            known.and_then(|record| record.title.clone().or_else(|| record.name.clone()))
        });
        let input = input.or_else(|| known.and_then(|record| record.input.clone()));
        (
            state.session_id.clone(),
            state.turn_id.clone(),
            title,
            input,
        )
    };
    // Broker waiters are bound to this session so a response addressed to
    // another session can never resolve this request (M-04).
    let broker_session_id = session_id.clone();

    let record = build_permission_record(
        request_id.clone(),
        session_id,
        turn_id,
        tool_call_id,
        title,
        input,
        options.clone(),
    );

    // What the request was about, for the rule an "always allow" leaves behind.
    let requested = (record.title.clone(), record.input.clone());
    let rule_cwd = ctx.cwd.clone();
    let rule_mode = ctx.session_permission_mode.clone();
    let rule_context = crate::permission_rules::PermissionRuleContext {
        cwd: rule_cwd.as_deref(),
        mode: rule_mode.as_deref(),
    };
    // An "always allow" the person gave this session earlier answers the
    // request, unless the sensitive-path valve guards it. The valve is also
    // what `auto` mode still asks: everything else it answers itself.
    let rule_allows = ctx.permissions.as_ref().is_some_and(|broker| {
        broker.rule_allows_with(
            &broker_session_id,
            &rule_context,
            record.title.as_deref(),
            record.input.as_ref(),
        )
    });
    let guarded =
        crate::permission_rules::subject_of(record.title.as_deref(), record.input.as_ref())
            .sensitive_with(ctx.cwd.as_deref());
    if rule_allows {
        let chosen = options
            .iter()
            .find(|o| o.kind == "allow_once" || o.kind == "allow_always")
            .or_else(|| options.first())
            .map(|o| o.option_id.clone())
            .unwrap_or_default();
        ctx.conn.send_value(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {"outcome": {"outcome": "selected", "optionId": chosen}}
        }));
        let _ = ctx.events.send(
            AdapterEvent::new(BerryEventPayload::PermissionResolved {
                request_id,
                option_id: Some(chosen),
                outcome: "selected".into(),
                resolved_by: Some("rule".into()),
            })
            .with_channel(Channel::Control),
        );
        return;
    }

    match ctx.permission_mode {
        PermissionMode::Auto if !guarded => {
            let chosen = options
                .iter()
                .find(|o| o.kind == "allow_once" || o.kind == "allow_always")
                .or_else(|| options.first())
                .map(|o| o.option_id.clone())
                .unwrap_or_default();

            let _ = ctx.events.send(
                AdapterEvent::new(BerryEventPayload::PermissionRequested { request: record })
                    .with_item(request_id.clone())
                    .with_channel(Channel::Control),
            );

            ctx.conn.send_value(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {"outcome": {"outcome": "selected", "optionId": chosen}}
            }));

            let _ = ctx.events.send(
                AdapterEvent::new(BerryEventPayload::PermissionResolved {
                    request_id,
                    option_id: Some(chosen),
                    outcome: "selected".into(),
                    resolved_by: Some("runner_auto".into()),
                })
                .with_channel(Channel::Control),
            );
        }
        PermissionMode::Auto | PermissionMode::Defer => {
            let Some(broker) = ctx.permissions.clone() else {
                // No broker wired (e.g. a bare TurnRunner without a hub):
                // cancel the request instead of hanging the agent.
                let _ = ctx.events.send(
                    AdapterEvent::new(BerryEventPayload::PermissionRequested { request: record })
                        .with_item(request_id.clone())
                        .with_channel(Channel::Control),
                );
                let _ = ctx.events.send(
                    AdapterEvent::new(BerryEventPayload::PermissionCancelled {
                        request_id,
                        reason: Some("unavailable".into()),
                    })
                    .with_channel(Channel::Control),
                );
                ctx.conn.send_value(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {"outcome": {"outcome": "cancelled"}}
                }));
                return;
            };

            // Register before emitting `permission.requested` so a fast client
            // decision cannot race ahead of the waiter registration.
            let registration = broker
                .register(broker_session_id.clone(), request_id.clone())
                .await;

            let _ = ctx.events.send(
                AdapterEvent::new(BerryEventPayload::PermissionRequested { request: record })
                    .with_item(request_id.clone())
                    .with_channel(Channel::Control),
            );

            let conn = ctx.conn.clone();
            let events = ctx.events.clone();
            let cancel = ctx.permission_cancel.clone();
            let timeout = ctx.permission_timeout;
            let request_id_task = request_id.clone();
            let session_id_task = broker_session_id;
            let rpc_id = id;
            tokio::spawn(async move {
                let outcome = tokio::select! {
                    biased;
                    res = registration.receiver => WaitOutcome::Decision(res),
                    _ = cancel.cancelled() => WaitOutcome::Cancelled,
                    _ = tokio::time::sleep(timeout) => WaitOutcome::Timeout,
                };
                let (chosen, cancel_reason): (Option<String>, Option<String>) = match outcome {
                    WaitOutcome::Decision(Ok(decision)) => match decision.option_id {
                        Some(option) if options.iter().any(|o| o.option_id == option) => {
                            // "Always" is the runner's to keep: the agent's grant dies with its process.
                            if options
                                .iter()
                                .any(|o| o.option_id == option && o.kind == "allow_always")
                            {
                                broker.record_rule_with(
                                    &session_id_task,
                                    &crate::permission_rules::PermissionRuleContext {
                                        cwd: rule_cwd.as_deref(),
                                        mode: rule_mode.as_deref(),
                                    },
                                    requested.0.as_deref(),
                                    requested.1.as_ref(),
                                );
                            }
                            (Some(option), None)
                        }
                        Some(_) => (None, Some("invalid_option".to_string())),
                        None => (None, Some(decision_reason(decision.payload.as_ref()))),
                    },
                    WaitOutcome::Decision(Err(_)) => (None, Some("cancelled".to_string())),
                    WaitOutcome::Cancelled => {
                        broker
                            .cancel_registration(
                                &session_id_task,
                                &request_id_task,
                                registration.generation,
                            )
                            .await;
                        (None, Some("cancelled".to_string()))
                    }
                    WaitOutcome::Timeout => {
                        broker
                            .cancel_registration(
                                &session_id_task,
                                &request_id_task,
                                registration.generation,
                            )
                            .await;
                        (None, Some("timeout".to_string()))
                    }
                };

                if let Some(option_id) = chosen {
                    let _ = events.send(
                        AdapterEvent::new(BerryEventPayload::PermissionResolved {
                            request_id: request_id_task,
                            option_id: Some(option_id.clone()),
                            outcome: "selected".into(),
                            resolved_by: Some("client".into()),
                        })
                        .with_channel(Channel::Control),
                    );
                    conn.send_value(json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "result": {"outcome": {"outcome": "selected", "optionId": option_id}}
                    }));
                } else {
                    let reason = cancel_reason.unwrap_or_else(|| "cancelled".to_string());
                    let _ = events.send(
                        AdapterEvent::new(BerryEventPayload::PermissionCancelled {
                            request_id: request_id_task,
                            reason: Some(reason),
                        })
                        .with_channel(Channel::Control),
                    );
                    conn.send_value(json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "result": {"outcome": {"outcome": "cancelled"}}
                    }));
                }
            });
        }
    }
}

/// Reverse-request methods answered through the shared [`QuestionBroker`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum QuestionMethod {
    /// ACP form elicitation (`elicitation/create`; used by OpenCode, agy,
    /// JetBrains-style ACP agents). Response: `{action: "accept", content}`
    /// | `{action: "decline"}` | `{action: "cancel"}`.
    Elicitation,
    /// Legacy Cursor ACP extension (`cursor/ask_question`). Response nests the
    /// outcome: `{outcome: {outcome: "answered", answers: [{questionId,
    /// selectedOptionIds}]}}` | `{outcome: {outcome: "skipped"}}` |
    /// `{outcome: {outcome: "cancelled"}}`.
    CursorAskQuestion,
}

fn question_method(method: &str) -> Option<QuestionMethod> {
    match method {
        "elicitation/create" => Some(QuestionMethod::Elicitation),
        "cursor/ask_question" => Some(QuestionMethod::CursorAskQuestion),
        _ => None,
    }
}

fn first_nonempty_str<'a>(obj: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(value) = obj.get(*key).and_then(Value::as_str)
            && !value.trim().is_empty()
        {
            return Some(value);
        }
    }
    None
}

fn build_question_record(
    method: QuestionMethod,
    request_id: String,
    session_id: String,
    turn_id: String,
    params: &Value,
) -> QuestionRecord {
    let tool_call_id = params
        .get("toolCallId")
        .and_then(Value::as_str)
        .map(String::from);
    match method {
        QuestionMethod::Elicitation => {
            let prompt = first_nonempty_str(params, &["message", "prompt", "title"]).unwrap_or("");
            let schema = params
                .get("requestedSchema")
                .or_else(|| params.get("schema"))
                .or_else(|| params.get("fields"))
                .filter(|v| !v.is_null())
                .cloned();
            let fields = match schema {
                Some(schema) => Some(schema),
                // Some agents send plain choices instead of a JSON Schema.
                None => params
                    .get("options")
                    .filter(|v| !v.is_null())
                    .map(|options| json!({"options": options})),
            };
            QuestionRecord {
                request_id,
                session_id: Some(session_id),
                turn_id: Some(turn_id),
                tool_call_id,
                prompt: Some(prompt.to_string()),
                fields,
                ..Default::default()
            }
        }
        QuestionMethod::CursorAskQuestion => {
            let questions = params.get("questions").filter(|v| !v.is_null()).cloned();
            let prompt = first_nonempty_str(params, &["message", "prompt", "title"])
                .or_else(|| {
                    questions
                        .as_ref()
                        .and_then(|q| q.as_array())
                        .and_then(|arr| arr.first())
                        .and_then(|first| {
                            first_nonempty_str(first, &["question", "prompt", "title", "header"])
                        })
                })
                .unwrap_or("")
                .to_string();
            let fields = questions.map(|qs| json!({"questions": qs}));
            QuestionRecord {
                request_id,
                session_id: Some(session_id),
                turn_id: Some(turn_id),
                tool_call_id,
                prompt: Some(prompt),
                fields,
                ..Default::default()
            }
        }
    }
}

/// A question dsh's model put to the user (its question bridge,
/// [`crate::dsh_bridges`]) as the hub and the clients see it: the record
/// Cursor's `ask_question` gives, whose `fields.questions` the clients know
/// how to show.
pub(crate) fn ask_question_record(
    request_id: String,
    session_id: &str,
    turn_id: &str,
    questions: &[Value],
    tool_call_id: Option<&str>,
) -> QuestionRecord {
    build_question_record(
        QuestionMethod::CursorAskQuestion,
        request_id,
        session_id.to_string(),
        turn_id.to_string(),
        &json!({ "questions": questions, "toolCallId": tool_call_id }),
    )
}

/// Build the JSON-RPC `result` for an accepted answer.
fn question_answer_response(method: QuestionMethod, params: &Value, answers: &Value) -> Value {
    match method {
        QuestionMethod::Elicitation => json!({"action": "accept", "content": answers}),
        QuestionMethod::CursorAskQuestion => {
            let questions = params
                .get("questions")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            // Accept either the bare `{questionId: [...]}` map or an
            // `{answers: {...}}` envelope.
            let answer_map = answers
                .get("answers")
                .filter(|v| v.is_object())
                .unwrap_or(answers);
            let mut out = Vec::new();
            for question in &questions {
                let Some(qid) = question.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let selected: Vec<String> = match answer_map.get(qid) {
                    Some(Value::Array(items)) => items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(String::from)
                        .collect(),
                    Some(Value::String(s)) => vec![s.clone()],
                    _ => Vec::new(),
                };
                if !selected.is_empty() {
                    out.push(json!({"questionId": qid, "selectedOptionIds": selected}));
                }
            }
            json!({"outcome": {"outcome": "answered", "answers": out}})
        }
    }
}

/// Build the JSON-RPC `result` for a declined (`"decline"`) or cancelled
/// (`"cancel"`) question.
fn question_cancel_response(method: QuestionMethod, outcome: &str) -> Value {
    match method {
        QuestionMethod::Elicitation => {
            if outcome == "decline" {
                json!({"action": "decline"})
            } else {
                json!({"action": "cancel"})
            }
        }
        QuestionMethod::CursorAskQuestion => {
            let label = if outcome == "decline" {
                "skipped"
            } else {
                "cancelled"
            };
            json!({"outcome": {"outcome": label}})
        }
    }
}

/// How a deferred question wait ended.
enum QuestionWait {
    Decision(Result<QuestionDecision, oneshot::error::RecvError>),
    Cancelled,
    Timeout,
}

async fn handle_question(
    method: QuestionMethod,
    id: Value,
    params: Option<&Value>,
    ctx: &ReaderCtx,
) {
    let params = params.cloned().unwrap_or(Value::Null);
    let request_id = format!("q-{}", id_key(&id));
    let (session_id, turn_id) = {
        let state = lock_or_recover(&ctx.state);
        (state.session_id.clone(), state.turn_id.clone())
    };
    // Broker waiters are bound to this session (M-04).
    let broker_session_id = session_id.clone();
    let record = build_question_record(method, request_id.clone(), session_id, turn_id, &params);

    let Some(broker) = ctx.questions.clone() else {
        // No broker wired (e.g. a bare TurnRunner without a hub): emit the
        // question then cancel it immediately instead of hanging the agent.
        let _ = ctx.events.send(
            AdapterEvent::new(BerryEventPayload::QuestionRequested { question: record })
                .with_item(request_id.clone())
                .with_channel(Channel::Control),
        );
        let _ = ctx.events.send(
            AdapterEvent::new(BerryEventPayload::QuestionCancelled {
                request_id,
                reason: Some("unavailable".into()),
            })
            .with_channel(Channel::Control),
        );
        ctx.conn.send_value(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": question_cancel_response(method, "cancel")
        }));
        return;
    };

    // Register before emitting `question.requested` so a fast client answer
    // cannot race ahead of the waiter registration.
    let registration = broker
        .register(broker_session_id.clone(), request_id.clone())
        .await;

    let _ = ctx.events.send(
        AdapterEvent::new(BerryEventPayload::QuestionRequested { question: record })
            .with_item(request_id.clone())
            .with_channel(Channel::Control),
    );

    let conn = ctx.conn.clone();
    let events = ctx.events.clone();
    let cancel = ctx.question_cancel.clone();
    let timeout = ctx.question_timeout;
    let request_id_task = request_id.clone();
    let session_id_task = broker_session_id;
    let rpc_id = id;
    tokio::spawn(async move {
        let outcome = tokio::select! {
            biased;
            res = registration.receiver => QuestionWait::Decision(res),
            _ = cancel.cancelled() => QuestionWait::Cancelled,
            _ = tokio::time::sleep(timeout) => QuestionWait::Timeout,
        };
        match outcome {
            QuestionWait::Decision(Ok(decision)) => match decision.answers {
                Some(answers) => {
                    let response = question_answer_response(method, &params, &answers);
                    let _ = events.send(
                        AdapterEvent::new(BerryEventPayload::QuestionResolved {
                            request_id: request_id_task,
                            answers: Some(answers),
                        })
                        .with_channel(Channel::Control),
                    );
                    conn.send_value(json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "result": response
                    }));
                }
                None => {
                    let _ = events.send(
                        AdapterEvent::new(BerryEventPayload::QuestionCancelled {
                            request_id: request_id_task,
                            reason: Some("declined".into()),
                        })
                        .with_channel(Channel::Control),
                    );
                    conn.send_value(json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "result": question_cancel_response(method, "decline")
                    }));
                }
            },
            QuestionWait::Decision(Err(_)) => {
                // Broker dropped the waiter (connection closed / cancel_all).
                let _ = events.send(
                    AdapterEvent::new(BerryEventPayload::QuestionCancelled {
                        request_id: request_id_task,
                        reason: Some("cancelled".into()),
                    })
                    .with_channel(Channel::Control),
                );
                conn.send_value(json!({
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "result": question_cancel_response(method, "cancel")
                }));
            }
            QuestionWait::Cancelled => {
                broker
                    .cancel_registration(
                        &session_id_task,
                        &request_id_task,
                        registration.generation,
                    )
                    .await;
                let _ = events.send(
                    AdapterEvent::new(BerryEventPayload::QuestionCancelled {
                        request_id: request_id_task,
                        reason: Some("cancelled".into()),
                    })
                    .with_channel(Channel::Control),
                );
                conn.send_value(json!({
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "result": question_cancel_response(method, "cancel")
                }));
            }
            QuestionWait::Timeout => {
                broker
                    .cancel_registration(
                        &session_id_task,
                        &request_id_task,
                        registration.generation,
                    )
                    .await;
                let _ = events.send(
                    AdapterEvent::new(BerryEventPayload::QuestionCancelled {
                        request_id: request_id_task,
                        reason: Some("timeout".into()),
                    })
                    .with_channel(Channel::Control),
                );
                conn.send_value(json!({
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "result": question_cancel_response(method, "decline")
                }));
            }
        }
    });
}

fn content_text(content: Option<&Value>) -> Option<String> {
    match content? {
        Value::String(s) => Some(s.clone()),
        Value::Object(o) => o.get("text").and_then(|v| v.as_str()).map(String::from),
        _ => None,
    }
}

/// Normalize the inline image blocks of an ACP content value into the
/// standard shape the hub keeps as session files:
/// `{type:'image', source:{type:'base64', data, media_type}}`. DSH embeds
/// them as `{type:'content', content:{type:'image', data}}` (or a bare
/// `{type:'image', data}`) inside tool-result content arrays. Other blocks
/// are left as they are. Returns whether any image block was found.
/// Unwrap ACP/DSH `{type:"content", content:{...}}` blocks into standard
/// `{type:"text"|"image"|...}` blocks, then normalize images. This keeps
/// every downstream text/JSON extractor (goal, workflow, subagent) working on
/// one block shape.
fn parse_acp_locations(value: Option<&Value>) -> Option<Vec<berry_protocol::ToolLocation>> {
    let items = value?.as_array()?;
    let locations: Vec<berry_protocol::ToolLocation> = items
        .iter()
        .filter_map(|item| {
            let path = item
                .get("path")
                .or_else(|| item.get("file"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|path| !path.is_empty())?;
            Some(berry_protocol::ToolLocation {
                path: path.to_string(),
                line: item.get("line").and_then(Value::as_i64),
                column: item.get("column").and_then(Value::as_i64),
            })
        })
        .collect();
    (!locations.is_empty()).then_some(locations)
}

fn normalize_acp_content(content: &mut Value) -> bool {
    let mut changed = false;
    fn unwrap_blocks(value: &mut Value, changed: &mut bool) {
        if let Value::Array(blocks) = value {
            for block in blocks.iter_mut() {
                let unwrap = block.as_object().and_then(|obj| {
                    (obj.get("type").and_then(Value::as_str) == Some("content"))
                        .then(|| obj.get("content").cloned())
                        .flatten()
                });
                if let Some(inner) = unwrap {
                    *block = inner;
                    *changed = true;
                }
                if let Some(nested) = block.get_mut("content") {
                    unwrap_blocks(nested, changed);
                }
            }
        }
    }
    unwrap_blocks(content, &mut changed);
    if normalize_content_images(content) {
        changed = true;
    }
    changed
}

/// Map a canonical/native tool name to a `ToolKind` when the ACP `kind` field
/// does not carry useful information (DSH sends `kind: "other"` for every
/// tool).
fn map_tool_name_kind(name: &str) -> ToolKind {
    let lower = name.to_ascii_lowercase();
    let bare = lower.strip_prefix("functions.").unwrap_or(&lower);
    if bare.starts_with("mcp__") || rare_prefix_mcp(bare) {
        return ToolKind::Mcp;
    }
    match bare {
        "read" | "read_file" | "view_file" | "view_image" | "read_image" | "notebookread" => {
            ToolKind::Read
        }
        "write" | "write_file" | "create_file" | "new_file" => ToolKind::Write,
        "edit" | "edit_file" | "apply_patch" | "patch" | "str_replace" | "str_replace_editor"
        | "multi_edit" | "multiedit" | "notebookedit" | "delete_file" | "remove_file" => {
            ToolKind::Edit
        }
        "delete" | "remove" | "rm" => ToolKind::Delete,
        "move" | "rename" | "move_file" => ToolKind::Move,
        "bash" | "shell" | "sh" | "zsh" | "powershell" | "pwsh" | "bashoutput" | "killbash"
        | "killshell" | "kill_shell" | "kill_command" | "run_command" | "command" | "exec"
        | "exec_command" | "pty_send" | "pty_send_keys" | "background_shell" => ToolKind::Execute,
        "grep" | "glob" | "ls" | "list_dir" | "list_files" | "find" | "find_files" | "search"
        | "search_files" | "ripgrep" | "fd" => ToolKind::Search,
        "webfetch" | "web_fetch" | "websearch" | "web_search" | "fetch" | "fetch_url" | "http" => {
            ToolKind::Fetch
        }
        "task" | "agent" | "subagent" | "subagent_fork" | "invoke_subagent" | "run_subagent"
        | "spawn_agent" | "cursor/task" => ToolKind::Subagent,
        "exitplanmode" | "exit_plan_mode" | "enter_plan_mode" | "plan_mode" | "set_mode" => {
            ToolKind::SwitchMode
        }
        "ask_user_question" | "ask_question" | "user_question" | "askuserquestion" => {
            ToolKind::Question
        }
        "create_goal" | "get_goal" | "update_goal" | "todo_write" | "todowrite" | "todoread"
        | "job_output" | "job_list" | "job_kill" | "workflow" => ToolKind::Other,
        other if other.starts_with("mcp.") || other.starts_with("mcp_") => ToolKind::Mcp,
        _ => ToolKind::Other,
    }
}

fn rare_prefix_mcp(bare: &str) -> bool {
    bare.contains("__")
}

fn normalize_content_images(content: &mut Value) -> bool {
    let mut found = false;
    if let Value::Array(blocks) = content {
        for block in blocks.iter_mut() {
            let inner = if block.get("type").and_then(Value::as_str) == Some("content")
                && block
                    .get("content")
                    .is_some_and(|c| c.get("type").and_then(Value::as_str) == Some("image"))
            {
                block.get("content").cloned()
            } else if block.get("type").and_then(Value::as_str) == Some("image") {
                Some(block.clone())
            } else {
                None
            };
            let Some(inner) = inner else { continue };
            let Some(data) = inner
                .get("data")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|data| !data.is_empty())
            else {
                continue;
            };
            // Keep the runner.event payload within the hub's inline-image
            // limit (8 MiB): a larger base64 image becomes a text note.
            if data.len() > 6 * 1024 * 1024 {
                *block = json!({"type": "text", "text": "[image omitted: too large]"});
                found = true;
                continue;
            }
            if inner.get("source").is_some() {
                // Already in the standard shape.
                if let Some(content_obj) = block.get("content") {
                    *block = content_obj.clone();
                }
                found = true;
                continue;
            }
            let mut source = serde_json::Map::new();
            source.insert("type".into(), json!("base64"));
            source.insert("data".into(), json!(data));
            if let Some(mime) = inner
                .get("mimeType")
                .or_else(|| inner.get("mime_type"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|mime| mime.starts_with("image/"))
            {
                source.insert("media_type".into(), json!(mime));
            }
            *block = json!({
                "type": "image",
                "source": Value::Object(source),
            });
            found = true;
        }
    }
    found
}

fn is_bare_tool_identifier(text: &str) -> bool {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() || first == '_' => {}
        _ => return false,
    }
    text.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// Derive the semantic tool name the way the legacy ACP handler does:
/// explicit `name`, rawInput `name` / `tool`, else the title (stripping a
/// `": <preview>"` suffix from a bare tool identifier).
fn acp_semantic_tool_name(update: &Value, title: Option<&str>) -> String {
    if let Some(name) = update
        .get("name")
        .or_else(|| update.get("nativeName"))
        .or_else(|| update.get("native_name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return name.to_string();
    }
    if let Some(input) = update.get("rawInput").and_then(Value::as_object)
        && let Some(name) = input
            .get("name")
            .or_else(|| input.get("tool"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        return name.to_string();
    }
    let title = title.unwrap_or_default().trim();
    if let Some((prefix, _)) = title.split_once(": ")
        && is_bare_tool_identifier(prefix)
    {
        return prefix.to_string();
    }
    title.to_string()
}

/// Find a known tool identifier inside a free-text ACP title (agy titles look
/// like `"Run invoke_subagent"` / `"Run workflow"`).
fn acp_title_tool_candidate(title: &str) -> Option<&'static str> {
    let lower = title.to_ascii_lowercase();
    let tokens: Vec<&str> = lower
        .split(|c: char| {
            !(c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '/' || c == '-')
        })
        .filter(|token| !token.is_empty())
        .collect();
    for token in tokens {
        let bare = token.strip_prefix("functions.").unwrap_or(token);
        if crate::goal::is_goal_tool_name(bare) {
            return match bare {
                "create_goal" => Some("create_goal"),
                "get_goal" => Some("get_goal"),
                "update_goal" => Some("update_goal"),
                _ => None,
            };
        }
        match bare {
            "workflow" => return Some("workflow"),
            "task" | "agent" | "subagent" | "invoke_subagent" | "spawn_agent" | "run_subagent"
            | "cursor/task" => return Some("invoke_subagent"),
            _ => {}
        }
    }
    None
}

fn acp_canonical_tool(semantic: &str, title: Option<&str>) -> String {
    if crate::goal::is_goal_tool_name(semantic)
        || crate::workflow::is_workflow_tool_name(semantic)
        || crate::subagent::is_subagent_tool_name(semantic)
    {
        return semantic.to_string();
    }
    if let Some(title) = title
        && let Some(found) = acp_title_tool_candidate(title)
    {
        return found.to_string();
    }
    semantic.to_string()
}

fn acp_output_text(output: &Value) -> Option<String> {
    match output {
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        Value::Array(blocks) => {
            let parts: Vec<&str> = blocks
                .iter()
                .filter_map(Value::as_object)
                .filter_map(|block| {
                    let kind = block.get("type").and_then(Value::as_str);
                    if kind == Some("text") {
                        block.get("text").and_then(Value::as_str)
                    } else if kind == Some("content") {
                        block
                            .get("content")
                            .and_then(|c| c.get("text"))
                            .and_then(Value::as_str)
                    } else {
                        None
                    }
                })
                .collect();
            if parts.is_empty() {
                None
            } else {
                Some(parts.join("\n"))
            }
        }
        Value::Null => None,
        other => other.get("text").and_then(Value::as_str).map(String::from),
    }
}

fn acp_workflow_background_events(
    state: &mut AcpTurnState,
    workflow_events: &[AdapterEvent],
    call_id: &str,
    now_ms: i64,
) -> Vec<AdapterEvent> {
    let mut out = Vec::new();
    for event in workflow_events {
        if matches!(
            event.payload,
            BerryEventPayload::WorkflowBackgrounded { .. }
                | BerryEventPayload::WorkflowCompleted { .. }
                | BerryEventPayload::WorkflowFailed { .. }
                | BerryEventPayload::WorkflowCancelled { .. }
        ) {
            out.extend(
                state
                    .background
                    .on_workflow_event(&event.payload, call_id, now_ms),
            );
        }
    }
    out
}

fn acp_tool_start_events(
    state: &mut AcpTurnState,
    call_id: &str,
    semantic: &str,
    input: Option<&Value>,
    record: &ToolCallRecord,
    driver: &'static str,
    now_ms: i64,
) -> Vec<AdapterEvent> {
    let mut out = Vec::new();
    let turn_id = state.turn_id.clone();
    let session_id = state.session_id.clone();
    if crate::workflow::is_workflow_tool_name(semantic) {
        let wf_events = state
            .workflow
            .on_tool_start(call_id, semantic, input, &turn_id, now_ms);
        out.extend(state.subagents.project_workflow_events(
            &wf_events,
            driver,
            &turn_id,
            &session_id,
        ));
        out.extend(wf_events);
    }
    if crate::subagent::is_subagent_tool_name(semantic) && driver != "dsh" {
        out.extend(state.subagents.on_tool_start(
            call_id,
            semantic,
            input,
            &turn_id,
            &session_id,
            driver,
            None,
            None,
            now_ms,
        ));
    }
    if let Some(input) = input {
        let background = input
            .get("run_in_background")
            .or_else(|| input.get("runInBackground"))
            .or_else(|| input.get("background"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if background {
            out.extend(
                state
                    .background
                    .on_background_tool_start(call_id, semantic, input, record, now_ms),
            );
        }
    }
    out
}

fn acp_tool_terminal_events(
    state: &mut AcpTurnState,
    call_id: &str,
    semantic: &str,
    output: &Value,
    status: ToolStatus,
    driver: &'static str,
    now_ms: i64,
) -> Vec<AdapterEvent> {
    let mut out = Vec::new();
    let session_id = state.session_id.clone();
    let turn_id = state.turn_id.clone();
    let failed = status == ToolStatus::Failed;
    if crate::goal::is_goal_tool_name(semantic) {
        out.extend(state.goal.handle_goal_tool_result(
            semantic,
            output,
            failed,
            Some(&session_id),
            Some(&turn_id),
            now_ms,
        ));
    }
    if crate::workflow::is_workflow_tool_name(semantic) {
        if status == ToolStatus::Cancelled {
            out.extend(
                state
                    .workflow
                    .on_tool_cancelled(call_id, semantic, Some("cancelled")),
            );
        } else {
            let workflow_events = state
                .workflow
                .on_tool_result(call_id, semantic, output, failed, now_ms);
            out.extend(acp_workflow_background_events(
                state,
                &workflow_events,
                call_id,
                now_ms,
            ));
            out.extend(state.subagents.project_workflow_events(
                &workflow_events,
                driver,
                &turn_id,
                &session_id,
            ));
            out.extend(workflow_events);
        }
    }
    if crate::subagent::is_subagent_tool_name(semantic) && driver != "dsh" {
        if status == ToolStatus::Cancelled {
            out.extend(state.subagents.on_cancelled(call_id, Some("cancelled")));
        } else {
            out.extend(state.subagents.on_tool_end(call_id, Some(output), failed));
        }
    }
    let tracked_background = state.background.tasks.get(call_id).is_some_and(|task| {
        task.tool_call_id.as_deref() == Some(call_id) || task.task_id == call_id
    });
    if tracked_background {
        let text = acp_output_text(output);
        out.extend(state.background.on_background_tool_result(
            call_id,
            text.as_deref(),
            failed,
            now_ms,
        ));
    }
    out
}

fn handle_session_update(params: &Value, ctx: &ReaderCtx) {
    let update = match params.get("update") {
        Some(u) => u,
        None => return,
    };
    let update_type = match update.get("sessionUpdate").and_then(|v| v.as_str()) {
        Some(t) => t,
        None => return,
    };
    match update_type {
        "agent_message_chunk" => {
            if let Some(text) = content_text(update.get("content")) {
                let mut state = lock_or_recover(&ctx.state);
                state.push_text(&text, &ctx.events);
            } else if let Some(content) = update.get("content")
                && let Some(event) = content_image_artifact(content)
            {
                let _ = ctx.events.send(event);
            }
        }
        "agent_thought_chunk" => {
            if let Some(text) = content_text(update.get("content")) {
                let mut state = lock_or_recover(&ctx.state);
                state.push_thinking(&text, &ctx.events);
            }
        }
        "tool_call" => handle_tool_call(update, ctx),
        "tool_call_update" => handle_tool_call_update(update, ctx),
        "plan" => handle_plan(update, ctx),
        "usage_update" => handle_usage_update(update, ctx),
        "goal_update" | "goal_updated" | "goal" => {
            let mut state = lock_or_recover(&ctx.state);
            let session_id = state.session_id.clone();
            let turn_id = state.turn_id.clone();
            let events = state.goal.handle_acp_goal_update(
                update,
                &session_id,
                &turn_id,
                "provider_native",
                crate::turn::now_ms(),
            );
            for event in events {
                let _ = ctx.events.send(event);
            }
        }
        "goal_cleared" | "goal_clear" => {
            let mut state = lock_or_recover(&ctx.state);
            let session_id = state.session_id.clone();
            let events = state.goal.handle_acp_goal_cleared(update, &session_id);
            for event in events {
                let _ = ctx.events.send(event);
            }
        }
        "compaction_start"
        | "context_compaction_started"
        | "compaction_started"
        | "compaction_update" => {
            if update_type == "compaction_update"
                && update
                    .get("status")
                    .and_then(Value::as_str)
                    .is_some_and(|s| {
                        !matches!(
                            s.to_ascii_lowercase().as_str(),
                            "started" | "in_progress" | "running"
                        )
                    })
            {
                let id = update
                    .get("compactionId")
                    .or_else(|| update.get("compaction_id"))
                    .or_else(|| update.get("id"))
                    .and_then(Value::as_str)
                    .map(String::from)
                    .unwrap_or_else(|| {
                        let state = lock_or_recover(&ctx.state);
                        format!("acp-compaction-{}", state.turn_id)
                    });
                let failed = update
                    .get("status")
                    .and_then(Value::as_str)
                    .is_some_and(|s| matches!(s.to_ascii_lowercase().as_str(), "failed" | "error"))
                    || update.get("error").is_some_and(|v| !v.is_null());
                let error = update.get("error").and_then(Value::as_str);
                for event in
                    crate::compaction::codex_compaction_end_events(&id, update, failed, error)
                {
                    let _ = ctx.events.send(event);
                }
                return;
            }
            let mut state = lock_or_recover(&ctx.state);
            state.compaction_count += 1;
            let id = update
                .get("compactionId")
                .or_else(|| update.get("compaction_id"))
                .or_else(|| update.get("id"))
                .and_then(Value::as_str)
                .map(String::from)
                .unwrap_or_else(|| {
                    format!(
                        "acp-compaction-{}-{}",
                        state.turn_id, state.compaction_count
                    )
                });
            let trigger = update
                .get("trigger")
                .or_else(|| update.get("reason"))
                .and_then(Value::as_str)
                .map(String::from);
            let _ = ctx.events.send(
                AdapterEvent::new(BerryEventPayload::CompactionStarted {
                    compaction_id: Some(id.clone()),
                    trigger,
                    tokens_before: None,
                })
                .with_item(id),
            );
        }
        "compaction_end" | "compaction_completed" | "context_compaction_completed" => {
            let state = lock_or_recover(&ctx.state);
            let id = update
                .get("compactionId")
                .or_else(|| update.get("compaction_id"))
                .or_else(|| update.get("id"))
                .and_then(Value::as_str)
                .map(String::from)
                .unwrap_or_else(|| format!("acp-compaction-{}", state.turn_id));
            let failed = update
                .get("status")
                .and_then(Value::as_str)
                .is_some_and(|s| matches!(s.to_ascii_lowercase().as_str(), "failed" | "error"))
                || update
                    .get("error")
                    .or_else(|| update.get("errorMessage"))
                    .is_some_and(|v| !v.is_null());
            let error = update
                .get("error")
                .or_else(|| update.get("errorMessage"))
                .and_then(Value::as_str)
                .map(String::from);
            let events = crate::compaction::codex_compaction_end_events(
                &id,
                update,
                failed,
                error.as_deref(),
            );
            for event in events {
                let _ = ctx.events.send(event);
            }
            let _ = &state.compaction_count;
        }
        "error" | "session_error" => {
            let message = update
                .get("message")
                .or_else(|| update.get("error"))
                .or_else(|| update.get("detail"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("agent error")
                .to_string();
            let kind = crate::diag::classify_error_kind(&message, None);
            let _ = ctx
                .events
                .send(AdapterEvent::new(BerryEventPayload::ErrorOccurred {
                    error: berry_protocol::ErrorRecord {
                        id: format!("acp-error-{}", ctx.agent_name),
                        kind: kind.to_string(),
                        message,
                        source: Some(ctx.agent_name.to_string()),
                        ..Default::default()
                    },
                }));
        }
        "notice" => {
            let mut state = lock_or_recover(&ctx.state);
            let message = update
                .get("message")
                .or_else(|| update.get("text"))
                .and_then(Value::as_str)
                .map(String::from);
            let severity = update
                .get("severity")
                .or_else(|| update.get("level"))
                .and_then(Value::as_str)
                .unwrap_or("info")
                .to_string();
            let events = state.diag.notice(&severity, None, None, message);
            drop(state);
            for event in events {
                let _ = ctx.events.send(event);
            }
        }
        "rate_limit" | "usage_rate_limit" => {
            let info = update
                .get("info")
                .or_else(|| update.get("rateLimitInfo"))
                .cloned()
                .unwrap_or_else(|| update.clone());
            let _ = ctx
                .events
                .send(AdapterEvent::new(BerryEventPayload::UsageRateLimit {
                    info,
                }));
        }
        "current_mode_update" => {
            let mode = update
                .get("currentModeId")
                .or_else(|| update.get("mode"))
                .and_then(|v| v.as_str())
                .map(String::from);
            if let Some(mode) = mode {
                let _ = ctx
                    .events
                    .send(AdapterEvent::new(BerryEventPayload::SessionModeChanged {
                        mode: Some(mode),
                        permission_mode: None,
                        interaction_mode: None,
                    }));
            }
        }
        "config_option_update" => {
            let options = update
                .get("configOptions")
                .or_else(|| update.get("config_options"))
                .cloned();
            if let Some(options) = options {
                {
                    let mut state = lock_or_recover(&ctx.state);
                    state.config_options = Some(json!({ "configOptions": options.clone() }));
                }
                let mut extra = serde_json::Map::new();
                extra.insert("configOptions".into(), options);
                let config = berry_protocol::SessionConfigRecord {
                    reason: Some("config_option_update".to_string()),
                    extra,
                    ..Default::default()
                };
                let _ =
                    ctx.events
                        .send(AdapterEvent::new(BerryEventPayload::SessionConfigChanged {
                            config,
                        }));
            }
        }
        "plan_update" => {
            handle_plan(update, ctx);
        }
        "plan_removed" => {
            let state = lock_or_recover(&ctx.state);
            let plan_id = update
                .get("planId")
                .or_else(|| update.get("plan_id"))
                .and_then(Value::as_str)
                .map(String::from)
                .unwrap_or_else(|| format!("acp-plan-{}", state.session_id));
            let _ = ctx.events.send(
                AdapterEvent::new(BerryEventPayload::PlanRemoved {
                    plan_id: plan_id.clone(),
                })
                .with_item(plan_id),
            );
        }
        "compaction_summary_chunk" | "compaction_summary" => {
            let state = lock_or_recover(&ctx.state);
            let id = update
                .get("compactionId")
                .or_else(|| update.get("compaction_id"))
                .and_then(Value::as_str)
                .map(String::from)
                .or_else(|| state.dsh_compaction.clone())
                .or_else(|| Some(format!("acp-compaction-{}", state.turn_id)));
            let summary = update
                .get("summary")
                .or_else(|| update.get("text"))
                .or_else(|| update.get("delta"))
                .and_then(Value::as_str)
                .map(String::from);
            if let (Some(id), Some(summary)) = (id, summary) {
                if !summary.is_empty() {
                    let _ = ctx.events.send(
                        AdapterEvent::new(BerryEventPayload::CompactionSummary {
                            compaction_id: Some(id.clone()),
                            summary,
                        })
                        .with_item(id),
                    );
                }
            }
        }
        "session_info_update" => {
            if let Some(title) = update
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|title| !title.is_empty())
            {
                let _ =
                    ctx.events
                        .send(AdapterEvent::new(BerryEventPayload::SessionTitleChanged {
                            title: title.to_string(),
                        }));
            }
            if let Some(updated_at) = update.get("updatedAt").and_then(Value::as_i64) {
                let _ = updated_at;
            }
        }
        "available_commands_update" => {
            let commands: Vec<berry_protocol::SessionCommandRecord> = update
                .get("availableCommands")
                .or_else(|| update.get("available_commands"))
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| {
                            let name = item
                                .get("name")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|name| !name.is_empty())?;
                            Some(berry_protocol::SessionCommandRecord {
                                name: name.to_string(),
                                description: item
                                    .get("description")
                                    .and_then(Value::as_str)
                                    .map(String::from),
                                kind: Some("slash_command".to_string()),
                                argument_hint: item
                                    .get("input")
                                    .and_then(|input| input.get("hint"))
                                    .and_then(Value::as_str)
                                    .map(String::from),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            if !commands.is_empty() {
                let catalog = berry_protocol::SessionCatalogRecord {
                    commands,
                    ..Default::default()
                };
                let _ = ctx.events.send(AdapterEvent::new(
                    BerryEventPayload::SessionCommandsChanged { catalog },
                ));
            }
        }
        "user_message_chunk" => {}
        _ => {}
    }
}

fn content_image_artifact(content: &Value) -> Option<AdapterEvent> {
    let block = content
        .get("content")
        .filter(|v| v.is_object())
        .unwrap_or(content);
    if block.get("type").and_then(Value::as_str) != Some("image")
        && block.get("type").and_then(Value::as_str) != Some("content")
    {
        return None;
    }
    let inner = block
        .get("content")
        .filter(|v| v.is_object())
        .unwrap_or(block);
    if inner.get("type").and_then(Value::as_str) != Some("image") {
        return None;
    }
    let data = inner
        .get("data")
        .or_else(|| inner.get("source").and_then(|s| s.get("data")))
        .and_then(Value::as_str)?;
    if data.len() > 6 * 1024 * 1024 {
        return None;
    }
    let mime_type = inner
        .get("mimeType")
        .or_else(|| inner.get("mime_type"))
        .or_else(|| inner.get("source").and_then(|s| s.get("media_type")))
        .and_then(Value::as_str)
        .map(String::from);
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    data.hash(&mut hasher);
    let image_id = format!("img_{:016x}", hasher.finish());
    let mut source = serde_json::Map::new();
    source.insert("type".into(), json!("base64"));
    source.insert("data".into(), json!(data));
    if let Some(mime) = &mime_type {
        source.insert("media_type".into(), json!(mime));
    }
    Some(
        AdapterEvent::new(BerryEventPayload::ArtifactImage {
            image_id,
            file_name: None,
            mime_type,
            source: Some(Value::Object(source)),
            path: None,
            status: Some("inline".to_string()),
        })
        .with_native_type("session/update:agent_message_chunk"),
    )
}

fn handle_tool_call(update: &Value, ctx: &ReaderCtx) {
    let call_id = match update.get("toolCallId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let title = update
        .get("title")
        .and_then(|v| v.as_str())
        .map(String::from);
    let kind = map_kind(update.get("kind").and_then(|v| v.as_str()));
    let status = map_status(update.get("status").and_then(|v| v.as_str()));
    let raw_input = update.get("rawInput").filter(|v| !v.is_null()).cloned();
    let mut raw_output = update.get("rawOutput").filter(|v| !v.is_null()).cloned();
    if let Some(output) = raw_output.as_mut() {
        normalize_acp_content(output);
    }
    let semantic = acp_canonical_tool(
        &acp_semantic_tool_name(update, title.as_deref()),
        title.as_deref(),
    );
    let kind = if kind == ToolKind::Other && !semantic.is_empty() {
        map_tool_name_kind(&semantic)
    } else {
        kind
    };
    let locations = parse_acp_locations(update.get("locations"));

    let mut state = lock_or_recover(&ctx.state);
    // A tool call is an item boundary: settle open text/thinking streams first.
    state.flush_streams(&ctx.events);
    let existed = state.tools.contains_key(&call_id);
    let record = ToolCallRecord {
        call_id: call_id.clone(),
        native_call_id: Some(call_id.clone()),
        name: if semantic.is_empty() {
            title.clone()
        } else {
            Some(semantic.clone())
        },
        native_name: if semantic.is_empty() {
            title.clone()
        } else {
            Some(semantic.clone())
        },
        title,
        kind,
        status,
        input: raw_input.clone(),
        output: raw_output,
        locations,
        ..Default::default()
    };
    state.tools.insert(call_id.clone(), record.clone());
    if !semantic.is_empty() {
        state
            .tool_semantic_names
            .insert(call_id.clone(), semantic.clone());
    }
    let payload = match (existed, record.status) {
        (true, ToolStatus::Completed) => BerryEventPayload::ToolCompleted {
            tool: record.clone(),
        },
        (true, ToolStatus::Failed) => BerryEventPayload::ToolFailed {
            tool: record.clone(),
        },
        (true, ToolStatus::Cancelled) => BerryEventPayload::ToolCancelled {
            tool: record.clone(),
        },
        (true, _) => BerryEventPayload::ToolUpdated {
            tool: record.clone(),
        },
        (false, ToolStatus::Completed) => BerryEventPayload::ToolCompleted {
            tool: record.clone(),
        },
        (false, ToolStatus::Failed) => BerryEventPayload::ToolFailed {
            tool: record.clone(),
        },
        (false, ToolStatus::Cancelled) => BerryEventPayload::ToolCancelled {
            tool: record.clone(),
        },
        (false, _) => BerryEventPayload::ToolStarted {
            tool: record.clone(),
        },
    };
    let _ = ctx
        .events
        .send(AdapterEvent::new(payload).with_item(call_id.clone()));
    let now = crate::turn::now_ms();
    if !semantic.is_empty() {
        if !existed {
            let events = acp_tool_start_events(
                &mut state,
                &call_id,
                &semantic,
                raw_input.as_ref(),
                &record,
                ctx.agent_name,
                now,
            );
            for event in events {
                let _ = ctx.events.send(event);
            }
        }
        if matches!(
            record.status,
            ToolStatus::Completed | ToolStatus::Failed | ToolStatus::Cancelled
        ) {
            let output = record.output.clone().unwrap_or(Value::Null);
            let events = acp_tool_terminal_events(
                &mut state,
                &call_id,
                &semantic,
                &output,
                record.status,
                ctx.agent_name,
                now,
            );
            for event in events {
                let _ = ctx.events.send(event);
            }
        }
    }
}

fn handle_tool_call_update(update: &Value, ctx: &ReaderCtx) {
    let call_id = match update.get("toolCallId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let mut state = lock_or_recover(&ctx.state);
    let existed = state.tools.contains_key(&call_id);
    let mut record = state.tools.get(&call_id).cloned().unwrap_or_default();
    record.call_id = call_id.clone();
    if record.native_call_id.is_none() {
        record.native_call_id = Some(call_id.clone());
    }
    if let Some(title) = update.get("title").and_then(|v| v.as_str()) {
        record.title = Some(title.to_string());
        record.name = Some(title.to_string());
    }
    if let Some(kind) = update.get("kind").and_then(|v| v.as_str()) {
        record.kind = map_kind(Some(kind));
    }
    if let Some(locations) = parse_acp_locations(update.get("locations")) {
        record.locations = Some(locations);
    }
    if let Some(status) = update.get("status").and_then(|v| v.as_str()) {
        record.status = map_status(Some(status));
    }
    if let Some(input) = update.get("rawInput").filter(|v| !v.is_null()) {
        record.input = Some(input.clone());
    }
    // Inline images (DSH `read_image` tool results) are normalized to the
    // standard content-block shape: the hub keeps them as session files and
    // the old Web shows them by file id (tool_images::keep_for_event).
    let mut tool_content: Option<Value> = None;
    if let Some(mut content) = update.get("content").filter(|v| !v.is_null()).cloned() {
        normalize_acp_content(&mut content);
        let keep = match &content {
            Value::Array(blocks) => !blocks.is_empty(),
            Value::Null => false,
            _ => true,
        };
        if keep {
            tool_content = Some(content);
        }
    }
    let metadata_only_raw = update
        .get("rawOutput")
        .and_then(Value::as_object)
        .is_some_and(|obj| obj.len() == 1 && obj.contains_key("metadata"));
    if let Some(mut output) = update.get("rawOutput").filter(|v| !v.is_null()).cloned() {
        let _ = normalize_acp_content(&mut output);
        if metadata_only_raw && tool_content.is_some() {
            if let Some(content) = tool_content.clone() {
                let mut obj = match content {
                    Value::Object(map) => map,
                    other => {
                        let mut map = serde_json::Map::new();
                        map.insert("output".into(), other);
                        map
                    }
                };
                if let Some(metadata) = output.get("metadata") {
                    obj.insert("metadata".into(), metadata.clone());
                }
                record.output = Some(Value::Object(obj));
            }
        } else {
            record.output = Some(output);
        }
    } else if let Some(content) = tool_content
        && record.output.is_none()
    {
        record.output = Some(content);
    }
    let candidate = acp_canonical_tool(
        &acp_semantic_tool_name(update, record.title.as_deref()),
        record.title.as_deref(),
    );
    let candidate_is_special = crate::goal::is_goal_tool_name(&candidate)
        || crate::workflow::is_workflow_tool_name(&candidate)
        || crate::subagent::is_subagent_tool_name(&candidate);
    let semantic = if candidate_is_special || !state.tool_semantic_names.contains_key(&call_id) {
        candidate
    } else {
        state
            .tool_semantic_names
            .get(&call_id)
            .cloned()
            .unwrap_or_default()
    };
    if !semantic.is_empty()
        && (candidate_is_special || !state.tool_semantic_names.contains_key(&call_id))
    {
        state
            .tool_semantic_names
            .insert(call_id.clone(), semantic.clone());
    }
    state.tools.insert(call_id.clone(), record.clone());
    let payload = match record.status {
        ToolStatus::Completed => BerryEventPayload::ToolCompleted {
            tool: record.clone(),
        },
        ToolStatus::Failed => BerryEventPayload::ToolFailed {
            tool: record.clone(),
        },
        ToolStatus::Cancelled => BerryEventPayload::ToolCancelled {
            tool: record.clone(),
        },
        _ if existed => BerryEventPayload::ToolUpdated {
            tool: record.clone(),
        },
        _ => BerryEventPayload::ToolStarted {
            tool: record.clone(),
        },
    };
    let _ = ctx
        .events
        .send(AdapterEvent::new(payload).with_item(call_id.clone()));
    let now = crate::turn::now_ms();
    if !semantic.is_empty() {
        if !existed {
            let events = acp_tool_start_events(
                &mut state,
                &call_id,
                &semantic,
                record.input.as_ref(),
                &record,
                ctx.agent_name,
                now,
            );
            for event in events {
                let _ = ctx.events.send(event);
            }
        }
        if !matches!(
            record.status,
            ToolStatus::Completed | ToolStatus::Failed | ToolStatus::Cancelled
        ) && crate::workflow::is_workflow_tool_name(&semantic)
        {
            let turn_id = state.turn_id.clone();
            let session_id = state.session_id.clone();
            let progress_events = state.workflow.on_tool_progress(&call_id, &semantic, now);
            let agent_events = state.subagents.project_workflow_events(
                &progress_events,
                ctx.agent_name,
                &turn_id,
                &session_id,
            );
            for event in progress_events.into_iter().chain(agent_events) {
                let _ = ctx.events.send(event);
            }
        }
        if matches!(
            record.status,
            ToolStatus::Completed | ToolStatus::Failed | ToolStatus::Cancelled
        ) {
            let output = record.output.clone().unwrap_or(Value::Null);
            let events = acp_tool_terminal_events(
                &mut state,
                &call_id,
                &semantic,
                &output,
                record.status,
                ctx.agent_name,
                now,
            );
            for event in events {
                let _ = ctx.events.send(event);
            }
        }
    }
}

fn handle_plan(update: &Value, ctx: &ReaderCtx) {
    let entries: Vec<PlanEntry> = update
        .get("entries")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|e| {
                    let content = e
                        .get("content")
                        .or_else(|| e.get("text"))
                        .or_else(|| e.get("title"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    PlanEntry {
                        id: e.get("id").and_then(|v| v.as_str()).map(String::from),
                        content,
                        status: e.get("status").and_then(|v| v.as_str()).map(String::from),
                        priority: e.get("priority").and_then(|v| v.as_str()).map(String::from),
                        active_form: e
                            .get("activeForm")
                            .or_else(|| e.get("active_form"))
                            .and_then(|v| v.as_str())
                            .map(String::from),
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    let markdown = update
        .get("markdown")
        .or_else(|| update.get("plan"))
        .or_else(|| update.get("content"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let status = update
        .get("status")
        .and_then(|v| v.as_str())
        .map(String::from);
    let mut state = lock_or_recover(&ctx.state);
    let plan_id = format!("acp-plan-{}", state.session_id);
    state.flush_streams(&ctx.events);
    if entries.is_empty() && markdown.is_none() {
        let _ = ctx.events.send(
            AdapterEvent::new(BerryEventPayload::PlanRemoved {
                plan_id: plan_id.clone(),
            })
            .with_item(plan_id),
        );
        return;
    }
    let kind = if entries.is_empty() {
        "proposed_plan"
    } else {
        "todo_list"
    };
    let payload = BerryEventPayload::PlanUpdated {
        plan: PlanRecord {
            plan_id: plan_id.clone(),
            kind: Some(kind.into()),
            status,
            entries: if entries.is_empty() {
                None
            } else {
                Some(entries)
            },
            markdown,
            source: None,
            ..Default::default()
        },
    };
    let _ = ctx
        .events
        .send(AdapterEvent::new(payload).with_item(plan_id));
}

fn handle_usage_update(update: &Value, ctx: &ReaderCtx) {
    let used = update.get("used").and_then(|v| v.as_i64());
    let size = update.get("size").and_then(|v| v.as_i64());
    let input_tokens = update
        .get("inputTokens")
        .or_else(|| update.get("input_tokens"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let output_tokens = update
        .get("outputTokens")
        .or_else(|| update.get("output_tokens"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let cache_read = update
        .get("cacheReadTokens")
        .or_else(|| update.get("cachedReadTokens"))
        .and_then(|v| v.as_i64());
    let cache_creation = update
        .get("cacheCreationTokens")
        .or_else(|| update.get("cachedWriteTokens"))
        .and_then(|v| v.as_i64());
    let cost_usd = update.get("cost").and_then(Value::as_f64);
    let provider_usage = input_tokens > 0 || output_tokens > 0 || cache_read.is_some();
    // A context reading and a provider usage notice travel different channels
    // with no order between them (MF-06): a missing context figure never
    // erases the one already known, and the emitted record carries the
    // combined view so neither reading wipes the other's fields.
    let (context_tokens, context_window) = {
        let mut state = lock_or_recover(&ctx.state);
        if let Some(used) = used {
            state.context_tokens = Some(used);
        }
        if let Some(size) = size {
            state.context_window = Some(size);
        }
        (state.context_tokens, state.context_window)
    };
    let usage = UsageRecord {
        input_tokens,
        output_tokens,
        total_tokens: (input_tokens > 0 || output_tokens > 0)
            .then_some(input_tokens + output_tokens),
        thought_tokens: None,
        cache_read_tokens: cache_read,
        cache_creation_tokens: cache_creation,
        context_tokens,
        context_window,
        model: update
            .get("model")
            .and_then(Value::as_str)
            .map(String::from),
        cost_usd,
        basis: Some(if provider_usage {
            "last_call".to_string()
        } else {
            "context".to_string()
        }),
        estimated: Some(!provider_usage),
        ..Default::default()
    };
    let _ = ctx
        .events
        .send(AdapterEvent::new(BerryEventPayload::UsageUpdated { usage }));
}

fn flush_acp_turn(state: &mut AcpTurnState) -> Vec<AdapterEvent> {
    let now = crate::turn::now_ms();
    let mut out = Vec::new();
    let open_tools: Vec<ToolCallRecord> = state
        .tools
        .values()
        .filter(|tool| {
            matches!(
                tool.status,
                ToolStatus::Pending | ToolStatus::InProgress | ToolStatus::AwaitingApproval
            )
        })
        .cloned()
        .collect();
    let semantic_names = state.tool_semantic_names.clone();
    out.extend(
        state
            .background
            .handoff_open_tools(&open_tools, &semantic_names, now),
    );
    out.extend(state.workflow.flush(now));
    out.extend(state.subagents.flush());
    out.extend(state.diag.resolve());
    if let Some(error_id) = state.dsh_retry_error_id.take() {
        out.push(AdapterEvent::new(BerryEventPayload::ErrorResolved {
            error_id: Some(error_id),
        }));
    }
    out
}

fn spawn_reader(stdout: ChildStdout, ctx: ReaderCtx) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) => break,
                Ok(_) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    match serde_json::from_str::<Value>(trimmed) {
                        Ok(frame) => handle_frame(frame, &ctx).await,
                        Err(err) => {
                            tracing::warn!(error = %err, "acp: ignoring non-JSON stdout line");
                        }
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "acp: stdout read error");
                    break;
                }
            }
        }
        // EOF: fail every in-flight request so the turn does not hang.
        let mut pending = lock_or_recover(&ctx.pending);
        for (_, tx) in pending.drain() {
            let _ = tx.send(Err("agent process exited".into()));
        }
    })
}

fn spawn_writer(mut stdin: ChildStdin, mut rx: mpsc::UnboundedReceiver<String>) {
    tokio::spawn(async move {
        while let Some(line) = rx.recv().await {
            if stdin.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            if stdin.write_all(b"\n").await.is_err() {
                break;
            }
            if stdin.flush().await.is_err() {
                break;
            }
        }
    });
}

/// Let a warm process go: cancel its waiters, ask the agent to release its
/// durable session, then drop it (which kills the child and removes its
/// files/record). Async so a session/close can land before the kill.
fn retire_warm(warm: WarmProcess) {
    warm.permission_cancel.cancel();
    warm.question_cancel.cancel();
    if let Ok(mut target) = warm.target.lock() {
        target.clear();
    }
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => {
            handle.spawn(async move {
                if warm.close_supported {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(2),
                        warm.conn.request(
                            "session/close",
                            json!({"sessionId": warm.native_session_id}),
                        ),
                    )
                    .await;
                }
                drop(warm);
            });
        }
        Err(_) => drop(warm),
    }
}

/// How long a dsh process kept warm between turns stays alive unused.
const WARM_IDLE: Duration = Duration::from_secs(1800);
/// The most warm dsh processes one runner connection keeps.
const WARM_MAX: usize = 4;

/// A dsh process kept alive after a completed turn, so the next prompt of the
/// same session reuses its ACP connection and loaded session instead of
/// spawning node+dsh and replaying the session log through `session/resume`.
/// Everything persists: reader and forwarder tasks, the two sidecar bridges,
/// the model overlay file, and a turn state that is reset per turn.
struct WarmProcess {
    session_id: String,
    native_session_id: String,
    child: tokio::process::Child,
    child_pid: Option<u32>,
    processes: Option<Arc<crate::process::ProcessTracker>>,
    conn: Arc<Connection>,
    state: Arc<Mutex<AcpTurnState>>,
    events: EventSink,
    target: Arc<Mutex<crate::adapter::EventRedirect>>,
    reader_handle: tokio::task::JoinHandle<()>,
    _bridges: Option<crate::dsh_bridges::DshBridges>,
    init_value: Value,
    new_value: Value,
    close_supported: bool,
    permission_cancel: CancellationToken,
    question_cancel: CancellationToken,
    question_turn_id: Arc<Mutex<String>>,
    fingerprint: String,
    last_used: std::time::Instant,
}

impl Drop for WarmProcess {
    fn drop(&mut self) {
        self.permission_cancel.cancel();
        self.question_cancel.cancel();
        if let Ok(mut target) = self.target.lock() {
            target.clear();
        }
        let _ = self.child.start_kill();
        self.reader_handle.abort();
        if let (Some(tracker), Some(pid)) = (&self.processes, self.child_pid) {
            tracker.untrack(pid);
        }
    }
}

impl AcpAdapter {
    /// What a warm dsh process was started with, as far as its environment
    /// and routes go: a turn asking for anything else starts a new process.
    fn warm_fingerprint(&self, ctx: &TurnContext) -> String {
        let launch = serde_json::to_string(&ctx.model_launch).unwrap_or_default();
        let bot = ctx
            .bot
            .as_ref()
            .map(|bot| format!("{}|{}|{}", bot.id, bot.name, bot.tool_token))
            .unwrap_or_default();
        // `expires_at` slides forward on every prompt; the token and its
        // gateways are what the overlay actually carries.
        let relay = ctx
            .relay
            .as_ref()
            .map(|grant| {
                format!(
                    "{}|{}|{}",
                    grant.url_base,
                    grant.token,
                    grant.sources.join(",")
                )
            })
            .unwrap_or_default();
        // Tools change the MCP config sent on session/new|resume; a warm
        // process created before a token/title-tool change must not serve
        // the new turn with the old tools.
        let tools = ctx
            .tools
            .as_ref()
            .map(|tools| serde_json::to_string(tools).unwrap_or_default())
            .unwrap_or_default();
        format!(
            "{}|{}|{}|{}|{}|{}|{}",
            self.flavor.unwrap_or(""),
            ctx.session_config.permission_mode.as_deref().unwrap_or(""),
            ctx.cwd
                .as_ref()
                .map(|path| path.to_string_lossy().to_string())
                .unwrap_or_default(),
            launch,
            relay,
            bot,
            tools
        )
    }

    /// Drop warm processes whose idle time is up. Cheap enough to run as any
    /// turn starts (not only a dsh turn), so abandoned processes and their
    /// bridge servers do not linger when a session is never prompted again.
    fn sweep_warm(&self) {
        let now = std::time::Instant::now();
        let expired: Vec<WarmProcess> = {
            let mut map = lock_or_recover(&self.warm);
            let ids: Vec<String> = map
                .iter()
                .filter(|(_, warm)| now.duration_since(warm.last_used) >= WARM_IDLE)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter().filter_map(|id| map.remove(&id)).collect()
        };
        for warm in expired {
            retire_warm(warm);
        }
    }

    /// Take the session's warm process when it matches this turn and is
    /// still alive; stale, mismatched or exited ones are dropped.
    fn take_warm(&self, ctx: &TurnContext, fingerprint: &str) -> Option<WarmProcess> {
        let now = std::time::Instant::now();
        let retired: Vec<WarmProcess> = {
            let mut map = lock_or_recover(&self.warm);
            let expired: Vec<String> = map
                .iter()
                .filter(|(_, warm)| now.duration_since(warm.last_used) >= WARM_IDLE)
                .map(|(id, _)| id.clone())
                .collect();
            let expired = expired
                .into_iter()
                .filter_map(|id| map.remove(&id))
                .collect();
            drop(map);
            expired
        };
        for warm in retired {
            retire_warm(warm);
        }
        let mut map = lock_or_recover(&self.warm);
        let Some(mut warm) = map.remove(&ctx.session_id) else {
            return None;
        };
        drop(map);
        if warm.fingerprint != fingerprint
            || ctx.native_session_id.as_deref() != Some(warm.native_session_id.as_str())
            || !matches!(warm.child.try_wait(), Ok(None))
        {
            retire_warm(warm);
            return None;
        }
        Some(warm)
    }

    /// Keep a process for the session's next turn; one already kept for the
    /// same session is replaced (and its process ended).
    fn store_warm(&self, warm: WarmProcess) {
        let old: Vec<WarmProcess> = {
            let mut map = lock_or_recover(&self.warm);
            let mut old = Vec::new();
            if !map.contains_key(&warm.session_id)
                && map.len() >= WARM_MAX
                && let Some(oldest) = map
                    .iter()
                    .min_by_key(|(_, kept)| kept.last_used)
                    .map(|(session, _)| session.clone())
                && let Some(evicted) = map.remove(&oldest)
            {
                old.push(evicted);
            }
            if let Some(previous) = map.insert(warm.session_id.clone(), warm) {
                old.push(previous);
            }
            old
        };
        for warm in old {
            retire_warm(warm);
        }
    }

    /// Continue the session on its warm dsh process: attach this turn's
    /// event sink, reset the per-turn state and drive the prompt.
    async fn run_warm_turn(
        &self,
        ctx: TurnContext,
        prompt: String,
        turn_sink: EventSink,
        mut warm: WarmProcess,
    ) -> AdapterOutcome {
        lock_or_recover(&warm.target).attach(turn_sink);
        {
            let mut state = lock_or_recover(&warm.state);
            let mut next = AcpTurnState::new(ctx.session_id.clone(), ctx.turn_id.clone(), true);
            // Background jobs belong to the dsh process, not to one turn: a
            // job the previous turn left running stays tracked here. The
            // agent's latest config options (set during the previous turn or
            // pushed by a config_option_update) also belong to the process:
            // dropping them made the next turn plan from stale init values.
            next.background.carry_running(&mut state.background);
            next.config_options = state.config_options.take();
            *state = next;
        }
        *lock_or_recover(&warm.question_turn_id) = ctx.turn_id.clone();
        warm.events
            .set_native_session_id(warm.native_session_id.clone());
        tracing::info!(
            session_id = %ctx.session_id,
            native_session_id = %warm.native_session_id,
            "acp warm session reused"
        );
        let events = warm.events.clone();
        let effective_new = lock_or_recover(&warm.state)
            .config_options
            .clone()
            .unwrap_or_else(|| warm.new_value.clone());
        let (outcome, clean) = drive_acp_prompt(
            self.flavor,
            &ctx,
            &prompt,
            &events,
            &warm.state,
            &warm.conn,
            &warm.native_session_id,
            &warm.init_value,
            &effective_new,
        )
        .await;
        // A cancelled turn can leave its permission/question waiters parked
        // on the process-level tokens; retire the process instead of letting
        // them wake into the next turn.
        let keep =
            clean && outcome.outcome != "cancelled" && matches!(warm.child.try_wait(), Ok(None));
        if !keep {
            // The process is going away: its unfinished jobs are lost.
            for event in lock_or_recover(&warm.state)
                .background
                .flush_lost("process_exit")
            {
                let _ = warm.events.send(event);
            }
        }
        lock_or_recover(&warm.target).detach();
        if keep {
            warm.last_used = std::time::Instant::now();
            self.store_warm(warm);
            return outcome;
        }
        let cancelled = outcome.outcome == "cancelled";
        warm.permission_cancel.cancel();
        warm.question_cancel.cancel();
        close_session_with_timeout(
            &warm.conn,
            &warm.native_session_id,
            warm.close_supported,
            if cancelled {
                Duration::from_millis(800)
            } else {
                Duration::from_secs(15)
            },
        )
        .await;
        drop(warm);
        outcome
    }
}

#[async_trait]
impl AgentAdapter for AcpAdapter {
    fn name(&self) -> &'static str {
        self.name
    }

    fn backend(&self) -> &'static str {
        match self.flavor {
            Some("dsh") => "dsh-acp",
            Some("cursor") => "cursor-acp",
            Some("opencode") => "opencode-acp",
            Some("kimi") => "kimi-acp",
            Some("hermes") => "hermes-acp",
            Some("grok") => "grok-acp",
            Some("zcode") => "zcode-acp",
            Some("copilot") => "copilot-acp",
            Some("agy") => "agy-acp",
            _ => "acp",
        }
    }

    fn forget_session(&self, session_id: &str) {
        lock_or_recover(&self.steer_endpoints).remove(session_id);
        let warm = lock_or_recover(&self.warm).remove(session_id);
        if let Some(warm) = warm {
            retire_warm(warm);
        }
    }

    fn background_sessions(&self) -> Vec<String> {
        let mut sessions: Vec<String> = lock_or_recover(&self.warm)
            .iter()
            .filter(|(_, warm)| lock_or_recover(&warm.state).background.has_live())
            .map(|(session_id, _)| session_id.clone())
            .collect();
        sessions.sort();
        sessions
    }

    async fn steer(&self, session_id: &str, prompt: &str) -> Result<(), String> {
        let endpoint = lock_or_recover(&self.steer_endpoints)
            .get(session_id)
            .cloned()
            .ok_or_else(|| "this session has no live DSH steer channel".to_string())?;
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|err| err.to_string())?;
        let response = client
            .post(format!("http://127.0.0.1:{}/steer", endpoint.port))
            .bearer_auth(&endpoint.token)
            .json(&json!({
                "sessionId": endpoint.native_session_id,
                "text": prompt,
            }))
            .send()
            .await
            .map_err(|err| {
                lock_or_recover(&self.steer_endpoints).remove(session_id);
                format!("the DSH steer channel did not answer: {err}")
            })?;
        if response.status().is_success() {
            Ok(())
        } else {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            if status.as_u16() == 409 || status.as_u16() == 404 {
                lock_or_recover(&self.steer_endpoints).remove(session_id);
            }
            Err(format!("DSH refused the steer ({status}): {body}"))
        }
    }

    async fn run_turn(
        &self,
        ctx: TurnContext,
        prompt: String,
        events: mpsc::UnboundedSender<AdapterEvent>,
    ) -> AdapterOutcome {
        let turn_sink = crate::adapter::EventSink::new(events);
        let dsh = self.flavor == Some("dsh");
        self.sweep_warm();
        let fingerprint = dsh.then(|| self.warm_fingerprint(&ctx));
        // A completed dsh turn on this session leaves its process warm: the
        // next prompt reuses the ACP connection and loaded session.
        if let Some(fingerprint) = fingerprint.as_deref()
            && let Some(warm) = self.take_warm(&ctx, fingerprint)
        {
            return self.run_warm_turn(ctx, prompt, turn_sink, warm).await;
        }
        // For dsh, all events go through one persistent sink whose current
        // destination is swapped when a turn starts: a kept process's reader
        // and bridges keep emitting into the next turn synchronously, with
        // no queue to drain when the turn ends.
        let mut warm_target: Option<Arc<Mutex<crate::adapter::EventRedirect>>> = None;
        let events = if dsh {
            let target = Arc::new(Mutex::new(crate::adapter::EventRedirect::new(Some(
                turn_sink.clone(),
            ))));
            let sink = EventSink::redirected(target.clone());
            warm_target = Some(target);
            sink
        } else {
            turn_sink.clone()
        };
        // What the turn accumulates, shared with the reader and — for dsh —
        // with the assistant-stream bridge's server.
        let state = Arc::new(Mutex::new(AcpTurnState::new(
            ctx.session_id.clone(),
            ctx.turn_id.clone(),
            dsh,
        )));
        let question_turn_id = Arc::new(Mutex::new(ctx.turn_id.clone()));
        // A child token of the turn cancel token: cancelling it when the turn
        // ends wakes the question waiters still parked on the broker, the
        // question bridge's among them. A dsh process kept between turns owns
        // its own tokens, cancelled only when the process is let go.
        let question_cancel = if dsh {
            CancellationToken::new()
        } else {
            ctx.cancel.child_token()
        };
        if self.command.is_empty() {
            let message = "acp agent command is empty".to_string();
            emit_error(&events, &ctx.turn_id, &message);
            return AdapterOutcome::failed(message);
        }
        let mut cmd = Command::new(&self.command[0]);
        cmd.args(&self.command[1..])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(key) = self.flavor {
            crate::flavors::apply_flavor_env(key, &mut cmd);
        }
        if dsh {
            // The session's permission mode reaches dsh's sandbox only here:
            // dsh reads DSH_PERMISSION_MODE when it starts and has no mode
            // call of its own. A machine that set the variable keeps it.
            let machine_set =
                std::env::var_os("DSH_PERMISSION_MODE").is_some_and(|value| !value.is_empty());
            if let Some(mode) = crate::model_launch::dsh_permission_env(
                ctx.session_config.permission_mode.as_deref(),
                machine_set,
            ) {
                cmd.env("DSH_PERMISSION_MODE", mode);
            }
        }
        // dsh: the session's model routes as an overlay the process is
        // patched with, and the keys its routes read (E-08). The overlay is
        // removed when the turn is over. A plan that cannot be written — one
        // of its routes carries a credential, or the disk is full — is not
        // thrown at the session: it starts without the route table and runs
        // on the machine's own route (the hub's catalog models then fail to
        // switch and roll back), which is better than not starting at all.
        let _overlay = if dsh {
            match ctx.model_launch.as_ref() {
                Some(launch) => match crate::model_launch::write_dsh_overlay(
                    launch,
                    ctx.relay.as_ref(),
                    &crate::turn_files::dsh_overlay_dir(&ctx.turn_files_dir),
                    ctx.native_session_id.as_deref(),
                ) {
                    Ok(Some(overlay)) => {
                        cmd.arg("--patch").arg(&overlay.path);
                        cmd.envs(&overlay.env);
                        Some(overlay)
                    }
                    Ok(None) => None,
                    Err(err) => {
                        tracing::warn!(
                            session_id = %ctx.session_id,
                            error = %err,
                            "the session's dsh routes could not be written; starting without them"
                        );
                        emit_notice(
                            &events,
                            &format!(
                                "The session's model routes could not be mounted ({err}); it runs on this machine's own route."
                            ),
                        );
                        None
                    }
                },
                None => None,
            }
        } else {
            None
        };
        if let Some(cwd) = &ctx.cwd {
            cmd.current_dir(cwd);
        }
        // dsh's two sidecar bridges: the plugins are patched in and told of
        // the loopback servers in their environment. The servers stop, and
        // the files go with them, when the turn is over. A bridge that cannot
        // be started is warned of, and the turn runs without it.
        let bridges = if dsh {
            let (questions, stream) = self.dsh_bridges.unwrap_or_else(|| {
                crate::dsh_bridges::wanted(&self.command, |name| std::env::var(name).ok())
            });
            // Nobody to ask through (no hub): questions are not bridged.
            let question = questions
                .then(|| ctx.questions.clone())
                .flatten()
                .map(|broker| crate::dsh_bridges::QuestionSide {
                    broker,
                    events: events.clone(),
                    cancel: question_cancel.clone(),
                    timeout: self.question_timeout,
                    session_id: ctx.session_id.clone(),
                    turn_id: question_turn_id.clone(),
                });
            let on_stream = stream.then(|| {
                let state = state.clone();
                let events = events.clone();
                let steer_endpoints = self.steer_endpoints.clone();
                let berry_session_id = ctx.session_id.clone();
                Arc::new(move |event: crate::dsh_bridges::StreamEvent| {
                    if let crate::dsh_bridges::StreamEvent::SteerEndpoint {
                        session_id,
                        port,
                        token,
                    } = &event
                    {
                        lock_or_recover(&steer_endpoints).insert(
                            berry_session_id.clone(),
                            SteerEndpoint {
                                native_session_id: session_id.clone(),
                                port: *port,
                                token: token.clone(),
                            },
                        );
                        return;
                    }
                    lock_or_recover(&state).apply_stream(event, &events);
                }) as crate::dsh_bridges::OnStream
            });
            if question.is_none() && on_stream.is_none() {
                None
            } else {
                match crate::dsh_bridges::DshBridges::start(
                    crate::turn_files::dsh_bridges_dir(&ctx.turn_files_dir),
                    question,
                    on_stream,
                )
                .await
                {
                    Ok(bridges) => {
                        for patch in bridges.patches() {
                            cmd.arg("--patch").arg(patch);
                        }
                        cmd.envs(bridges.envs());
                        Some(bridges)
                    }
                    Err(err) => {
                        tracing::warn!(
                            session_id = %ctx.session_id,
                            error = %err,
                            "dsh's bridges could not be started; the turn runs without them"
                        );
                        if questions {
                            emit_notice(
                                &events,
                                "Native DSH questions are unavailable in this session; fallback question cards may time out.",
                            );
                        }
                        None
                    }
                }
            }
        } else {
            None
        };
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                let message = format!(
                    "failed to spawn acp agent {}: {err}",
                    self.command.join(" ")
                );
                emit_error(&events, &ctx.turn_id, &message);
                return AdapterOutcome::failed(message);
            }
        };
        let child_pid = child.id();
        ctx.register_child_named(child_pid, self.name);
        // Stdio was requested piped right before spawn; if a handle is somehow
        // missing, fail the turn instead of panicking the runner (L-13).
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let (Some(stdin), Some(stdout)) = (stdin, stdout) else {
            let message = "acp agent stdio was not piped".to_string();
            emit_error(&events, &ctx.turn_id, &message);
            let _ = child.kill().await;
            ctx.unregister_child(child_pid);
            return AdapterOutcome::failed(message);
        };
        let stderr = child.stderr.take();

        if let Some(stderr) = stderr {
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            tracing::debug!(target: "berry_runner::acp", "agent stderr: {}", line.trim_end())
                        }
                    }
                }
            });
        }

        let (writer_tx, writer_rx) = mpsc::unbounded_channel::<String>();
        spawn_writer(stdin, writer_rx);
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let conn = Arc::new(Connection {
            writer: writer_tx,
            pending: pending.clone(),
            next_id: AtomicU64::new(0),
        });
        // Child tokens of the turn cancel token; cancelling them locally when
        // the turn ends wakes any permission/question waiters still parked on
        // the brokers.
        let permission_cancel = if dsh {
            CancellationToken::new()
        } else {
            ctx.cancel.child_token()
        };
        let receiving_history = Arc::new(AtomicBool::new(false));
        let reader_ctx = ReaderCtx {
            conn: conn.clone(),
            events: events.clone(),
            state: state.clone(),
            pending: pending.clone(),
            permission_mode: self.permission_mode,
            permissions: ctx.permissions.clone(),
            permission_timeout: self.permission_timeout,
            permission_cancel: permission_cancel.clone(),
            questions: ctx.questions.clone(),
            question_timeout: self.question_timeout,
            question_cancel: question_cancel.clone(),
            agent_name: self.name,
            receiving_history: receiving_history.clone(),
            cwd: ctx.cwd.clone(),
            session_permission_mode: ctx.session_config.permission_mode.clone(),
        };
        let reader_handle = spawn_reader(stdout, reader_ctx);

        macro_rules! cancelled_turn {
            () => {{
                permission_cancel.cancel();
                question_cancel.cancel();
                ctx.unregister_child(child_pid);
                finish_child(&mut child, reader_handle).await;
                return AdapterOutcome::cancelled(Some("cancelled".into()));
            }};
        }

        // 1. initialize
        let init_params = json!({
            "protocolVersion": 1,
            "clientCapabilities": {
                "fs": {"readTextFile": false, "writeTextFile": false},
                "terminal": false,
                "elicitation": {"form": {}}
            }
        });
        let init_res = match start_request(
            &conn,
            "initialize",
            init_params,
            Duration::from_secs(30),
            &ctx.cancel,
        )
        .await
        {
            Ok(Some(v)) => Ok(v),
            Ok(None) => cancelled_turn!(),
            Err(e) => Err(format!("initialize failed: {e}")),
        };
        let init_value = match init_res {
            Ok(v) => v,
            Err(message) => {
                emit_error(&events, &ctx.turn_id, &message);
                permission_cancel.cancel();
                question_cancel.cancel();
                ctx.unregister_child(child_pid);
                finish_child(&mut child, reader_handle).await;
                return AdapterOutcome::failed(message);
            }
        };
        // What the agent can do with a session it had before (H-08): the
        // newer `session/resume` (dsh 0.2.x offers it and not `session/load`),
        // the older `session/load`, and `session/close`, which releases a
        // durable session for the next process to resume it.
        let session_caps = init_value
            .pointer("/agentCapabilities/sessionCapabilities")
            .and_then(Value::as_object);
        let offers =
            |capability: &str| session_caps.is_some_and(|caps| caps.contains_key(capability));
        let resume_supported = offers("resume");
        let close_supported = offers("close");
        let load_supported = init_value
            .get("agentCapabilities")
            .and_then(|c| c.get("loadSession").or_else(|| c.get("load_session")))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        // dsh is held to its session: a turn never runs on a fresh session
        // behind the id the hub keeps, and never on another one.
        let held = self.flavor == Some("dsh");
        let cwd = ctx
            .cwd
            .as_ref()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| ".".to_string());
        // Ends the turn when the session could not be had: nothing is sent.
        macro_rules! no_session {
            ($message:expr) => {{
                let message: String = $message.into();
                emit_error(&events, &ctx.turn_id, &message);
                permission_cancel.cancel();
                question_cancel.cancel();
                ctx.unregister_child(child_pid);
                finish_child(&mut child, reader_handle).await;
                return AdapterOutcome::failed(message);
            }};
        }
        let mut new_value = serde_json::Value::Null;
        let mut session_id: Option<String> = None;
        if let Some(native) = ctx
            .native_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let params = json!({
                "sessionId": native,
                "cwd": cwd,
                "mcpServers": mcp_servers_for(self.flavor, &cwd, &ctx),
            });
            // Long: an agent may replay a whole transcript before it answers.
            // What it replays is history, not this turn.
            receiving_history.store(true, Ordering::SeqCst);
            let resumed = match (resume_supported, load_supported) {
                (true, _) => Some((
                    "session/resume",
                    start_request(
                        &conn,
                        "session/resume",
                        params.clone(),
                        RESUME_TIMEOUT,
                        &ctx.cancel,
                    )
                    .await,
                )),
                (false, true) => Some((
                    "session/load",
                    start_request(&conn, "session/load", params, RESUME_TIMEOUT, &ctx.cancel).await,
                )),
                (false, false) => None,
            };
            receiving_history.store(false, Ordering::SeqCst);
            session_id = match resumed {
                Some((_method, Ok(None))) => cancelled_turn!(),
                Some((method, Ok(Some(value)))) => {
                    new_value = value.clone();
                    let returned = value
                        .get("sessionId")
                        .or_else(|| value.get("session_id"))
                        .and_then(|s| s.as_str());
                    match returned {
                        // `session/resume` answers without the id: the session
                        // resumed is the one asked for.
                        Some(other) if other != native => {
                            if held {
                                no_session!(format!(
                                    "the agent resumed another session ({other}) than the one this session runs on ({native}); nothing was sent"
                                ));
                            }
                            tracing::warn!(
                                session_id = %ctx.session_id,
                                native_session_id = native,
                                returned = other,
                                "acp agent resumed another native session; adopting it"
                            );
                            Some(other.to_string())
                        }
                        _ => {
                            tracing::info!(
                                session_id = %ctx.session_id,
                                native_session_id = native,
                                method,
                                "acp native session resumed"
                            );
                            Some(native.to_string())
                        }
                    }
                }
                Some((method, Err(err))) => {
                    if held {
                        no_session!(format!(
                            "the agent could not resume the session this session runs on ({method}: {err}); nothing was sent"
                        ));
                    }
                    tracing::warn!(
                        session_id = %ctx.session_id,
                        native_session_id = native,
                        method,
                        error = %err,
                        "acp session resume failed; starting a fresh session/new"
                    );
                    None
                }
                None => {
                    if held {
                        no_session!(
                            "the agent offers neither session/resume nor session/load, so the session this session runs on cannot be resumed; nothing was sent"
                        );
                    }
                    tracing::warn!(
                        session_id = %ctx.session_id,
                        native_session_id = native,
                        "acp agent advertises neither resume nor loadSession; starting a fresh session/new"
                    );
                    None
                }
            };
        }
        if session_id.is_none() {
            let new_params = json!({
                "cwd": cwd,
                "mcpServers": mcp_servers_for(self.flavor, &cwd, &ctx),
            });
            let new_res = match start_request(
                &conn,
                "session/new",
                new_params,
                Duration::from_secs(30),
                &ctx.cancel,
            )
            .await
            {
                Ok(Some(v)) => Ok(v),
                Ok(None) => cancelled_turn!(),
                Err(e) => Err(format!("session/new failed: {e}")),
            };
            new_value = match new_res {
                Ok(v) => v,
                Err(message) => no_session!(message),
            };
            match new_value
                .get("sessionId")
                .or_else(|| new_value.get("session_id"))
                .and_then(|s| s.as_str())
                .map(String::from)
            {
                Some(s) => session_id = Some(s),
                None => no_session!("session/new returned no sessionId".to_string()),
            }
        }
        let session_id = session_id.expect("session id resolved above");
        // H-08: the hub keeps the agent's own session id before the session's
        // message goes. An id it could not record is a session the next turn
        // could not resume — so nothing is sent on it.
        if let Some(binder) = &ctx.bind_native_session
            && let Err(reason) = binder.bind(session_id.clone()).await
        {
            close_session(&conn, &session_id, close_supported).await;
            no_session!(format!(
                "the session could not be recorded with the hub, so nothing was sent: {reason}"
            ));
        }
        // H-08: every subsequent event carries the native session id.
        events.set_native_session_id(session_id.clone());
        // dsh's bridges serve this session alone from here on. The plugins
        // were loaded at process start, so their files can go now: keeping a
        // warm process only needs the loopback servers alive, not the files.
        if let Some(bridges) = &bridges {
            bridges.set_session(&session_id);
            bridges.cleanup_files();
        }

        let (outcome, clean) = drive_acp_prompt(
            self.flavor,
            &ctx,
            &prompt,
            &events,
            &state,
            &conn,
            &session_id,
            &init_value,
            &new_value,
        )
        .await;
        let cancelled = outcome.outcome == "cancelled";
        let keep_warm = dsh && clean && matches!(child.try_wait(), Ok(None));
        if keep_warm {
            let kept_native = session_id.clone();
            tracing::debug!(
                session_id = %ctx.session_id,
                native_session_id = %kept_native,
                "acp warm session kept"
            );
            if let Some(target) = &warm_target {
                lock_or_recover(target).detach();
            }
            let warm = WarmProcess {
                session_id: ctx.session_id.clone(),
                native_session_id: session_id.clone(),
                child,
                child_pid,
                processes: ctx.processes.clone(),
                conn,
                state,
                events: events.clone(),
                target: warm_target.take().expect("dsh warm target"),
                reader_handle,
                _bridges: bridges,
                init_value,
                new_value,
                close_supported,
                permission_cancel,
                question_cancel,
                question_turn_id,
                fingerprint: fingerprint.clone().expect("dsh fingerprint"),
                last_used: std::time::Instant::now(),
            };
            self.store_warm(warm);
            return outcome;
        }
        // The process is going away: its unfinished jobs are lost.
        for event in lock_or_recover(&state)
            .background
            .flush_lost("process_exit")
        {
            let _ = events.send(event);
        }
        permission_cancel.cancel();
        question_cancel.cancel();
        if let Some(target) = &warm_target {
            lock_or_recover(target).detach();
        }
        ctx.unregister_child(child_pid);
        // A durable session is released for the next process (dsh would else
        // answer the next resume with "already active"). A cancelled turn
        // has already waited a second for the agent: do not hold Stop for the
        // full close window — killing the child releases the session too.
        close_session_with_timeout(
            &conn,
            &session_id,
            close_supported,
            if cancelled {
                Duration::from_millis(800)
            } else {
                Duration::from_secs(15)
            },
        )
        .await;
        finish_child(&mut child, reader_handle).await;
        outcome
    }
}

/// A request during session opening, raced against the turn's cancel token:
/// stopping a turn stuck in a long `session/resume` must not wait for it.
async fn start_request(
    conn: &Connection,
    method: &str,
    params: Value,
    limit: Duration,
    cancel: &CancellationToken,
) -> Result<Option<Value>, String> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Ok(None),
        result = tokio::time::timeout(limit, conn.request(method, params)) => match result {
            Ok(Ok(value)) => Ok(Some(value)),
            Ok(Err(err)) => Err(err),
            Err(_) => Err("timed out".into()),
        }
    }
}

/// Apply the prompt's model/effort/mode configuration on an open ACP
/// session and drive the prompt to its outcome. Shared by a fresh process
/// and a warm dsh process reused from the previous turn.
async fn drive_acp_prompt(
    flavor: Option<&'static str>,
    ctx: &TurnContext,
    prompt: &str,
    events: &crate::adapter::EventSink,
    state: &Arc<Mutex<AcpTurnState>>,
    conn: &Arc<Connection>,
    session_id: &str,
    init_value: &Value,
    new_value: &Value,
) -> (AdapterOutcome, bool) {
    let session_id = session_id.to_string();
    // What the agent states about its own configuration — its models and
    // their reasoning efforts among the config options — from the
    // session's answer, and afresh from the answer to every set.
    let mut config = crate::acp_options::ConfigOptions::capture(new_value);
    if config.is_some() {
        lock_or_recover(state).config_options = Some(new_value.clone());
    }
    let set_config_option = |config_id: &str, value: &str| {
        conn.request(
            "session/set_config_option",
            json!({"sessionId": session_id, "configId": config_id, "value": value}),
        )
    };

    // 2a. H-12 model. dsh has no `session/set_model` (it answers -32601):
    // its model is a config option whose values are opaque — sent back
    // exactly as the session stores them. The other agents take
    // `session/set_model`, as before. Best effort in both: a switch the
    // agent refuses is said in the session, and the turn runs on the
    // model the agent has.
    let model = ctx
        .model
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty());
    let dsh = flavor == Some("dsh");
    let dsh_model_option = dsh
        .then(|| {
            config
                .as_ref()
                .and_then(|config| config.of_category(crate::acp_options::MODEL))
                .map(|option| option.id.clone())
        })
        .flatten();
    match (model, dsh_model_option) {
        (Some(model), Some(config_id)) => {
            match tokio::time::timeout(
                Duration::from_secs(15),
                set_config_option(&config_id, model),
            )
            .await
            {
                Ok(Ok(answer)) => {
                    if let Some(fresh) = crate::acp_options::ConfigOptions::capture(&answer) {
                        if let Some(options) = answer.get("configOptions") {
                            lock_or_recover(state).config_options =
                                Some(json!({ "configOptions": options.clone() }));
                        }
                        config = Some(fresh);
                    }
                    tracing::info!(
                        session_id = %ctx.session_id,
                        model,
                        "model set through the agent's model config option"
                    );
                }
                Ok(Err(err)) => {
                    tracing::warn!(
                        session_id = %ctx.session_id,
                        model,
                        error = %err,
                        "the agent refused the model; the turn runs on the model it has"
                    );
                    emit_notice(
                        events,
                        &format!("The agent could not switch to model {model}: {err}"),
                    );
                }
                Err(_) => {
                    tracing::warn!(
                        session_id = %ctx.session_id,
                        model,
                        "the agent did not answer the model switch in time"
                    );
                    emit_notice(
                        events,
                        &format!("The agent did not answer the switch to model {model} in time."),
                    );
                }
            }
        }
        (Some(model), None) if !dsh => {
            let set_model = conn.request(
                "session/set_model",
                json!({"sessionId": session_id, "modelId": model}),
            );
            match tokio::time::timeout(Duration::from_secs(10), set_model).await {
                Ok(Ok(_)) => tracing::info!(
                    session_id = %ctx.session_id,
                    model = model,
                    "model override applied via acp session/set_model"
                ),
                Ok(Err(err)) => tracing::warn!(
                    session_id = %ctx.session_id,
                    model = model,
                    error = %err,
                    "acp session/set_model failed; model recorded only"
                ),
                Err(_) => tracing::warn!(
                    session_id = %ctx.session_id,
                    model = model,
                    "acp session/set_model timed out; model recorded only"
                ),
            }
        }
        (Some(_), None) => tracing::warn!(
            session_id = %ctx.session_id,
            "dsh exposes no model config option; the session's model is recorded only"
        ),
        (None, _) => {}
    }

    // 2c. H-12 reasoning effort for dsh: its "thought level" is a config
    // option too. What the session asks for may be more than the model
    // offers (`max`, for many a model): the highest effort the model has
    // is asked for instead, and the hub is told which one took, so that
    // the picker shows it. A model switch resets the level, so this
    // comes after it.
    if dsh
        && let Some(requested) = ctx
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|effort| !effort.is_empty())
    {
        let wanted = crate::acp_options::effort_wanted(requested);
        match set_dsh_effort(conn, config.as_ref(), &session_id, &wanted).await {
            Ok(Some(effective)) => {
                if !wanted.is_empty()
                    && effective != wanted
                    && let Some(report) = &ctx.report_effort
                    && let Err(reason) = report.report(effective.clone()).await
                {
                    tracing::warn!(
                        session_id = %ctx.session_id,
                        effort = %effective,
                        reason = %reason,
                        "the effort that took could not be told to the hub"
                    );
                }
            }
            Ok(None) => {}
            Err(reason) => {
                tracing::warn!(
                    session_id = %ctx.session_id,
                    effort = %wanted,
                    reason = %reason,
                    "the agent's reasoning effort could not be set"
                );
                emit_notice(
                    events,
                    &format!("The agent could not set reasoning effort {requested}: {reason}"),
                );
            }
        }
    }

    // 2b. Apply the session mode configuration (`hub.command.session_config`)
    // through ACP `session/set_mode` before prompting. Best effort: an agent
    // that does not offer the mode (or answers `-32601`) is logged and the
    // turn still runs.
    match crate::commands::acp_mode_selection(flavor, &ctx.session_config, new_value) {
        Ok(Some(mode_id)) => {
            let set_mode = conn.request(
                "session/set_mode",
                json!({"sessionId": session_id, "modeId": mode_id}),
            );
            match tokio::time::timeout(Duration::from_secs(10), set_mode).await {
                Ok(Ok(_)) => tracing::info!(
                    session_id = %ctx.session_id,
                    mode = %mode_id,
                    "session_config: ACP mode applied via session/set_mode"
                ),
                Ok(Err(err)) => tracing::warn!(
                    session_id = %ctx.session_id,
                    mode = %mode_id,
                    error = %err,
                    "session_config: session/set_mode failed; mode recorded but not applied to agent"
                ),
                Err(_) => tracing::warn!(
                    session_id = %ctx.session_id,
                    mode = %mode_id,
                    "session_config: session/set_mode timed out; mode recorded but not applied to agent"
                ),
            }
        }
        Ok(None) => {}
        Err(reason) => tracing::warn!(
            session_id = %ctx.session_id,
            reason = %reason,
            "session_config: ACP mode not applied to agent"
        ),
    }

    if ctx.cancel.is_cancelled() {
        return (AdapterOutcome::cancelled(Some("cancelled".into())), true);
    }

    // 3. session/prompt (cancellable)
    let images_ok = init_value
        .pointer("/agentCapabilities/promptCapabilities/image")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let prompt_params = json!({
        "sessionId": session_id,
        "prompt": prompt_content(prompt, &ctx.history, &ctx.attachments, images_ok, events)
    });
    let mut cancelled = false;
    let prompt_result: Result<Value, String> = if ctx.cancel.is_cancelled() {
        // A cancel that arrived while the session was opening means the
        // prompt is never put on the wire at all.
        cancelled = true;
        Err("prompt cancelled".into())
    } else {
        let fut = conn.request("session/prompt", prompt_params);
        tokio::pin!(fut);
        tokio::select! {
            // Poll prompt first so the request is on the wire before any
            // `session/cancel` notification is written.
            biased;
            res = &mut fut => res,
            _ = ctx.cancel.cancelled() => {
                cancelled = true;
                conn.notify("session/cancel", json!({"sessionId": session_id}));
                match tokio::time::timeout(Duration::from_millis(1000), &mut fut).await {
                    Ok(res) => res,
                    Err(_) => Err("prompt cancelled".into()),
                }
            }
        }
    };
    if ctx.cancel.is_cancelled() {
        cancelled = true;
    }
    // DSH's exact turn/end travels on the sidecar channel, which can land a
    // moment after the ACP prompt response. Give it a short grace so
    // blocked/aborted/error are classified from the real reason instead of
    // the ACP codec's generic end_turn.
    if flavor == Some("dsh") && !cancelled {
        let deadline = std::time::Instant::now() + Duration::from_millis(200);
        while std::time::Instant::now() < deadline {
            if lock_or_recover(state).turn_end_kind.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    // Wake any permission/question waiters still parked on the brokers.
    // Settle any open streams in order (message then thinking), then
    // terminalize projections (open tools hand off to background tasks
    // before the per-turn child process exits).
    {
        let mut st = lock_or_recover(state);
        st.finish_streams(events);
        let projection_events = flush_acp_turn(&mut st);
        drop(st);
        for event in projection_events {
            let _ = events.send(event);
        }
    }

    let clean_cancel = cancelled && prompt_result.is_ok();
    let (turn_end_kind, turn_end_code, turn_end_message, turn_end_abort) = {
        let st = lock_or_recover(state);
        (
            st.turn_end_kind.clone(),
            st.turn_end_code.clone(),
            st.turn_end_message.clone(),
            st.turn_end_abort.clone(),
        )
    };
    let outcome = if cancelled {
        AdapterOutcome::cancelled(Some("cancelled".into()))
    } else {
        match prompt_result {
            Ok(result) => {
                let stop_reason = result
                    .get("stopReason")
                    .or_else(|| result.get("stop_reason"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
                if stop_reason.as_deref() == Some("max_tokens")
                    || turn_end_kind.as_deref() == Some("max-tokens")
                {
                    emit_notice(
                        events,
                        "Turn truncated: the model hit its output limit before finishing (max_tokens).",
                    );
                }
                match turn_end_kind.as_deref() {
                    Some("error") => {
                        let message = turn_end_message
                            .clone()
                            .unwrap_or_else(|| "turn failed".to_string());
                        let mut error = berry_protocol::ErrorRecord {
                            id: format!("dsh-turn-error-{}", ctx.turn_id),
                            kind: crate::diag::classify_error_kind(
                                &message,
                                turn_end_code.as_deref(),
                            )
                            .to_string(),
                            message: message.clone(),
                            code: turn_end_code.clone(),
                            retryable: Some(false),
                            source: Some("dsh".to_string()),
                            ..Default::default()
                        };
                        error.origin = turn_end_code.clone();
                        let _ = events.send(AdapterEvent::new(BerryEventPayload::ErrorOccurred {
                            error,
                        }));
                        AdapterOutcome {
                            outcome: "failed".into(),
                            stop_reason: turn_end_code
                                .clone()
                                .or(stop_reason)
                                .or(Some("error".into())),
                            num_turns: None,
                            error: Some(message),
                        }
                    }
                    Some("blocked") => AdapterOutcome {
                        outcome: "failed".into(),
                        stop_reason: Some("blocked".into()),
                        num_turns: None,
                        error: Some("turn blocked".to_string()),
                    },
                    Some("interrupted") => AdapterOutcome::cancelled(Some("interrupted".into())),
                    Some("aborted") => {
                        let reason = turn_end_abort
                            .clone()
                            .map(|r| format!("aborted:{r}"))
                            .unwrap_or_else(|| "aborted".to_string());
                        AdapterOutcome::cancelled(Some(reason))
                    }
                    Some("max-tokens") => AdapterOutcome::completed(Some("max_tokens".into())),
                    _ => {
                        if stop_reason.as_deref() == Some("cancelled")
                            || stop_reason.as_deref() == Some("canceled")
                        {
                            AdapterOutcome::cancelled(stop_reason)
                        } else {
                            AdapterOutcome::completed(stop_reason)
                        }
                    }
                }
            }
            Err(message) => {
                // The ACP codec turns a DSH `turn/end{kind:error}` into a
                // plain JSON-RPC message; the exact code/origin came on the
                // sidecar. Use it for one structured error instead of a
                // generic provider_error when the sidecar spoke.
                let code = turn_end_code.clone();
                let text = turn_end_message
                    .clone()
                    .filter(|m| !m.trim().is_empty())
                    .unwrap_or_else(|| message.clone());
                let has_sidecar = turn_end_kind.as_deref() == Some("error")
                    || code.is_some()
                    || turn_end_message.is_some();
                if has_sidecar {
                    let error = berry_protocol::ErrorRecord {
                        id: format!("dsh-turn-error-{}", ctx.turn_id),
                        kind: crate::diag::classify_error_kind(&text, code.as_deref()).to_string(),
                        message: text.clone(),
                        code: code.clone(),
                        retryable: Some(false),
                        source: Some("dsh".to_string()),
                        origin: code.clone(),
                        ..Default::default()
                    };
                    let _ = events.send(AdapterEvent::new(BerryEventPayload::ErrorOccurred {
                        error,
                    }));
                    AdapterOutcome {
                        outcome: "failed".into(),
                        stop_reason: code.or_else(|| Some("error".into())),
                        num_turns: None,
                        error: Some(text),
                    }
                } else {
                    emit_error(events, &ctx.turn_id, &message);
                    AdapterOutcome::failed(message)
                }
            }
        }
    };
    let clean = outcome.outcome == "completed" || (outcome.outcome == "cancelled" && clean_cancel);
    (outcome, clean)
}

/// How long an agent has to resume a session it had: it may replay a whole
/// transcript before it answers.
const RESUME_TIMEOUT: Duration = Duration::from_secs(300);

/// Release a durable session for the next process: `session/close` where the
/// agent offers it (dsh drains what it still runs and releases the session).
async fn close_session(conn: &Connection, session_id: &str, close_supported: bool) {
    close_session_with_timeout(conn, session_id, close_supported, Duration::from_secs(15)).await;
}

async fn close_session_with_timeout(
    conn: &Connection,
    session_id: &str,
    close_supported: bool,
    limit: Duration,
) {
    if !close_supported {
        return;
    }
    match tokio::time::timeout(
        limit,
        conn.request("session/close", json!({"sessionId": session_id})),
    )
    .await
    {
        Ok(Ok(_)) => tracing::debug!(
            target: "berry_runner::acp",
            native_session_id = session_id,
            "acp session/close"
        ),
        Ok(Err(err)) => tracing::debug!(
            target: "berry_runner::acp",
            native_session_id = session_id,
            error = %err,
            "acp session/close was refused"
        ),
        Err(_) => tracing::warn!(
            native_session_id = session_id,
            "acp session/close timed out"
        ),
    }
}

async fn finish_child(
    child: &mut tokio::process::Child,
    reader_handle: tokio::task::JoinHandle<()>,
) {
    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
    reader_handle.abort();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn question_method_names_select_handlers() {
        assert_eq!(
            question_method("elicitation/create"),
            Some(QuestionMethod::Elicitation)
        );
        assert_eq!(
            question_method("cursor/ask_question"),
            Some(QuestionMethod::CursorAskQuestion)
        );
        assert_eq!(question_method("session/request_permission"), None);
        assert_eq!(question_method("unknown/method"), None);
    }

    #[test]
    fn elicitation_record_parses_message_schema_and_fallbacks() {
        let params = json!({
            "sessionId": "native-1",
            "toolCallId": "call-1",
            "mode": "form",
            "message": "Pick one",
            "requestedSchema": {"type": "object", "properties": {"q1": {"type": "string"}}}
        });
        let record = build_question_record(
            QuestionMethod::Elicitation,
            "q-1".into(),
            "sess-1".into(),
            "turn-1".into(),
            &params,
        );
        assert_eq!(record.request_id, "q-1");
        assert_eq!(record.session_id.as_deref(), Some("sess-1"));
        assert_eq!(record.turn_id.as_deref(), Some("turn-1"));
        assert_eq!(record.tool_call_id.as_deref(), Some("call-1"));
        assert_eq!(record.prompt.as_deref(), Some("Pick one"));
        assert_eq!(
            record.fields,
            Some(json!({"type": "object", "properties": {"q1": {"type": "string"}}}))
        );

        // `prompt` / `title` and `schema` / `fields` alternative keys.
        let alt = json!({"title": "Choose", "fields": {"type": "object"}});
        let record = build_question_record(
            QuestionMethod::Elicitation,
            "q-2".into(),
            "sess-1".into(),
            "turn-1".into(),
            &alt,
        );
        assert_eq!(record.prompt.as_deref(), Some("Choose"));
        assert_eq!(record.fields, Some(json!({"type": "object"})));
        assert!(record.tool_call_id.is_none());

        // Options without a JSON Schema become fields.options.
        let options = json!({"prompt": "Pick", "options": ["A", "B"]});
        let record = build_question_record(
            QuestionMethod::Elicitation,
            "q-3".into(),
            "sess-1".into(),
            "turn-1".into(),
            &options,
        );
        assert_eq!(record.fields, Some(json!({"options": ["A", "B"]})));
    }

    #[test]
    fn elicitation_accept_and_decline_shapes_match_acp() {
        let params = json!({"message": "Pick one"});
        assert_eq!(
            question_answer_response(
                QuestionMethod::Elicitation,
                &params,
                &json!({"choice": "A"})
            ),
            json!({"action": "accept", "content": {"choice": "A"}})
        );
        assert_eq!(
            question_cancel_response(QuestionMethod::Elicitation, "decline"),
            json!({"action": "decline"})
        );
        assert_eq!(
            question_cancel_response(QuestionMethod::Elicitation, "cancel"),
            json!({"action": "cancel"})
        );
    }

    #[test]
    fn cursor_ask_question_record_and_wrapped_outcome() {
        let params = json!({
            "toolCallId": "q-1",
            "questions": [{
                "id": "branch",
                "prompt": "Pick one",
                "options": [{"id": "a", "label": "A"}, {"id": "b", "label": "B"}]
            }]
        });
        let record = build_question_record(
            QuestionMethod::CursorAskQuestion,
            "q-9".into(),
            "sess-9".into(),
            "turn-9".into(),
            &params,
        );
        assert_eq!(record.tool_call_id.as_deref(), Some("q-1"));
        assert_eq!(record.prompt.as_deref(), Some("Pick one"));
        assert_eq!(
            record.fields,
            Some(json!({"questions": params["questions"]}))
        );

        // Answers may be a bare map or an `{answers: {...}}` envelope.
        let expected = json!({
            "outcome": {
                "outcome": "answered",
                "answers": [{"questionId": "branch", "selectedOptionIds": ["a"]}]
            }
        });
        assert_eq!(
            question_answer_response(
                QuestionMethod::CursorAskQuestion,
                &params,
                &json!({"branch": ["a"]})
            ),
            expected
        );
        assert_eq!(
            question_answer_response(
                QuestionMethod::CursorAskQuestion,
                &params,
                &json!({"answers": {"branch": "a"}})
            ),
            expected
        );
        assert_eq!(
            question_cancel_response(QuestionMethod::CursorAskQuestion, "decline"),
            json!({"outcome": {"outcome": "skipped"}})
        );
        assert_eq!(
            question_cancel_response(QuestionMethod::CursorAskQuestion, "cancel"),
            json!({"outcome": {"outcome": "cancelled"}})
        );
    }

    #[test]
    fn question_timeout_env_defaults_and_overrides() {
        assert_eq!(DEFAULT_QUESTION_TIMEOUT, Duration::from_secs(300));
        assert_eq!(QUESTION_TIMEOUT_ENV, "BERRY_RUNNER_QUESTION_TIMEOUT_MS");
    }

    // ---- dsh's live stream ----

    /// A turn's stream, fed as the bridges and the ACP wire would feed it,
    /// and what it said to the hub.
    struct StreamProbe {
        state: AcpTurnState,
        sink: crate::adapter::EventSink,
        rx: mpsc::UnboundedReceiver<AdapterEvent>,
    }

    impl StreamProbe {
        /// A dsh turn: its texts are cumulative and its bridge rides it.
        fn new() -> Self {
            Self::with(true)
        }

        fn with(cumulative: bool) -> Self {
            let (tx, rx) = mpsc::unbounded_channel();
            Self {
                state: AcpTurnState::new("sess-1".into(), "turn_1".into(), cumulative),
                sink: crate::adapter::EventSink::new(tx),
                rx,
            }
        }

        fn snapshot(&mut self, attempt: &str, reasoning: Option<&str>, text: Option<&str>) {
            self.state.apply_stream(
                crate::dsh_bridges::StreamEvent::Snapshot {
                    session_id: "native-1".into(),
                    attempt_id: attempt.into(),
                    reasoning: reasoning.map(str::to_string),
                    text: text.map(str::to_string),
                },
                &self.sink,
            );
        }

        fn end(&mut self, attempt: &str, committed: bool) {
            self.state.apply_stream(
                crate::dsh_bridges::StreamEvent::End {
                    session_id: "native-1".into(),
                    attempt_id: attempt.into(),
                    committed,
                },
                &self.sink,
            );
        }

        fn thought(&mut self, text: &str) {
            self.state.push_thinking(text, &self.sink);
        }

        fn message(&mut self, text: &str) {
            self.state.push_text(text, &self.sink);
        }

        /// A boundary — a tool call, a plan.
        fn flush(&mut self) {
            self.state.flush_streams(&self.sink);
        }

        /// The turn's end.
        fn finish(&mut self) {
            self.state.finish_streams(&self.sink);
        }

        /// Everything the turn said, as the hub would get it.
        fn events(&mut self) -> Vec<AdapterEvent> {
            let mut events = Vec::new();
            while let Ok(event) = self.rx.try_recv() {
                events.push(event);
            }
            events
        }

        fn said(&mut self) -> Said {
            let mut said = Said::default();
            while let Ok(event) = self.rx.try_recv() {
                match &event.payload {
                    BerryEventPayload::MessageDelta { stream, delta, .. } => {
                        said.text
                            .push(Word::Delta(stream.stream_id.clone(), delta.clone()));
                    }
                    BerryEventPayload::MessageSettled {
                        stream, final_text, ..
                    } => said
                        .text
                        .push(Word::Settled(stream.stream_id.clone(), final_text.clone())),
                    BerryEventPayload::ThinkingDelta { stream, delta, .. } => {
                        said.thinking
                            .push(Word::Delta(stream.stream_id.clone(), delta.clone()));
                    }
                    BerryEventPayload::ThinkingSettled {
                        stream, final_text, ..
                    } => said
                        .thinking
                        .push(Word::Settled(stream.stream_id.clone(), final_text.clone())),
                    _ => {}
                }
            }
            said
        }
    }

    #[derive(Default)]
    struct Said {
        text: Vec<Word>,
        thinking: Vec<Word>,
    }

    enum Word {
        Delta(String, String),
        Settled(String, String),
    }

    impl Said {
        fn streamed(words: &[Word]) -> String {
            words
                .iter()
                .filter_map(|word| match word {
                    Word::Delta(_, delta) => Some(delta.as_str()),
                    Word::Settled(..) => None,
                })
                .collect()
        }

        fn settled(words: &[Word]) -> Vec<(String, String)> {
            words
                .iter()
                .filter_map(|word| match word {
                    Word::Delta(..) => None,
                    Word::Settled(stream, text) => Some((stream.clone(), text.clone())),
                })
                .collect()
        }

        /// Each stream settles once, with all that was streamed to it, and is
        /// never written to again.
        fn coherent(&self) -> bool {
            for words in [&self.text, &self.thinking] {
                let mut open: HashMap<String, String> = HashMap::new();
                for word in words {
                    match word {
                        Word::Delta(stream, delta) => {
                            open.entry(stream.clone()).or_default().push_str(delta)
                        }
                        Word::Settled(stream, text) => {
                            if open.remove(stream).as_deref() != Some(text.as_str()) {
                                return false;
                            }
                        }
                    }
                }
            }
            true
        }
    }

    #[test]
    fn a_dsh_attempt_is_said_once_whichever_channel_speaks_first() {
        // Recorded from dsh 0.3.0-rc.5: the committed chunks on the wire,
        // then the bridge's final snapshot and the attempt's end.
        let reasoning = "The user wants one line.\n\nSimple. Just output it.";
        let answer = "DSH-OK";
        for end_first in [false, true] {
            let mut probe = StreamProbe::new();
            probe.snapshot("a1", Some("The"), None);
            probe.snapshot(
                "a1",
                Some("The user wants one line.\n\nSimple"),
                Some("DSH"),
            );
            if end_first {
                probe.end("a1", true);
            }
            probe.thought(reasoning);
            probe.message(answer);
            probe.snapshot("a1", Some(reasoning), Some(answer));
            if !end_first {
                probe.end("a1", true);
            }
            probe.flush();
            let said = probe.said();
            assert!(said.coherent(), "end first: {end_first}");
            assert_eq!(Said::streamed(&said.text), answer, "end first: {end_first}");
            assert_eq!(
                Said::streamed(&said.thinking),
                reasoning,
                "end first: {end_first}"
            );
            assert_eq!(
                Said::settled(&said.text),
                [("msg-turn_1".to_string(), answer.to_string())]
            );
            assert_eq!(
                Said::settled(&said.thinking),
                [("think-turn_1".to_string(), reasoning.to_string())]
            );
        }
    }

    #[test]
    fn a_boundary_between_an_attempts_live_text_and_its_committed_chunk_does_not_say_it_twice() {
        let mut probe = StreamProbe::new();
        probe.snapshot("a1", None, Some("Hel"));
        probe.flush();
        probe.message("Hello");
        probe.end("a1", true);
        probe.flush();
        let said = probe.said();
        assert!(said.coherent());
        assert_eq!(Said::streamed(&said.text), "Hello");
        assert_eq!(
            Said::settled(&said.text),
            [
                ("msg-turn_1".to_string(), "Hel".to_string()),
                ("msg-turn_1-1".to_string(), "lo".to_string())
            ]
        );
    }

    #[test]
    fn a_late_snapshot_after_a_tool_boundary_does_not_replay_the_settled_step() {
        let mut probe = StreamProbe::new();
        probe.message("Let me check.");
        probe.flush();
        probe.snapshot("a1", None, Some("Let me check."));
        probe.end("a1", true);
        probe.message("Result");
        probe.flush();
        let said = probe.said();
        assert!(said.coherent());
        assert_eq!(Said::streamed(&said.text), "Let me check.Result");
        assert_eq!(
            Said::settled(&said.text),
            [
                ("msg-turn_1".to_string(), "Let me check.".to_string()),
                ("msg-turn_1-1".to_string(), "Result".to_string())
            ]
        );
    }

    #[test]
    fn an_abandoned_attempt_leaves_its_half_sentence_as_its_own_stream() {
        let mut probe = StreamProbe::new();
        probe.snapshot("a1", Some("Thin"), Some("Hel"));
        probe.end("a1", false);
        probe.snapshot("a2", None, Some("Hello "));
        probe.message("Hello world");
        probe.snapshot("a2", None, Some("Hello world"));
        probe.end("a2", true);
        probe.flush();
        let said = probe.said();
        assert!(said.coherent());
        assert_eq!(Said::streamed(&said.text), "HelHello world");
        assert_eq!(Said::streamed(&said.thinking), "Thin");
        assert_eq!(
            Said::settled(&said.text),
            [
                ("msg-turn_1".to_string(), "Hel".to_string()),
                ("msg-turn_1-1".to_string(), "Hello world".to_string())
            ]
        );
        assert_eq!(
            Said::settled(&said.thinking),
            [("think-turn_1".to_string(), "Thin".to_string())]
        );
        // Neither attempt's late snapshot resurrects it.
        probe.snapshot("a1", None, Some("Hello late"));
        probe.snapshot("a2", None, Some("Hello world, late"));
        let late = probe.said();
        assert_eq!(Said::streamed(&late.text), "");
        assert_eq!(Said::streamed(&late.thinking), "");
    }

    #[test]
    fn another_attempts_snapshot_waits_for_the_chunks_of_the_one_on_hand() {
        let mut probe = StreamProbe::new();
        probe.snapshot("a1", None, Some("fir"));
        probe.end("a1", true);
        // Crossed the channels: it must not displace a1's stream.
        probe.snapshot("a2", None, Some("seco"));
        probe.message("first");
        probe.flush();
        probe.snapshot("a2", None, Some("second"));
        probe.message("second!");
        probe.end("a2", true);
        probe.flush();
        let said = probe.said();
        assert!(said.coherent());
        assert_eq!(Said::streamed(&said.text), "firstsecond!");
        assert_eq!(
            Said::settled(&said.text),
            [
                ("msg-turn_1".to_string(), "first".to_string()),
                ("msg-turn_1-1".to_string(), "second!".to_string())
            ]
        );
    }

    #[test]
    fn a_step_after_a_tool_call_is_said_once_though_the_bridge_trails_the_wire() {
        // Recorded from a real turn (2026-12-27): the wire committed the
        // second step's text before the bridge had shown any of it, and the
        // first step's end came only after the turn was over.
        let mut probe = StreamProbe::new();
        probe.snapshot("a1", Some("Think"), None);
        probe.thought("Think.");
        // The tool call's boundary.
        probe.flush();
        probe.message("TOOL-OK-1");
        probe.finish();
        probe.end("a1", false);
        probe.snapshot("a2", None, Some("TOOL-OK-1"));
        probe.end("a2", true);
        let said = probe.said();
        assert!(said.coherent());
        assert_eq!(Said::streamed(&said.text), "TOOL-OK-1");
        assert_eq!(Said::streamed(&said.thinking), "Think.");
        assert_eq!(
            Said::settled(&said.text),
            [("msg-turn_1-1".to_string(), "TOOL-OK-1".to_string())]
        );
        assert_eq!(
            Said::settled(&said.thinking),
            [("think-turn_1".to_string(), "Think.".to_string())]
        );
    }

    #[test]
    fn a_preview_of_what_the_wire_said_already_says_nothing() {
        // The same turn with the bridge ahead of the turn's end: the first
        // step's end must not close the second step's stream, and the second
        // step's snapshot repeats what was said.
        let mut probe = StreamProbe::new();
        probe.snapshot("a1", Some("Think"), None);
        probe.thought("Think.");
        probe.flush();
        probe.message("TOOL-OK-1");
        probe.end("a1", false);
        probe.snapshot("a2", None, Some("TOOL-OK-1"));
        probe.end("a2", true);
        probe.finish();
        let said = probe.said();
        assert!(said.coherent());
        assert_eq!(Said::streamed(&said.text), "TOOL-OK-1");
        assert_eq!(
            Said::settled(&said.text),
            [("msg-turn_1-1".to_string(), "TOOL-OK-1".to_string())]
        );
    }

    #[test]
    fn text_after_a_tool_call_is_another_stream_and_is_settled_too() {
        // An agent whose chunks are said as they come.
        let mut probe = StreamProbe::with(false);
        probe.thought("thinking...");
        probe.message("Hello ");
        // The tool call's boundary.
        probe.flush();
        probe.message("Next");
        probe.finish();
        let said = probe.said();
        assert!(said.coherent());
        assert_eq!(Said::streamed(&said.text), "Hello Next");
        assert_eq!(
            Said::settled(&said.text),
            [
                ("msg-turn_1".to_string(), "Hello ".to_string()),
                ("msg-turn_1-1".to_string(), "Next".to_string())
            ]
        );
        assert_eq!(
            Said::settled(&said.thinking),
            [("think-turn_1".to_string(), "thinking...".to_string())]
        );
    }
    #[test]
    fn stream_offsets_count_characters() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let sink = crate::adapter::EventSink::new(tx);
        let mut state = AcpTurnState::new("sess-1".into(), "turn_1".into(), false);
        state.say_text("`cat` 的输出", &sink);
        state.say_text("：三行", &sink);
        state.say_thinking("先看", &sink);
        state.say_thinking("再看", &sink);
        let mut said = Vec::new();
        while let Ok(event) = rx.try_recv() {
            let name = event.payload.type_name().to_string();
            match event.payload {
                BerryEventPayload::MessageDelta { offset, delta, .. }
                | BerryEventPayload::ThinkingDelta { offset, delta, .. } => {
                    said.push((name, offset, delta.chars().count() as u64))
                }
                other => panic!("unexpected {other:?}"),
            }
        }
        // In bytes the second text would start at 13: a reader counting
        // characters would read it as a stream that lost its place.
        assert_eq!(
            said,
            vec![
                ("message.delta".to_string(), 0, 9),
                ("message.delta".to_string(), 9, 3),
                ("thinking.delta".to_string(), 0, 2),
                ("thinking.delta".to_string(), 2, 2),
            ]
        );
    }

    // ---- the same stream, read by the page core ----

    /// What the page core (`berry-client-core`) makes of a turn: each place
    /// it lost its way, what it handed the page per stream, what settled.
    struct PageReads {
        lost: Vec<String>,
        said: HashMap<String, Vec<(u64, String)>>,
        settled: HashMap<String, String>,
    }

    /// A turn as the page core reads it: the hub gives each event its place
    /// in the session's log, and the core hands the page its changes.
    fn read_on_the_page(events: Vec<AdapterEvent>) -> PageReads {
        use berry_client_core::{ClientState, StateChange, apply_event};
        let mut state = ClientState::default();
        let mut reads = PageReads {
            lost: Vec::new(),
            said: HashMap::new(),
            settled: HashMap::new(),
        };
        for (n, said) in events.into_iter().enumerate() {
            let crate::adapter::AdapterEvent {
                payload, channel, ..
            } = said;
            let mut event = berry_protocol::BerryEvent::new(
                format!("evt-page-{n}"),
                "sess-1",
                channel.unwrap_or(Channel::Transcript),
                payload,
            );
            event.turn_id = Some("turn_1".into());
            event.epoch = Some(1);
            event.seq = Some(n as i64 + 1);
            for change in apply_event(&mut state, &event) {
                match change {
                    StateChange::StreamDelta {
                        stream_id,
                        offset,
                        delta,
                        ..
                    } => {
                        reads
                            .said
                            .entry(stream_id)
                            .or_default()
                            .push((offset, delta));
                    }
                    StateChange::StreamDesync { stream_id, .. } => {
                        reads.lost.push(format!("stream_desync:{stream_id}"));
                    }
                    StateChange::NeedsResync { reason, .. } => {
                        reads.lost.push(format!("needs_resync:{reason}"));
                    }
                    StateChange::MessageSettled {
                        stream_id, text, ..
                    } => {
                        reads.settled.insert(stream_id, text);
                    }
                    _ => {}
                }
            }
        }
        reads
    }

    impl PageReads {
        /// Nothing lost its way, and every stream settled as what it said.
        fn in_step(&self) {
            assert!(
                self.lost.is_empty(),
                "the page core lost its way: {:?}",
                self.lost
            );
            for (stream, text) in &self.settled {
                let said: String = self
                    .said
                    .get(stream)
                    .map(|said| said.iter().map(|(_, delta)| delta.as_str()).collect())
                    .unwrap_or_default();
                assert_eq!(
                    text, &said,
                    "stream {stream}: settled as other than what it said"
                );
            }
        }
    }

    #[test]
    fn a_dsh_turn_in_chinese_stays_in_step_for_the_page_core() {
        // The turn above, in Chinese: dsh's live snapshots growing, the
        // committed chunks on the wire, the bridge's final snapshot and the
        // attempt's end — whichever of the last two comes first.
        let reasoning = "用户要一行。\n\n简单，直接输出。";
        let answer = "当前目录是 /tmp 👍";
        for end_first in [false, true] {
            let mut probe = StreamProbe::new();
            probe.snapshot("a1", Some("用户要"), None);
            probe.snapshot("a1", Some("用户要一行。\n\n简单"), Some("当前目"));
            if end_first {
                probe.end("a1", true);
            }
            probe.thought(reasoning);
            probe.message(answer);
            probe.snapshot("a1", Some(reasoning), Some(answer));
            if !end_first {
                probe.end("a1", true);
            }
            probe.flush();
            let reads = read_on_the_page(probe.events());
            reads.in_step();
            assert_eq!(
                reads.settled.get("msg-turn_1").map(String::as_str),
                Some(answer),
                "end first: {end_first}"
            );
            assert_eq!(
                reads.settled.get("think-turn_1").map(String::as_str),
                Some(reasoning),
                "end first: {end_first}"
            );
        }
    }

    #[test]
    fn flush_streams_settles_thinking_before_message_so_turn_end_reads_text() {
        let mut probe = StreamProbe::new();
        probe.thought("**Summarizing changes**");
        probe.message("All checks passed.");
        probe.flush();

        let events = probe.events();
        let thinking_pos = events
            .iter()
            .position(|e| matches!(e.payload, BerryEventPayload::ThinkingSettled { .. }))
            .expect("thinking.settled emitted");
        let message_pos = events
            .iter()
            .position(|e| matches!(e.payload, BerryEventPayload::MessageSettled { .. }))
            .expect("message.settled emitted");
        assert!(
            thinking_pos < message_pos,
            "thinking.settled ({thinking_pos}) must precede message.settled ({message_pos})"
        );

        let mut reading = crate::turn_notices::TurnEndReading::Nothing;
        for ev in &events {
            reading.observe(&ev.payload);
        }
        assert_eq!(reading, crate::turn_notices::TurnEndReading::Text);
        assert_eq!(
            crate::turn_notices::turn_end_notice("DeepSeek Harness", &reading),
            None
        );
    }

    #[test]
    fn a_dsh_subagent_streams_its_text_into_its_record_and_settles_on_it() {
        use crate::dsh_bridges::{Notice, StreamEvent};
        let mut probe = StreamProbe::new();
        let start = || StreamEvent::Notice {
            session_id: "native-1".into(),
            notice: Notice::SubagentStart {
                child_id: "ch-1".into(),
                label: Some("worker".into()),
                mode: None,
                name: None,
            },
        };
        let snapshot =
            |text: Option<&str>, reasoning: Option<&str>| StreamEvent::SubagentSnapshot {
                session_id: "native-1".into(),
                child_id: "ch-1".into(),
                attempt_id: "a1".into(),
                reasoning: reasoning.map(str::to_string),
                text: text.map(str::to_string),
            };
        probe.state.apply_stream(start(), &probe.sink);
        let started = probe.events();
        assert!(matches!(
            started.as_slice(),
            [e] if matches!(&e.payload, BerryEventPayload::SubagentStarted { subagent }
                if subagent.agent_id == "ch-1" && subagent.title.as_deref() == Some("worker"))
        ));

        probe
            .state
            .apply_stream(snapshot(Some("Help"), Some("Thin")), &probe.sink);
        let first = probe.events();
        let record = first
            .iter()
            .find_map(|e| match &e.payload {
                BerryEventPayload::SubagentUpdated { subagent } => Some(subagent.clone()),
                _ => None,
            })
            .expect("subagent.updated");
        assert_eq!(record.live_text.as_deref(), Some("Help"));
        assert_eq!(record.live_reasoning.as_deref(), Some("Thin"));

        // An unchanged snapshot says nothing.
        probe
            .state
            .apply_stream(snapshot(Some("Help"), Some("Thin")), &probe.sink);
        assert!(probe.events().is_empty());

        probe
            .state
            .apply_stream(snapshot(Some("Hello"), Some("Thinking")), &probe.sink);
        let second = probe.events();
        assert!(matches!(
            second.as_slice(),
            [e] if matches!(&e.payload, BerryEventPayload::SubagentUpdated { subagent }
                if subagent.live_text.as_deref() == Some("Hello")
                    && subagent.live_reasoning.as_deref() == Some("Thinking"))
        ));

        probe.state.apply_stream(
            StreamEvent::Notice {
                session_id: "native-1".into(),
                notice: Notice::SubagentEnd {
                    child_id: "ch-1".into(),
                    label: Some("worker".into()),
                    text: Some("tail".into()),
                    outcome: Some("completed".into()),
                },
            },
            &probe.sink,
        );
        let done = probe.events();
        let completed = done
            .iter()
            .find_map(|e| match &e.payload {
                BerryEventPayload::SubagentCompleted { subagent } => Some(subagent.clone()),
                _ => None,
            })
            .expect("subagent.completed");
        // The full streamed text wins over the end notice's tail.
        assert_eq!(completed.result.as_deref(), Some("Hello"));
        assert_eq!(completed.live_text, None);
        assert_eq!(completed.live_reasoning, None);

        // A snapshot that trails the end does not reopen the child.
        probe
            .state
            .apply_stream(snapshot(Some("Hello!"), None), &probe.sink);
        assert!(probe.events().is_empty());
    }

    #[test]
    fn a_subagent_snapshot_without_a_catalog_still_records_the_child() {
        use crate::dsh_bridges::StreamEvent;
        let mut probe = StreamProbe::new();
        probe.state.apply_stream(
            StreamEvent::SubagentSnapshot {
                session_id: "native-1".into(),
                child_id: "ch-2".into(),
                attempt_id: "a1".into(),
                reasoning: None,
                text: Some("Working".into()),
            },
            &probe.sink,
        );
        let events = probe.events();
        assert!(matches!(
            events.first().map(|e| &e.payload),
            Some(BerryEventPayload::SubagentStarted { subagent }) if subagent.agent_id == "ch-2"
        ));
        assert!(matches!(
            events.last().map(|e| &e.payload),
            Some(BerryEventPayload::SubagentUpdated { subagent })
                if subagent.live_text.as_deref() == Some("Working")
        ));
    }

    #[test]
    fn a_dsh_subagents_tool_call_is_traced_under_its_record() {
        use crate::dsh_bridges::StreamEvent;
        let mut probe = StreamProbe::new();
        probe.state.apply_stream(
            StreamEvent::SubagentTool {
                session_id: "native-1".into(),
                child_id: "ch-4".into(),
                call_id: "call-1".into(),
                name: Some("bash".into()),
                input: Some(json!({"cmd": "ls"})),
            },
            &probe.sink,
        );
        let started = probe.events();
        let tool = started
            .iter()
            .find_map(|e| match &e.payload {
                BerryEventPayload::ToolStarted { tool } => Some(tool.clone()),
                _ => None,
            })
            .expect("tool.started");
        assert_eq!(tool.agent_id.as_deref(), Some("ch-4"));
        assert_eq!(tool.call_id, "subagent:ch-4:call-1");
        assert_eq!(tool.native_call_id.as_deref(), Some("call-1"));
        assert_eq!(tool.name.as_deref(), Some("bash"));
        assert_eq!(tool.input, Some(json!({"cmd": "ls"})));
        assert_eq!(tool.status, ToolStatus::InProgress);

        probe.state.apply_stream(
            StreamEvent::SubagentToolResult {
                session_id: "native-1".into(),
                child_id: "ch-4".into(),
                call_id: "call-1".into(),
                is_error: false,
                output: Some("file.txt".into()),
            },
            &probe.sink,
        );
        let done = probe.events();
        let tool = done
            .iter()
            .find_map(|e| match &e.payload {
                BerryEventPayload::ToolCompleted { tool } => Some(tool.clone()),
                _ => None,
            })
            .expect("tool.completed");
        assert_eq!(tool.call_id, "subagent:ch-4:call-1");
        assert_eq!(tool.status, ToolStatus::Completed);
        assert_eq!(
            tool.output,
            Some(serde_json::Value::String("file.txt".into()))
        );
    }

    #[test]
    fn a_retried_subagent_attempt_starts_its_live_text_afresh() {
        use crate::dsh_bridges::StreamEvent;
        let mut probe = StreamProbe::new();
        let snapshot = |attempt: &str, text: Option<&str>, reasoning: Option<&str>| {
            StreamEvent::SubagentSnapshot {
                session_id: "native-1".into(),
                child_id: "ch-3".into(),
                attempt_id: attempt.into(),
                reasoning: reasoning.map(str::to_string),
                text: text.map(str::to_string),
            }
        };
        probe.state.apply_stream(
            snapshot("a1", Some("old answer"), Some("old thought")),
            &probe.sink,
        );
        let _ = probe.events();
        // A retry's first snapshot carries reasoning only: the earlier attempt's
        // answer must not linger as this attempt's live text.
        probe
            .state
            .apply_stream(snapshot("a2", None, Some("new thought")), &probe.sink);
        let events = probe.events();
        assert!(matches!(
            events.as_slice(),
            [e] if matches!(&e.payload, BerryEventPayload::SubagentUpdated { subagent }
                if subagent.live_text.is_none()
                    && subagent.live_reasoning.as_deref() == Some("new thought"))
        ));
    }
    #[test]
    fn dsh_retry_and_compaction_state_is_kept_until_it_really_ends() {
        use crate::dsh_bridges::{Notice, StreamEvent};
        let mut state = AcpTurnState::new("s".into(), "turn_1".into(), true);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let sink = crate::adapter::EventSink::new(tx);
        let notice = |notice: Notice| StreamEvent::Notice {
            session_id: "s".into(),
            notice,
        };
        let retry = |id: &str, attempt: f64| Notice::ModelRetry {
            retry: attempt,
            max_retries: 3.0,
            delay_ms: 500.0,
            code: Some("ECONNRESET".into()),
            message: Some("socket hang up".into()),
            retry_id: Some(id.into()),
            provider: None,
            retryable: Some(true),
            status_code: None,
        };
        state.apply_stream(notice(retry("r1", 1.0)), &sink);
        // A second retry inside the old 4s window still reaches the user, and
        // replaces the earlier attempt's error.
        state.apply_stream(notice(retry("r2", 2.0)), &sink);
        // A retry starting is not the error ending.
        state.apply_stream(
            notice(Notice::RetryStarted {
                retry_id: "r2".into(),
                retry: Some(2),
            }),
            &sink,
        );
        let mut seen = Vec::new();
        while let Ok(event) = rx.try_recv() {
            seen.push(event.payload);
        }
        let retries = seen
            .iter()
            .filter(|p| matches!(p, BerryEventPayload::ErrorRetry { .. }))
            .count();
        assert_eq!(retries, 2, "both retries are told");
        assert!(seen.iter().any(|p| matches!(
            p,
            BerryEventPayload::ErrorResolved { error_id: Some(id) } if id == "dsh-retry-r1"
        )));
        assert!(!seen.iter().any(|p| matches!(
            p,
            BerryEventPayload::ErrorResolved { error_id: Some(id) } if id == "dsh-retry-r2"
        )));
        // The retried attempt's visible answer resolves the retry.
        state.apply_stream(
            StreamEvent::Snapshot {
                session_id: "s".into(),
                attempt_id: "a2".into(),
                reasoning: None,
                text: Some("hello".into()),
            },
            &sink,
        );
        let mut seen = Vec::new();
        while let Ok(event) = rx.try_recv() {
            seen.push(event.payload);
        }
        assert!(seen.iter().any(|p| matches!(
            p,
            BerryEventPayload::ErrorResolved { error_id: Some(id) } if id == "dsh-retry-r2"
        )));

        // Compaction keeps trigger, tokensBefore and durationMs.
        state.apply_stream(
            notice(Notice::CompactionStart {
                compaction_id: Some("c1".into()),
                manual: false,
            }),
            &sink,
        );
        state.apply_stream(
            notice(Notice::CompactionSummary {
                compaction_id: Some("c1".into()),
                summary: "short".into(),
                tokens_before: Some(1234),
                model: Some("m".into()),
                provider: None,
            }),
            &sink,
        );
        state.apply_stream(
            notice(Notice::CompactionEnd {
                error: String::new(),
                compaction_id: Some("c1".into()),
            }),
            &sink,
        );
        let mut seen = Vec::new();
        while let Ok(event) = rx.try_recv() {
            seen.push(event.payload);
        }
        assert!(seen.iter().any(|p| matches!(
            p,
            BerryEventPayload::CompactionStarted {
                compaction_id: Some(id),
                trigger: Some(trigger),
                ..
            } if id == "c1" && trigger == "auto"
        )));
        assert!(seen.iter().any(|p| matches!(
            p,
            BerryEventPayload::CompactionCompleted {
                compaction_id: Some(id),
                tokens_before: Some(1234),
                trigger: Some(trigger),
                duration_ms: Some(_),
                ..
            } if id == "c1" && trigger == "auto"
        )));
    }
}
