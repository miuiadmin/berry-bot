//! Pi RPC process runtime, frame dispatcher, and `AgentAdapter` implementation
//! extracted from `adapters/pi/mod.rs` (graduating `pi/mod.rs` < 1,500 lines).

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use berry_protocol::{BerryEventPayload, ErrorRecord};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot};

use super::{
    ABORT_SETTLE_GRACE, COMPACT_TIMEOUT, PI_THINKING_LEVELS, PiAdapter, PiTurnState,
    flush_pi_streams, flush_pi_turn, get_str, lock_or_recover, outcome_from_state, parse_pi_event,
};
use crate::adapter::{AdapterEvent, AdapterOutcome, AgentAdapter, TurnContext};

// ---------------------------------------------------------------------------
// RPC connection plumbing
// ---------------------------------------------------------------------------

type PendingMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>>;

pub(super) struct Connection {
    writer: mpsc::UnboundedSender<String>,
    pending: PendingMap,
    next_id: AtomicU64,
}

impl Connection {
    /// Send a Pi RPC command `{id, type, ...fields}` and await its response.
    async fn request(&self, command: &str, extra: Value) -> Result<Value, String> {
        let id = (self.next_id.fetch_add(1, Ordering::SeqCst) + 1).to_string();
        let (tx, rx) = oneshot::channel();
        lock_or_recover(&self.pending).insert(id.clone(), tx);
        let mut frame = match extra {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        frame.insert("id".into(), Value::String(id.clone()));
        frame.insert("type".into(), Value::String(command.to_string()));
        if self.writer.send(Value::Object(frame).to_string()).is_err() {
            lock_or_recover(&self.pending).remove(&id);
            return Err("pi stdin is closed".into());
        }
        match rx.await {
            Ok(result) => result,
            Err(_) => Err("pi process closed before responding".into()),
        }
    }
}

enum TurnSignal {
    Terminal,
    Eof,
}

struct ReaderCtx {
    events: crate::adapter::EventSink,
    state: Arc<Mutex<PiTurnState>>,
    pending: PendingMap,
    signals: mpsc::UnboundedSender<TurnSignal>,
    saw_terminal: Mutex<bool>,
    /// Berry 2.1 (`RC-M6`): dialog bridge for Pi `extension_ui_request`
    /// (`confirm`/`select`/`input`/`editor` -> `QuestionBroker` -> `extension_ui_response`).
    session_id: String,
    turn_id: String,
    questions: Option<Arc<crate::question::QuestionBroker>>,
    writer: mpsc::UnboundedSender<String>,
}

fn build_pi_ui_response(id: &str, method: &str, answers: Option<&Value>) -> Value {
    let Some(ans) = answers else {
        return json!({ "type": "extension_ui_response", "id": id, "cancelled": true });
    };
    match method {
        "confirm" => {
            let confirmed = ans
                .as_bool()
                .or_else(|| ans.get("confirmed").and_then(Value::as_bool))
                .or_else(|| {
                    ans.get("answer")
                        .or_else(|| ans.get("value"))
                        .or_else(|| ans.as_object().and_then(|m| m.values().next()))
                        .and_then(|v| {
                            v.as_bool().or_else(|| {
                                v.as_str().map(|s| {
                                    matches!(
                                        s.trim().to_ascii_lowercase().as_str(),
                                        "yes" | "true" | "ok" | "allow" | "confirm" | "approve"
                                    )
                                })
                            })
                        })
                })
                .unwrap_or(false);
            json!({ "type": "extension_ui_response", "id": id, "confirmed": confirmed })
        }
        _ => {
            let value = ans
                .as_str()
                .map(str::to_string)
                .or_else(|| {
                    ans.get("value")
                        .or_else(|| ans.get("answer"))
                        .or_else(|| ans.as_object().and_then(|m| m.values().next()))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| ans.to_string());
            json!({ "type": "extension_ui_response", "id": id, "value": value })
        }
    }
}

fn handle_pi_ui_dialog(frame: &Value, ctx: &ReaderCtx) -> bool {
    let method = frame.get("method").and_then(Value::as_str).unwrap_or("");
    if !matches!(method, "confirm" | "select" | "input" | "editor") {
        return false;
    }
    let Some(id) = frame
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
    else {
        return false;
    };
    let title = frame.get("title").and_then(Value::as_str).unwrap_or("");
    let message = frame
        .get("message")
        .or_else(|| frame.get("placeholder"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let prompt = match (title.trim(), message.trim()) {
        ("", m) => m.to_string(),
        (t, "") => t.to_string(),
        (t, m) => format!("{t}: {m}"),
    };
    let fields = match method {
        "confirm" => Some(json!({ "options": ["Allow", "Deny"] })),
        "select" => frame
            .get("options")
            .filter(|v| !v.is_null())
            .map(|opts| json!({ "options": opts })),
        _ => frame
            .get("prefill")
            .and_then(Value::as_str)
            .map(|prefill| json!({ "prefill": prefill })),
    };
    let Some(broker) = ctx.questions.clone() else {
        let _ = ctx
            .writer
            .send(build_pi_ui_response(&id, method, None).to_string());
        return true;
    };
    let request_id = format!("pi-ui-{id}");
    let record = berry_protocol::QuestionRecord {
        request_id: request_id.clone(),
        session_id: Some(ctx.session_id.clone()),
        turn_id: Some(ctx.turn_id.clone()),
        prompt: Some(prompt),
        fields,
        ..Default::default()
    };
    let events = ctx.events.clone();
    let writer = ctx.writer.clone();
    let session_id = ctx.session_id.clone();
    let method_owned = method.to_string();
    tokio::spawn(async move {
        let reg = broker
            .register(session_id.clone(), request_id.clone())
            .await;
        let _ = events.send(
            AdapterEvent::new(BerryEventPayload::QuestionRequested { question: record })
                .with_item(request_id.clone())
                .with_channel(berry_protocol::Channel::Control),
        );
        let outcome = tokio::time::timeout(std::time::Duration::from_secs(300), reg.receiver).await;
        match outcome {
            Ok(Ok(decision)) => {
                let reply = build_pi_ui_response(&id, &method_owned, decision.answers.as_ref());
                let _ = events.send(
                    AdapterEvent::new(BerryEventPayload::QuestionResolved {
                        request_id,
                        answers: decision.answers,
                    })
                    .with_channel(berry_protocol::Channel::Control),
                );
                let _ = writer.send(reply.to_string());
            }
            _ => {
                broker
                    .cancel_registration(&session_id, &request_id, reg.generation)
                    .await;
                let _ = events.send(
                    AdapterEvent::new(BerryEventPayload::QuestionCancelled {
                        request_id,
                        reason: Some("timeout_or_cancelled".into()),
                    })
                    .with_channel(berry_protocol::Channel::Control),
                );
                let _ = writer.send(build_pi_ui_response(&id, &method_owned, None).to_string());
            }
        }
    });
    true
}

fn handle_frame(frame: Value, ctx: &ReaderCtx) {
    let frame_type = frame
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    if frame_type.is_empty() {
        return;
    }
    if frame_type == "extension_ui_request" && handle_pi_ui_dialog(&frame, ctx) {
        return;
    }
    if frame_type == "response" {
        let Some(id) = frame.get("id") else {
            return;
        };
        let key = match id {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        let tx = lock_or_recover(&ctx.pending).remove(&key);
        if let Some(tx) = tx {
            let success = frame
                .get("success")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if success {
                let data = frame.get("data").cloned().unwrap_or(Value::Null);
                let _ = tx.send(Ok(data));
            } else {
                let error = frame
                    .get("error")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Unknown Pi error")
                    .to_string();
                let _ = tx.send(Err(error));
            }
        }
        return;
    }
    let (events, terminal) = {
        let mut state = lock_or_recover(&ctx.state);
        let was_terminal = state.terminal;
        let events = parse_pi_event(&frame, &mut state);
        let now_terminal = state.terminal;
        (events, !was_terminal && now_terminal)
    };
    for event in events {
        let _ = ctx.events.send(event);
    }
    if terminal {
        let mut saw = lock_or_recover(&ctx.saw_terminal);
        if !*saw {
            *saw = true;
            let _ = ctx.signals.send(TurnSignal::Terminal);
        }
    }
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
                        Ok(frame) => handle_frame(frame, &ctx),
                        Err(err) => {
                            tracing::warn!(error = %err, "pi: ignoring non-JSON stdout line");
                        }
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "pi: stdout read error");
                    break;
                }
            }
        }
        // EOF: fail every in-flight request so the turn does not hang.
        {
            let mut pending = lock_or_recover(&ctx.pending);
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err("pi agent exited".into()));
            }
        }
        let _ = ctx.signals.send(TurnSignal::Eof);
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

