//! ACP turn-driving and session-release helpers shared by fresh and warm
//! processes (split from `runtime.rs` for the 1,500-line A3 cap).

use super::*;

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
    tools_active: bool,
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
    let guidance = crate::tool_guidance::session_guidance(ctx, tools_active);
    let prompt_params = json!({
        "sessionId": session_id,
        "prompt": prompt_content(prompt, &ctx.history, &ctx.attachments, images_ok, events, guidance.as_deref())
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
