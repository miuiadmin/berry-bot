//! Incoming Hub command dispatch, prompt execution, config/goal/plan
//! handlers, and session runner factory extracted from `ws.rs`
//! (graduating `ws.rs` < 1,500 lines).

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use berry_protocol::{
    AnyFrame, BerryEvent, BerryEventPayload, CancelCommandParams, GoalCommandParams, LocalRequest,
    LocalResponse, PlanResponseCommandParams, PromptCommandParams, PromptSession,
    RespondPermissionParams, RespondQuestionParams, RpcError, RpcNotification,
    RunnerCommandReceipt, RunnerTerminalOpenParams, RunnerUpgradeParams,
    SessionConfigCommandParams, SteerParams, TerminalCloseParams, TerminalInputParams,
    TerminalResizeParams, methods,
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::adapter::{EffortReporter, NativeSessionBinder};
use crate::commands::{
    MAX_COMMAND_ID_CHARS, SessionConfigState, session_config_warnings, validate_command_id,
    validate_goal_command, validate_plan_response, validate_session_config, validate_session_id,
};
use crate::spool::Outbox;
use crate::turn::{DEFAULT_STALL_MAX_NOTICES, TurnRunner};
use crate::util::lock_or_recover;
use crate::ws::{ActiveRun, NATIVE_BIND_TIMEOUT, Shared, ask_hub, send_json};

pub(crate) async fn handle_incoming(text: &str, shared: &Arc<Shared>) {
    let frame: AnyFrame = match serde_json::from_str(text) {
        Ok(frame) => frame,
        Err(err) => {
            tracing::warn!(error = %err, "ignoring non-RPC hub frame");
            return;
        }
    };
    let Some(method) = frame
        .method
        .as_deref()
        .map(berry_protocol::normalize_runtime_method)
    else {
        // The hub's answer to a live event batch: the events leave the spool
        // only now (or are split and retried when refused).
        if let Some(id) = frame.id.as_ref()
            && shared
                .outbox
                .handle_event_response(id, frame.error.as_ref(), frame.result.as_ref())
                .await
        {
            return;
        }
        // The answer to something this runner asked (H-08).
        if let Some(id) = frame.id.as_ref()
            && let Some(tx) = lock_or_recover(&shared.asks).remove(id)
        {
            let _ = tx.send(frame);
        }
        return;
    };
    match method.as_ref() {
        methods::HUB_COMMAND_PROMPT => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<PromptCommandParams>(params) {
                Ok(params) => {
                    if shared.is_draining() {
                        tracing::info!(
                            command_id = %params.command_id,
                            session_id = %params.session_id,
                            "rejecting prompt on a draining A/B generation"
                        );
                        send_receipt(
                            &shared.outbox,
                            &params.command_id,
                            "rejected",
                            Some(RpcError::new(
                                "runner_draining",
                                "this runner generation is draining; the prompt must be routed to the active generation",
                            )),
                        )
                        .await;
                        return;
                    }
                    tracing::info!(command_id = %params.command_id, session_id = %params.session_id, "hub.command.prompt received");
                    if let Some(cmid) = params
                        .client_message_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        && lock_or_recover(&shared.prompt_dedup).contains(&params.session_id, cmid)
                    {
                        tracing::warn!(
                            command_id = %params.command_id,
                            session_id = %params.session_id,
                            client_message_id = %cmid,
                            "skipping duplicate prompt already completed on this runner"
                        );
                        // Explicit terminal receipt: the hub settles its
                        // unstarted dispatch placeholder on this (and on an
                        // older runner's bare `applied`), so the prompt is not
                        // requeued and reported "starting" forever.
                        send_receipt(&shared.outbox, &params.command_id, "duplicate", None).await;
                        return;
                    }
                    // The hub's receipt of the hand-over: sent before the turn
                    // starts, so the hub can tell a prompt its runner took
                    // from one that died on the way.
                    send_receipt(&shared.outbox, &params.command_id, "accepted", None).await;
                    spawn_prompt(shared.clone(), params);
                }
                Err(err) => tracing::warn!(error = %err, "invalid hub.command.prompt params"),
            }
        }
        methods::HUB_COLLECT => {
            // The hub reads this machine's setups and keys; the answer goes
            // up to it, which seals the keys (E-07). Nothing is logged of it
            // but that it was answered.
            let request: berry_protocol::CollectModelSetupRequest =
                serde_json::from_value(frame.params.clone().unwrap_or(Value::Null))
                    .unwrap_or_default();
            let answer = crate::collect::collect(&request);
            tracing::info!(
                claude = answer.claude.is_some(),
                keys = answer.key_refs.len(),
                "hub.collect answered"
            );
            let reply = json!({
                "id": frame.id.clone().unwrap_or_default(),
                "result": serde_json::to_value(&answer).unwrap_or(Value::Null)
            });
            if let Ok(text) = serde_json::to_string(&reply) {
                let _ = shared.outbox.send_raw(text).await;
            }
        }
        methods::HUB_GATEWAY_CONFIGURE => {
            // The hub pushed this runtime's embedded gateway routes + keys
            // (2.2-W1-08 / P10). Apply them in place; never log the keys.
            let id = frame.id.clone().unwrap_or_default();
            let reply = match serde_json::from_value::<berry_protocol::GatewayConfigureParams>(
                frame.params.clone().unwrap_or(Value::Null),
            ) {
                Ok(params) => {
                    let config = crate::model_gateway::RoutesConfig {
                        token: None,
                        routes: params
                            .routes
                            .iter()
                            .map(|route| crate::model_gateway::RouteConfig {
                                model: route.model.clone(),
                                upstream_protocol: route.upstream_protocol.clone(),
                                base_url: route.base_url.clone().unwrap_or_default(),
                                upstream_model: route.upstream_model.clone(),
                                api_key_env: None,
                                api_key_file: None,
                                api_key: route.api_key.clone(),
                                source_id: (!route.source_id.is_empty())
                                    .then(|| route.source_id.clone()),
                                channel: (!route.channel.is_empty()).then(|| route.channel.clone()),
                                relay_via_hub: route.relay_via_hub,
                                relay_agent: route.relay_agent.clone(),
                            })
                            .collect(),
                    };
                    match shared.gateway.as_ref() {
                        Some(gateway) => match gateway.apply_dispatch(
                            config,
                            params.relay_token,
                            params.relay_base_url,
                        ) {
                            Ok(applied) => {
                                tracing::info!(
                                    runtime_id = %params.runtime_id,
                                    revision = params.revision,
                                    routes = applied,
                                    "hub.gateway.configure applied"
                                );
                                json!({
                                    "id": id,
                                    "result": serde_json::to_value(
                                        berry_protocol::GatewayConfigureResponse {
                                            runtime_id: params.runtime_id,
                                            revision: params.revision,
                                            applied,
                                        }
                                    ).unwrap_or(Value::Null)
                                })
                            }
                            Err(message) => json!({
                                "id": id,
                                "error": {"code": "invalid_routes", "message": message}
                            }),
                        },
                        None => json!({
                            "id": id,
                            "error": {"code": "gateway_unavailable", "message": "the embedded model gateway is off"}
                        }),
                    }
                }
                Err(err) => json!({
                    "id": id,
                    "error": {"code": "invalid_params", "message": err.to_string()}
                }),
            };
            if let Ok(text) = serde_json::to_string(&reply) {
                let _ = shared.outbox.send_raw(text).await;
            }
        }
        methods::HUB_PROBE => {
            // The hub asks this machine to try gateways with its own keys;
            // the tries take as long as gateways take to answer, so they run
            // on their own and the answer follows when they are done.
            let request: berry_protocol::ProbeModelSourcesRequest =
                serde_json::from_value(frame.params.clone().unwrap_or(Value::Null))
                    .unwrap_or_default();
            let id = frame.id.clone().unwrap_or_default();
            let outbox = shared.outbox.clone();
            tokio::spawn(async move {
                let answer = crate::probe::probe(&request).await;
                let reply = json!({
                    "id": id,
                    "result": serde_json::to_value(&answer).unwrap_or(Value::Null)
                });
                if let Ok(text) = serde_json::to_string(&reply) {
                    let _ = outbox.send_raw(text).await;
                }
            });
        }
        methods::HUB_RELAY_OPEN => {
            // A model call to a gateway the hub itself cannot reach, made
            // here on its behalf (relay_calls.rs).
            match serde_json::from_value::<berry_protocol::RunnerRelayOpenParams>(
                frame.params.clone().unwrap_or(Value::Null),
            ) {
                Ok(params) => shared.relay_calls.open(frame.id, params),
                Err(err) => {
                    tracing::warn!(error = %err, "invalid hub.relay_open params");
                    if let Some(id) = frame.id {
                        let outbox = shared.outbox.clone();
                        tokio::spawn(async move {
                            let reply = json!({
                                "id": id,
                                "error": {"code": "invalid_params", "message": err.to_string()}
                            });
                            let _ = outbox.send_raw(reply.to_string()).await;
                        });
                    }
                }
            }
        }
        methods::HUB_RELAY_REQ_CHUNK => {
            match serde_json::from_value::<berry_protocol::RunnerRelayReqChunkParams>(
                frame.params.clone().unwrap_or(Value::Null),
            ) {
                Ok(params) => {
                    if let Err(err) = shared.relay_calls.push_req_chunk(params) {
                        tracing::warn!(error = %err, "rejected hub.relay_req_chunk frame");
                    }
                }
                Err(err) => tracing::warn!(error = %err, "invalid hub.relay_req_chunk params"),
            }
        }
        methods::HUB_RELAY_ABORT => {
            match crate::relay_calls::abort_params(frame.params.clone().unwrap_or(Value::Null)) {
                Ok(params) => {
                    shared.relay_calls.discard_req_chunks(&params.call_id);
                    shared.relay_calls.abort(&params.call_id);
                }
                Err(err) => tracing::warn!(error = %err, "invalid hub.relay_abort params"),
            }
        }
        methods::HUB_RELAY_PAUSE | methods::HUB_RELAY_RESUME => {
            // The hub holds enough of the answer for its caller, or reads
            // again (relay_calls.rs).
            match crate::relay_calls::abort_params(frame.params.clone().unwrap_or(Value::Null)) {
                Ok(params) => shared
                    .relay_calls
                    .hold(&params.call_id, method == methods::HUB_RELAY_PAUSE),
                Err(err) => tracing::warn!(error = %err, "invalid relay hold params"),
            }
        }
        methods::HUB_STEER => {
            // Put a prompt into the running turn's next step (DSH `agent.steer`)
            // instead of cancelling the turn. Answered like any hub request;
            // an error tells the hub to fall back to cancel-and-prompt.
            let id = frame.id.clone().unwrap_or_default();
            let params = frame.params.clone().unwrap_or(Value::Null);
            let outbox = shared.outbox.clone();
            let shared = shared.clone();
            tokio::spawn(async move {
                let reply = match serde_json::from_value::<SteerParams>(params) {
                    Ok(params) => {
                        let has_turn =
                            lock_or_recover(&shared.active).contains_key(&params.session_id);
                        let adapter = lock_or_recover(&shared.sessions)
                            .get(&params.session_id)
                            .map(|runner| runner.adapter().clone());
                        let result = if !has_turn {
                            Err("the session has no active turn to steer".to_string())
                        } else {
                            match adapter {
                                Some(adapter) => {
                                    adapter.steer(&params.session_id, &params.prompt).await
                                }
                                None => Err("the session has no active runner".to_string()),
                            }
                        };
                        match result {
                            Ok(()) => json!({"id": id, "result": {"ok": true}}),
                            Err(message) => json!({
                                "id": id,
                                "error": {"code": "steer_unavailable", "message": message}
                            }),
                        }
                    }
                    Err(err) => json!({
                        "id": id,
                        "error": {"code": "invalid_params", "message": err.to_string()}
                    }),
                };
                if let Ok(text) = serde_json::to_string(&reply) {
                    let _ = outbox.send_raw(text).await;
                }
            });
        }
        methods::HUB_LOCAL => {
            // Something done on this machine for a session and answered here
            // (`local.rs`). It reads the disk and may run `git`, so it runs off
            // the task that reads this connection.
            let id = frame.id.clone().unwrap_or_default();
            let params = frame.params.clone().unwrap_or(Value::Null);
            let outbox = shared.outbox.clone();
            let shared = shared.clone();
            tokio::spawn(async move {
                let shutdown = shared.shutdown.clone();
                let answer =
                    tokio::task::spawn_blocking(move || -> Result<LocalResponse, RpcError> {
                        let request: LocalRequest =
                            serde_json::from_value(params).map_err(|err| {
                                RpcError::new(
                                    "invalid_params",
                                    format!("hub.local params are not shaped as expected: {err}"),
                                )
                            })?;
                        crate::local::handle(request, &|session_id| {
                            shared.permissions.forget_rules(session_id);
                            if let Some(state) = &shared.state {
                                state.delete(session_id);
                            }
                            if let Some(runner) =
                                lock_or_recover(&shared.sessions).remove(session_id)
                            {
                                runner.adapter().forget_session(session_id);
                            }
                        })
                    })
                    .await
                    .unwrap_or_else(|err| Err(RpcError::new("local_failed", err.to_string())));
                // `runner.restart` is answered here and then done: this
                // process ends, and whatever runs the runner starts it again.
                let restart = matches!(&answer, Ok(result) if result.restarted == Some(true));
                let reply = match answer {
                    Ok(result) => json!({
                        "id": id,
                        "result": serde_json::to_value(result).unwrap_or(Value::Null)
                    }),
                    Err(err) => json!({"id": id, "error": err}),
                };
                if let Ok(text) = serde_json::to_string(&reply) {
                    let _ = outbox.send_raw(text).await;
                }
                if restart {
                    tracing::info!("restarting as the hub asked");
                    shutdown.cancel();
                }
            });
        }
        methods::RUNNER_UPGRADE => {
            // Bring this executable to a build the hub keeps (`upgrade.rs`):
            // a fetch of tens of megabytes is not made on the task that reads
            // this connection.
            let id = frame.id.clone().unwrap_or_default();
            let params = frame.params.clone().unwrap_or(Value::Null);
            let outbox = shared.outbox.clone();
            let shared = shared.clone();
            let hub_url = shared.config.hub_url.clone();
            tokio::spawn(async move {
                let idle = {
                    let shared = shared.clone();
                    Arc::new(move || shared.is_idle())
                };
                let idle_after = idle.clone();
                let shutdown_after = shared.shutdown.clone();
                let answer = match serde_json::from_value::<RunnerUpgradeParams>(params) {
                    Ok(params) => {
                        match crate::upgrade::upgrade(&hub_url, &params, idle, move || {
                            crate::upgrade::watch_for_idle(idle_after, shutdown_after)
                        })
                        .await
                        {
                            Ok(result) => Ok(json!(result)),
                            Err(err) => Err(err),
                        }
                    }
                    Err(err) => Err(RpcError::new(
                        "invalid_params",
                        format!("runner.upgrade params are not shaped as expected: {err}"),
                    )),
                };
                // `restarting` is answered and then done: this process ends,
                // and whatever runs the runner starts the new build.
                let restarting = matches!(&answer, Ok(value)
                    if value.get("state").and_then(Value::as_str) == Some("restarting"));
                let reply = match answer {
                    Ok(result) => json!({"id": id, "result": result}),
                    Err(err) => json!({"id": id, "error": err}),
                };
                if let Ok(text) = serde_json::to_string(&reply) {
                    let _ = outbox.send_raw(text).await;
                }
                if restarting {
                    tracing::info!("starting again on the build the hub sent");
                    shared.shutdown.cancel();
                }
            });
        }
        methods::HUB_DRAIN => {
            crate::ab_commands::handle_drain(frame.params.clone(), shared).await;
        }
        methods::HUB_RESUME => {
            crate::ab_commands::handle_resume(shared).await;
        }
        methods::HUB_CUTOVER => {
            crate::ab_commands::handle_cutover(frame.id.clone(), frame.params.clone(), shared)
                .await;
        }
        methods::HUB_COMMAND_CANCEL => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<CancelCommandParams>(params) {
                Ok(params) => {
                    let run = lock_or_recover(&shared.active)
                        .get(&params.session_id)
                        .cloned();
                    match run {
                        Some(run)
                            if params
                                .turn_id
                                .as_deref()
                                .is_none_or(|wanted| wanted == run.turn_id) =>
                        {
                            tracing::info!(command_id = %params.command_id, session_id = %params.session_id, turn_id = %run.turn_id, "hub.command.cancel received");
                            run.token.cancel();
                            // The cancel command is a command of its own: the
                            // turn's prompt receipt does not answer for it.
                            send_receipt(&shared.outbox, &params.command_id, "applied", None).await;
                        }
                        Some(run) => {
                            tracing::info!(
                                command_id = %params.command_id,
                                session_id = %params.session_id,
                                wanted = ?params.turn_id,
                                current = %run.turn_id,
                                "cancel aimed at an earlier turn; the current turn is left running"
                            );
                            send_receipt(
                                &shared.outbox,
                                &params.command_id,
                                "rejected",
                                Some(RpcError::new(
                                    "turn_mismatch",
                                    "the cancel names a turn that is no longer the session's active turn",
                                )),
                            )
                            .await;
                        }
                        None => {
                            tracing::info!(session_id = %params.session_id, "cancel for session with no active turn");
                            send_receipt(&shared.outbox, &params.command_id, "applied", None).await;
                        }
                    }
                }
                Err(err) => tracing::warn!(error = %err, "invalid hub.command.cancel params"),
            }
        }
        methods::HUB_COMMAND_RESPOND_PERMISSION => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<RespondPermissionParams>(params) {
                Ok(params) => {
                    tracing::info!(
                        command_id = %params.command_id,
                        session_id = %params.session_id,
                        request_id = %params.request_id,
                        option_id = ?params.option_id,
                        "hub.command.respond_permission received"
                    );
                    let resolved = shared
                        .permissions
                        .resolve(
                            &params.session_id,
                            &params.request_id,
                            params.option_id,
                            params.payload,
                        )
                        .await;
                    if !resolved {
                        tracing::info!(
                            session_id = %params.session_id,
                            request_id = %params.request_id,
                            "permission decision ignored: no pending request for session"
                        );
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "invalid hub.command.respond_permission params")
                }
            }
        }
        methods::HUB_COMMAND_RESPOND_QUESTION => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<RespondQuestionParams>(params) {
                Ok(params) => {
                    tracing::info!(
                        command_id = %params.command_id,
                        session_id = %params.session_id,
                        request_id = %params.request_id,
                        has_answers = params.answers.is_some(),
                        "hub.command.respond_question received"
                    );
                    let resolved = shared
                        .questions
                        .resolve(&params.session_id, &params.request_id, params.answers)
                        .await;
                    if !resolved {
                        tracing::info!(
                            session_id = %params.session_id,
                            request_id = %params.request_id,
                            "question answer ignored: no pending request for session"
                        );
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "invalid hub.command.respond_question params")
                }
            }
        }
        methods::HUB_COMMAND_SESSION_CONFIG => {
            handle_session_config(shared, frame.params.unwrap_or(Value::Null)).await
        }
        methods::HUB_COMMAND_GOAL => {
            handle_goal_command(shared, frame.params.unwrap_or(Value::Null)).await
        }
        methods::HUB_COMMAND_PLAN_RESPONSE => {
            handle_plan_response(shared, frame.params.unwrap_or(Value::Null)).await
        }
        methods::HUB_COMMAND_TERMINAL_OPEN => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<RunnerTerminalOpenParams>(params.clone()) {
                Ok(params) => {
                    tracing::debug!(terminal_id = %params.terminal_id, "hub.command.terminal_open received");
                    shared.terminals().open(params);
                }
                Err(err) => {
                    tracing::warn!(error = %err, "invalid hub.command.terminal_open params");
                    shared.terminals().emit_error(
                        raw_terminal_id(&params),
                        format!("invalid terminal_open params: {err}"),
                    );
                }
            }
        }
        methods::HUB_COMMAND_TERMINAL_INPUT => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<TerminalInputParams>(params.clone()) {
                Ok(params) => shared.terminals().input(params),
                Err(err) => {
                    tracing::warn!(error = %err, "invalid hub.command.terminal_input params");
                    shared.terminals().emit_error(
                        raw_terminal_id(&params),
                        format!("invalid terminal_input params: {err}"),
                    );
                }
            }
        }
        methods::HUB_COMMAND_TERMINAL_RESIZE => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<TerminalResizeParams>(params.clone()) {
                Ok(params) => shared.terminals().resize(params),
                Err(err) => {
                    tracing::warn!(error = %err, "invalid hub.command.terminal_resize params");
                    shared.terminals().emit_error(
                        raw_terminal_id(&params),
                        format!("invalid terminal_resize params: {err}"),
                    );
                }
            }
        }
        methods::HUB_COMMAND_TERMINAL_CLOSE => {
            let params = frame.params.unwrap_or(Value::Null);
            match serde_json::from_value::<TerminalCloseParams>(params.clone()) {
                Ok(params) => shared.terminals().close(params),
                Err(err) => {
                    tracing::warn!(error = %err, "invalid hub.command.terminal_close params");
                    shared.terminals().emit_error(
                        raw_terminal_id(&params),
                        format!("invalid terminal_close params: {err}"),
                    );
                }
            }
        }
        methods::HUB_PING => {
            // The hub's watchdog counts frames from the runner; a busy one
            // whose heartbeat ticker is late still answers the ping.
            let pong = RpcNotification {
                method: methods::HUB_PONG.to_string(),
                params: Some(json!({"machineId": shared.config.machine_id})),
            };
            send_json(&shared.outbox, &pong).await;
        }
        methods::HUB_ERROR => {
            // A frame the hub would not take outside an RPC answer: say so;
            // events stay in the spool until an answer accounts for them.
            let params = frame.params.unwrap_or(Value::Null);
            tracing::warn!(
                code = params.get("code").and_then(|v| v.as_str()).unwrap_or(""),
                message = params.get("message").and_then(|v| v.as_str()).unwrap_or(""),
                "hub reported an error"
            );
        }
        other => {
            tracing::debug!(method = %other, "ignoring hub frame");
        }
    }
}