fn emit_error(events: &crate::adapter::EventSink, turn_id: &str, message: &str) {
    let kind = crate::diag::classify_error_kind_v2(message, None, None, None, None);
    let _ = events.send(AdapterEvent::new(BerryEventPayload::ErrorOccurred {
        error: ErrorRecord {
            id: format!("err-{turn_id}"),
            kind: kind.to_string(),
            message: message.to_string(),
            scope: Some("turn".into()),
            ..Default::default()
        },
    }));
}

async fn finish_child(
    child: &mut tokio::process::Child,
    reader_handle: tokio::task::JoinHandle<()>,
) {
    crate::process::kill_child_tree(child).await;
    reader_handle.abort();
}

/// The thinking level Pi's state names (`thinkingLevel`, a level's name).
fn thinking_level_from_get_state(data: &Value) -> Option<String> {
    data.get("thinkingLevel")
        .or_else(|| data.get("thinking_level"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|level| !level.is_empty())
        .map(String::from)
}

fn model_from_get_state(data: &Value) -> Option<String> {
    data.get("model")
        .and_then(|model| get_str(model, &["id", "modelId", "model_id"]))
        .or_else(|| {
            data.get("model")
                .and_then(|model| model.as_str())
                .map(String::from)
        })
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

#[async_trait]
impl AgentAdapter for PiAdapter {
    fn name(&self) -> &'static str {
        "pi"
    }

    fn backend(&self) -> &'static str {
        "pi-rpc"
    }

    async fn steer(&self, session_id: &str, prompt: &str) -> Result<(), String> {
        let conn = lock_or_recover(&self.live_steer)
            .get(session_id)
            .cloned()
            .ok_or_else(|| "this pi session has no live running turn to steer".to_string())?;
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            conn.request("steer", json!({ "message": prompt })),
        )
        .await
        .map_err(|_| "pi steer timed out".to_string())?
        .map(|_| ())
        .map_err(|err| format!("pi steer rejected: {err}"))
    }

    async fn run_turn(
        &self,
        ctx: TurnContext,
        prompt: String,
        events: mpsc::UnboundedSender<AdapterEvent>,
    ) -> AdapterOutcome {
        self.run_pi_turn(ctx, prompt, crate::adapter::EventSink::new(events), true)
            .await
    }
}

