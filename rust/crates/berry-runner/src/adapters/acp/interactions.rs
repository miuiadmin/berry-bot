use super::*;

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
pub(super) struct LiveStream {
    /// The attempt whose snapshots feed the stream open now, and what they
    /// showed.
    pub(super) attempt: Option<LiveAttempt>,
    /// What was said of the stream's text (reasoning) while no attempt is on
    /// hand.
    pub(super) said_text: String,
    pub(super) said_thinking: String,
    /// When the attempt on hand ended committed: its committed chunks are on
    /// the ACP wire, and snapshots of other attempts wait for them (see
    /// [`LiveStream::holding`]) — a settled stream must not be paired with
    /// the wrong attempt.
    pub(super) end_at: Option<std::time::Instant>,
    /// Whether the wire committed a text (its reasoning) in the stream open
    /// now.
    pub(super) text_committed: bool,
    pub(super) thinking_committed: bool,
    /// Attempts that are over; a late snapshot of theirs is dropped.
    pub(super) closed: Vec<String>,
    /// What the previous stream settled before a boundary; a snapshot that
    /// trails the wire by a whole step starts from here instead of replaying
    /// it on the next stream id.
    pub(super) settled_text: String,
    pub(super) settled_thinking: String,
    /// The turn is over: the bridge's late frames say nothing.
    pub(super) over: bool,
    /// How many streams before this one closed within the turn.
    pub(super) segment: u32,
}

#[derive(Default)]
pub(super) struct LiveAttempt {
    pub(super) id: String,
    /// What was said of the attempt, cumulative — by its snapshots and by its
    /// committed chunks alike.
    pub(super) text_shown: String,
    pub(super) thinking_shown: String,
    /// This attempt is a late preview of text already settled before a
    /// boundary: it adds nothing and its committed end settles at once.
    pub(super) late: bool,
}

/// How long snapshots of other attempts wait for the on-hand attempt's
/// committed chunks: they follow within moments, and a turn must not lose its
/// live stream over chunks that never come.
pub(super) const COMMIT_WAIT: Duration = Duration::from_secs(30);

impl LiveStream {
    /// Whether snapshots of another attempt wait: the one on hand ended
    /// committed and its committed text is not on hand yet — no longer than
    /// [`COMMIT_WAIT`].
    pub(super) fn holding(&self, now: std::time::Instant) -> bool {
        self.end_at
            .is_some_and(|since| now.duration_since(since) < COMMIT_WAIT)
            && !self.text_committed
    }

    /// The attempt on hand is over: nothing more of it is live.
    pub(super) fn settle(&mut self) {
        self.closed
            .extend(self.attempt.take().map(|attempt| attempt.id));
        self.end_at = None;
    }