/// Best-effort commandId from unparsed params, so invalid frames can still be
/// answered with a `rejected` receipt when the id is usable.
fn raw_command_id(params: &Value) -> Option<String> {
    params
        .get("commandId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

async fn send_receipt(out: &Arc<Outbox>, command_id: &str, state: &str, error: Option<RpcError>) {
    let receipt = RpcNotification {
        method: methods::RUNNER_COMMAND_RECEIPT.to_string(),
        params: Some(json!(RunnerCommandReceipt {
            command_id: command_id.to_string(),
            state: state.to_string(),
            error,
        })),
    };
    match serde_json::to_string(&receipt) {
        Ok(text) => {
            // Kept and sent on the next connection when none is attached: a
            // turn that ended while the hub was away still reports its fate.
            out.send_receipt_frame(command_id, text).await;
        }
        Err(err) => tracing::warn!(error = %err, "failed to serialize command receipt"),
    }
}

/// Answer an unparseable / invalid hub command with a `rejected` receipt when
/// a usable commandId can be extracted; otherwise log and drop (the hub would
/// reject a receipt with an empty id anyway).
async fn reject_unparsed_command(
    shared: &Arc<Shared>,
    raw_params: &Value,
    code: &str,
    message: String,
) {
    let Some(command_id) = raw_command_id(raw_params) else {
        tracing::warn!("rejected hub command has no usable commandId; no receipt can be sent");
        return;
    };
    if command_id.chars().count() > MAX_COMMAND_ID_CHARS {
        tracing::warn!(
            command_id_len = command_id.chars().count(),
            "rejected hub command commandId is too long; no receipt can be sent"
        );
        return;
    }
    send_receipt(
        &shared.outbox,
        &command_id,
        "rejected",
        Some(RpcError::new(code, message)),
    )
    .await;
}

async fn emit_runner_event(outbox: &Arc<Outbox>, event: BerryEvent) {
    // `Outbox::send_event` spools the event when configured and buffers it for
    // the next live `runner.event` batch request.
    let _ = outbox.send_event(&event).await;
}

/// H-12 runner-local extension of `hub.command.session_config`: optional
/// `model` / `reasoningEffort` (`reasoning_effort` / `effort` aliases). The
/// protocol schema does not carry these yet; when present they are validated
/// and recorded per session (forward-compatible).
pub(crate) fn extract_model_extension(
    raw: &Value,
) -> Result<(Option<String>, Option<String>), RpcError> {
    let read = |keys: &[&str]| -> Result<Option<String>, RpcError> {
        for key in keys {
            if let Some(value) = raw.get(*key) {
                if value.is_null() {
                    continue;
                }
                let Some(text) = value.as_str() else {
                    return Err(RpcError::new(
                        "invalid_params",
                        format!("`{key}` must be a string"),
                    ));
                };
                let text = text.trim();
                if text.is_empty() || text.chars().count() > 128 {
                    return Err(RpcError::new(
                        "invalid_params",
                        format!("`{key}` must be 1-128 characters"),
                    ));
                }
                return Ok(Some(text.to_string()));
            }
        }
        Ok(None)
    };
    Ok((
        read(&["model"])?,
        read(&["reasoningEffort", "reasoning_effort", "effort"])?,
    ))
}

/// `hub.command.session_config` (D-03): validate, record per-session modes in
/// runner memory, and answer with a receipt. Mapping to the adapter happens on
/// the next turn (spawn-per-turn adapters); warnings name unmappable modes.
/// Runner-local `model` / `reasoningEffort` extensions are recorded too.
async fn handle_session_config(shared: &Arc<Shared>, raw_params: Value) {
    let params: SessionConfigCommandParams = match serde_json::from_value(raw_params.clone()) {
        Ok(params) => params,
        Err(err) => {
            tracing::warn!(error = %err, "invalid hub.command.session_config params");
            reject_unparsed_command(
                shared,
                &raw_params,
                "invalid_params",
                format!("invalid session_config params: {err}"),
            )
            .await;
            return;
        }
    };
    if let Err(err) = validate_command_id(&params.command_id) {
        tracing::warn!(
            command_id = %params.command_id,
            message = %err.message,
            "hub.command.session_config has an invalid commandId; receipt not sent"
        );
        return;
    }
    let (model_ext, effort_ext) = match extract_model_extension(&raw_params) {
        Ok(ext) => ext,
        Err(err) => {
            tracing::warn!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                code = %err.code,
                message = %err.message,
                "hub.command.session_config model extension rejected"
            );
            send_receipt(&shared.outbox, &params.command_id, "rejected", Some(err)).await;
            return;
        }
    };
    let agent = known_agent(shared, &params.session_id);
    let runner = match session_runner(shared, &params.session_id, &agent) {
        Ok(runner) => runner,
        Err(err) => {
            tracing::warn!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                error = %err,
                "session_config cannot be applied: no adapter for the session's agent"
            );
            send_receipt(
                &shared.outbox,
                &params.command_id,
                "failed",
                Some(RpcError::new("agent_unsupported", err)),
            )
            .await;
            return;
        }
    };
    // Mode vocabularies are keyed by the kind of agent that runs the turn.
    let flavor = runner.adapter_name().to_string();
    let has_modes = params.permission_mode.is_some() || params.interaction_mode.is_some();
    let config = if has_modes {
        match validate_session_config(&params, &flavor) {
            Ok(config) => config,
            Err(err) => {
                tracing::warn!(
                    command_id = %params.command_id,
                    session_id = %params.session_id,
                    code = %err.code,
                    message = %err.message,
                    "hub.command.session_config rejected"
                );
                send_receipt(&shared.outbox, &params.command_id, "rejected", Some(err)).await;
                return;
            }
        }
    } else {
        if let Err(err) = validate_session_id(&params.session_id) {
            send_receipt(&shared.outbox, &params.command_id, "rejected", Some(err)).await;
            return;
        }
        if model_ext.is_none() && effort_ext.is_none() {
            send_receipt(
                &shared.outbox,
                &params.command_id,
                "rejected",
                Some(RpcError::new(
                    "invalid_params",
                    "at least one of permissionMode, interactionMode or model is required",
                )),
            )
            .await;
            return;
        }
        SessionConfigState::default()
    };
    let active_turn = lock_or_recover(&shared.active).contains_key(&params.session_id);
    if has_modes {
        runner.apply_session_config(config.clone());
    }
    if model_ext.is_some() || effort_ext.is_some() {
        runner.apply_model_config(model_ext.clone(), effort_ext.clone());
    }
    let warnings = session_config_warnings(&flavor, &config);
    if warnings.is_empty() {
        tracing::info!(
            command_id = %params.command_id,
            session_id = %params.session_id,
            adapter = flavor,
            permission_mode = ?config.permission_mode,
            interaction_mode = ?config.interaction_mode,
            model = ?model_ext,
            reasoning_effort = ?effort_ext,
            active_turn,
            "hub.command.session_config applied (takes effect on the next turn)"
        );
    } else {
        for warning in &warnings {
            tracing::warn!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                adapter = flavor,
                active_turn,
                warning = %warning,
                "hub.command.session_config recorded with mapping limitation"
            );
        }
    }
    send_receipt(&shared.outbox, &params.command_id, "applied", None).await;
}

