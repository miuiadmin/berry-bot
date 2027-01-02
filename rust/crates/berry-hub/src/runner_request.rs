//! Outbound runner RPC requests (`runner_request` moved out of `state.rs`
//! for the A3 monolith cap). Relay requests are routed over the runner's
//! separate `/ws/v1/runner-relay` connection when it has one, falling back
//! to the control connection's relay lane for older runners (`2.2-W1-04`).

use std::time::Duration;

use berry_protocol::RpcError;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::state::{AppState, RunnerHandle};

/// Send a request to a runner and await its answer, or give up after
/// `timeout`. A runner of a build that does not know `method` answers an
/// error (`method_not_found`), which is returned as such.
pub async fn runner_request(
    state: &AppState,
    handle: &RunnerHandle,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, RpcError> {
    if method.starts_with("hub.relay_") {
        let lane = crate::relay_ws::relay_lane(state, handle).await;
        return runner_request_on(state, &lane, method, params, timeout).await;
    }
    runner_request_on(state, &handle.tx, method, params, timeout).await
}

/// As [`runner_request`], on an outbound lane chosen once by the caller (a
/// relay call pins its lane for every request chunk, open and notice).
pub async fn runner_request_on(
    state: &AppState,
    lane: &mpsc::Sender<String>,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, RpcError> {
    let started = std::time::Instant::now();
    let id = state.gen_id("rq");
    let (tx, rx) = oneshot::channel();
    state
        .runner_rpc
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(id.clone(), tx);
    let frame = json!({"id": id, "method": method, "params": params});
    if let Err(err) = crate::http::send_command_frame(lane, &frame).await {
        state
            .runner_rpc
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&id);
        crate::rpc_metrics::observe(method, "unreachable", started.elapsed().as_secs_f64());
        return Err(RpcError::new("runner-unreachable", err.message));
    }
    let answer = tokio::time::timeout(timeout, rx).await;
    let result = match answer {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err(RpcError::new(
            "runner-disconnected",
            "the runner went away before it answered",
        )),
        Err(_) => {
            state
                .runner_rpc
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&id);
            Err(RpcError::new(
                "timeout",
                "the runner did not answer in time",
            ))
        }
    };
    let outcome = match &result {
        Ok(_) => "ok",
        Err(err) if err.code == "timeout" => "timeout",
        Err(err) if err.code == "runner-disconnected" => "disconnected",
        Err(err) if err.code == "runner-unreachable" => "unreachable",
        Err(_) => "error",
    };
    crate::rpc_metrics::observe(method, outcome, started.elapsed().as_secs_f64());
    result
}

/// Resolve a pending `runner_request` from a response frame arriving on any
/// authenticated runner socket (control or separate relay).
pub(crate) fn resolve_runner_rpc(
    state: &AppState,
    id: &str,
    error: Option<RpcError>,
    result: Option<Value>,
) {
    let pending = state
        .runner_rpc
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(id);
    if let Some(tx) = pending {
        let answer = match error {
            Some(err) => Err(err),
            None => Ok(result.unwrap_or(Value::Null)),
        };
        let _ = tx.send(answer);
    }
}
