//! Claude Code CLI adapter: `claude -p <prompt> --output-format stream-json
//! --verbose --include-partial-messages`.
//!
//! Parsing is split into a pure function `parse_claude_line` so it can be
//! unit tested with fixture lines without a real `claude` binary.
pub mod interactions;

pub mod parse;

use parse::*;
pub use parse::{
    ClaudeModelBaseline, ClaudeTurnState, ClaudeUsageBaseline, flush_claude_turn, map_tool_name,
    parse_claude_line, parse_claude_line_at,
};

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use berry_protocol::{
    BerryEventPayload, Channel, ErrorRecord, SessionCatalogRecord, SessionCommandRecord,
    SessionConfigRecord,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

use crate::adapter::{AdapterEvent, AdapterOutcome, AgentAdapter, TurnContext};

/// How long the CLI gets to exit after its `result` and a closed stdin before
/// the attempt stops reading and ends the turn anyway. On a stream-json input
/// the CLI stays up until stdin ends; once it ends the CLI exits on its own —
/// a process that will not is ended here rather than read from forever.
/// Live background work (a workflow, a background agent) is waited for
/// instead: the grace starts once that work has drained.
const POST_RESULT_EXIT_GRACE: std::time::Duration = std::time::Duration::from_secs(5);

/// After a real `result` this long must pass with nothing else said before
/// the CLI's stdin is closed.
const RESULT_QUIET_BEFORE_CLOSE: std::time::Duration = std::time::Duration::from_millis(1000);

/// A resumed process answers a queued background notification first: an
/// empty `result` (`num_turns: 0`) and then, usually within a second or two,
/// a second `system/init` for the prompt this runner wrote. That first result
/// is not the turn's end, so its quiet window is longer than a real result's
/// and a new turn frame disarms it.
const PRELIMINARY_RESULT_QUIET: std::time::Duration = std::time::Duration::from_secs(5);

/// Absolute cap after stdin closed and no live background work is left, even
/// if the CLI keeps emitting trailing frames; without this bound a CLI that
/// never exits held the attempt open (2026-12-29). It never runs while
/// background work is live: a workflow that works silently for minutes is
/// not a stuck turn.
const RESULT_SILENCE_LIMIT: std::time::Duration = std::time::Duration::from_secs(120);

/// [`RESULT_SILENCE_LIMIT`], overridable for a test through
/// `BERRY_CLAUDE_RESULT_SILENCE_MS`.
fn result_silence_limit() -> std::time::Duration {
    std::env::var("BERRY_CLAUDE_RESULT_SILENCE_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|ms| *ms > 0)
        .map(std::time::Duration::from_millis)
        .unwrap_or(RESULT_SILENCE_LIMIT)
}

/// The adapter scratch key under which Claude's cumulative-usage baseline is
/// kept in the session state (see `AdapterScratch`).
pub const CLAUDE_USAGE_BASELINE_KEY: &str = "claude.usageBaseline";

type ClaudeSteerMap =
    Arc<std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<tokio::process::ChildStdin>>>>>;

pub struct ClaudeAdapter {
    command: String,
    extra_args: Vec<String>,
    /// Where the settings files of a turn are written; unset: the runner's
    /// place for the turn's files (tests point it elsewhere).
    launch_settings_dir: Option<PathBuf>,
    /// Runner-level permission policy (`--permissions auto` answers a plain
    /// can_use_tool ask itself, as the ACP adapter does).
    permissions: crate::config::PermissionMode,
    /// Berry 2.1 (`RC-P1` P1): live `--input-format stream-json` stdin handles
    /// indexed by session id for mid-turn `steer` user message injection.
    live_steer: ClaudeSteerMap,
}

impl ClaudeAdapter {
    pub fn new(command: Option<String>) -> Self {
        let command = command
            .filter(|c| !c.trim().is_empty())
            .or_else(|| {
                std::env::var("BERRY_CLAUDE_PATH")
                    .ok()
                    .filter(|c| !c.trim().is_empty())
            })
            .unwrap_or_else(|| "claude".to_string());
        Self {
            command,
            extra_args: Vec::new(),
            launch_settings_dir: None,
            permissions: crate::config::PermissionMode::Defer,
            live_steer: Arc::new(std::sync::Mutex::new(HashMap::new())),
        }
    }

    /// The runner-level permission policy this adapter answers asks under.
    pub fn with_permission_mode(mut self, mode: crate::config::PermissionMode) -> Self {
        self.permissions = mode;
        self
    }

    /// Write the settings files of a turn into `dir` instead of the runner's
    /// place for the turn's files.
    pub fn with_launch_settings_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.launch_settings_dir = Some(dir.into());
        self
    }

    /// Where the settings files of this turn are written: this adapter's own
    /// directory, else the runner's place for the turn's files.
    fn settings_dir(&self, ctx: &TurnContext) -> PathBuf {
        self.launch_settings_dir
            .clone()
            .unwrap_or_else(|| crate::turn_files::claude_settings_dir(&ctx.turn_files_dir))
    }

    pub fn from_spec(spec: &str) -> Self {
        let spec = spec.trim();
        if spec == "claude" {
            return Self::new(None);
        }
        let rest = spec
            .strip_prefix("claude:")
            .or_else(|| spec.strip_prefix("claude "))
            .unwrap_or("")
            .trim();
        let mut args: Vec<String> = rest.split_whitespace().map(String::from).collect();
        let mut adapter = if spec.starts_with("claude:") && !args.is_empty() {
            let command = args.remove(0);
            Self {
                command,
                extra_args: args,
                launch_settings_dir: None,
                permissions: crate::config::PermissionMode::Defer,
                live_steer: Arc::new(std::sync::Mutex::new(HashMap::new())),
            }
        } else {
            let mut a = Self::new(None);
            a.extra_args = args;
            a
        };
        adapter.normalize_command();
        adapter
    }

    fn normalize_command(&mut self) {
        if self.command.trim().is_empty() {
            self.command = "claude".to_string();
        }
    }

    pub fn command(&self) -> &str {
        &self.command
    }
}

pub use crate::claude_interactions::{
    ClaudeToolPermissionRequest, build_claude_permission_record, build_claude_question_record,
    claude_allow_response, claude_deny_response, claude_question_updated_input,
    is_ask_user_question, parse_claude_tool_permission, split_claude_permission_suggestions,
};

/// Every ending without picks: drop the waiter, say the question cancelled,
/// and deny the call so the CLI reports it unanswered instead of hanging.
#[allow(clippy::too_many_arguments)]
async fn deny_claude_question(
    broker: &crate::question::QuestionBroker,
    session_id: &str,
    internal_id: &str,
    generation: u64,
    events: &crate::adapter::EventSink,
    reason: &str,
    stdin: &Arc<tokio::sync::Mutex<tokio::process::ChildStdin>>,
    native_request_id: &str,
) {
    broker
        .cancel_registration(session_id, internal_id, generation)
        .await;
    let _ = events.send(
        AdapterEvent::new(BerryEventPayload::QuestionCancelled {
            request_id: internal_id.to_string(),
            reason: Some(reason.to_string()),
        })
        .with_channel(Channel::Control),
    );
    write_claude_control_response(
        stdin,
        native_request_id,
        claude_deny_response("The user did not answer the question"),
    )
    .await;
}

async fn write_claude_control_response(
    stdin: &Arc<tokio::sync::Mutex<tokio::process::ChildStdin>>,
    request_id: &str,
    result: Value,
) {
    let frame = json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": result,
        },
    });
    let mut guard = stdin.lock().await;
    let _ = guard.write_all(format!("{frame}\n").as_bytes()).await;
    let _ = guard.flush().await;
}