/// `hub.command.goal` (D-05): apply to the runner's local goal state machine.
/// The hub appends the canonical `goal.command` + `goal.updated`/`goal.cleared`
/// events itself (§12.2), so the runner only tracks/executes and never
/// re-emits those canonical events.
async fn handle_goal_command(shared: &Arc<Shared>, raw_params: Value) {
    let params: GoalCommandParams = match serde_json::from_value(raw_params.clone()) {
        Ok(params) => params,
        Err(err) => {
            tracing::warn!(error = %err, "invalid hub.command.goal params");
            reject_unparsed_command(
                shared,
                &raw_params,
                "invalid_params",
                format!("invalid goal params: {err}"),
            )
            .await;
            return;
        }
    };
    if let Err(err) = validate_command_id(&params.command_id) {
        tracing::warn!(
            command_id = %params.command_id,
            message = %err.message,
            "hub.command.goal has an invalid commandId; receipt not sent"
        );
        return;
    }
    let command = match validate_goal_command(&params) {
        Ok(command) => command,
        Err(err) => {
            tracing::warn!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                code = %err.code,
                message = %err.message,
                "hub.command.goal rejected"
            );
            send_receipt(&shared.outbox, &params.command_id, "rejected", Some(err)).await;
            return;
        }
    };
    let agent = known_agent(shared, &params.session_id);
    let runner = match session_runner(shared, &params.session_id, &agent) {
        Ok(runner) => runner,
        Err(err) => {
            tracing::warn!(command_id = %params.command_id, session_id = %params.session_id, error = %err, "goal cannot be applied: no adapter for the session's agent");
            send_receipt(
                &shared.outbox,
                &params.command_id,
                "failed",
                Some(RpcError::new("agent_unsupported", err)),
            )
            .await;
            return;
        }
    };
    match runner.apply_goal_command(&command) {
        Ok(()) => {
            tracing::info!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                action = command.action.as_str(),
                adapter = runner.agent(),
                "hub.command.goal applied to runner state (canonical goal.* events belong to the hub)"
            );
            send_receipt(&shared.outbox, &params.command_id, "applied", None).await;
        }
        Err(err) => {
            tracing::warn!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                action = command.action.as_str(),
                code = %err.code,
                message = %err.message,
                "hub.command.goal rejected"
            );
            send_receipt(&shared.outbox, &params.command_id, "rejected", Some(err)).await;
        }
    }
}