impl PiAdapter {
    /// One Pi turn — on the session the hub keeps for this one when `resume`
    /// is set, else on a session Pi starts.
    async fn run_pi_turn(
        &self,
        ctx: TurnContext,
        prompt: String,
        events: crate::adapter::EventSink,
        resume: bool,
    ) -> AdapterOutcome {
        // What was typed, before the conversation before it and the
        // attachments' paths are put in front: a command is looked for here.
        let bare = prompt.trim().to_string();
        // Kept as it came, for a start without the session (below).
        let prompt_as_it_came = prompt.clone();
        // The prompt's attachments are named to the agent by path, before the text.
        let prompt = crate::attachments::prompt_with_references(
            &crate::history::with_history(&prompt, &ctx.history),
            &ctx.attachments,
            false,
        );
        if self.command.is_empty() {
            let message = "pi agent command is empty".to_string();
            emit_error(&events, &ctx.turn_id, &message);
            return AdapterOutcome::failed(message);
        }
        let mut spawn_args: Vec<String> = self.command[1..].to_vec();
        let operator_has_session_flag = spawn_args
            .iter()
            .any(|a| a == "--session" || a.starts_with("--session="));
        // Whether this turn asked Pi for the hub's session by itself: only
        // then can it be started again without it (a session the operator's
        // spec names stays).
        let mut session_asked = false;
        if let Some(native) = ctx
            .native_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && resume
        {
            if operator_has_session_flag {
                tracing::info!(
                    session_id = %ctx.session_id,
                    native_session_id = native,
                    "pi --session already supplied in spec; operator value kept"
                );
            } else {
                spawn_args.push("--session".to_string());
                spawn_args.push(native.to_string());
                session_asked = true;
            }
        }
        let operator_has_model_flag = spawn_args
            .iter()
            .any(|a| a == "--model" || a.starts_with("--model="));
        if let Some(model) = ctx
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            if operator_has_model_flag {
                tracing::info!(
                    session_id = %ctx.session_id,
                    model = model,
                    "pi --model already supplied in spec; operator value kept"
                );
            } else {
                spawn_args.push("--model".to_string());
                spawn_args.push(model.to_string());
            }
        }
        // The berry bridge over HTTP MCP + the extension that registers it:
        // Pi's RPC mode takes no stdio bridge. `bridge` aborts the server and
        // removes the extension file when the turn ends, on every exit path.
        let bridge_cwd = ctx
            .cwd
            .clone()
            .unwrap_or_else(|| std::path::PathBuf::from("."));
        let bridge = crate::pi_extension::PiBridge::start(
            &bridge_cwd,
            &ctx.session_id,
            ctx.tools.as_ref(),
            ctx.bot.as_ref(),
        )
        .await;
        if let Some(path) = &bridge.extension_path {
            spawn_args.push("--extension".to_string());
            spawn_args.push(path.to_string_lossy().into_owned());
        }
        let mut cmd = Command::new(&self.command[0]);
        for key in crate::child_env::secret_env_keys() {
            cmd.env_remove(key);
        }
        cmd.args(&spawn_args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        crate::worktree::apply_worktree_env(&mut cmd, ctx.worktree.as_ref());
        if let Some(url) = &bridge.url {
            cmd.env("BERRY_PI_MCP_URL", url);
        }
        if let Some(tok_path) = &bridge.token_path {
            cmd.env("BERRY_PI_MCP_TOKEN_FILE", tok_path);
        }
        if let Some(cwd) = &ctx.cwd {
            cmd.current_dir(cwd);
        }
        let _tool_transport =
            crate::tool_transport::maybe_spawn_for_turn_with_events(&ctx, Some(events.clone()));
        crate::tool_transport::attach_env(&mut cmd, &_tool_transport);
        let mut child = match crate::process::spawn_in_process_group(&mut cmd).await {
            Ok(child) => child,
            Err(err) => {
                let message = format!("failed to spawn pi agent {}: {err}", self.command.join(" "));
                emit_error(&events, &ctx.turn_id, &message);
                return AdapterOutcome::failed(message);
            }
        };
        let child_pid = child.id();
        ctx.register_child_named(child_pid, "pi");
        // Stdio was requested piped right before spawn; if a handle is somehow
        // missing, fail the turn instead of panicking the runner (L-13).
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let (Some(stdin), Some(stdout)) = (stdin, stdout) else {
            let message = "pi agent stdio was not piped".to_string();
            emit_error(&events, &ctx.turn_id, &message);
            crate::process::kill_child_tree(&mut child).await;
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
                        Ok(_) => tracing::debug!(
                            target: "berry_runner::pi",
                            "pi stderr: {}",
                            line.trim_end()
                        ),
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
        let state = Arc::new(Mutex::new({
            let mut state = PiTurnState::new(ctx.turn_id.clone());
            state.session_id = Some(ctx.session_id.clone());
            state
        }));
        let (signal_tx, mut signal_rx) = mpsc::unbounded_channel::<TurnSignal>();
        let reader_ctx = ReaderCtx {
            events: events.clone(),
            state: state.clone(),
            pending: pending.clone(),
            signals: signal_tx,
            saw_terminal: Mutex::new(false),
            session_id: ctx.session_id.clone(),
            turn_id: ctx.turn_id.clone(),
            questions: ctx.questions.clone(),
            writer: conn.writer.clone(),
        };
        let reader_handle = spawn_reader(stdout, reader_ctx);

        // 1. get_state handshake (Pi's startup ready signal; also carries model).
        let state_res =
            match tokio::time::timeout(self.request_timeout, conn.request("get_state", json!({})))
                .await
            {
                Ok(Ok(v)) => Ok(v),
                Ok(Err(e)) => Err(format!("get_state failed: {e}")),
                Err(_) => Err("get_state timed out".into()),
            };
        let state_data = match state_res {
            Ok(data) => data,
            Err(message) => {
                // Pi goes at its start when the session it was asked to
                // continue is not there: a session whose first turn wrote no
                // message leaves no session file, and Pi keeps a session only
                // once it has one. It is started once more without it — the
                // hub states the conversation before the prompt
                // (`history`), so nothing of it is lost — and the new
                // session's id is what the hub keeps from here on.
                if session_asked && message.contains("pi agent exited") {
                    tracing::info!(
                        session_id = %ctx.session_id,
                        native_session_id = ?ctx.native_session_id,
                        "pi went at its start with the session it was asked to continue; started again without it"
                    );
                    ctx.unregister_child(child_pid);
                    finish_child(&mut child, reader_handle).await;
                    return Box::pin(self.run_pi_turn(
                        ctx,
                        prompt_as_it_came,
                        events.clone(),
                        false,
                    ))
                    .await;
                }
                emit_error(&events, &ctx.turn_id, &message);
                ctx.unregister_child(child_pid);
                finish_child(&mut child, reader_handle).await;
                return AdapterOutcome::failed(message);
            }
        };
        if let Some(model) = model_from_get_state(&state_data) {
            lock_or_recover(&state).model = Some(model);
        }
        // H-08: native Pi session id from get_state (or the resumed id).
        let native_pi_id = state_data
            .get("sessionId")
            .or_else(|| state_data.get("session_id"))
            .or_else(|| state_data.get("id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| ctx.native_session_id.clone());
        if let Some(native) = native_pi_id {
            events.set_native_session_id(native);
        }

        // The thinking level the session asks for (H-12), now that Pi's state
        // is known: a level Pi does not take, or does not answer, is not
        // insisted on — Pi keeps its own, and the turn goes on.
        if let Some(level) = ctx
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .map(str::to_ascii_lowercase)
            .filter(|level| PI_THINKING_LEVELS.contains(&level.as_str()))
        {
            let asked = tokio::time::timeout(
                self.request_timeout,
                conn.request("set_thinking_level", json!({ "level": level })),
            )
            .await;
            match asked {
                Ok(Ok(_)) => {
                    tracing::debug!(level = %level, "pi: thinking level set");
                    // What took may be less than what was asked — a model
                    // whose highest is `high`, asked `max` — and Pi says so
                    // only in its state: it answers every level with success.
                    // The hub is told which one took, so that the picker
                    // shows it, as dsh's does (H-12).
                    let state = tokio::time::timeout(
                        self.request_timeout,
                        conn.request("get_state", json!({})),
                    )
                    .await;
                    if let Ok(Ok(state)) = state
                        && let Some(effective) = thinking_level_from_get_state(&state)
                        && effective != level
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
                Ok(Err(err)) => {
                    tracing::debug!(error = %err, level = %level, "pi: thinking level refused; Pi's own is kept")
                }
                Err(_) => {
                    tracing::debug!(level = %level, "pi: thinking level not answered; Pi's own is kept")
                }
            }
        }

        // `/compact`, alone or with instructions for the summary, is Pi's own
        // compaction of the session — not a prompt, as the old Web's Pi ran
        // it. Its `compaction_start` / `compaction_end` are read as any other
        // event of the session; the turn is over when Pi answers.
        if let Some(rest) = bare.strip_prefix("/compact")
            && (rest.is_empty() || rest.starts_with(char::is_whitespace))
            && ctx.attachments.is_empty()
        {
            let instructions = rest.trim();
            let request = if instructions.is_empty() {
                json!({})
            } else {
                json!({ "customInstructions": instructions })
            };
            let compacted =
                tokio::time::timeout(COMPACT_TIMEOUT, conn.request("compact", request)).await;
            let outcome = match compacted {
                Ok(Ok(_)) => {
                    let _ = events.send(AdapterEvent::new(BerryEventPayload::Notice {
                        severity: Some("info".to_string()),
                        title: None,
                        description: None,
                        message: Some("Pi compacted the conversation context.".to_string()),
                        code: None,
                        source: None,
                        data: None,
                        in_transcript: None,
                    }));
                    AdapterOutcome::completed(Some("compact".to_string()))
                }
                Ok(Err(err)) => {
                    let message = format!("Compaction failed: {err}");
                    emit_error(&events, &ctx.turn_id, &message);
                    AdapterOutcome::failed(message)
                }
                Err(_) => {
                    let message = "Compaction did not finish in time".to_string();
                    emit_error(&events, &ctx.turn_id, &message);
                    AdapterOutcome::failed(message)
                }
            };
            ctx.unregister_child(child_pid);
            finish_child(&mut child, reader_handle).await;
            return outcome;
        }

        // 2. prompt + stream until terminal (cancellable).
        struct PiSteerDropGuard {
            map: Arc<Mutex<HashMap<String, Arc<Connection>>>>,
            session_id: String,
        }
        impl Drop for PiSteerDropGuard {
            fn drop(&mut self) {
                lock_or_recover(&self.map).remove(&self.session_id);
            }
        }
        lock_or_recover(&self.live_steer).insert(ctx.session_id.clone(), conn.clone());
        let _steer_guard = PiSteerDropGuard {
            map: self.live_steer.clone(),
            session_id: ctx.session_id.clone(),
        };
        let mut prompt_fut = Box::pin(conn.request("prompt", json!({"message": prompt})));
        let mut prompt_answered = false;
        let mut cancelled = false;
        let mut exit_error: Option<String> = None;
        let mut error_already_emitted = false;
        loop {
            tokio::select! {
                biased;
                res = &mut prompt_fut, if !prompt_answered => {
                    prompt_answered = true;
                    match res {
                        Ok(_) => {
                            if lock_or_recover(&state).terminal {
                                break;
                            }
                        }
                        Err(err) => {
                            exit_error = Some(format!("prompt failed: {err}"));
                            error_already_emitted = true;
                            emit_error(
                                &events,
                                &ctx.turn_id,
                                exit_error.as_deref().unwrap_or("prompt failed"),
                            );
                            break;
                        }
                    }
                }
                signal = signal_rx.recv() => {
                    match signal {
                        Some(TurnSignal::Terminal) => {
                            if lock_or_recover(&state).terminal {
                                break;
                            }
                        }
                        Some(TurnSignal::Eof) | None => {
                            if lock_or_recover(&state).terminal {
                                break;
                            }
                            exit_error = Some(
                                "pi agent exited before the turn completed".to_string()
                            );
                            break;
                        }
                    }
                }
                _ = ctx.cancel.cancelled(), if !cancelled => {
                    cancelled = true;
                    // Pi's abort cancels the active generation; the process stays
                    // in RPC mode.
                    let _ = tokio::time::timeout(
                        self.abort_timeout,
                        conn.request("abort", json!({})),
                    )
                    .await;
                    // Wait briefly for the cancelled terminal (agent_end / turn_end).
                    if !lock_or_recover(&state).terminal {
                        let _ = tokio::time::timeout(ABORT_SETTLE_GRACE, async {
                            loop {
                                tokio::select! {
                                    biased;
                                    res = &mut prompt_fut, if !prompt_answered => {
                                        prompt_answered = true;
                                        if res.is_err() || lock_or_recover(&state).terminal {
                                            break;
                                        }
                                    }
                                    sig = signal_rx.recv() => {
                                        match sig {
                                            Some(TurnSignal::Terminal)
                                            | Some(TurnSignal::Eof)
                                            | None => break,
                                        }
                                    }
                                }
                            }
                        })
                        .await;
                    }
                    break;
                }
            }
        }

        // Settle any open streams (messages first, then thinking), then
        // terminalize projections.
        let (flush_events, projection_events) = {
            let mut st = lock_or_recover(&state);
            let streams = flush_pi_streams(&mut st);
            let projections = flush_pi_turn(&mut st);
            (streams, projections)
        };
        for event in flush_events {
            let _ = events.send(event);
        }
        for event in projection_events {
            let _ = events.send(event);
        }

        let outcome = if cancelled {
            AdapterOutcome::cancelled(Some("cancelled".into()))
        } else if let Some(message) = exit_error {
            if !error_already_emitted {
                emit_error(&events, &ctx.turn_id, &message);
            }
            AdapterOutcome::failed(message)
        } else {
            let outcome = {
                let st = lock_or_recover(&state);
                outcome_from_state(&st)
            };
            if outcome.outcome == "failed" {
                let error_emitted = lock_or_recover(&state).error_emitted;
                if !error_emitted {
                    emit_error(
                        &events,
                        &ctx.turn_id,
                        outcome.error.as_deref().unwrap_or("pi turn failed"),
                    );
                }
            }
            outcome
        };

        ctx.unregister_child(child_pid);
        finish_child(&mut child, reader_handle).await;
        outcome
    }
}

#[cfg(test)]
mod tests {
    use super::thinking_level_from_get_state;
    use serde_json::json;

    #[test]
    fn the_thinking_level_is_read_as_pi_states_it() {
        // The shape of Pi 1.11's answer to `get_state`, as read on 2026-12-28.
        let state = json!({
            "type": "response", "command": "get_state", "success": true,
            "data": {"thinkingLevel": "high", "isStreaming": false, "model": {"id": "glm-5.4"}}
        });
        assert_eq!(
            thinking_level_from_get_state(&state["data"]).as_deref(),
            Some("high")
        );
        assert_eq!(
            thinking_level_from_get_state(&json!({"thinkingLevel": "  "})),
            None,
            "a blank level is none"
        );
        assert_eq!(thinking_level_from_get_state(&json!({})), None);
        assert_eq!(
            thinking_level_from_get_state(&json!({"thinkingLevel": 3})),
            None,
            "a level is a name, not a number"
        );
    }
}
