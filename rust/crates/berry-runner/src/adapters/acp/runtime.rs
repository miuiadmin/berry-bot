use super::*;

/// A dsh process kept alive after a completed turn, so the next prompt of the
/// same session reuses its ACP connection and loaded session instead of
/// spawning node+dsh and replaying the session log through `session/resume`.
/// Everything persists: reader and forwarder tasks, the two sidecar bridges,
/// the model overlay file, and a turn state that is reset per turn.
pub(super) struct WarmProcess {
    pub(super) session_id: String,
    pub(super) native_session_id: String,
    pub(super) child: tokio::process::Child,
    pub(super) child_pid: Option<u32>,
    pub(super) processes: Option<Arc<crate::process::ProcessTracker>>,
    pub(super) conn: Arc<Connection>,
    pub(super) state: Arc<Mutex<AcpTurnState>>,
    pub(super) events: EventSink,
    pub(super) target: Arc<Mutex<crate::adapter::EventRedirect>>,
    pub(super) reader_handle: tokio::task::JoinHandle<()>,
    pub(super) _bridges: Option<crate::dsh_bridges::DshBridges>,
    /// Berry 2.1 (`RC-L1`): keep the Unix tool transport socket alive for the
    /// full lifetime of a warm `dsh` process instead of unlinking it after the
    /// first turn returns.
    pub(super) _tool_transport: Option<crate::tool_transport::ToolTransportHandle>,
    pub(super) init_value: Value,
    pub(super) new_value: Value,
    pub(super) close_supported: bool,
    pub(super) permission_cancel: CancellationToken,
    pub(super) question_cancel: CancellationToken,
    /// Shared live turn id for the dsh question bridge and `ToolTransport`.
    pub(super) question_turn_id: Arc<Mutex<String>>,
    pub(super) fingerprint: String,
    pub(super) last_used: std::time::Instant,
}