/// `hub.command.plan_response` (D-06): record the decision. Approve relaxes
/// plan mode and emits `session.mode.changed` so the hub session columns stay
/// in sync (§12.1); reject carries feedback into the next prompt. The hub owns
/// `plan.updated{status}` — the runner never re-emits it.
async fn handle_plan_response(shared: &Arc<Shared>, raw_params: Value) {
    let params: PlanResponseCommandParams = match serde_json::from_value(raw_params.clone()) {
        Ok(params) => params,
        Err(err) => {
            tracing::warn!(error = %err, "invalid hub.command.plan_response params");
            reject_unparsed_command(
                shared,
                &raw_params,
                "invalid_params",
                format!("invalid plan_response params: {err}"),
            )
            .await;
            return;
        }
    };
    if let Err(err) = validate_command_id(&params.command_id) {
        tracing::warn!(
            command_id = %params.command_id,
            message = %err.message,
            "hub.command.plan_response has an invalid commandId; receipt not sent"
        );
        return;
    }
    let response = match validate_plan_response(&params) {
        Ok(response) => response,
        Err(err) => {
            tracing::warn!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                code = %err.code,
                message = %err.message,
                "hub.command.plan_response rejected"
            );
            send_receipt(&shared.outbox, &params.command_id, "rejected", Some(err)).await;
            return;
        }
    };
    let agent = known_agent(shared, &params.session_id);
    let runner = match session_runner(shared, &params.session_id, &agent) {
        Ok(runner) => runner,
        Err(err) => {
            tracing::warn!(command_id = %params.command_id, session_id = %params.session_id, error = %err, "plan_response cannot be applied: no adapter for the session's agent");
            send_receipt(
                &shared.outbox,
                &params.command_id,
                "failed",
                Some(RpcError::new("agent_unsupported", err)),
            )
            .await;
            return;
        }
    };
    match runner.apply_plan_response(&response) {
        Ok(outcome) => {
            if outcome.has_mode_change() {
                let native_item_id = format!("plan-response:{}", params.command_id);
                let event = runner.build_session_event(
                    BerryEventPayload::SessionModeChanged {
                        mode: None,
                        permission_mode: outcome.permission_mode.clone(),
                        interaction_mode: outcome.interaction_mode.clone(),
                    },
                    Some(native_item_id.as_str()),
                );
                emit_runner_event(&shared.outbox, event).await;
            }
            tracing::info!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                plan_id = %response.plan_id,
                decision = %response.decision.as_str(),
                has_feedback = response.feedback.is_some(),
                permission_mode = ?outcome.permission_mode,
                interaction_mode = ?outcome.interaction_mode,
                adapter = runner.agent(),
                "hub.command.plan_response applied (canonical plan.updated belongs to the hub)"
            );
            send_receipt(&shared.outbox, &params.command_id, "applied", None).await;
        }
        Err(err) => {
            tracing::warn!(
                command_id = %params.command_id,
                session_id = %params.session_id,
                plan_id = %params.plan_id,
                code = %err.code,
                message = %err.message,
                "hub.command.plan_response rejected"
            );
            send_receipt(&shared.outbox, &params.command_id, "rejected", Some(err)).await;
        }
    }
}

