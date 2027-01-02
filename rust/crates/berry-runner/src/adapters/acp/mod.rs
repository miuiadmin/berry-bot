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
pub mod options;
pub mod parse;
mod status_events;
use parse::{
    acp_canonical_tool, acp_semantic_tool_name, content_text, map_tool_name_kind,
    normalize_acp_content, parse_acp_locations,
};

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
    warm: Arc<Mutex<HashMap<String, WarmProcess>>>,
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
            warm: Arc::new(Mutex::new(HashMap::new())),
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
    dsh_compaction_tokens_after: Option<i64>,
    dsh_compaction_trigger: Option<String>,
    dsh_compaction_model: Option<String>,
    dsh_compaction_provider: Option<String>,
    dsh_compaction_usage: Option<Value>,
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
    turn_end_status: Option<i64>,
    turn_end_retry_after_ms: Option<i64>,
    turn_end_request_id: Option<String>,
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
            dsh_compaction_tokens_after: None,
            dsh_compaction_trigger: None,
            dsh_compaction_model: None,
            dsh_compaction_provider: None,
            dsh_compaction_usage: None,
            dsh_retry_error_id: None,
            config_options: None,
            turn_end_kind: None,
            turn_end_code: None,
            turn_end_message: None,
            turn_end_abort: None,
            turn_end_status: None,
            turn_end_retry_after_ms: None,
            turn_end_request_id: None,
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
                // A long-running tool already has a live work row with its own
                // elapsed spinner. These once-a-30s heartbeats are progress, not
                // warnings, and toasting them every half minute buries the turn.
                if matches!(
                    notice,
                    crate::dsh_bridges::Notice::ToolRunning { .. }
                        | crate::dsh_bridges::Notice::ToolCallPreparing { .. }
                ) {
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
                        provider_retry_after_ms,
                        request_id,
                    } => {
                        let error_message = message
                            .clone()
                            .or_else(|| code.clone())
                            .unwrap_or_else(|| "DSH model request failed".to_string());
                        let kind = crate::diag::classify_error_kind_v2(
                            &error_message,
                            code.as_deref(),
                            *status_code,
                            code.as_deref(),
                            provider.as_deref(),
                        );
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
                            native_code: code.clone(),
                            native_origin: provider.clone(),
                            retry_after_ms: provider_retry_after_ms.or(Some(*delay_ms as i64)),
                            native_info: request_id
                                .as_ref()
                                .map(|id| serde_json::json!({ "requestId": id })),
                            scope: Some("turn".to_string()),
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
                            retry_after_ms: provider_retry_after_ms.or(Some(*delay_ms as i64)),
                        }));
                        // error.retry is canonical; do not also emit a legacy
                        // text Notice for the same retry.
                        None
                    }
                    crate::dsh_bridges::Notice::CompactionStart {
                        compaction_id,
                        manual,
                        trigger: native_trigger,
                        source_command_id,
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
                        self.dsh_compaction_tokens_after = None;
                        self.dsh_compaction_model = None;
                        self.dsh_compaction_provider = None;
                        self.dsh_compaction_usage = None;
                        let trigger = match native_trigger.as_deref() {
                            Some("pressure") => "auto_pressure".to_string(),
                            Some("context-overflow") => "auto_overflow".to_string(),
                            Some("manual") => "manual".to_string(),
                            Some(other) if !other.is_empty() => other.to_string(),
                            _ if *manual => "manual".to_string(),
                            _ => "auto_pressure".to_string(),
                        };
                        self.dsh_compaction_trigger = Some(trigger.clone());
                        let _ = events.send(
                            AdapterEvent::new(BerryEventPayload::CompactionStarted {
                                compaction_id: Some(id.clone()),
                                trigger: Some(trigger),
                                tokens_before: None,
                                context_window: None,
                                model: None,
                                provider: None,
                                source_command_id: source_command_id.clone(),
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
                        source_command_id,
                    } => {
                        let id = compaction_id.clone().or_else(|| self.dsh_compaction.take());
                        if compaction_id.is_some() {
                            self.dsh_compaction = None;
                        }
                        let tokens_before = self.dsh_compaction_tokens_before.take();
                        let tokens_after = self.dsh_compaction_tokens_after.take();
                        let trigger = self.dsh_compaction_trigger.take();
                        let model = self.dsh_compaction_model.take();
                        let provider = self.dsh_compaction_provider.take();
                        let usage = self.dsh_compaction_usage.take();
                        let duration_ms = self
                            .dsh_compaction_started_at
                            .take()
                            .map(|started| started.elapsed().as_millis() as i64);
                        let ended = if error.is_empty() {
                            BerryEventPayload::CompactionCompleted {
                                compaction_id: id.clone(),
                                tokens_before,
                                tokens_after,
                                trigger,
                                duration_ms,
                                context_window: self.context_window,
                                model: model.clone(),
                                provider: provider.clone(),
                                summary_model: model,
                                summary_provider: provider,
                                usage,
                                source_command_id: source_command_id.clone(),
                            }
                        } else {
                            BerryEventPayload::CompactionFailed {
                                compaction_id: id.clone(),
                                error: error.clone(),
                                trigger: trigger.clone(),
                                error_kind: None,
                                error_id: None,
                                tokens_before,
                                model,
                                provider,
                                retryable: None,
                                source_command_id: source_command_id.clone(),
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
                        usage,
                        max_tokens,
                        shadowed_range,
                        shadowed_seqs,
                        source_command_id,
                    } => {
                        let id = compaction_id
                            .clone()
                            .or_else(|| self.dsh_compaction.clone())
                            .unwrap_or_else(|| format!("dsh-compaction-{}", self.turn_id));
                        if tokens_before.is_some() {
                            self.dsh_compaction_tokens_before = *tokens_before;
                        }
                        self.dsh_compaction_model = model.clone();
                        self.dsh_compaction_provider = provider.clone();
                        self.dsh_compaction_usage = usage.clone();
                        self.dsh_compaction_tokens_after = usage.as_ref().and_then(|value| {
                            value
                                .get("totalTokens")
                                .or_else(|| value.get("total_tokens"))
                                .or_else(|| value.get("outputTokens"))
                                .and_then(Value::as_i64)
                        });
                        let summary_event = BerryEventPayload::CompactionSummary {
                            compaction_id: Some(id.clone()),
                            summary: summary.clone(),
                            model: model.clone(),
                            provider: provider.clone(),
                            usage: usage.clone(),
                            max_tokens: *max_tokens,
                            shadowed_range: shadowed_range.clone(),
                            shadowed_seqs: shadowed_seqs.clone(),
                            source_command_id: source_command_id.clone(),
                        };
                        let _ = events.send(AdapterEvent::new(summary_event).with_item(id));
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
                        failure_status,
                        failure_retry_after_ms,
                        failure_request_id,
                        turn,
                    } => {
                        self.turn_end_kind = Some(reason_kind.clone());
                        self.turn_end_code = reason_code.clone();
                        self.turn_end_message = reason_message.clone();
                        self.turn_end_abort = abort_reason.clone();
                        self.turn_end_status = *failure_status;
                        self.turn_end_retry_after_ms = *failure_retry_after_ms;
                        self.turn_end_request_id = failure_request_id.clone();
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

                                previous_title: None,
                                actor: None,
                                reason: None,
                                cleared: None,
                                applied: None,
                                locked: None,
                                rename_id: None,
                            },
                        ));
                        None
                    }
                    // Live output from a DSH job a running `job_output` call is
                    // waiting on: update the waiting tool with the tail so Berry
                    // shows progress and hub visible-progress keeps advancing.
                    crate::dsh_bridges::Notice::JobOutput {
                        job_id,
                        call_id,
                        text,
                    } => {
                        if let Some(event) =
                            apply_job_output(self, job_id, call_id.as_deref(), text)
                        {
                            let _ = events.send(event);
                        }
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
                        if snapshot == settled
                            || snapshot.starts_with(settled)
                            || settled.starts_with(snapshot)
                        {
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

mod cursor_ext;
mod interactions;
mod runtime;
mod runtime_flow;
mod updates;
pub(crate) use interactions::ask_question_record;
use interactions::*;
pub use interactions::{map_kind, map_status};
use runtime::*;
use runtime_flow::*;
use updates::*;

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

    /// What the page core (`berry-client-kernel`) makes of a turn: each place
    /// it lost its way, what it handed the page per stream, what settled.
    struct PageReads {
        lost: Vec<String>,
        said: HashMap<String, Vec<(u64, String)>>,
        settled: HashMap<String, String>,
    }

    /// A turn as the page core reads it: the hub gives each event its place
    /// in the session's log, and the core hands the page its changes.
    fn read_on_the_page(events: Vec<AdapterEvent>) -> PageReads {
        use berry_client_kernel::{ClientState, StateChange, apply_event};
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
            provider_retry_after_ms: None,
            request_id: None,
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
                trigger: None,
                source_command_id: None,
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
                usage: None,
                max_tokens: None,
                shadowed_range: None,
                shadowed_seqs: None,
                source_command_id: None,
            }),
            &sink,
        );
        state.apply_stream(
            notice(Notice::CompactionEnd {
                error: String::new(),
                compaction_id: Some("c1".into()),
                source_command_id: None,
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
            } if id == "c1" && trigger == "auto_pressure"
        )));
        assert!(seen.iter().any(|p| matches!(
            p,
            BerryEventPayload::CompactionCompleted {
                compaction_id: Some(id),
                tokens_before: Some(1234),
                trigger: Some(trigger),
                duration_ms: Some(_),
                ..
            } if id == "c1" && trigger == "auto_pressure"
        )));
    }
    #[test]
    fn dsh_long_tool_heartbeats_stay_off_the_notice_stream() {
        use crate::dsh_bridges::{Notice, StreamEvent};
        let mut state = AcpTurnState::new("s".into(), "turn_1".into(), true);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let sink = crate::adapter::EventSink::new(tx);
        for notice in [
            Notice::ToolRunning {
                name: Some("bash".into()),
                elapsed_ms: 305_000.0,
            },
            Notice::ToolCallPreparing {
                name: Some("apply_patch".into()),
                chars: 42_000.0,
                elapsed_ms: 90_000.0,
            },
        ] {
            state.apply_stream(
                StreamEvent::Notice {
                    session_id: "s".into(),
                    notice,
                },
                &sink,
            );
        }
        assert!(
            rx.try_recv().is_err(),
            "tool-running heartbeats must not emit user-facing notices"
        );
    }

    #[test]
    fn dsh_job_output_updates_the_waiting_job_output_tool() {
        use crate::dsh_bridges::{Notice, StreamEvent};
        let mut state = AcpTurnState::new("s".into(), "turn_1".into(), true);
        state.tools.insert(
            "call-job".into(),
            ToolCallRecord {
                call_id: "call-job".into(),
                name: Some("job_output".into()),
                title: Some("job_output".into()),
                status: ToolStatus::InProgress,
                input: Some(json!({"job_id": "bash-1", "wait": true})),
                ..Default::default()
            },
        );
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let sink = crate::adapter::EventSink::new(tx);
        state.apply_stream(
            StreamEvent::Notice {
                session_id: "s".into(),
                notice: Notice::JobOutput {
                    job_id: "bash-1".into(),
                    call_id: Some("call-job".into()),
                    text: "building...\ncompiled ok".into(),
                },
            },
            &sink,
        );
        let event = rx.try_recv().expect("ToolOutput event");
        match event.payload {
            BerryEventPayload::ToolOutput { tool } => {
                assert_eq!(tool.call_id, "call-job");
                assert_eq!(
                    tool.output,
                    Some(json!([{ "type": "text", "text": "building...\ncompiled ok" }]))
                );
                assert_eq!(
                    tool.output_offset,
                    Some("building...\ncompiled ok".chars().count() as u64)
                );
            }
            other => panic!("expected ToolOutput, got {other:?}"),
        }
    }
}