    /// What was said of the stream's text (`reasoning`) so far — with the
    /// attempt on hand when there is one, so that it outlives a boundary;
    /// else of the stream open now.
    pub(super) fn shown(&mut self, reasoning: bool) -> &mut String {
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
    pub(super) fn settle_committed(&mut self) {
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
pub(super) fn reconcile(said: &mut String, text: &str) -> String {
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
pub(super) fn suffix_prefix_overlap(base: &str, next: &str) -> usize {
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
pub(super) fn mcp_servers_for(flavor: Option<&'static str>, cwd: &str, ctx: &TurnContext) -> Value {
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

pub(super) fn id_key(id: &Value) -> String {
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

pub(super) fn emit_error(events: &crate::adapter::EventSink, turn_id: &str, message: &str) {
    let kind = crate::diag::classify_error_kind_v2(message, None, None, None, None);
    let _ = events.send(AdapterEvent::new(BerryEventPayload::ErrorOccurred {
        error: berry_protocol::ErrorRecord {
            id: format!("err-{turn_id}"),
            kind: kind.to_string(),
            message: message.to_string(),
            scope: Some("turn".to_string()),
            ..Default::default()
        },
    }));
}

/// What `session/prompt` is given: the text, with every attachment named by
/// path before it — and, when the agent says it takes images, each inline
/// image after it as a content block, which is then not named a second time.
pub(super) fn prompt_content(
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

/// Update a waiting `job_output` tool with live output from the DSH job
/// registry. Returns the `ToolOutput` event to emit when a tool matched.
pub(super) fn apply_job_output(
    state: &mut AcpTurnState,
    job_id: &str,
    call_id: Option<&str>,
    text: &str,
) -> Option<AdapterEvent> {
    let target = call_id
        .filter(|id| {
            state
                .tools
                .get(*id)
                .is_some_and(|record| !record.status.is_terminal())
        })
        .map(str::to_string)
        .or_else(|| {
            state.tools.iter().find_map(|(id, record)| {
                if record.status.is_terminal() {
                    return None;
                }
                let input = record.input.as_ref()?;
                let wanted = input
                    .get("job_id")
                    .or_else(|| input.get("jobId"))
                    .or_else(|| input.get("jobID"))
                    .and_then(Value::as_str)?;
                (wanted == job_id).then(|| id.clone())
            })
        })?;
    let mut record = state.tools.get(&target).cloned()?;
    record.output = Some(json!([{ "type": "text", "text": text }]));
    record.output_offset = Some(text.chars().count() as u64);
    state.tools.insert(target.clone(), record.clone());
    Some(
        AdapterEvent::new(BerryEventPayload::ToolOutput { tool: record })
            .with_item(target)
            .with_native_type("dsh/job-output"),
    )
}

/// Say something in the session that is neither the agent's nor a failure of
/// the turn — a setting that could not be applied, for instance.
pub(super) fn emit_notice(events: &crate::adapter::EventSink, message: &str) {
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
pub(super) async fn set_dsh_effort(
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

pub(super) struct ReaderCtx {
    pub(super) conn: Arc<Connection>,
    pub(super) events: crate::adapter::EventSink,
    pub(super) state: Arc<Mutex<AcpTurnState>>,
    pub(super) pending: PendingMap,
    pub(super) permission_mode: PermissionMode,
    pub(super) permissions: Option<Arc<PermissionBroker>>,
    pub(super) permission_timeout: Duration,
    /// Cancelled when the turn is over (or the parent turn token fires), so
    /// pending permission waiters wake up and answer the agent.
    pub(super) permission_cancel: CancellationToken,
    pub(super) questions: Option<Arc<QuestionBroker>>,
    pub(super) question_timeout: Duration,
    /// Child of the turn token: wakes pending question waiters when the turn
    /// ends or is cancelled.
    pub(super) question_cancel: CancellationToken,
    /// Adapter/flavor name (`acp`, `dsh`, `cursor`, ...) used as subagent
    /// driver attribution.
    pub(super) agent_name: &'static str,
    /// Set while the agent is resuming a session it had: what it replays of
    /// the transcript then is history, not this turn's doing.
    pub(super) receiving_history: Arc<AtomicBool>,
    /// Session cwd for resolving relative paths in permission rules/valve.
    pub(super) cwd: Option<std::path::PathBuf>,
    /// Session permission mode recorded with/checked against rules.
    pub(super) session_permission_mode: Option<String>,
}

pub(super) async fn handle_frame(frame: Value, ctx: &ReaderCtx) {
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

pub(super) async fn handle_reverse_request(
    method: &str,
    id: Value,
    params: Option<&Value>,
    ctx: &ReaderCtx,
) {
    if method == "session/request_permission" {
        handle_permission(id, params, ctx).await;
    } else if let Some(kind) = question_method(method) {
        handle_question(kind, id, params, ctx).await;
    } else if super::cursor_ext::handle_cursor_reverse_request(method, id.clone(), params, ctx)
        .await
    {
        // Handled by Cursor ACP reverse-request extension (`RC-M4`).
    } else {
        ctx.conn.send_value(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {"code": -32601, "message": "method not supported"}
        }));
    }
}

/// How a deferred permission wait ended.
pub(super) enum WaitOutcome {
    Decision(Result<PermissionDecision, oneshot::error::RecvError>),
    Cancelled,
    Timeout,
}

pub(super) fn decision_reason(payload: Option<&Value>) -> String {
    payload
        .and_then(|p| p.get("reason"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("cancelled")
        .to_string()
}

pub(super) fn build_permission_record(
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

pub(super) async fn handle_permission(id: Value, params: Option<&Value>, ctx: &ReaderCtx) {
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
pub(super) enum QuestionMethod {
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

pub(super) fn question_method(method: &str) -> Option<QuestionMethod> {
    match method {
        "elicitation/create" => Some(QuestionMethod::Elicitation),
        "cursor/ask_question" => Some(QuestionMethod::CursorAskQuestion),
        _ => None,
    }
}

pub(super) fn first_nonempty_str<'a>(obj: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(value) = obj.get(*key).and_then(Value::as_str)
            && !value.trim().is_empty()
        {
            return Some(value);
        }
    }
    None
}

pub(super) fn build_question_record(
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
pub(super) fn question_answer_response(
    method: QuestionMethod,
    params: &Value,
    answers: &Value,
) -> Value {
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
pub(super) fn question_cancel_response(method: QuestionMethod, outcome: &str) -> Value {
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
pub(super) enum QuestionWait {
    Decision(Result<QuestionDecision, oneshot::error::RecvError>),
    Cancelled,
    Timeout,
}

pub(super) async fn handle_question(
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

use crate::acp_parse::*;

pub(super) fn acp_workflow_background_events(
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

pub(super) fn acp_tool_start_events(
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

pub(super) fn acp_tool_terminal_events(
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