/// Best-effort terminal id from an unparsed params object (for error reports).
fn raw_terminal_id(params: &Value) -> &str {
    params
        .get("terminalId")
        .and_then(Value::as_str)
        .unwrap_or("")
}

/// The agent a session runs on, as far as this connection knows: the one its
/// runner was built for, else the runner's default. For a command that
/// carries no session details (`session_config`, `goal`, `plan_response`) and
/// a session the runner has not been told about yet.
fn known_agent(shared: &Shared, session_id: &str) -> String {
    lock_or_recover(&shared.sessions)
        .get(session_id)
        .map(|runner| runner.agent().to_string())
        .unwrap_or_else(|| shared.registry.default_agent().to_string())
}

/// Get or create the per-session [`TurnRunner`] for `agent` (holds the
/// agent's adapter, event seq counters and the runtime command state). A
/// runner kept for another agent is replaced, and does not carry the native
/// session id over: one belongs to the agent that made it.
pub(crate) fn session_runner(
    shared: &Arc<Shared>,
    session_id: &str,
    agent: &str,
) -> Result<Arc<TurnRunner>, String> {
    let adapter = shared.registry.adapter(agent)?;
    let mut sessions = lock_or_recover(&shared.sessions);
    if let Some(runner) = sessions.get(session_id)
        && runner.agent() == agent
    {
        return Ok(runner.clone());
    }
    let mut runner = TurnRunner::new(session_id.to_string(), adapter)
        .with_agent(agent)
        .with_permissions(shared.permissions.clone())
        .with_questions(shared.questions.clone())
        .with_default_model(shared.config.model.clone())
        .with_turn_files_dir(shared.turn_files_dir.clone());
    if let Some(state) = &shared.state {
        runner = runner.with_state(state.clone());
    }
    if let Some(processes) = &shared.processes {
        runner = runner.with_processes(processes.clone());
    }
    if shared.config.turn_timeout_ms > 0 {
        runner =
            runner.with_turn_timeout(Some(Duration::from_millis(shared.config.turn_timeout_ms)));
    }
    // D7 (S-06 / A-04): explicitly pass `None` when `turn_stall_ms == 0` so
    // `TurnRunner::new`'s default 180s watcher is actually disabled and Hub
    // remains the single stall authority (no dual notices).
    runner = runner.with_turn_stall(
        (shared.config.turn_stall_ms > 0)
            .then(|| Duration::from_millis(shared.config.turn_stall_ms)),
        DEFAULT_STALL_MAX_NOTICES,
    );
    if shared.config.stream_hold_ms > 0 {
        runner = runner.with_stream_hold(Duration::from_millis(shared.config.stream_hold_ms));
    }
    // H-08: the agent's own session id is handed up to the hub, which keeps
    // it for the session and answers — a session's first message waits for
    // that answer when the adapter can (ACP), so that no message is ever
    // sent on a native session nobody could record.
    let binder_shared = shared.clone();
    let binder_session_id = session_id.to_string();
    runner = runner.with_native_session_binder(NativeSessionBinder::new(move |native| {
        let shared = binder_shared.clone();
        let session_id = binder_session_id.clone();
        Box::pin(async move {
            let answer = ask_hub(
                &shared,
                methods::RUNNER_SESSION_STATE,
                json!({"sessionId": session_id, "nativeSessionId": native}),
                NATIVE_BIND_TIMEOUT,
            )
            .await?;
            if let Some(err) = answer.error {
                return Err(format!("{}: {}", err.code, err.message));
            }
            Ok(())
        })
    }));
    // H-12: the effort a turn really ran with is told the same way, and the
    // hub keeps it for the session — so the picker shows the level the agent
    // took, not the one it refused.
    let reporter_shared = shared.clone();
    let reporter_session_id = session_id.to_string();
    runner = runner.with_effort_reporter(EffortReporter::new(move |effort| {
        let shared = reporter_shared.clone();
        let session_id = reporter_session_id.clone();
        Box::pin(async move {
            let answer = ask_hub(
                &shared,
                methods::RUNNER_SESSION_STATE,
                json!({"sessionId": session_id, "reasoningEffort": effort}),
                NATIVE_BIND_TIMEOUT,
            )
            .await?;
            if let Some(err) = answer.error {
                return Err(format!("{}: {}", err.code, err.message));
            }
            Ok(())
        })
    }));
    let runner = Arc::new(runner);
    sessions.insert(session_id.to_string(), runner.clone());
    Ok(runner)
}

