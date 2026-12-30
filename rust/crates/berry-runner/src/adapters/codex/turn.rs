use super::*;

// ---------------------------------------------------------------------------
// Reverse-request approval bridge
// ---------------------------------------------------------------------------

/// Codex server→client approval requests handled through the shared
/// [`PermissionBroker`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodexApprovalMethod {
    CommandExecution,
    FileChange,
    Permissions,
}

pub fn codex_approval_method(method: &str) -> Option<CodexApprovalMethod> {
    match method {
        "item/commandExecution/requestApproval" => Some(CodexApprovalMethod::CommandExecution),
        "item/fileChange/requestApproval" => Some(CodexApprovalMethod::FileChange),
        "item/permissions/requestApproval" => Some(CodexApprovalMethod::Permissions),
        _ => None,
    }
}

/// How a deferred approval wait ended.
pub(super) enum ApprovalWait {
    Decision(Result<PermissionDecision, oneshot::error::RecvError>),
    Cancelled,
    Timeout,
}

pub(super) fn approval_option(option_id: &str, name: &str, kind: &str) -> PermissionOption {
    PermissionOption {
        option_id: option_id.to_string(),
        name: name.to_string(),
        kind: kind.to_string(),
        description: None,
    }
}

pub(super) fn valid_execpolicy_amendment(value: &Value) -> bool {
    value.as_array().is_some_and(|items| {
        !items.is_empty() && items.iter().all(|entry| entry.as_str().is_some())
    })
}

pub(super) fn valid_single_network_amendment(value: &Value) -> bool {
    let Some(items) = value.as_array() else {
        return false;
    };
    items.len() == 1 && valid_network_amendment(&items[0])
}

pub(super) fn valid_network_amendment(value: &Value) -> bool {
    let Some(action) = value.get("action").and_then(Value::as_str) else {
        return false;
    };
    let Some(host) = value.get("host").and_then(Value::as_str) else {
        return false;
    };
    matches!(action, "allow" | "deny") && !host.trim().is_empty()
}