async fn write_claude_control_error(
    stdin: &Arc<tokio::sync::Mutex<tokio::process::ChildStdin>>,
    request_id: &str,
    message: &str,
) {
    let frame = json!({
        "type": "control_response",
        "response": {
            "subtype": "error",
            "request_id": request_id,
            "error": message,
        },
    });
    let mut guard = stdin.lock().await;
    let _ = guard.write_all(format!("{frame}\n").as_bytes()).await;
    let _ = guard.flush().await;
}

fn emit_error(events: &crate::adapter::EventSink, turn_id: &str, message: &str) {
    let _ = events.send(AdapterEvent::new(BerryEventPayload::ErrorOccurred {
        error: ErrorRecord {
            id: format!("err-{turn_id}"),
            kind: "provider_error".into(),
            message: message.to_string(),
            ..Default::default()
        },
    }));
}

fn flush_settlements(state: &mut ClaudeTurnState, events: &crate::adapter::EventSink) {
    let mut out = Vec::new();
    state.settle_current_message(&mut out);
    for event in out {
        let _ = events.send(event);
    }
}

struct ClaudeAttempt {
    state: ClaudeTurnState,
    cancelled: bool,
    exit_status: Option<std::process::ExitStatus>,
    lines_seen: u64,
    spawn_error: Option<String>,
    capture_error: Option<String>,
}