/// Apply what the hub states about a session with a prompt — its modes, model
/// and reasoning effort — so the turn runs as the session is configured even
/// on a connection that never saw the commands that set them. Only what is
/// stated is applied; a mode this agent does not have is left out with a note.
pub(crate) fn apply_prompt_session(runner: &TurnRunner, session_id: &str, session: &PromptSession) {
    // H-08: the native session id the hub keeps for this session is the one
    // to resume on, whichever runner of the machine this is; when the hub
    // keeps none, what this runner kept is tried and handed up before the
    // session's message goes.
    runner.state_native_session(session.native_session_id.as_deref());
    if session.permission_mode.is_some() || session.interaction_mode.is_some() {
        let params = SessionConfigCommandParams {
            command_id: String::new(),
            session_id: session_id.to_string(),
            permission_mode: session.permission_mode.clone(),
            interaction_mode: session.interaction_mode.clone(),
            model: None,
            reasoning_effort: None,
        };
        match validate_session_config(&params, runner.adapter_name()) {
            Ok(config) => runner.apply_session_config(config),
            Err(err) => tracing::warn!(
                session_id,
                agent = runner.agent(),
                message = %err.message,
                "session modes from the hub do not apply to this agent; left as they were"
            ),
        }
    }
    runner.apply_prompt_model_config(session.model.clone(), session.reasoning_effort.clone());
    // How the agent reaches the model this turn (E-08): stated afresh with
    // every prompt, so a session that changed its model — or a hub that
    // gained a gateway's key — runs the next turn on what is true now.
    runner.apply_model_launch(session.model_launch.clone(), session.relay.clone());
    runner.apply_prompt_bot(session.bot.clone());
    runner.apply_prompt_tools(session.tools.clone());
    runner.apply_prompt_worktree(session.worktree.clone());
}

