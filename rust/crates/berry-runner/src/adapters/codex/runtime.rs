use super::*;

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

/// The berry MCP bridge as Codex `-c mcp_servers.berry.*` config overrides.
/// The app-server reads the same `-c` overrides the CLI does, so the bridge
/// rides along without taking over the user's `CODEX_HOME` (auth and model
/// stay theirs). The local tools (`skill_lookup`, `display_image`) are always
/// served and auto-approved (benign); when the hub gave the session its token,
/// the bridge env carries it so the peer / self tools reach the hub too.
/// `change_title` is Claude's — `BERRY_TITLE_TOOL=0` suppresses it here.
pub(super) fn mcp_bridge_config_args(
    cwd: &str,
    session_id: &str,
    tools: Option<&berry_protocol::SessionTools>,
    bot: Option<&berry_protocol::BotLaunch>,
) -> Vec<String> {
    let Ok(exe) = std::env::current_exe() else {
        return Vec::new();
    };
    if !exe.is_absolute() {
        return Vec::new();
    }
    let server = crate::session_tools::MCP_SERVER;
    let command = toml_basic_string(&exe.to_string_lossy());
    let mut bridge_args = vec!["mcp-bridge", "--cwd", cwd, "--session", session_id];
    if let Some(bot) = bot {
        bridge_args.push("--bot");
        bridge_args.push(&bot.id);
    }
    let args = bridge_args
        .iter()
        .map(|arg| toml_string(arg))
        .collect::<Vec<_>>()
        .join(",");
    let mut out = vec![
        "-c".to_string(),
        format!("mcp_servers.{server}.command={command}"),
        "-c".to_string(),
        format!("mcp_servers.{server}.args=[{args}]"),
        "-c".to_string(),
        format!("mcp_servers.{server}.tools.skill_lookup.approval_mode=\"auto\""),
        "-c".to_string(),
        format!("mcp_servers.{server}.tools.skill_list.approval_mode=\"auto\""),
        "-c".to_string(),
        format!("mcp_servers.{server}.env.BERRY_AGENT=\"codex\""),
    ];
    // P0 S-02 (A-02) / Berry 2.2 `2.2-W2-01`: derive Codex approval modes
    // from the single `berry-tools` catalog instead of a second hand list.
    let ordered: Vec<&'static berry_tools::ToolSpec> = if bot.is_some() {
        berry_tools::specs_in_order(berry_tools::BOT_TOOL_ORDER)
    } else {
        let mut specs = berry_tools::specs_in_order(berry_tools::CORE_LOCAL_TOOL_ORDER);
        specs.extend(berry_tools::specs_in_order(berry_tools::SESSION_TOOL_ORDER));
        specs
    };
    let kind = if bot.is_some() {
        berry_tools::SessionKind::BotHome
    } else {
        berry_tools::SessionKind::Ordinary
    };
    for spec in &ordered {
        if spec.approval_for(kind) == berry_tools::ApprovalPolicy::Auto {
            // change_title is Claude's; skill_lookup/skill_list are emitted above.
            if spec.name == berry_tools::names::CHANGE_TITLE
                || spec.name == berry_tools::names::SKILL_LOOKUP
                || spec.name == berry_tools::names::SKILL_LIST
            {
                continue;
            }
            out.push("-c".to_string());
            out.push(format!(
                "mcp_servers.{server}.tools.{}.approval_mode=\"auto\"",
                spec.name
            ));
        }
    }
    if bot.is_none() {
        for spec in &ordered {
            if matches!(
                spec.approval_for(kind),
                berry_tools::ApprovalPolicy::Prompt
                    | berry_tools::ApprovalPolicy::HubEnforcedPrompt
            ) {
                out.push("-c".to_string());
                out.push(format!(
                    "mcp_servers.{server}.tools.{}.approval_mode=\"approve\"",
                    spec.name
                ));
            }
        }
    }
    if let Some(hub) = crate::bot_launch::hub_url().filter(|hub| !hub.is_empty()) {
        let hub: &str = hub;
        let mut env: Vec<(&str, &str)> =
            vec![("BERRY_API_URL", hub), ("BERRY_SESSION_ID", session_id)];
        let mut has_secret_token = false;
        if let Some(bot) = bot {
            env.push(("BERRY_BOT_ID", &bot.id));
            env.push(("BERRY_BOT_NAME", &bot.name));
            has_secret_token = !bot.tool_token.is_empty();
        } else if let Some(tools) = tools {
            has_secret_token = !tools.tool_token.is_empty();
            env.push((
                "BERRY_TITLE_PER_TURN",
                if tools.title_per_turn { "1" } else { "0" },
            ));
            env.push(("BERRY_TITLE_TOOL", if tools.title_tool { "1" } else { "0" }));
        }
        for (key, value) in env {
            out.push("-c".to_string());
            out.push(format!(
                "mcp_servers.{server}.env.{key}={}",
                toml_basic_string(value)
            ));
        }
        // P1 A-07 (S-10): never place `BERRY_SESSION_TOKEN` on CLI argv
        // (visible via `ps`); forward it via `env_vars` from the child process env.
        if has_secret_token {
            out.push("-c".to_string());
            out.push(format!(
                "mcp_servers.{server}.env_vars=[\"BERRY_SESSION_TOKEN\"]"
            ));
        }
    }
    out
}