/// Build the unified `permission.requested` record for a Codex approval
/// request. Option ids are stable, protocol-neutral names mapped back to the
/// Codex decision union by [`codex_approval_response`].
pub fn build_codex_permission_record(
    method: CodexApprovalMethod,
    request_id: String,
    session_id: String,
    turn_id: String,
    params: &Value,
) -> PermissionRequestRecord {
    let item_id = get_str(params, &["itemId", "item_id"]);
    let reason = get_str(params, &["reason"]);
    match method {
        CodexApprovalMethod::CommandExecution => {
            let command = get_str(params, &["command"]);
            let cwd = get_str(params, &["cwd"]);
            let approval_id = get_str(params, &["approvalId", "approval_id"]);
            let command_actions = params
                .get("commandActions")
                .or_else(|| params.get("command_actions"))
                .cloned();
            let network_approval_context = params
                .get("networkApprovalContext")
                .or_else(|| params.get("network_approval_context"))
                .cloned();
            let mut options = vec![
                approval_option("accept", "Allow once", "allow_once"),
                approval_option(
                    "accept_for_session",
                    "Allow for this session",
                    "allow_always",
                ),
            ];
            // `accept_for_session` stays the first `allow_always` option, so a
            // client that picks the first session-allow choice never grants an
            // execpolicy/network amendment the person was not shown.
            if params
                .get("proposedExecpolicyAmendment")
                .or_else(|| params.get("proposed_execpolicy_amendment"))
                .is_some_and(valid_execpolicy_amendment)
            {
                options.push(approval_option(
                    "accept_with_execpolicy_amendment",
                    "Allow similar commands (apply execpolicy amendment)",
                    "allow_always",
                ));
            }
            if params
                .get("proposedNetworkPolicyAmendments")
                .or_else(|| params.get("proposed_network_policy_amendments"))
                .is_some_and(valid_single_network_amendment)
            {
                options.push(approval_option(
                    "apply_network_policy_amendment",
                    "Allow this network host (apply network policy amendment)",
                    "allow_always",
                ));
            }
            options.push(approval_option("decline", "Deny", "reject_once"));
            options.push(approval_option("cancel", "Cancel", "reject_always"));
            let title = match get_str(params, &["kind"]).as_deref() {
                Some("writeStdin") => "Send input to running command".to_string(),
                Some("humanCommand") => "Run command".to_string(),
                _ => "Run command".to_string(),
            };
            PermissionRequestRecord {
                request_id,
                session_id: Some(session_id),
                turn_id: Some(turn_id),
                tool_call_id: item_id,
                kind: Some("approval".to_string()),
                title: Some(title),
                description: reason.clone(),
                input: Some(json!({
                    "kind": params.get("kind").cloned().unwrap_or(Value::Null),
                    "command": command,
                    "cwd": cwd,
                    "reason": reason,
                    "commandActions": command_actions,
                    "networkApprovalContext": network_approval_context,
                    "proposedExecpolicyAmendment": params
                        .get("proposedExecpolicyAmendment")
                        .or_else(|| params.get("proposed_execpolicy_amendment"))
                        .cloned()
                        .unwrap_or(Value::Null),
                    "proposedNetworkPolicyAmendments": params
                        .get("proposedNetworkPolicyAmendments")
                        .or_else(|| params.get("proposed_network_policy_amendments"))
                        .cloned()
                        .unwrap_or(Value::Null),
                    "startedAtMs": params.get("startedAtMs").or_else(|| params.get("started_at_ms")).cloned().unwrap_or(Value::Null),
                })),
                options,
                approval_id,
                environment_id: get_str(params, &["environmentId", "environment_id"]),
                command_actions,
                network_approval_context,
                proposed_policy_amendments: Some(json!({
                    "execpolicyAmendment": params.get("proposedExecpolicyAmendment").cloned().unwrap_or(Value::Null),
                    "networkPolicyAmendments": params.get("proposedNetworkPolicyAmendments").cloned().unwrap_or(Value::Null),
                })),
                native_request_ref: Some("item/commandExecution/requestApproval".to_string()),
                ..Default::default()
            }
        }
        CodexApprovalMethod::FileChange => PermissionRequestRecord {
            request_id,
            session_id: Some(session_id),
            turn_id: Some(turn_id),
            tool_call_id: item_id,
            kind: Some("approval".to_string()),
            title: Some("Apply file changes".to_string()),
            description: reason.clone(),
            input: Some(json!({
                "reason": reason,
                "grantRoot": params.get("grantRoot").or_else(|| params.get("grant_root")).cloned().unwrap_or(Value::Null),
                "startedAtMs": params.get("startedAtMs").or_else(|| params.get("started_at_ms")).cloned().unwrap_or(Value::Null),
            })),
            options: vec![
                approval_option("accept", "Apply once", "allow_once"),
                approval_option(
                    "accept_for_session",
                    "Apply for this session",
                    "allow_always",
                ),
                approval_option("decline", "Deny", "reject_once"),
                approval_option("cancel", "Cancel", "reject_always"),
            ],
            native_request_ref: Some("item/fileChange/requestApproval".to_string()),
            ..Default::default()
        },
        CodexApprovalMethod::Permissions => {
            let permissions = params
                .get("permissions")
                .cloned()
                .unwrap_or_else(|| json!({}));
            PermissionRequestRecord {
                request_id,
                session_id: Some(session_id),
                turn_id: Some(turn_id),
                tool_call_id: item_id,
                kind: Some("approval".to_string()),
                title: Some("Grant permissions".to_string()),
                description: reason.clone(),
                input: Some(json!({
                    "permissions": permissions,
                    "cwd": params.get("cwd").cloned().unwrap_or(Value::Null),
                    "reason": reason,
                    "startedAtMs": params.get("startedAtMs").or_else(|| params.get("started_at_ms")).cloned().unwrap_or(Value::Null),
                })),
                options: vec![
                    approval_option("accept_turn", "Allow for this turn", "allow_once"),
                    approval_option("accept_session", "Allow for this session", "allow_always"),
                    approval_option("decline", "Deny", "reject_once"),
                    approval_option("cancel", "Cancel", "reject_always"),
                ],
                environment_id: get_str(params, &["environmentId", "environment_id"]),
                permissions: Some(permissions),
                native_request_ref: Some("item/permissions/requestApproval".to_string()),
                ..Default::default()
            }
        }
    }
}