fn spawn_prompt(shared: Arc<Shared>, params: PromptCommandParams) {
    let stated = params.session.clone().unwrap_or_default();
    let turn_runner = session_runner(
        &shared,
        &params.session_id,
        &match shared.registry.agent_for(stated.agent.as_deref()) {
            Ok(agent) => agent,
            // The hub does not send a session on an agent this runner did not
            // offer; this is a stale offer or an older hub. The turn is
            // answered, not dropped, so the client sees why nothing ran.
            Err(err) => {
                tracing::warn!(session_id = %params.session_id, error = %err, "prompt for an agent this runner does not serve");
                return fail_prompt(shared, params, err);
            }
        },
    );
    let runner = match turn_runner {
        Ok(runner) => runner,
        Err(err) => {
            tracing::warn!(session_id = %params.session_id, error = %err, "prompt for an agent whose adapter cannot be built");
            return fail_prompt(shared, params, err);
        }
    };
    if let Some(session) = &params.session {
        apply_prompt_session(&runner, &params.session_id, session);
    }
    run_prompt(shared, params, runner);
}

/// Answer a prompt that cannot run with a failed turn that says why.
fn fail_prompt(shared: Arc<Shared>, params: PromptCommandParams, reason: String) {
    // The session's runner shapes the events if it has one; otherwise the
    // default agent's, which is there whenever the runner is up at all.
    let existing = lock_or_recover(&shared.sessions)
        .get(&params.session_id)
        .cloned();
    let runner = match existing {
        Some(runner) => runner,
        None => {
            match session_runner(&shared, &params.session_id, shared.registry.default_agent()) {
                Ok(runner) => runner,
                Err(err) => {
                    tracing::error!(command_id = %params.command_id, error = %err, "no adapter to report a failed turn with");
                    return;
                }
            }
        }
    };
    let outbox = shared.outbox.clone();
    let command_id = params.command_id.clone();
    let turn_id = runner.turn_id_for_params(params.turn_id.as_deref(), params.turn_number);
    tokio::spawn(async move {
        runner
            .fail_prompt(&turn_id, reason, |event| {
                let outbox = outbox.clone();
                async move { emit_runner_event(&outbox, event).await }
            })
            .await;
        send_receipt(
            &outbox,
            &command_id,
            "failed",
            Some(RpcError::new(
                "agent_unsupported",
                "the session's agent is not served by this runner",
            )),
        )
        .await;
    });
}

/// RAII cleanup guard ensuring `running` and `active` entries for a turn are
/// ALWAYS released even if an adapter task panics or is aborted mid-flight
/// (Berry 2.1 `2.1-W1-04`).
struct ActiveTurnDropGuard {
    shared: Arc<Shared>,
    session_id: String,
    turn_id: String,
    cancel: CancellationToken,
}

impl Drop for ActiveTurnDropGuard {
    fn drop(&mut self) {
        self.shared.forget_running(&self.session_id, &self.turn_id);
        let mut active = lock_or_recover(&self.shared.active);
        let same = active
            .get(&self.session_id)
            .map(|current| current.token == self.cancel)
            .unwrap_or(false);
        if same {
            active.remove(&self.session_id);
        }
    }
}