/// A TOML basic string: quoted, with backslashes, quotes and control
/// characters escaped.
pub(super) fn toml_basic_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04X}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// A TOML string: a literal string (single quotes) when the value has no
/// single quote or control character — no escaping, no shell mangling —
/// else a basic string.
pub(super) fn toml_string(value: &str) -> String {
    if !value.contains('\'') && !value.chars().any(|c| (c as u32) < 0x20) {
        format!("'{value}'")
    } else {
        toml_basic_string(value)
    }
}

#[async_trait]
impl AgentAdapter for CodexAdapter {
    fn name(&self) -> &'static str {
        "codex"
    }

    fn backend(&self) -> &'static str {
        "codex-app-server"
    }

    async fn steer(&self, session_id: &str, prompt: &str) -> Result<(), String> {
        let (conn, thread_id, turn_id) = {
            let guard = lock_or_recover(&self.live_steer);
            let entry = guard.get(session_id).ok_or_else(|| {
                "this codex session has no live running turn to steer".to_string()
            })?;
            let turn_id = lock_or_recover(&entry.state).native_turn_id.clone();
            (entry.conn.clone(), entry.thread_id.clone(), turn_id)
        };
        let mut params = json!({
            "threadId": thread_id,
            "input": [{ "type": "text", "text": prompt }],
        });
        if let Some(tid) = turn_id {
            params["expectedTurnId"] = json!(tid);
        }
        tokio::time::timeout(Duration::from_secs(5), conn.request("turn/steer", params))
            .await
            .map_err(|_| "codex turn/steer timed out".to_string())?
            .map(|_| ())
            .map_err(|err| format!("codex turn/steer rejected: {err}"))
    }

    async fn run_turn(
        &self,
        ctx: TurnContext,
        prompt: String,
        events: mpsc::UnboundedSender<AdapterEvent>,
    ) -> AdapterOutcome {
        let events = crate::adapter::EventSink::new(events);
        // What was typed, before the conversation before it and the
        // attachments' paths are put in front: a command is looked for here.
        let bare = prompt.trim().to_string();
        // The prompt's attachments are named to the agent by path, before the text.
        let prompt = crate::attachments::prompt_with_references(
            &crate::history::with_history(&prompt, &ctx.history),
            &ctx.attachments,
            false,
        );
        if self.command.is_empty() {
            let message = "codex app-server command is empty".to_string();
            emit_error(&events, &ctx.turn_id, &message);
            return AdapterOutcome::failed(message);
        }
        // The berry bridge rides along as `-c mcp_servers.berry.*` overrides
        // after `app-server`, so every Codex session can look up skills and
        // show images without the user's CODEX_HOME being touched.
        let mut argv = self.command.clone();
        let cwd = ctx
            .cwd
            .as_deref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| ".".to_string());
        argv.extend(mcp_bridge_config_args(
            &cwd,
            &ctx.session_id,
            ctx.tools.as_ref(),
            ctx.bot.as_ref(),
        ));
        let codex_relay = crate::codex_launch::build_codex_injection(
            ctx.model_launch.as_ref(),
            ctx.relay.as_ref(),
        );
        // On a managed gateway the session's model is the picker value
        // `src_xxx:model`; Codex must send the real upstream model, not that.
        let relay_turn_model =
            crate::codex_launch::effective_model(codex_relay.as_ref(), ctx.model.as_deref())
                .map(str::to_string);
        let mut cmd = Command::new(&argv[0]);
        for key in crate::child_env::secret_env_keys() {
            cmd.env_remove(key);
        }
        cmd.args(&argv[1..])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        crate::worktree::apply_worktree_env(&mut cmd, ctx.worktree.as_ref());
        if let Some(inj) = &codex_relay {
            cmd.envs(&inj.env);
        }
        // P1 A-07 (S-10): supply session/bot MCP token only through process
        // environment (matched by `mcp_servers.berry.env_vars`), never argv.
        if let Some(token) = ctx
            .bot
            .as_ref()
            .map(|b| b.tool_token.as_str())
            .or_else(|| ctx.tools.as_ref().map(|t| t.tool_token.as_str()))
            .filter(|t| !t.is_empty())
        {
            cmd.env("BERRY_SESSION_TOKEN", token);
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
                let message = format!(
                    "failed to spawn codex app-server {}: {err}",
                    self.command.join(" ")
                );
                emit_error(&events, &ctx.turn_id, &message);
                return AdapterOutcome::failed(message);
            }
        };
        let child_pid = child.id();
        ctx.register_child_named(child_pid, "codex");
        // Stdio was requested piped right before spawn; if a handle is somehow
        // missing, fail the turn instead of panicking the runner (L-13).
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let (Some(stdin), Some(stdout)) = (stdin, stdout) else {
            let message = "codex app-server stdio was not piped".to_string();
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
                            target: "berry_runner::codex",
                            "codex stderr: {}",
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
            let mut state = CodexTurnState::new(ctx.turn_id.clone());
            state.session_id = Some(ctx.session_id.clone());
            // H-12: seed the effective model so collaborationMode mapping works
            // even when thread/start does not echo it back.
            state.model = relay_turn_model.clone();
            state
        }));
        let (signal_tx, mut signal_rx) = mpsc::unbounded_channel::<TurnSignal>();
        // Child of the turn cancel token: cancelling it locally when the turn
        // ends wakes any question waiter still parked on the broker.
        let question_cancel = ctx.cancel.child_token();
        let question_tasks: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>> =
            Arc::new(Mutex::new(Vec::new()));
        let reader_ctx = ReaderCtx {
            conn: conn.clone(),
            events: events.clone(),
            state: state.clone(),
            pending: pending.clone(),
            signals: signal_tx,
            saw_terminal: Mutex::new(false),
            session_id: ctx.session_id.clone(),
            turn_id: ctx.turn_id.clone(),
            questions: ctx.questions.clone(),
            permissions: ctx.permissions.clone(),
            question_timeout: self.question_timeout,
            question_cancel: question_cancel.clone(),
            question_tasks: question_tasks.clone(),
            cwd: ctx.cwd.clone(),
            session_permission_mode: ctx.session_config.permission_mode.clone(),
            permission_timeout: self.permission_timeout,
        };
        let reader_handle = spawn_reader(stdout, reader_ctx);

        // 1. initialize -> response -> `initialized` notification
        let init_params = json!({
            "clientInfo": {
                "name": "berry-bot-codex-client",
                "title": "Berry Runner",
                "version": env!("CARGO_PKG_VERSION"),
            },
            "capabilities": {"experimentalApi": true}
        });
        let init_res = match tokio::time::timeout(
            self.request_timeout,
            conn.request("initialize", init_params),
        )
        .await
        {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(e)) => Err(format!("initialize failed: {e}")),
            Err(_) => Err("initialize timed out".into()),
        };
        if let Err(message) = init_res {
            emit_error(&events, &ctx.turn_id, &message);
            shutdown_questions(&question_cancel, &question_tasks).await;
            ctx.unregister_child(child_pid);
            finish_child(&mut child, reader_handle).await;
            return AdapterOutcome::failed(message);
        }
        conn.notify("initialized", None);

        // 2. thread/start
        let cwd = ctx
            .cwd
            .as_ref()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| ".".to_string());
        if let Some(mode) = ctx.session_config.permission_mode.as_deref() {
            match crate::commands::codex_sandbox_for_permission_mode(mode) {
                Some(config) => tracing::info!(
                    session_id = %ctx.session_id,
                    permission_mode = mode,
                    sandbox = config.sandbox,
                    "session_config: codex sandbox mapped for thread/start"
                ),
                None => tracing::warn!(
                    session_id = %ctx.session_id,
                    permission_mode = mode,
                    "session_config: codex has no sandbox mapping for permissionMode; recorded only"
                ),
            }
        }
        let mut thread_params = crate::commands::codex_thread_start_params(
            &cwd,
            ctx.session_config.permission_mode.as_deref(),
        );
        if let Some(model) = relay_turn_model.as_deref() {
            thread_params["model"] = json!(model);
        }
        if let Some(inj) = &codex_relay {
            crate::codex_launch::apply_to_thread_params(&mut thread_params, inj);
        }
        fn apply_thread_result(
            result: &Value,
            state: &Arc<Mutex<CodexTurnState>>,
        ) -> Option<String> {
            let thread_id = result
                .get("thread")
                .and_then(|t| get_str(t, &["id", "threadId", "thread_id"]))
                .or_else(|| get_str(result, &["threadId", "thread_id"]));
            if let Some(thread_id) = &thread_id {
                let mut st = lock_or_recover(state);
                st.thread_id = Some(thread_id.clone());
                if let Some(model) = get_str(result, &["model"]) {
                    st.model = Some(model);
                }
            }
            thread_id
        }
        let mut thread_id: Option<String> = None;
        // 2a. H-08 resume: `thread/resume {threadId, ...threadParams}` when a
        // native thread id was persisted; any failure falls back to
        // `thread/start` with a warning.
        if let Some(native) = ctx
            .native_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let mut resume_params = thread_params.clone();
            resume_params["threadId"] = json!(native);
            match tokio::time::timeout(
                self.request_timeout,
                conn.request("thread/resume", resume_params),
            )
            .await
            {
                Ok(Ok(result)) => {
                    thread_id =
                        apply_thread_result(&result, &state).or_else(|| Some(native.to_string()));
                    tracing::info!(
                        session_id = %ctx.session_id,
                        native_thread_id = ?thread_id,
                        "codex thread/resume resumed native thread"
                    );
                }
                Ok(Err(err)) => tracing::warn!(
                    session_id = %ctx.session_id,
                    native_thread_id = native,
                    error = %err,
                    "codex thread/resume failed; falling back to thread/start"
                ),
                Err(_) => tracing::warn!(
                    session_id = %ctx.session_id,
                    native_thread_id = native,
                    "codex thread/resume timed out; falling back to thread/start"
                ),
            }
        }
        if thread_id.is_none() {
            let thread_res = match tokio::time::timeout(
                self.request_timeout,
                conn.request("thread/start", thread_params),
            )
            .await
            {
                Ok(Ok(v)) => Ok(v),
                Ok(Err(e)) => Err(format!("thread/start failed: {e}")),
                Err(_) => Err("thread/start timed out".into()),
            };
            match thread_res {
                Ok(result) => thread_id = apply_thread_result(&result, &state),
                Err(message) => {
                    emit_error(&events, &ctx.turn_id, &message);
                    shutdown_questions(&question_cancel, &question_tasks).await;
                    ctx.unregister_child(child_pid);
                    finish_child(&mut child, reader_handle).await;
                    return AdapterOutcome::failed(message);
                }
            }
        }
        let Some(thread_id) = thread_id else {
            let message = "thread/start returned no thread.id".to_string();
            emit_error(&events, &ctx.turn_id, &message);
            shutdown_questions(&question_cancel, &question_tasks).await;
            ctx.unregister_child(child_pid);
            finish_child(&mut child, reader_handle).await;
            return AdapterOutcome::failed(message);
        };
        // H-08: subsequent events carry the native thread id.
        events.set_native_session_id(thread_id.clone());

        // 2b. Replay the runner-tracked goal (`hub.command.goal`) on the fresh
        // thread when the app-server supports `thread/goal/set`. Best effort:
        // a method-not-found / feature-disabled error is logged and the goal
        // stays tracked locally.
        if let Some(goal) = ctx.goal.as_ref() {
            match crate::commands::codex_goal_set_params(&thread_id, goal) {
                Some(goal_params) => {
                    match tokio::time::timeout(
                        self.request_timeout,
                        conn.request("thread/goal/set", goal_params),
                    )
                    .await
                    {
                        Ok(Ok(_)) => tracing::info!(
                            session_id = %ctx.session_id,
                            objective = %goal.objective,
                            status = ?goal.status,
                            "goal: codex thread/goal/set accepted"
                        ),
                        Ok(Err(err)) => tracing::warn!(
                            session_id = %ctx.session_id,
                            error = %err,
                            "goal: codex thread/goal/set failed; goal tracked locally only"
                        ),
                        Err(_) => tracing::warn!(
                            session_id = %ctx.session_id,
                            "goal: codex thread/goal/set timed out; goal tracked locally only"
                        ),
                    }
                }
                None => tracing::debug!(
                    session_id = %ctx.session_id,
                    status = ?goal.status,
                    "goal: tracked goal has no native codex mapping for this status"
                ),
            }
        }

        // 3. turn/start + wait for terminal notification (cancellable)
        let mut turn_params = json!({
            "threadId": thread_id,
            "cwd": cwd,
            "input": [{"type": "text", "text": prompt}],
            "clientUserMessageId": ctx.turn_id,
        });
        if let Some(model) = relay_turn_model.as_deref() {
            turn_params["model"] = json!(model);
        }
        if let Some(tier) = ctx
            .session_config
            .service_tier
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            turn_params["serviceTier"] = json!(tier);
        }
        if let Some(personality) = ctx
            .session_config
            .personality
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            turn_params["personality"] = json!(personality);
        }
        if let Some(dev_inst) = ctx
            .session_config
            .developer_instructions
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            turn_params["developerInstructions"] = json!(dev_inst);
        }
        if let Some(effort) = ctx
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|e| !e.is_empty())
        {
            turn_params["effort"] = json!(effort);
        }
        if let Some(mode) = ctx.session_config.permission_mode.as_deref()
            && let Some(policy) = crate::commands::codex_turn_sandbox_policy(mode)
        {
            turn_params["sandboxPolicy"] = policy;
        }
        match crate::commands::codex_collaboration_mode(
            ctx.session_config.interaction_mode.as_deref(),
        ) {
            Ok(Some(mode)) => {
                let model = lock_or_recover(&state).model.clone();
                match model {
                    Some(model) => {
                        turn_params["collaborationMode"] =
                            crate::commands::codex_collaboration_mode_params_with_instructions(
                                mode,
                                &model,
                                ctx.session_config.developer_instructions.as_deref(),
                            );
                        tracing::info!(
                            session_id = %ctx.session_id,
                            collaboration_mode = mode,
                            model = %model,
                            "session_config: codex collaborationMode applied at turn/start"
                        );
                    }
                    None => tracing::warn!(
                        session_id = %ctx.session_id,
                        "session_config: interactionMode plan needs a resolved model; collaborationMode not applied"
                    ),
                }
            }
            Ok(None) => {}
            Err(reason) => tracing::warn!(
                session_id = %ctx.session_id,
                reason = %reason,
                "session_config: codex interactionMode not applied"
            ),
        }
        // `/compact` alone is Codex's own compaction of the thread, not a
        // prompt (as the old Web's Codex ran it): `thread/compact/start`, over
        // when it answers — `thread/compacted` has said what it came to.
        let compacting = bare == "/compact" && ctx.attachments.is_empty();
        if compacting {
            lock_or_recover(&state).compacting = true;
        }
        let mut compact_deadline: Option<tokio::time::Instant> = None;
        let mut turn_fut = Box::pin(if compacting {
            conn.request("thread/compact/start", json!({ "threadId": thread_id }))
        } else {
            conn.request("turn/start", turn_params)
        });
        let mut turn_start_answered = false;
        struct CodexSteerDropGuard {
            map: Arc<Mutex<HashMap<String, CodexLiveSteer>>>,
            session_id: String,
        }
        impl Drop for CodexSteerDropGuard {
            fn drop(&mut self) {
                lock_or_recover(&self.map).remove(&self.session_id);
            }
        }
        let _steer_guard = if !compacting {
            lock_or_recover(&self.live_steer).insert(
                ctx.session_id.clone(),
                CodexLiveSteer {
                    conn: conn.clone(),
                    thread_id: thread_id.clone(),
                    state: state.clone(),
                },
            );
            Some(CodexSteerDropGuard {
                map: self.live_steer.clone(),
                session_id: ctx.session_id.clone(),
            })
        } else {
            None
        };
        let mut cancelled = false;
        let mut exit_error: Option<String> = None;
        loop {
            tokio::select! {
                biased;
                res = &mut turn_fut, if !turn_start_answered => {
                    turn_start_answered = true;
                    match res {
                        Ok(result) => {
                            {
                                let mut st = lock_or_recover(&state);
                                if st.native_turn_id.is_none()
                                    && let Some(turn_id) =
                                        turn_id_from_start_result(&result)
                                {
                                    st.native_turn_id = Some(turn_id);
                                }
                            }
                            if compacting {
                                // `thread/compact/start` answers before the
                                // `contextCompaction` item / `thread/compacted`
                                // notification: wait for that terminal signal
                                // (bounded so a silent server cannot hang us).
                                compact_deadline = Some(
                                    tokio::time::Instant::now() + Duration::from_secs(300),
                                );
                            }
                            if lock_or_recover(&state).terminal {
                                break;
                            }
                        }
                        Err(err) => {
                            let message = if compacting {
                                format!("thread/compact/start failed: {err}")
                            } else {
                                format!("turn/start failed: {err}")
                            };
                            emit_error(&events, &ctx.turn_id, &message);
                            shutdown_questions(&question_cancel, &question_tasks).await;
                            ctx.unregister_child(child_pid);
            finish_child(&mut child, reader_handle).await;
                            return AdapterOutcome::failed(message);
                        }
                    }
                }
                _ = tokio::time::sleep_until(
                    compact_deadline.unwrap_or_else(tokio::time::Instant::now)
                ), if compact_deadline.is_some() => {
                    if lock_or_recover(&state).terminal {
                        break;
                    }
                    let message =
                        "codex compact produced no completion notification in 300s".to_string();
                    emit_error(&events, &ctx.turn_id, &message);
                    shutdown_questions(&question_cancel, &question_tasks).await;
                    ctx.unregister_child(child_pid);
                    finish_child(&mut child, reader_handle).await;
                    return AdapterOutcome::failed(message);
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
                                "codex app-server exited before the turn completed".to_string()
                            );
                            break;
                        }
                    }
                }
                _ = ctx.cancel.cancelled(), if !cancelled => {
                    cancelled = true;
                    let (thread_id, mut turn_id) = {
                        let st = lock_or_recover(&state);
                        (st.thread_id.clone(), st.native_turn_id.clone())
                    };
                    if turn_id.is_none() && !turn_start_answered {
                        // Give a still-pending turn/start a brief chance to name
                        // the turn (and the `turn/started` notification a moment
                        // to arrive) before interrupting.
                        let deadline =
                            tokio::time::Instant::now() + Duration::from_millis(200);
                        while turn_id.is_none()
                            && tokio::time::Instant::now() < deadline
                        {
                            tokio::select! {
                                biased;
                                res = &mut turn_fut => {
                                    if let Ok(result) = res {
                                        turn_id = turn_id_from_start_result(&result);
                                    }
                                    break;
                                }
                                _ = tokio::time::sleep(Duration::from_millis(10)) => {
                                    turn_id = lock_or_recover(&state).native_turn_id.clone();
                                }
                            }
                        }
                        if turn_id.is_none() {
                            turn_id = lock_or_recover(&state).native_turn_id.clone();
                        }
                    }
                    if let (Some(thread_id), Some(turn_id)) = (thread_id, turn_id) {
                        let _ = tokio::time::timeout(
                            Duration::from_secs(1),
                            conn.request(
                                "turn/interrupt",
                                json!({"threadId": thread_id, "turnId": turn_id}),
                            ),
                        )
                        .await;
                    }
                    // Wait briefly for the interrupted turn/completed notification.
                    if !lock_or_recover(&state).terminal {
                        let _ = tokio::time::timeout(Duration::from_secs(1), async {
                            match signal_rx.recv().await {
                                Some(TurnSignal::Terminal)
                                | Some(TurnSignal::Eof)
                                | None => {}
                            }
                        })
                        .await;
                    }
                    break;
                }
            }
        }

        // Wake any question waiter still parked on the broker and let its task
        // emit the final question.* event before streams settle.
        shutdown_questions(&question_cancel, &question_tasks).await;

        // Settle any open streams (message first, then thinking), then
        // terminalize agent-side projections.
        let (flush_events, projection_events) = {
            let mut st = lock_or_recover(&state);
            let streams = flush_codex_streams(&mut st);
            let projections = flush_codex_turn(&mut st);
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
            emit_error(&events, &ctx.turn_id, &message);
            AdapterOutcome::failed(message)
        } else {
            let outcome = {
                let st = lock_or_recover(&state);
                outcome_from_state(&st)
            };
            if outcome.outcome == "failed"
                && outcome.error.as_deref() == Some("codex turn ended without an outcome")
            {
                emit_error(&events, &ctx.turn_id, "codex turn ended without an outcome");
            }
            outcome
        };

        ctx.unregister_child(child_pid);
        finish_child(&mut child, reader_handle).await;
        outcome
    }
}