/// Map a chosen option id back to the Codex JSON-RPC `result` payload.
/// `None` (cancelled/timeout) maps to the protocol's cancel decision.
pub fn codex_approval_response(
    method: CodexApprovalMethod,
    option_id: Option<&str>,
    params: &Value,
) -> Value {
    let chosen = option_id.unwrap_or("cancel");
    match method {
        CodexApprovalMethod::CommandExecution => {
            let decision = match chosen {
                "accept" => json!("accept"),
                "accept_for_session" => json!("acceptForSession"),
                "accept_with_execpolicy_amendment" => {
                    let amendment = params
                        .get("proposedExecpolicyAmendment")
                        .or_else(|| params.get("proposed_execpolicy_amendment"));
                    if amendment.is_some_and(valid_execpolicy_amendment) {
                        json!({"acceptWithExecpolicyAmendment": {"execpolicy_amendment": amendment.cloned().unwrap_or(Value::Null)}})
                    } else {
                        // Missing/invalid amendment: fall back to a once-only accept.
                        json!("accept")
                    }
                }
                "apply_network_policy_amendment" => {
                    let amendments = params
                        .get("proposedNetworkPolicyAmendments")
                        .or_else(|| params.get("proposed_network_policy_amendments"));
                    if amendments.is_some_and(valid_single_network_amendment) {
                        let first = amendments
                            .and_then(Value::as_array)
                            .and_then(|items| items.first())
                            .cloned()
                            .unwrap_or(Value::Null);
                        json!({"applyNetworkPolicyAmendment": {"network_policy_amendment": first}})
                    } else {
                        json!("accept")
                    }
                }
                "decline" => json!("decline"),
                _ => json!("cancel"),
            };
            json!({"decision": decision})
        }
        CodexApprovalMethod::FileChange => {
            let decision = match chosen {
                "accept" => "accept",
                "accept_for_session" => "acceptForSession",
                "decline" => "decline",
                _ => "cancel",
            };
            json!({"decision": decision})
        }
        CodexApprovalMethod::Permissions => {
            let requested = params
                .get("permissions")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match chosen {
                "accept_turn" => {
                    json!({"permissions": requested, "scope": "turn"})
                }
                "accept_session" => {
                    json!({"permissions": requested, "scope": "session"})
                }
                _ => json!({"permissions": {}, "scope": "turn"}),
            }
        }
    }
}

pub(super) fn codex_permission_requested_event(record: PermissionRequestRecord) -> AdapterEvent {
    let item = record.request_id.clone();
    AdapterEvent::new(BerryEventPayload::PermissionRequested { request: record })
        .with_item(item)
        .with_channel(Channel::Control)
        .with_native_type("server_request/approval")
}

pub(super) fn codex_permission_resolved_event(
    request_id: String,
    option_id: Option<String>,
    outcome: &str,
) -> AdapterEvent {
    AdapterEvent::new(BerryEventPayload::PermissionResolved {
        request_id,
        option_id,
        outcome: outcome.to_string(),
        resolved_by: Some("client".to_string()),
    })
    .with_channel(Channel::Control)
}