impl ClaudeAdapter {
    /// Run one `claude` child process for a turn. `resume` adds `--resume <id>`
    /// unless the operator's extra args already select a session.
    async fn run_claude_attempt(
        &self,
        ctx: &TurnContext,
        prompt: &str,
        resume: Option<&str>,
        events: &crate::adapter::EventSink,
    ) -> ClaudeAttempt {
        let mut state = ClaudeTurnState::new(ctx.turn_id.clone());
        state.session_id = Some(ctx.session_id.clone());
        // A baseline belongs to the native session it was taken from: resuming
        // a different session starts the counters afresh.
        if let Some(scratch) = &ctx.scratch
            && let Some(value) = scratch.get(CLAUDE_USAGE_BASELINE_KEY)
            && let Ok(baseline) = serde_json::from_value::<ClaudeUsageBaseline>(value)
            && baseline.native_session_id.as_deref().is_some()
            && baseline.native_session_id.as_deref() == resume
        {
            state.usage_baseline = baseline;
        }
        // `hub.command.session_config` → `--permission-mode <mode>` on the next
        // spawn. Operator-supplied extra args carrying the flag win.
        let operator_has_permission_flag = self
            .extra_args
            .iter()
            .any(|arg| arg == "--permission-mode" || arg.starts_with("--permission-mode="));
        let permission_flag = match crate::commands::claude_cli_permission_mode(
            ctx.session_config.permission_mode.as_deref(),
            ctx.session_config.interaction_mode.as_deref(),
        ) {
            Ok(Some(mode)) => {
                if operator_has_permission_flag {
                    tracing::info!(
                        session_id = %ctx.session_id,
                        mode = mode,
                        "session_config: --permission-mode already supplied in extra args; operator value kept"
                    );
                    None
                } else {
                    Some(mode)
                }
            }
            Ok(None) => None,
            Err(reason) => {
                tracing::warn!(
                    session_id = %ctx.session_id,
                    reason = %reason,
                    "session_config: claude mode recorded but not applied"
                );
                None
            }
        };
        let operator_has_model_flag = self
            .extra_args
            .iter()
            .any(|arg| arg == "--model" || arg.starts_with("--model="));
        // With a launch plan the model is the plan's (the session's stored
        // value may name the gateway rather than the model); else what the
        // session stores.
        let model_flag = match crate::model_launch::claude_model(
            ctx.model_launch.as_ref(),
            ctx.model.as_deref(),
        )
        .map(str::trim)
        .filter(|m| !m.is_empty())
        {
            Some(model) => {
                if operator_has_model_flag {
                    tracing::info!(
                        session_id = %ctx.session_id,
                        model = model,
                        "model override already supplied in extra args; operator value kept"
                    );
                    None
                } else {
                    Some(model.to_string())
                }
            }
            None => None,
        };
        let operator_has_effort_flag = self
            .extra_args
            .iter()
            .any(|arg| arg == "--effort" || arg.starts_with("--effort="));
        let effort_flag = match crate::model_launch::claude_effort(ctx.reasoning_effort.as_deref())
        {
            Some(effort) if operator_has_effort_flag => {
                tracing::info!(
                    session_id = %ctx.session_id,
                    effort = %effort,
                    "effort already supplied in extra args; operator value kept"
                );
                None
            }
            effort => effort,
        };
        let operator_has_resume_flag = self.extra_args.iter().any(|arg| {
            matches!(
                arg.as_str(),
                "--resume" | "-r" | "--continue" | "-c" | "--fork-session"
            ) || arg.starts_with("--resume=")
        });
        let resume_flag = match resume.map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => {
                if operator_has_resume_flag {
                    tracing::info!(
                        session_id = %ctx.session_id,
                        native_session_id = id,
                        "claude resume flag already supplied in extra args; operator value kept"
                    );
                    None
                } else {
                    Some(id.to_string())
                }
            }
            None => None,
        };
        let operator_has_permission_prompt_tool = self.extra_args.iter().any(|arg| {
            arg == "--permission-prompt-tool" || arg.starts_with("--permission-prompt-tool=")
        });
        let mut cmd = Command::new(&self.command);
        for key in crate::child_env::secret_env_keys() {
            cmd.env_remove(key);
        }
        crate::worktree::apply_worktree_env(&mut cmd, ctx.worktree.as_ref());
        // Claude Code's print mode stops background tasks (workflows,
        // background agents) after its wait ceiling — 10 minutes by default —
        // and exits; the workflow then dies with the process. Keep the turn
        // (this child process) open until its background work is done: the
        // ceiling is 0 = wait indefinitely unless the operator set one.
        if std::env::var_os("CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS").is_none() {
            cmd.env("CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS", "0");
        }
        cmd.arg("-p").args([
            "--output-format",
            "stream-json",
            "--input-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
        ]);
        if !operator_has_permission_prompt_tool {
            cmd.args(["--permission-prompt-tool", "stdio"]);
        }
        if let Some(mode) = permission_flag {
            cmd.args(["--permission-mode", mode]);
        }
        // The prompt's attachments sit outside the working directory (under
        // the runner's state directory); their directory is added to the
        // session's for the turn so the agent reads them without asking.
        for dir in crate::attachments::directories(&ctx.attachments) {
            cmd.arg("--add-dir").arg(&dir);
        }
        if let Some(model) = &model_flag {
            cmd.args(["--model", model]);
        }
        if let Some(effort) = &effort_flag {
            cmd.args(["--effort", effort]);
        }
        // How the CLI reaches the session's model (E-08): through the hub's
        // relay with the session's token, or — for a gateway this machine
        // reaches itself — the machine's own settings' key. A gateway the
        // machine is to reach itself but holds no key for leaves the CLI on
        // what the machine has. The launch is given as the process
        // environment and as a settings file: Claude Code applies its own
        // settings' `env` over what it inherited, and a machine's may point
        // elsewhere.
        let launch_settings = ctx.model_launch.as_ref().and_then(|launch| {
            match crate::model_launch::claude_env(launch, ctx.relay.as_ref()) {
                Some(env) => {
                    cmd.envs(&env);
                    let dir = self.settings_dir(ctx);
                    match crate::model_launch::ClaudeLaunchSettings::write(
                        &dir,
                        crate::model_launch::claude_settings_env(launch, &env),
                    ) {
                        Ok(settings) => Some(settings),
                        Err(err) => {
                            tracing::warn!(
                                session_id = %ctx.session_id,
                                error = %err,
                                "the launch settings file could not be written; claude gets the launch as its process environment only"
                            );
                            None
                        }
                    }
                }
                None if launch.claude.is_some() => {
                    tracing::warn!(
                        session_id = %ctx.session_id,
                        "the session's gateway cannot be reached from this machine; claude runs on what it has"
                    );
                    None
                }
                None => None,
            }
        });
        // [auto-compact window] A turn without a launch plan (or whose settings file could not be
        // written) still carries the window in its environment. Claude Code applies the `env` of
        // the machine's own settings.json over what it inherited, so a machine that names its own
        // window there keeps it.
        if std::env::var_os(crate::model_launch::CLAUDE_AUTO_COMPACT_WINDOW_ENV).is_none()
            && !crate::collect::claude_settings_env()
                .contains_key(crate::model_launch::CLAUDE_AUTO_COMPACT_WINDOW_ENV)
        {
            cmd.env(
                crate::model_launch::CLAUDE_AUTO_COMPACT_WINDOW_ENV,
                crate::model_launch::CLAUDE_AUTO_COMPACT_WINDOW,
            );
        }
        if let Some(resume) = &resume_flag {
            cmd.args(["--resume", resume]);
        }
        // G-05: a bot's home chat is given its tools — this runner's MCP
        // bridge, started by the agent, calling the hub with the session's
        // own token. Without the config the turn still runs; it just has no
        // ledger and no peers.
        let bot_mcp = ctx.bot.as_ref().and_then(|bot| {
            let dir = self.settings_dir(ctx);
            let home = ctx.cwd.as_deref().map(Path::new).unwrap_or_else(|| Path::new("."));
            match crate::bot_launch::hub_url().filter(|hub| !hub.is_empty()) {
                None => {
                    tracing::warn!(
                        session_id = %ctx.session_id,
                        "the hub's address is unknown; the bot's tools are not served this turn"
                    );
                    None
                }
                Some(hub) => match crate::bot_launch::bot_mcp_config(
                    &dir,
                    bot,
                    &ctx.session_id,
                    home,
                    hub,
                ) {
                    Ok(config) => {
                        cmd.arg("--mcp-config").arg(config.path());
                        cmd.args([
                            "--allowedTools",
                            &crate::bot_launch::allowed_tools().join(","),
                        ]);
                        for (key, value) in crate::bot_launch::agent_env(bot, &ctx.session_id) {
                            cmd.env(key, value);
                        }
                        Some(config)
                    }
                    Err(err) => {
                        tracing::warn!(
                            session_id = %ctx.session_id,
                            error = %err,
                            "the bot's MCP config could not be written; the turn runs without the bot's tools"
                        );
                        None
                    }
                },
            }
        });
        // B-07: an ordinary session is given its own tools — `change_title`
        // through this runner's MCP bridge, calling the hub with a token that
        // renames the session and does nothing else — and the words that
        // point the agent to it. Without the config the turn still runs; the
        // session then keeps the title it has. An operator's own system
        // prompt (appended or whole) is left alone: theirs has the final word.
        let operator_sets_system_prompt = self.extra_args.iter().any(|arg| {
            arg == "--system-prompt"
                || arg.starts_with("--system-prompt=")
                || arg == "--append-system-prompt"
                || arg.starts_with("--append-system-prompt=")
        });
        let session_mcp = if bot_mcp.is_some() {
            None
        } else {
            ctx.tools.as_ref().and_then(|tools| {
                let dir = self.settings_dir(ctx);
                let home = ctx.cwd.as_deref().map(Path::new).unwrap_or_else(|| Path::new("."));
                match crate::bot_launch::hub_url().filter(|hub| !hub.is_empty()) {
                    None => {
                        tracing::warn!(
                            session_id = %ctx.session_id,
                            "the hub's address is unknown; the session's tools are not served this turn"
                        );
                        None
                    }
                    Some(hub) => {
                        match crate::session_tools::McpConfig::for_session(
                            &dir,
                            &ctx.session_id,
                            home,
                            hub,
                            tools,
                            "claude",
                        ) {
                            Ok(config) => {
                                cmd.arg("--mcp-config").arg(config.path());
                                // A rename and the peer / self tools never need a
                                // prompt; spawn_peer is gated (not on the list).
                                let change_title = crate::session_tools::change_title_tool();
                                let allowed =
                                    crate::session_tools::auto_allowed_tools(tools.title_tool)
                                        .join(",");
                                cmd.args(["--allowedTools", &allowed]);
                                if !operator_sets_system_prompt {
                                    cmd.arg("--append-system-prompt").arg(
                                        crate::session_tools::title_steer(
                                            &change_title,
                                            tools.title_per_turn,
                                        ),
                                    );
                                }
                                Some(config)
                            }
                            Err(err) => {
                                tracing::warn!(
                                    session_id = %ctx.session_id,
                                    error = %err,
                                    "the session's MCP config could not be written; the turn runs without its tools"
                                );
                                None
                            }
                        }
                    }
                }
            })
        };
        cmd.args(&self.extra_args);
        // Last, after the operator's args: the launch has the final word on
        // where the CLI's calls go.
        if let Some(settings) = &launch_settings {
            cmd.arg("--settings").arg(settings.path());
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if let Some(cwd) = &ctx.cwd {
            cmd.current_dir(cwd);
        }
        let _tool_transport =
            crate::tool_transport::maybe_spawn_for_turn_with_events(ctx, Some(events.clone()));
        crate::tool_transport::attach_env(&mut cmd, &_tool_transport);
        // Own process group: cancel / post-result timeout kills the CLI and
        // everything it started (tool shells, MCP servers, workflow agents)
        // together via `crate::process::spawn_in_process_group` (PGID + ETXTBSY retry).
        let mut child = match crate::process::spawn_in_process_group(&mut cmd).await {
            Ok(child) => child,
            Err(err) => {
                return ClaudeAttempt {
                    state,
                    cancelled: false,
                    exit_status: None,
                    lines_seen: 0,
                    spawn_error: Some(format!("failed to spawn claude ({}): {err}", self.command)),
                    capture_error: None,
                };
            }
        };
        let child_pid = child.id();
        ctx.register_child_named(child_pid, "claude");
        let stdout = match child.stdout.take() {
            Some(s) => s,
            None => {
                let _ = child.kill().await;
                ctx.unregister_child(child_pid);
                return ClaudeAttempt {
                    state,
                    cancelled: false,
                    exit_status: None,
                    lines_seen: 0,
                    spawn_error: None,
                    capture_error: Some("claude stdout was not captured".to_string()),
                };
            }
        };

        let mut stdin_handle = child.stdin.take().map(|stdin| {
            Arc::new(tokio::sync::Mutex::new(stdin))
                as Arc<tokio::sync::Mutex<tokio::process::ChildStdin>>
        });
        struct ClaudeSteerDropGuard {
            map: ClaudeSteerMap,
            session_id: String,
        }
        impl Drop for ClaudeSteerDropGuard {
            fn drop(&mut self) {
                self.map
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&self.session_id);
            }
        }
        let _steer_guard = if let Some(stdin) = &stdin_handle {
            self.live_steer
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(ctx.session_id.clone(), stdin.clone());
            Some(ClaudeSteerDropGuard {
                map: self.live_steer.clone(),
                session_id: ctx.session_id.clone(),
            })
        } else {
            None
        };
        if let Some(stdin) = &stdin_handle {
            // The SDK's user message (Claude Agent SDK, `query()`): content is a
            // block array, `parent_tool_use_id` is null. A bare string content is
            // taken as a plain prompt — the CLI does not run a local slash
            // command such as `/compact` from it (it answers `command_lifecycle
            // completed` and compacts nothing; 2026-12-29, the UI stayed on
            // Thinking). With the block-form content the same message starts the
            // command: `system/status compacting`, the summary request, then
            // `compact_boundary` on stdout, which this adapter already reads.
            let user_message = json!({
                "type": "user",
                "session_id": "",
                // Fresh per prompt: the CLI dedupes a resumed prompt by uuid.
                "uuid": crate::util::fresh_uuid(),
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": prompt}],
                },
                "parent_tool_use_id": null,
            });
            let mut guard = stdin.lock().await;
            if let Err(err) = guard
                .write_all(format!("{user_message}\n").as_bytes())
                .await
            {
                tracing::debug!(error = %err, "claude: writing the user message failed");
            }
            let _ = guard.flush().await;
        }
        let attempt_cancel = tokio_util::sync::CancellationToken::new();
        let control_tasks: Arc<std::sync::Mutex<Vec<tokio::task::JoinHandle<()>>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        // Native request id → the token that withdraws that one waiter. The
        // CLI sends `control_cancel_request{request_id}` when it no longer
        // waits on a `can_use_tool` ask; the waiter must end then, or a late
        // answer would be written to a request the CLI forgot.
        let request_cancels: Arc<
            std::sync::Mutex<HashMap<String, tokio_util::sync::CancellationToken>>,
        > = Arc::new(std::sync::Mutex::new(HashMap::new()));

        let mut reader = BufReader::new(stdout);
        let mut cancelled = false;
        let mut lines_seen = 0u64;
        let mut line_buf = String::new();
        // After a result, once stdin is closed and no live background work
        // is left, how long the CLI still gets to close stdout (exit) before
        // the attempt stops reading — a CLI that will not exit must not hold
        // the turn open.
        let mut post_result_deadline: Option<tokio::time::Instant> = None;
        // Absolute bound for the above, restarted whenever background work
        // drains; never runs while background work is live.
        let mut post_result_cap: Option<tokio::time::Instant> = None;
        // When an unclosed stdin is to be closed after a result stood quiet;
        // a frame that begins another turn before then disarms it.
        let mut stdin_close_at: Option<tokio::time::Instant> = None;
        // Set once the CLI's stdin was closed (the result stood quiet).
        let mut stdin_closed_at: Option<tokio::time::Instant> = None;
        // Set when a real result closed a turn: used to recognise a new turn
        // of the same process beginning before stdin was closed.
        let mut seen_result = false;
        // A result (real or the empty preliminary one) is standing and the
        // CLI waits for its next input: close stdin once answerable work has
        // drained and nothing new began.
        let mut result_awaiting_close = false;
        // Cancel may leave stdout held open by a process outside the group;
        // this bounds that wait.
        let mut cancel_deadline: Option<tokio::time::Instant> = None;
        // Set when the post-result bound passed: kill the group at once
        // instead of giving the CLI another wait window.
        let mut force_killed = false;
        loop {
            line_buf.clear();
            tokio::select! {
                _ = ctx.cancel.cancelled(), if !cancelled => {
                    cancelled = true;
                    // The CLI and its whole group (tools, MCP servers,
                    // workflow agents) end now; the reader is bounded below
                    // in case something outside the group holds stdout.
                    crate::process::kill_process_group(child_pid);
                    let _ = child.start_kill();
                    cancel_deadline = Some(
                        tokio::time::Instant::now() + std::time::Duration::from_secs(2),
                    );
                }
                res = async {
                    let deadline = [
                        stdin_close_at,
                        post_result_deadline,
                        post_result_cap,
                        cancel_deadline,
                    ]
                    .into_iter()
                    .flatten()
                    .min();
                    match deadline {
                        Some(at) => match tokio::time::timeout_at(
                            at,
                            reader.read_line(&mut line_buf),
                        )
                        .await
                        {
                            Ok(res) => res,
                            // A deadline passed: `usize::MAX` tells the loop
                            // which one it was.
                            Err(_) => Ok(usize::MAX),
                        },
                        None => reader.read_line(&mut line_buf).await,
                    }
                } => {
                    match res {
                        Ok(0) => break,
                        Ok(n) if n == usize::MAX => {
                            let now = tokio::time::Instant::now();
                            if cancel_deadline.is_some_and(|at| now + std::time::Duration::from_millis(1) >= at) {
                                tracing::warn!(
                                    session_id = %ctx.session_id,
                                    "claude: stdout stayed open after cancel; ending the turn"
                                );
                                force_killed = true;
                                break;
                            }
                            if stdin_close_at.is_some_and(|at| now + std::time::Duration::from_millis(1) >= at) {
                                // The result stood quiet: close the CLI's
                                // stdin and let it exit, or wait for live
                                // background work to drain first.
                                stdin_close_at = None;
                                stdin_handle = None;
                                stdin_closed_at = Some(now);
                                self.live_steer
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .remove(&ctx.session_id);
                                if state.has_live_background_work() {
                                    post_result_deadline = None;
                                    post_result_cap = None;
                                } else {
                                    post_result_deadline = Some(now + POST_RESULT_EXIT_GRACE);
                                    post_result_cap = Some(now + result_silence_limit());
                                }
                                continue;
                            }
                            // The post-result bound passed: stop reading and
                            // end the turn rather than wait on.
                            tracing::warn!(
                                session_id = %ctx.session_id,
                                "claude: no end after a result; ending the turn"
                            );
                            force_killed = true;
                            break;
                        }
                        Ok(_) => {
                            lines_seen += 1;
                            let trimmed = line_buf.trim();
                            let mut control = false;
                            let mut result_seen = false;
                            let mut preliminary_result = false;
                            // What a CLI process says when it begins another turn in
                            // the same process (e.g. it answers a queued background
                            // notice first): the streamed answer or a second
                            // `system/init`. Trailing harness frames after a `result`
                            // (`command_lifecycle`, `system/status`, ...) are not.
                            let mut new_turn_frame = false;
                            if trimmed.starts_with('{')
                                && let Ok(frame) = serde_json::from_str::<Value>(trimmed)
                            {
                                let frame_type = str_at(&frame, "type");
                                new_turn_frame = matches!(
                                    frame_type,
                                    Some("stream_event" | "assistant" | "user")
                                ) || (frame_type == Some("system")
                                    && str_at(&frame, "subtype") == Some("init"));
                                if frame_type == Some("control_cancel_request") {
                                    control = true;
                                    let rid = str_at(&frame, "request_id")
                                        .unwrap_or_default()
                                        .to_string();
                                    if let Some(token) = crate::util::lock_or_recover(&request_cancels)
                                        .remove(&rid)
                                    {
                                        token.cancel();
                                    }
                                } else if str_at(&frame, "type") == Some("control_request") {
                                    control = true;
                                    let request_id = str_at(&frame, "request_id")
                                        .unwrap_or_default()
                                        .to_string();
                                    if let Some(permission) =
                                        parse_claude_tool_permission(&frame)
                                    {
                                        if let Some(stdin) = stdin_handle.clone() {
                                            let request_cancel = attempt_cancel.child_token();
                                            crate::util::lock_or_recover(&request_cancels).insert(
                                                permission.request_id.clone(),
                                                request_cancel.clone(),
                                            );
                                            let handle = spawn_claude_permission(
                                                permission,
                                                ctx,
                                                events.clone(),
                                                stdin,
                                                request_cancel,
                                                self.permissions,
                                            );
                                            crate::util::lock_or_recover(&control_tasks)
                                                .push(handle);
                                        }
                                    } else if !request_id.is_empty()
                                        && let Some(stdin) = stdin_handle.clone()
                                    {
                                        let rid = request_id.clone();
                                        tokio::spawn(async move {
                                            write_claude_control_error(
                                                &stdin,
                                                &rid,
                                                "unsupported control request",
                                            )
                                            .await;
                                        });
                                    }
                                } else if str_at(&frame, "type") == Some("result") {
                                    if result_is_preliminary(&frame) {
                                        preliminary_result = true;
                                    } else {
                                        result_seen = true;
                                    }
                                }
                            }
                            // Another turn of the same process began (a second
                            // `system/init` or a streamed answer): disarm the
                            // quiet close and drop any state of the earlier
                            // turn's result. Trailing harness frames are not
                            // this and leave both standing.
                            if new_turn_frame && (stdin_close_at.is_some() || result_awaiting_close) {
                                result_awaiting_close = false;
                                stdin_close_at = None;
                                post_result_deadline = None;
                                post_result_cap = None;
                                if seen_result {
                                    seen_result = false;
                                    state.outcome = None;
                                    state.error = None;
                                }
                            }
                            if !control {
                                for ev in parse_claude_line(trimmed, &mut state) {
                                    let _ = events.send(ev);
                                }
                                if let Some(native) = state.native_session_id.clone() {
                                    events.set_native_session_id(native);
                                }
                                if state.usage_baseline_dirty {
                                    state.usage_baseline_dirty = false;
                                    if let Some(scratch) = &ctx.scratch
                                        && let Ok(value) =
                                            serde_json::to_value(&state.usage_baseline)
                                        {
                                            scratch.set(CLAUDE_USAGE_BASELINE_KEY, value);
                                        }
                                }
                            }
                            // The reply is in. On an input that stays open the CLI
                            // prints its `result` and then waits for the next
                            // message, as the SDK's long-lived process does; this
                            // runner gives a process one prompt, so its input ends
                            // here — the CLI exits once its background work is
                            // done (2026-12-29: every Claude turn stayed open
                            // until the person cancelled it). Dropping our handle
                            // does not cut off a permission answer still being
                            // written: that task holds its own clone of the pipe
                            // and closes it when done. The grace below bounds the
                            // wait for a CLI that never exits.
                            let now = tokio::time::Instant::now();
                            let live = state.has_live_background_work();
                            if result_seen {
                                seen_result = true;
                                result_awaiting_close = true;
                            } else if preliminary_result && stdin_handle.is_some() {
                                // The empty result of an answered background
                                // notice: wait briefly for the real turn's
                                // `system/init`, then close like a result.
                                result_awaiting_close = true;
                            }
                            if result_awaiting_close {
                                if stdin_handle.is_some() {
                                    if !live && stdin_close_at.is_none() {
                                        let quiet = if seen_result {
                                            RESULT_QUIET_BEFORE_CLOSE
                                        } else {
                                            PRELIMINARY_RESULT_QUIET
                                        };
                                        stdin_close_at = Some(now + quiet);
                                    }
                                } else if stdin_closed_at.is_none() {
                                    stdin_closed_at = Some(now);
                                }
                            }
                            // A result is standing and background work has now
                            // drained (or a new result arrived after stdin was
                            // closed): start the quiet close when there is
                            // still an input to close.
                            if result_awaiting_close
                                && stdin_handle.is_some()
                                && stdin_close_at.is_none()
                                && stdin_closed_at.is_none()
                                && !live
                            {
                                let quiet = if seen_result {
                                    RESULT_QUIET_BEFORE_CLOSE
                                } else {
                                    PRELIMINARY_RESULT_QUIET
                                };
                                stdin_close_at = Some(now + quiet);
                            }
                            // Once stdin is closed and no background work is
                            // live, a CLI that will not exit is bounded. While
                            // background work is live (a workflow may work
                            // silently for minutes), there is no bound: the
                            // process must live until that work drains.
                            if stdin_closed_at.is_some() && !live && result_awaiting_close {
                                post_result_deadline = Some(now + POST_RESULT_EXIT_GRACE);
                                if post_result_cap.is_none() {
                                    post_result_cap = Some(now + result_silence_limit());
                                }
                            } else if live || !result_awaiting_close {
                                post_result_deadline = None;
                                post_result_cap = None;
                            }
                        }
                        Err(err) => {
                            tracing::warn!(error = %err, "claude: stdout read error");
                            break;
                        }
                    }
                }
            }
        }
        attempt_cancel.cancel();
        let handles: Vec<tokio::task::JoinHandle<()>> = {
            let mut guard = crate::util::lock_or_recover(&control_tasks);
            guard.drain(..).collect()
        };
        for mut handle in handles {
            if tokio::time::timeout(Duration::from_millis(300), &mut handle)
                .await
                .is_err()
            {
                handle.abort();
            }
        }
        if force_killed || cancelled {
            // End the whole group at once; waiting another 5s on a CLI the
            // timers already gave up on only delays the turn's end.
            crate::process::kill_process_group(child_pid);
            let _ = child.start_kill();
        }
        if ctx.cancel.is_cancelled() {
            cancelled = true;
        }
        let wait_for = if force_killed || cancelled {
            Duration::from_secs(1)
        } else {
            Duration::from_secs(5)
        };
        let exit_status = match tokio::time::timeout(wait_for, child.wait()).await {
            Ok(Ok(status)) => Some(status),
            _ => {
                crate::process::kill_process_group(child_pid);
                let _ = child.start_kill();
                let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
                None
            }
        };
        ctx.unregister_child(child_pid);
        // The agent is gone: the files that held the session's tokens go.
        drop((bot_mcp, session_mcp));
        ClaudeAttempt {
            state,
            cancelled,
            exit_status,
            lines_seen,
            spawn_error: None,
            capture_error: None,
        }
    }
}