fn run_prompt(shared: Arc<Shared>, params: PromptCommandParams, runner: Arc<TurnRunner>) {
    let cancel = CancellationToken::new();
    let turn_id = runner.turn_id_for_params(params.turn_id.as_deref(), params.turn_number);
    let previous = {
        let mut active = lock_or_recover(&shared.active);
        // A newer prompt supersedes any previous turn for the same session.
        active.insert(
            params.session_id.clone(),
            ActiveRun {
                token: cancel.clone(),
                turn_id: turn_id.clone(),
            },
        )
    };
    if let Some(prev) = previous
        && prev.token != cancel
    {
        tracing::info!(
            session_id = %params.session_id,
            "new prompt supersedes an active turn; cancelling previous turn"
        );
        prev.token.cancel();
    }
    let cwd = params
        .cwd
        .as_ref()
        .map(PathBuf::from)
        .or_else(|| shared.config.cwd.clone());
    let command_id = params.command_id.clone();
    let session_id = params.session_id.clone();
    let prompt = params.prompt;
    let requested_attachments = params.attachments.clone().unwrap_or_default();
    let history = params
        .session
        .as_ref()
        .and_then(|session| session.history.clone())
        .unwrap_or_default();
    let session_lock = {
        let mut locks = lock_or_recover(&shared.session_locks);
        locks
            .entry(session_id.clone())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };

    let prompt_client_message_id = params
        .client_message_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    // `note_running` (what `runner.hello` reports as active) is written only
    // once a turn actually holds its session and machine permit and is about
    // to start — never at prompt receipt. A prompt waiting on a permit or
    // session lock would otherwise be promoted to "running" on reconnect.

    let task_shared = shared.clone();
    let handle = tokio::spawn(async move {
        let _active_guard = ActiveTurnDropGuard {
            shared: task_shared.clone(),
            session_id: session_id.clone(),
            turn_id: turn_id.clone(),
            cancel: cancel.clone(),
        };
        // H-16 per-session serialization: at most one turn per session runs
        // at a time. A superseding prompt cancelled the previous token above,
        // so this wait is short. A cancellation never skips either lock: a
        // cancelled prompt still passes both so it cannot execute outside
        // serialization or without a permit (it runs as a cancelled turn and
        // reports its cancellation through the normal turn events).
        let _session_guard = session_lock.lock().await;
        // H-16 global concurrency limit backstop: with hub-owned admission a
        // runner that advertised `maxConcurrentTurns` is not handed a prompt
        // while its slots are full; this semaphore remains the belt-and-braces
        // limit for legacy hubs and direct dispatch.
        let permit_wait_started = std::time::Instant::now();
        let _permit = match task_shared.semaphore.clone() {
            Some(sem) => sem.acquire_owned().await.ok(),
            None => None,
        };
        let permit_wait_ms = permit_wait_started.elapsed().as_millis() as u64;
        if permit_wait_ms >= 1000 {
            tracing::info!(
                session_id = %session_id,
                turn_id = %turn_id,
                waited_ms = permit_wait_ms,
                "turn waited for a concurrency permit"
            );
        }
        // Now the session slot and machine permit are ours: a hello reports
        // this turn as running from here on (never while it was waiting for
        // either), so a reconnect cannot mistake the session for idle.
        task_shared.note_running(
            &session_id,
            &turn_id,
            crate::turn::now_ms(),
            prompt_client_message_id.clone(),
        );
        let outbox = task_shared.outbox.clone();
        let emit_outbox = outbox.clone();
        let emit = move |event: BerryEvent| {
            let outbox = emit_outbox.clone();
            async move { emit_runner_event(&outbox, event).await }
        };
        // The prompt's attachments, on this machine for the turn. One that
        // could not be had is said in the session; the turn goes on without it.
        let attachments = if requested_attachments.is_empty() {
            Vec::new()
        } else {
            let (had, missed) = crate::attachments::fetch(
                &task_shared.config.hub_url,
                task_shared.config.state_dir.as_deref(),
                &session_id,
                &turn_id,
                &requested_attachments,
            )
            .await;
            for missed in missed {
                emit(runner.build_event(
                    &turn_id,
                    crate::adapter::AdapterEvent::new(BerryEventPayload::Notice {
                        severity: Some("warning".to_string()),
                        title: None,
                        description: None,
                        message: Some(format!("attachment {missed}")),
                        code: None,
                        source: None,
                        data: None,
                        in_transcript: None,
                    }),
                ))
                .await;
            }
            had
        };
        let outcome = runner
            .run_prompt_with_emitter(
                turn_id.clone(),
                prompt,
                attachments,
                history,
                cwd,
                cancel.clone(),
                emit,
            )
            .await;
        crate::attachments::remove_turn(
            task_shared.config.state_dir.as_deref(),
            &session_id,
            &turn_id,
        );

        let (state, error) = match outcome.outcome.as_str() {
            "completed" | "cancelled" => ("applied", None),
            _ => {
                let code = if outcome.stop_reason.as_deref() == Some("timeout") {
                    "turn_timeout"
                } else {
                    "turn_failed"
                };
                (
                    "failed",
                    Some(RpcError::new(
                        code,
                        outcome
                            .error
                            .clone()
                            .unwrap_or_else(|| "turn failed".to_string()),
                    )),
                )
            }
        };
        // Record only prompts that completed in the local dedup table so
        // reconnect replays after a lost receipt cannot run the prompt twice.
        // Cancelled turns (e.g. cut by a `resume` upgrade) and failed turns
        // (e.g. a transient upstream 502) stay runnable: the hub may hand the
        // same clientMessageId out again after recovery, and it must run
        // rather than come back as an already-completed duplicate. (A failed
        // turn recorded here left a session stuck "starting" forever.)
        if outcome.outcome == "completed"
            && let Some(cmid) = prompt_client_message_id.as_deref()
        {
            lock_or_recover(&task_shared.prompt_dedup).record(&session_id, cmid);
        }
        send_receipt(&outbox, &command_id, state, error).await;
        // `_active_guard` drops here (and on any panic/abort) releasing
        // `running` and `active` atomically.
    });
    let mut tasks = lock_or_recover(&shared.tasks);
    tasks.retain(|h| !h.is_finished());
    tasks.push(handle);
}