pub(super) fn codex_permission_cancelled_event(request_id: String, reason: &str) -> AdapterEvent {
    AdapterEvent::new(BerryEventPayload::PermissionCancelled {
        request_id,
        reason: Some(reason.to_string()),
    })
    .with_channel(Channel::Control)
}

pub(super) async fn handle_codex_approval(
    method: CodexApprovalMethod,
    id: Value,
    params: Value,
    ctx: &ReaderCtx,
) {
    let request_id = format!("perm-{}", id_key(&id));
    let record = build_codex_permission_record(
        method,
        request_id.clone(),
        ctx.session_id.clone(),
        ctx.turn_id.clone(),
        &params,
    );
    let Some(broker) = ctx.permissions.clone() else {
        let _ = ctx.events.send(codex_permission_requested_event(record));
        let _ = ctx
            .events
            .send(codex_permission_cancelled_event(request_id, "unavailable"));
        ctx.conn.send_value(json!({
            "id": id,
            "result": codex_approval_response(method, None, &params)
        }));
        return;
    };
    // An "always allow" the person gave this session earlier answers it,
    // unless the sensitive-path valve guards it: answered as the once-option
    // Codex knows, said as resolved by the rule, and not asked at all.
    let rule_cwd = ctx.cwd.clone();
    let rule_mode = ctx.session_permission_mode.clone();
    let rule_context = crate::permission_rules::PermissionRuleContext {
        cwd: rule_cwd.as_deref(),
        mode: rule_mode.as_deref(),
    };
    if broker.rule_allows_with(
        &ctx.session_id,
        &rule_context,
        record.title.as_deref(),
        record.input.as_ref(),
    ) {
        let once = record
            .options
            .iter()
            .find(|option| option.kind == "allow_once")
            .map(|option| option.option_id.clone())
            .unwrap_or_else(|| "accept".to_string());
        let _ = ctx.events.send(
            AdapterEvent::new(BerryEventPayload::PermissionResolved {
                request_id: request_id.clone(),
                option_id: Some(once.clone()),
                outcome: "selected".to_string(),
                resolved_by: Some("rule".to_string()),
            })
            .with_channel(Channel::Control)
            .with_native_type("server_request/approval"),
        );
        ctx.conn.send_value(json!({
            "id": id,
            "result": codex_approval_response(method, Some(&once), &params)
        }));
        return;
    }
    // What the request was about, and which of its options mean "always".
    // Amendment options (execpolicy/network policy) are one-shot grants of a
    // specific proposed change, never a session command rule.
    let requested = (record.title.clone(), record.input.clone());
    let offered: Vec<String> = record
        .options
        .iter()
        .map(|option| option.option_id.clone())
        .collect();
    let always: Vec<String> = record
        .options
        .iter()
        .filter(|option| {
            option.kind == "allow_always"
                && !matches!(
                    option.option_id.as_str(),
                    "accept_with_execpolicy_amendment" | "apply_network_policy_amendment"
                )
        })
        .map(|option| option.option_id.clone())
        .collect();
    let registration = broker
        .register(ctx.session_id.clone(), request_id.clone())
        .await;
    let _ = ctx.events.send(codex_permission_requested_event(record));

    let conn = ctx.conn.clone();
    let events = ctx.events.clone();
    let cancel = ctx.question_cancel.clone();
    let timeout = ctx.permission_timeout;
    let request_id_task = request_id.clone();
    let session_id_task = ctx.session_id.clone();
    let rpc_id = id;
    let handle = tokio::spawn(async move {
        let outcome: ApprovalWait = tokio::select! {
            biased;
            res = registration.receiver => ApprovalWait::Decision(res),
            _ = cancel.cancelled() => ApprovalWait::Cancelled,
            _ = tokio::time::sleep(timeout) => ApprovalWait::Timeout,
        };
        match outcome {
            ApprovalWait::Decision(Ok(decision)) => {
                if let Some(option_id) = decision.option_id.clone()
                    && offered.contains(&option_id)
                {
                    // "Always" is the runner's to keep: Codex's session grant dies with its process.
                    if always.contains(&option_id) {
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
                    let _ = events.send(codex_permission_resolved_event(
                        request_id_task,
                        Some(option_id.clone()),
                        "selected",
                    ));
                    conn.send_value(json!({
                        "id": rpc_id,
                        "result": codex_approval_response(method, Some(&option_id), &params)
                    }));
                } else {
                    let reason = if decision.option_id.is_some() {
                        "invalid_option"
                    } else {
                        "cancelled"
                    };
                    let _ = events.send(codex_permission_cancelled_event(request_id_task, reason));
                    conn.send_value(json!({
                        "id": rpc_id,
                        "result": codex_approval_response(method, None, &params)
                    }));
                }
            }
            ApprovalWait::Decision(Err(_)) => {
                let _ = events.send(codex_permission_cancelled_event(
                    request_id_task,
                    "cancelled",
                ));
                conn.send_value(json!({
                    "id": rpc_id,
                    "result": codex_approval_response(method, None, &params)
                }));
            }
            ApprovalWait::Cancelled => {
                broker
                    .cancel_registration(
                        &session_id_task,
                        &request_id_task,
                        registration.generation,
                    )
                    .await;
                let _ = events.send(codex_permission_cancelled_event(
                    request_id_task,
                    "cancelled",
                ));
                conn.send_value(json!({
                    "id": rpc_id,
                    "result": codex_approval_response(method, None, &params)
                }));
            }
            ApprovalWait::Timeout => {
                broker
                    .cancel_registration(
                        &session_id_task,
                        &request_id_task,
                        registration.generation,
                    )
                    .await;
                let _ = events.send(codex_permission_cancelled_event(request_id_task, "timeout"));
                conn.send_value(json!({
                    "id": rpc_id,
                    "result": codex_approval_response(method, None, &params)
                }));
            }
        }
    });
    lock_or_recover(&ctx.question_tasks).push(handle);
}

// ---------------------------------------------------------------------------
// JSON-RPC connection plumbing
// ---------------------------------------------------------------------------

pub(super) type PendingMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>>;

pub(super) struct Connection {
    pub(super) writer: mpsc::UnboundedSender<String>,
    pub(super) pending: PendingMap,
    pub(super) next_id: AtomicU64,
}

impl Connection {
    pub(super) async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let key = id.to_string();
        let (tx, rx) = oneshot::channel();
        lock_or_recover(&self.pending).insert(key.clone(), tx);
        // jsonrpc-lite: legacy client omits the `jsonrpc` member.
        let frame = json!({"id": id, "method": method, "params": params});
        if self.writer.send(frame.to_string()).is_err() {
            lock_or_recover(&self.pending).remove(&key);
            return Err("codex app-server stdin is closed".into());
        }
        match rx.await {
            Ok(result) => result,
            Err(_) => Err("codex app-server closed before responding".into()),
        }
    }

    pub(super) fn send_value(&self, value: Value) {
        let _ = self.writer.send(value.to_string());
    }

    pub(super) fn notify(&self, method: &str, params: Option<Value>) {
        let frame = match params {
            Some(params) => json!({"method": method, "params": params}),
            None => json!({"method": method}),
        };
        self.send_value(frame);
    }
}