#[async_trait]
impl AgentAdapter for ClaudeAdapter {
    fn name(&self) -> &'static str {
        "claude"
    }

    fn backend(&self) -> &'static str {
        "claude-stream-json"
    }

    async fn steer(&self, session_id: &str, prompt: &str) -> Result<(), String> {
        let stdin = self
            .live_steer
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(session_id)
            .cloned()
            .ok_or_else(|| "this claude session has no live stdin channel to steer".to_string())?;
        let user_message = json!({
            "type": "user",
            "session_id": "",
            "uuid": crate::util::fresh_uuid(),
            "message": {
                "role": "user",
                "content": [{"type": "text", "text": prompt}],
            },
            "parent_tool_use_id": null,
        });
        let mut guard = tokio::time::timeout(Duration::from_secs(5), stdin.lock())
            .await
            .map_err(|_| "claude steer timed out acquiring stdin".to_string())?;
        guard
            .write_all(format!("{user_message}\n").as_bytes())
            .await
            .map_err(|err| format!("claude steer write failed: {err}"))?;
        guard
            .flush()
            .await
            .map_err(|err| format!("claude steer flush failed: {err}"))
    }

    async fn run_turn(
        &self,
        ctx: TurnContext,
        prompt: String,
        events: mpsc::UnboundedSender<AdapterEvent>,
    ) -> AdapterOutcome {
        let events = crate::adapter::EventSink::new(events);
        // The conversation kept for the agent comes first, then its
        // attachments named by path, then the text.
        let prompt = crate::history::with_history(&prompt, &ctx.history);
        let prompt = crate::attachments::prompt_with_references(&prompt, &ctx.attachments, false);
        let resume_id = ctx
            .native_session_id
            .clone()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let mut attempt = self
            .run_claude_attempt(&ctx, &prompt, resume_id.as_deref(), &events)
            .await;
        if let Some(id) = resume_id.as_deref() {
            let failed_to_start = attempt.spawn_error.is_none()
                && attempt.capture_error.is_none()
                && !attempt.cancelled
                && attempt.lines_seen == 0
                && !attempt
                    .exit_status
                    .as_ref()
                    .map(|status| status.success())
                    .unwrap_or(false);
            if failed_to_start {
                tracing::warn!(
                    session_id = %ctx.session_id,
                    native_session_id = id,
                    "claude --resume produced no output and failed; retrying with a fresh session"
                );
                attempt = self.run_claude_attempt(&ctx, &prompt, None, &events).await;
            }
        }
        let ClaudeAttempt {
            mut state,
            cancelled,
            exit_status,
            spawn_error,
            capture_error,
            ..
        } = attempt;
        if let Some(message) = spawn_error.or(capture_error) {
            emit_error(&events, &ctx.turn_id, &message);
            return AdapterOutcome::failed(message);
        }

        flush_settlements(&mut state, &events);
        for event in flush_claude_turn(&mut state) {
            let _ = events.send(event);
        }

        if cancelled {
            return AdapterOutcome {
                outcome: "cancelled".into(),
                stop_reason: Some("cancelled".into()),
                num_turns: state.num_turns,
                error: None,
            };
        }

        match state.outcome.as_deref() {
            Some("failed") => AdapterOutcome {
                outcome: "failed".into(),
                stop_reason: state.stop_reason.clone(),
                num_turns: state.num_turns,
                error: Some(
                    state
                        .error
                        .clone()
                        .unwrap_or_else(|| "claude turn failed".to_string()),
                ),
            },
            Some(_) => AdapterOutcome {
                outcome: "completed".into(),
                stop_reason: state.stop_reason.clone(),
                num_turns: state.num_turns,
                error: None,
            },
            None => {
                let ok = exit_status.as_ref().map(|s| s.success()).unwrap_or(false);
                if ok {
                    AdapterOutcome {
                        outcome: "completed".into(),
                        stop_reason: state.stop_reason.clone(),
                        num_turns: state.num_turns,
                        error: None,
                    }
                } else {
                    let message = match &exit_status {
                        Some(status) => format!("claude exited with {status}"),
                        None => "claude did not exit cleanly".to_string(),
                    };
                    emit_error(&events, &ctx.turn_id, &message);
                    AdapterOutcome {
                        outcome: "failed".into(),
                        stop_reason: state.stop_reason.clone(),
                        num_turns: state.num_turns,
                        error: Some(message),
                    }
                }
            }
        }
    }
}