impl Drop for WarmProcess {
    fn drop(&mut self) {
        self.permission_cancel.cancel();
        self.question_cancel.cancel();
        if let Ok(mut target) = self.target.lock() {
            target.clear();
        }
        crate::process::kill_process_group(self.child_pid);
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
    pub(super) fn warm_fingerprint(&self, ctx: &TurnContext) -> String {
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
        // Berry 2.1 (`RC-P10`): include on-disk binary & plugin mtime/size so
        // upgrading `dsh` or local plugins retires stale warm processes.
        let disk_fp = self
            .command
            .first()
            .map(|bin| crate::util::disk_binary_fingerprint(bin))
            .unwrap_or_default();
        format!(
            "{}|{}|{}|{}|{}|{}|{}|{}",
            self.flavor.unwrap_or(""),
            ctx.session_config.permission_mode.as_deref().unwrap_or(""),
            ctx.cwd
                .as_ref()
                .map(|path| path.to_string_lossy().to_string())
                .unwrap_or_default(),
            launch,
            relay,
            bot,
            tools,
            disk_fp
        )
    }

    /// Drop warm processes whose idle time is up. Cheap enough to run as any
    /// turn starts (not only a dsh turn), so abandoned processes and their
    /// bridge servers do not linger when a session is never prompted again.
    pub(super) fn sweep_warm(&self) {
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
    pub(super) fn take_warm(&self, ctx: &TurnContext, fingerprint: &str) -> Option<WarmProcess> {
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
        let mut warm = map.remove(&ctx.session_id)?;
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
    pub(super) fn store_warm(&self, warm: WarmProcess) {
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
        // Berry 2.1 (`2.1-W1-04`): schedule a background idle reaper so a warm
        // DSH child process is retired on time even if no new turn ever arrives.
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let warm_map = Arc::clone(&self.warm);
            handle.spawn(async move {
                tokio::time::sleep(WARM_IDLE).await;
                let now = std::time::Instant::now();
                let expired: Vec<WarmProcess> = {
                    let mut map = lock_or_recover(&warm_map);
                    let ids: Vec<String> = map
                        .iter()
                        .filter(|(_, w)| now.duration_since(w.last_used) >= WARM_IDLE)
                        .map(|(id, _)| id.clone())
                        .collect();
                    ids.into_iter().filter_map(|id| map.remove(&id)).collect()
                };
                for warm in expired {
                    retire_warm(warm);
                }
            });
        }
    }

    /// Continue the session on its warm dsh process: attach this turn's
    /// event sink, reset the per-turn state and drive the prompt.
    pub(super) async fn run_warm_turn(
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
            Some("berry") => "berry-acp",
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
            let outcome = self
                .run_warm_turn(ctx.clone(), prompt.clone(), turn_sink.clone(), warm)
                .await;
            let transient = outcome.outcome != "completed"
                && !ctx.cancel.is_cancelled()
                && outcome.error.as_deref().is_some_and(|m| {
                    let l = m.to_ascii_lowercase();
                    l.contains("stdin is closed")
                        || l.contains("process closed")
                        || l.contains("broken pipe")
                        || l.contains("reader closed")
                });
            if !transient {
                return outcome;
            }
            tracing::warn!(session_id = %ctx.session_id, "warm dsh process failed transiently; retrying once on fresh process");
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
        for key in crate::child_env::secret_env_keys() {
            cmd.env_remove(key);
        }
        cmd.args(&self.command[1..])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        crate::worktree::apply_worktree_env(&mut cmd, ctx.worktree.as_ref());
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
        let _tool_transport = crate::tool_transport::maybe_spawn_for_turn_with_events_and_turn_id(
            &ctx,
            Some(events.clone()),
            question_turn_id.clone(),
        );
        crate::tool_transport::attach_env(&mut cmd, &_tool_transport);
        let mut child = match crate::process::spawn_in_process_group(&mut cmd).await {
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
        // Berry 2.1 (`RC-M14`): run ACP `authenticate` handshake when the agent
        // advertises an automatic auth method (e.g. `cursor_login`).
        super::cursor_ext::maybe_authenticate_acp(&conn, &init_value, &ctx.cancel).await;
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
                _tool_transport,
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
pub(super) async fn start_request(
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
#[allow(clippy::too_many_arguments)]
pub(super) async fn drive_acp_prompt(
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
    let (
        turn_end_kind,
        turn_end_code,
        turn_end_message,
        turn_end_abort,
        turn_end_status,
        turn_end_retry_after_ms,
        turn_end_request_id,
    ) = {
        let st = lock_or_recover(state);
        (
            st.turn_end_kind.clone(),
            st.turn_end_code.clone(),
            st.turn_end_message.clone(),
            st.turn_end_abort.clone(),
            st.turn_end_status,
            st.turn_end_retry_after_ms,
            st.turn_end_request_id.clone(),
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
                            kind: crate::diag::classify_error_kind_v2(
                                &message,
                                turn_end_code.as_deref(),
                                turn_end_status,
                                turn_end_code.as_deref(),
                                Some("dsh"),
                            )
                            .to_string(),
                            message: message.clone(),
                            code: turn_end_code.clone(),
                            retryable: Some(false),
                            source: Some("dsh".to_string()),
                            http_status_code: turn_end_status,
                            native_code: turn_end_code.clone(),
                            native_origin: turn_end_code.clone(),
                            retry_after_ms: turn_end_retry_after_ms,
                            native_info: turn_end_request_id
                                .as_ref()
                                .map(|id| serde_json::json!({ "requestId": id })),
                            phase: Some("generating_text".into()),
                            scope: Some("turn".to_string()),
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
                    Some("blocked") => {
                        status_events::blocked_outcome(events, &ctx.turn_id, turn_end_code.clone())
                    }
                    Some("interrupted") => status_events::interrupted_outcome(events),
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
                        kind: crate::diag::classify_error_kind_v2(
                            &text,
                            code.as_deref(),
                            turn_end_status,
                            code.as_deref(),
                            Some("dsh"),
                        )
                        .to_string(),
                        message: text.clone(),
                        code: code.clone(),
                        retryable: Some(false),
                        source: Some("dsh".to_string()),
                        http_status_code: turn_end_status,
                        origin: code.clone(),
                        native_code: code.clone(),
                        native_origin: code.clone(),
                        retry_after_ms: turn_end_retry_after_ms,
                        native_info: turn_end_request_id
                            .as_ref()
                            .map(|id| serde_json::json!({ "requestId": id })),
                        scope: Some("turn".to_string()),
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
pub(super) const RESUME_TIMEOUT: Duration = Duration::from_secs(300);

/// Release a durable session for the next process: `session/close` where the
/// agent offers it (dsh drains what it still runs and releases the session).
pub(super) async fn close_session(conn: &Connection, session_id: &str, close_supported: bool) {
    close_session_with_timeout(conn, session_id, close_supported, Duration::from_secs(15)).await;
}

pub(super) async fn close_session_with_timeout(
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

pub(super) async fn finish_child(
    child: &mut tokio::process::Child,
    reader_handle: tokio::task::JoinHandle<()>,
) {
    crate::process::kill_child_tree(child).await;
    reader_handle.abort();
}