pub(super) fn id_key(id: &Value) -> String {
    match id {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

pub(super) fn emit_error(events: &crate::adapter::EventSink, turn_id: &str, message: &str) {
    let _ = events.send(AdapterEvent::new(BerryEventPayload::ErrorOccurred {
        error: ErrorRecord {
            id: format!("err-{turn_id}"),
            kind: "provider_error".into(),
            message: message.to_string(),
            ..Default::default()
        },
    }));
}

pub(super) enum TurnSignal {
    Terminal,
    Eof,
}

pub(super) struct ReaderCtx {
    pub(super) conn: Arc<Connection>,
    pub(super) events: crate::adapter::EventSink,
    pub(super) state: Arc<Mutex<CodexTurnState>>,
    pub(super) pending: PendingMap,
    pub(super) signals: mpsc::UnboundedSender<TurnSignal>,
    pub(super) saw_terminal: Mutex<bool>,
    /// Runner session id (`TurnContext.session_id`) stamped on questions.
    pub(super) session_id: String,
    /// Runner turn id (`TurnContext.turn_id`) stamped on questions.
    pub(super) turn_id: String,
    pub(super) questions: Option<Arc<QuestionBroker>>,
    pub(super) permissions: Option<Arc<PermissionBroker>>,
    pub(super) question_timeout: Duration,
    /// Child of the turn cancel token: wakes pending question waiters when the
    /// turn ends or is cancelled.
    pub(super) question_cancel: CancellationToken,
    /// Spawned question waiters, awaited at turn end so their final
    /// `question.*` events are emitted before the adapter returns.
    pub(super) question_tasks: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>>,
    /// Session cwd for resolving relative paths in permission rules/valve.
    pub(super) cwd: Option<std::path::PathBuf>,
    /// Session permission mode recorded with/checked against rules.
    pub(super) session_permission_mode: Option<String>,
    /// How long a Codex approval request waits for the client.
    pub(super) permission_timeout: Duration,
}

/// How a deferred question wait ended.
pub(super) enum QuestionWait {
    Decision(Result<QuestionDecision, oneshot::error::RecvError>),
    Cancelled,
    Timeout,
}

pub(super) async fn handle_codex_question(
    method: CodexQuestionMethod,
    id: Value,
    params: Value,
    ctx: &ReaderCtx,
) {
    let request_id = format!("q-{}", id_key(&id));
    // Broker waiters are bound to this session so a response addressed to
    // another session can never answer this question (M-04).
    let broker_session_id = ctx.session_id.clone();
    let record = build_codex_question_record(
        method,
        request_id.clone(),
        ctx.session_id.clone(),
        ctx.turn_id.clone(),
        &params,
    );

    let Some(broker) = ctx.questions.clone() else {
        // No broker wired (e.g. a bare TurnRunner without a hub): emit the
        // question then cancel it immediately instead of hanging the agent.
        let _ = ctx.events.send(codex_question_requested_event(record));
        let _ = ctx
            .events
            .send(codex_question_cancelled_event(request_id, "unavailable"));
        ctx.conn.send_value(json!({
            "id": id,
            "result": codex_question_cancel_response(method, "cancel")
        }));
        return;
    };

    // Register before emitting `question.requested` so a fast client answer
    // cannot race ahead of the waiter registration.
    let registration = broker
        .register(broker_session_id.clone(), request_id.clone())
        .await;
    let _ = ctx.events.send(codex_question_requested_event(record));

    let conn = ctx.conn.clone();
    let events = ctx.events.clone();
    let cancel = ctx.question_cancel.clone();
    let timeout = ctx.question_timeout;
    let request_id_task = request_id.clone();
    let session_id_task = broker_session_id;
    let rpc_id = id;
    let handle = tokio::spawn(async move {
        let outcome = tokio::select! {
            biased;
            res = registration.receiver => QuestionWait::Decision(res),
            _ = cancel.cancelled() => QuestionWait::Cancelled,
            _ = tokio::time::sleep(timeout) => QuestionWait::Timeout,
        };
        match outcome {
            QuestionWait::Decision(Ok(decision)) => match decision.answers {
                Some(answers) => {
                    let response = codex_question_answer_response(method, &params, &answers);
                    let _ = events.send(codex_question_resolved_event(request_id_task, answers));
                    conn.send_value(json!({
                        "id": rpc_id,
                        "result": response
                    }));
                }
                None => {
                    let _ =
                        events.send(codex_question_cancelled_event(request_id_task, "declined"));
                    conn.send_value(json!({
                        "id": rpc_id,
                        "result": codex_question_cancel_response(method, "decline")
                    }));
                }
            },
            QuestionWait::Decision(Err(_)) => {
                // Broker dropped the waiter (connection closed / cancel_all).
                let _ = events.send(codex_question_cancelled_event(request_id_task, "cancelled"));
                conn.send_value(json!({
                    "id": rpc_id,
                    "result": codex_question_cancel_response(method, "cancel")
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
                let _ = events.send(codex_question_cancelled_event(request_id_task, "cancelled"));
                conn.send_value(json!({
                    "id": rpc_id,
                    "result": codex_question_cancel_response(method, "cancel")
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
                let _ = events.send(codex_question_cancelled_event(request_id_task, "timeout"));
                conn.send_value(json!({
                    "id": rpc_id,
                    "result": codex_question_cancel_response(method, "decline")
                }));
            }
        }
    });
    lock_or_recover(&ctx.question_tasks).push(handle);
}

pub(super) async fn handle_frame(frame: Value, ctx: &ReaderCtx) {
    let method = frame
        .get("method")
        .and_then(|m| m.as_str())
        .map(String::from);
    let id = frame.get("id").cloned();
    match (method, id) {
        (Some(method), Some(id)) => {
            // Server -> client request. Question/elicitation requests go
            // through the shared QuestionBroker; every other reverse request
            // (approvals, ...) still gets JSON-RPC error -32601.
            if let Some(method_kind) = codex_question_method(&method) {
                let params = frame.get("params").cloned().unwrap_or(Value::Null);
                handle_codex_question(method_kind, id, params, ctx).await;
            } else if let Some(approval) = codex_approval_method(&method) {
                let params = frame.get("params").cloned().unwrap_or(Value::Null);
                handle_codex_approval(approval, id, params, ctx).await;
            } else {
                ctx.conn.send_value(json!({
                    "id": id,
                    "error": {"code": -32601, "message": format!("method not supported: {method}")}
                }));
            }
        }
        (Some(method), None) => {
            let params = frame.get("params").cloned().unwrap_or(Value::Null);
            let (events, terminal) = {
                let mut state = lock_or_recover(&ctx.state);
                let was_terminal = state.terminal;
                let events = parse_codex_notification(&method, &params, &mut state);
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

pub(super) fn spawn_reader(stdout: ChildStdout, ctx: ReaderCtx) -> tokio::task::JoinHandle<()> {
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
                            tracing::warn!(error = %err, "codex: ignoring non-JSON stdout line");
                        }
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "codex: stdout read error");
                    break;
                }
            }
        }
        // EOF: fail every in-flight request so the turn does not hang.
        {
            let mut pending = lock_or_recover(&ctx.pending);
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err("codex app-server exited".into()));
            }
        }
        let _ = ctx.signals.send(TurnSignal::Eof);
    })
}

pub(super) fn spawn_writer(mut stdin: ChildStdin, mut rx: mpsc::UnboundedReceiver<String>) {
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

pub(super) async fn finish_child(
    child: &mut tokio::process::Child,
    reader_handle: tokio::task::JoinHandle<()>,
) {
    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
    reader_handle.abort();
}

/// Cancel pending question waiters and await their spawned tasks (bounded) so
/// their final `question.*` events are emitted before the turn returns.
pub(super) async fn shutdown_questions(
    cancel: &CancellationToken,
    tasks: &Mutex<Vec<tokio::task::JoinHandle<()>>>,
) {
    cancel.cancel();
    let handles: Vec<_> = {
        let mut guard = lock_or_recover(tasks);
        guard.drain(..).collect()
    };
    if handles.is_empty() {
        return;
    }
    let joined = async {
        for handle in handles {
            let _ = handle.await;
        }
    };
    let _ = tokio::time::timeout(Duration::from_millis(500), joined).await;
}