/// Serialize a JSON-RPC style result for tests / diagnostics.
pub fn result_json(outcome: &str, stop_reason: Option<&str>) -> Value {
    json!({"outcome": outcome, "stopReason": stop_reason})
}

#[cfg(test)]
mod context_tests {
    use super::call_context_tokens;
    use serde_json::json;

    #[test]
    fn a_call_is_its_uncached_input_plus_the_cache_it_read_or_wrote() {
        let usage = json!({"input_tokens": 12, "cache_read_input_tokens": 5, "cache_creation_input_tokens": 3});
        assert_eq!(call_context_tokens(Some(&usage)), Some(20));
    }

    #[test]
    fn a_fully_cached_call_still_has_a_context() {
        // A fully cached call reports an uncached input of about a hundred
        // tokens; on its own that reads as an almost empty context.
        let usage = json!({"input_tokens": 0, "cache_read_input_tokens": 40_000, "cache_creation_input_tokens": 0});
        assert_eq!(call_context_tokens(Some(&usage)), Some(40_000));
    }

    #[test]
    fn a_call_whose_every_figure_is_zero_measured_nothing() {
        // Migrated assistant rows carry usage {0, 0, 0, 0}; attached as a
        // measurement, the last one made the status bar read "0% · 0 / 960k".
        let usage = json!({"input_tokens": 0, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0});
        assert_eq!(call_context_tokens(Some(&usage)), None);
        assert_eq!(call_context_tokens(Some(&json!("12"))), None);
        assert_eq!(call_context_tokens(None), None);
    }
}
