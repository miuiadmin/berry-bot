//! Extracted from relay.rs (Berry 2.2 W3-05): machine-side relay calls and reachability.

use super::*;

/// The hub's own call to the gateway. `Err` carries what to say of it, the
/// code to record, and whether the gateway could not even be connected to
/// (the one failure a machine may do better at).
pub(super) async fn send_direct(
    state: &AppState,
    method: &Method,
    url: &str,
    forward: &HeaderMap,
    body: Vec<u8>,
) -> Result<reqwest::Response, (String, &'static str, bool)> {
    let mut request = state.relay_http.request(method.clone(), url);
    for (name, value) in forward.iter() {
        request = request.header(name, value);
    }
    match tokio::time::timeout(first_byte_timeout(state), request.body(body).send()).await {
        Ok(Ok(response)) => Ok(response),
        Ok(Err(err)) => {
            let reason = if err.is_timeout() {
                "the gateway did not answer in time".to_string()
            } else {
                format!("the gateway could not be reached: {err}")
            };
            let code = if err.is_timeout() {
                "gateway-first-byte-timeout"
            } else {
                "gateway-unreachable"
            };
            Err((reason, code, err.is_connect()))
        }
        Err(_) => Err((
            "the gateway did not answer in time".to_string(),
            "gateway-first-byte-timeout",
            false,
        )),
    }
}

/// What the caller is answered when the gateway could not be reached, on
/// the hub's own try or on a machine's.
pub(super) fn unreachable_response(code: &str) -> Response {
    let (status, message) = match code {
        "gateway-first-byte-timeout" => (
            StatusCode::GATEWAY_TIMEOUT,
            "the gateway did not answer in time",
        ),
        "machine-went-away" => (
            StatusCode::BAD_GATEWAY,
            "the machine that was to make this call went away",
        ),
        "relay_chunks_incomplete" => (
            StatusCode::BAD_GATEWAY,
            "the machine did not receive the complete relay request body",
        ),
        _ => (StatusCode::BAD_GATEWAY, "the gateway could not be reached"),
    };
    error_response(status, "api_error", message, code)
}

// ---------------------------------------------------------------------------
// A call made by a machine
// ---------------------------------------------------------------------------

/// A call as the hub got it through: from the gateway itself, or as a
/// machine carries it back.
pub(super) enum Opened {
    Direct(reqwest::Response),
    Machine(Box<MachineAnswer>),
}

/// A call a machine is making: the gateway's head, and how its bytes are read.
pub(super) struct MachineAnswer {
    pub(super) head: RunnerRelayHead,
    pub(super) answer: Arc<AnswerBuffer>,
    pub(super) guard: MachineCall,
}

/// The machine to make a call to `source` on the hub's behalf, when the hub
/// cannot: one that holds the gateway's key — it is a machine that reaches
/// the gateway — the one the call comes from first among them; and when no
/// machine holds it (a key put in by hand), the machine the call comes from.
/// Only a runner that said it makes such calls is asked.
pub(super) async fn relay_holder(
    state: &AppState,
    snap: &Snapshot,
    source: &str,
    caller: &str,
    pinned_machine: Option<&str>,
) -> Option<(String, RunnerHandle)> {
    let runners = state.runners.read().await;
    let source = source.to_string();
    let asked = |machine_id: &str| {
        runners
            .get(machine_id)
            .filter(|handle| handle.relays)
            .cloned()
            .map(|handle| (machine_id.to_string(), handle))
    };
    // A source pinned to a machine (a shared engine on that machine's
    // loopback) is relayed through that machine for every caller, never the
    // caller's own runner; an offline pinned machine leaves no holder.
    if let Some(machine_id) = pinned_machine {
        return asked(machine_id.trim());
    }
    let holders: Vec<&berry_store::CatalogMachineRow> = snap
        .machines
        .iter()
        .filter(|machine| {
            machine.record.held_here("claude").contains(&source)
                || machine.record.held_here("dsh").contains(&source)
        })
        .collect();
    let from_caller = holders
        .iter()
        .any(|machine| machine.machine_id == caller)
        .then(|| asked(caller))
        .flatten();
    from_caller
        .or_else(|| {
            holders
                .iter()
                .find_map(|machine| asked(&machine.machine_id))
        })
        .or_else(|| asked(caller))
}

/// Hand the call to `handle` and wait for the gateway's head.
#[allow(clippy::too_many_arguments)]
pub(super) async fn open_via_machine(
    state: &AppState,
    machine_id: &str,
    handle: &RunnerHandle,
    method: &Method,
    url: &str,
    forward: &HeaderMap,
    body: &[u8],
    record: &mut CallRecord,
) -> Result<Opened, Response> {
    let mut headers = BTreeMap::new();
    for (name, value) in forward.iter() {
        let Ok(value) = value.to_str() else {
            record.finish(
                "refused",
                Some("a header of this call cannot be carried".to_string()),
                Some("bad-request".to_string()),
            );
            return Err(error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                "a header of this call cannot be carried",
                "bad-request",
            ));
        };
        headers.insert(name.as_str().to_string(), value.to_string());
    }
    let call_id = state.gen_id("rc");
    // Pin one relay lane for the whole call: the runner's separate relay
    // WebSocket when it has one (`2.2-W1-04`), else the control connection's
    // relay lane so older runners keep working unchanged.
    let lane = crate::relay_ws::relay_lane(state, handle).await;
    let buffer = AnswerBuffer::new(&call_id, lane.clone());
    let closed = Arc::new(Mutex::new(None));
    let slot = RelayCallSlot {
        call_id: call_id.clone(),
        conn_id: handle.conn_id,
        answer: buffer.clone(),
        closed: closed.clone(),
    };
    // Reads as long as the hub does: dropped when they stop before the
    // answer is over, and then the machine is told to drop the call.
    let guard = MachineCall {
        state: state.clone(),
        call_id: call_id.clone(),
        closed: closed.clone(),
    };
    // To a machine that takes it compressed, a large body goes as zstd: the
    // body of a model call is megabytes of text, and this hop is the slow one.
    let body_zstd_b64 = (handle.relay_zstd && body.len() >= RELAY_COMPRESS_ABOVE_BYTES)
        .then(|| pack_body(body))
        .flatten()
        .filter(|packed| packed.len() <= MAX_VIA_BODY_BYTES);
    // Berry 2.1 (`2.1-W2-02`): if the payload still exceeds the single-frame
    // 6 MiB WS threshold (e.g. multiple uncompressed multimodal images), ship it
    // via ordered 2 MiB `hub.relay_req_chunk` frames before `hub.relay_open`.
    let chunked = body_zstd_b64.is_none() && body.len() > MAX_VIA_BODY_BYTES;
    let mut chunk_count: Option<u32> = None;
    let mut body_sha256: Option<String> = None;
    if chunked {
        let chunks: Vec<&[u8]> = body.chunks(berry_protocol::RELAY_REQ_CHUNK_BYTES).collect();
        let last_idx = chunks.len().saturating_sub(1);
        chunk_count = Some(chunks.len() as u32);
        body_sha256 = Some(hex::encode(sha2::Sha256::digest(body)));
        for (seq, slice) in chunks.into_iter().enumerate() {
            let chunk_params = berry_protocol::RunnerRelayReqChunkParams {
                call_id: call_id.clone(),
                seq: seq as u32,
                data_b64: base64::engine::general_purpose::STANDARD.encode(slice),
                last: seq == last_idx,
            };
            let val = match serde_json::to_value(&chunk_params) {
                Ok(val) => val,
                Err(err) => {
                    record.finish(
                        "error",
                        Some(format!("a relay request chunk could not be written: {err}")),
                        Some("internal".to_string()),
                    );
                    return Err(error_response(
                        StatusCode::BAD_GATEWAY,
                        "api_error",
                        "a relay request chunk could not be written",
                        "relay_chunks_encode_failed",
                    ));
                }
            };
            let frame = crate::ws_util::notification(methods::HUB_RELAY_REQ_CHUNK, val);
            if lane.send(frame.to_string()).await.is_err() {
                record.finish(
                    "error",
                    Some("runner disconnected while sending relay request chunks".to_string()),
                    Some("machine-disconnected".to_string()),
                );
                return Err(error_response(
                    StatusCode::BAD_GATEWAY,
                    "api_error",
                    "the machine disconnected while receiving request chunks",
                    "machine-disconnected",
                ));
            }
        }
    }
    let plain = body_zstd_b64.is_none() && !chunked;
    let params = RunnerRelayOpenParams {
        call_id,
        method: method.as_str().to_string(),
        url: url.to_string(),
        headers,
        body: plain
            .then(|| std::str::from_utf8(body).ok().map(str::to_string))
            .flatten(),
        body_b64: plain
            .then(|| {
                std::str::from_utf8(body)
                    .err()
                    .map(|_| base64::engine::general_purpose::STANDARD.encode(body))
            })
            .flatten(),
        body_zstd_b64,
        chunk_count,
        body_sha256,
    };
    let Ok(params) = serde_json::to_value(&params) else {
        record.finish(
            "error",
            Some("the call could not be written".to_string()),
            Some("internal".to_string()),
        );
        return Err(error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "api_error",
            "the call could not be written",
            "internal",
        ));
    };
    state
        .relay_calls
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(slot.call_id.clone(), slot);
    let answer = crate::state::runner_request_on(
        state,
        &lane,
        methods::HUB_RELAY_OPEN,
        params,
        first_byte_timeout(state),
    )
    .await;
    // A machine still waiting on the gateway is told to stop.
    let head = match answer {
        Ok(value) => serde_json::from_value::<RunnerRelayHead>(value).map_err(|err| {
            (
                "machine-call-failed",
                format!("the machine's answer could not be read: {err}"),
            )
        }),
        Err(rpc) => Err(match rpc.code.as_str() {
            "gateway-unreachable" => (
                "gateway-unreachable",
                format!("the gateway could not be reached ({})", rpc.message),
            ),
            "gateway-first-byte-timeout" | "timeout" => (
                "gateway-first-byte-timeout",
                format!("the gateway did not answer in time ({})", rpc.message),
            ),
            "relay_chunks_incomplete" => (
                "relay_chunks_incomplete",
                format!(
                    "the relay request body arrived incomplete ({})",
                    rpc.message
                ),
            ),
            _ => (
                "machine-went-away",
                format!(
                    "the machine that was to make this call went away ({})",
                    rpc.message
                ),
            ),
        }),
    };
    let head = match head {
        Ok(head) => head,
        Err((code, reason)) => {
            drop(guard);
            record.finish("error", Some(reason), Some(code.to_string()));
            return Err(unreachable_response(code));
        }
    };
    record.row.provider = Some(machine_id.to_string());
    Ok(Opened::Machine(Box::new(MachineAnswer {
        head,
        answer: buffer,
        guard,
    })))
}

/// A call the hub handed to a machine, as long as the hub reads it: when
/// the reading stops before the answer is over, the machine is told to drop
/// the call.
pub(super) struct MachineCall {
    pub(super) state: AppState,
    pub(super) call_id: String,
    /// How the call ended, for the reader when the pieces run out.
    pub(super) closed: Arc<Mutex<Option<CallClosed>>>,
}

impl Drop for MachineCall {
    fn drop(&mut self) {
        let Some(slot) = take_slot(&self.state, &self.call_id) else {
            // The machine ended the answer itself, or went away.
            return;
        };
        slot.answer.abort();
    }
}

pub(super) fn take_slot(state: &AppState, call_id: &str) -> Option<RelayCallSlot> {
    state
        .relay_calls
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(call_id)
}

/// End a call from the hub's side: its reader hears why, and the machine is
/// told to stop making it.
pub(super) fn drop_call(state: &AppState, call_id: &str, reason: String, code: &'static str) {
    let Some(slot) = take_slot(state, call_id) else {
        return;
    };
    close(&slot, CallClosed::Broke(reason, code));
    slot.answer.abort();
}

/// Note how a call ended for its reader, and wake the reader if it is
/// waiting for a piece: the pieces held are read first, then this.
pub(super) fn close(slot: &RelayCallSlot, how: CallClosed) {
    *slot.closed.lock().unwrap_or_else(|p| p.into_inner()) = Some(how);
    slot.answer.changed.notify_one();
}

/// A frame of a call's answer from a runner. Pieces from a connection other
/// than the one the call was handed to are not its own, and are ignored.
pub fn runner_relay_frame(state: &AppState, conn_id: u64, method: &str, params: serde_json::Value) {
    match method {
        methods::RUNNER_RELAY_CHUNK => {
            let Ok(chunk) = serde_json::from_value::<RunnerRelayChunk>(params) else {
                return;
            };
            let slot = state
                .relay_calls
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .get(&chunk.call_id)
                .filter(|slot| slot.conn_id == conn_id)
                .cloned();
            let Some(slot) = slot else {
                return;
            };
            let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&chunk.data) else {
                drop_call(
                    state,
                    &chunk.call_id,
                    "the machine's bytes did not decode".to_string(),
                    "machine-call-failed",
                );
                return;
            };
            if let Err(held) = slot.answer.push(Bytes::from(bytes)) {
                drop_call(
                    state,
                    &chunk.call_id,
                    format!("the caller reads none of this answer: {held} bytes are held for it"),
                    "machine-buffer-full",
                );
            }
        }
        methods::RUNNER_RELAY_END => {
            let Ok(end) = serde_json::from_value::<RunnerRelayEnd>(params) else {
                return;
            };
            if let Some(slot) =
                take_slot(state, &end.call_id).filter(|slot| slot.conn_id == conn_id)
            {
                close(&slot, CallClosed::Ended);
            }
        }
        methods::RUNNER_RELAY_FAILED => {
            let Ok(failed) = serde_json::from_value::<RunnerRelayFailed>(params) else {
                return;
            };
            if let Some(slot) =
                take_slot(state, &failed.call_id).filter(|slot| slot.conn_id == conn_id)
            {
                let code = if failed.message.ends_with("went silent") {
                    "gateway-stream-idle-timeout"
                } else {
                    "gateway-stream-failed"
                };
                close(&slot, CallClosed::Broke(failed.message, code));
            }
        }
        _ => {}
    }
}

/// No more pieces come from `conn_id`: the calls it was making are over,
/// and their readers hear why.
pub fn runner_went_away(state: &AppState, conn_id: u64) {
    let mut calls = state
        .relay_calls
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    calls.retain(|_, slot| {
        if slot.conn_id != conn_id {
            return true;
        }
        close(
            slot,
            CallClosed::Broke(
                "the machine that made this call went away".to_string(),
                "machine-went-away",
            ),
        );
        false
    });
}

/// Largest body [`http_via_machine`] keeps from a machine's answer.
pub(super) const HTTP_VIA_MAX_BODY: usize = 256 * 1024;
/// How long one machine's attempt at such a call may take.
pub(super) const HTTP_VIA_TIMEOUT: Duration = Duration::from_secs(25);

/// Send one small HTTP request through a machine that can reach `url` — the
/// hub itself cannot (a push service the hub's network blocks). It goes
/// through the same `hub.relay_open` path a gateway call takes: the runner
/// makes the request exactly as given and carries the answer back. Tries
/// each runner that said it makes such calls, the given namespace first.
/// Returns the status and the (bounded) body; the error names why the last
/// attempt failed.
pub async fn http_via_machine(
    state: &AppState,
    method: &str,
    url: &str,
    headers: BTreeMap<String, String>,
    body: &[u8],
    namespace: &str,
) -> Result<(u16, Vec<u8>), String> {
    let handles: Vec<RunnerHandle> = {
        let runners = state.runners.read().await;
        let mut same: Vec<RunnerHandle> = Vec::new();
        let mut other: Vec<RunnerHandle> = Vec::new();
        for handle in runners.values().filter(|handle| handle.relays) {
            if handle.namespace == namespace {
                same.push(handle.clone());
            } else {
                other.push(handle.clone());
            }
        }
        same.extend(other);
        same
    };
    if handles.is_empty() {
        return Err("no machine can make calls for the hub".to_string());
    }
    let mut last = "no machine answered".to_string();
    for handle in handles {
        match machine_http(state, &handle, method, url, &headers, body).await {
            Ok(answer) => return Ok(answer),
            Err(reason) => last = reason,
        }
    }
    Err(last)
}

pub(super) async fn machine_http(
    state: &AppState,
    handle: &RunnerHandle,
    method: &str,
    url: &str,
    headers: &BTreeMap<String, String>,
    body: &[u8],
) -> Result<(u16, Vec<u8>), String> {
    let call_id = state.gen_id("http");
    let lane = crate::relay_ws::relay_lane(state, handle).await;
    let answer = AnswerBuffer::new(&call_id, lane.clone());
    let closed: Arc<Mutex<Option<CallClosed>>> = Arc::new(Mutex::new(None));
    state
        .relay_calls
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(
            call_id.clone(),
            RelayCallSlot {
                call_id: call_id.clone(),
                conn_id: handle.conn_id,
                answer: answer.clone(),
                closed: closed.clone(),
            },
        );
    let stop = |state: &AppState| {
        if let Some(slot) = take_slot(state, &call_id) {
            slot.answer.abort();
        }
    };
    let params = RunnerRelayOpenParams {
        call_id: call_id.clone(),
        method: method.to_string(),
        url: url.to_string(),
        headers: headers.clone(),
        body: std::str::from_utf8(body).ok().map(str::to_string),
        body_b64: std::str::from_utf8(body)
            .err()
            .map(|_| base64::engine::general_purpose::STANDARD.encode(body)),
        // The hub's own small calls (a probe, a collect) go as they are.
        body_zstd_b64: None,
        chunk_count: None,
        body_sha256: None,
    };
    let Ok(params) = serde_json::to_value(&params) else {
        stop(state);
        return Err("the call could not be written".to_string());
    };
    let head = match crate::state::runner_request_on(
        state,
        &lane,
        methods::HUB_RELAY_OPEN,
        params,
        HTTP_VIA_TIMEOUT,
    )
    .await
    {
        Ok(value) => serde_json::from_value::<RunnerRelayHead>(value)
            .map_err(|err| format!("the machine's answer could not be read: {err}")),
        Err(rpc) => Err(format!("{}: {}", rpc.code, rpc.message)),
    };
    let head = match head {
        Ok(head) => head,
        Err(reason) => {
            stop(state);
            return Err(reason);
        }
    };
    let mut body_out: Vec<u8> = Vec::new();
    let deadline = Instant::now() + HTTP_VIA_TIMEOUT;
    loop {
        while let Some(bytes) = answer.pop() {
            if body_out.len() + bytes.len() > HTTP_VIA_MAX_BODY {
                stop(state);
                return Err("the machine's answer was larger than this call keeps".to_string());
            }
            body_out.extend_from_slice(&bytes);
        }
        let how = closed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(how) = how {
            return match how {
                CallClosed::Ended => Ok((head.status, body_out)),
                CallClosed::Broke(reason, code) => Err(format!("{code}: {reason}")),
            };
        }
        let now = Instant::now();
        if now >= deadline {
            stop(state);
            return Err("the machine did not finish the call in time".to_string());
        }
        tokio::select! {
            _ = answer.changed.notified() => {}
            _ = tokio::time::sleep(deadline - now) => {}
        }
    }
}

/// Try every gateway the hub holds a key for, from the hub itself, and hold
/// what came of each: which calls the hub makes itself and which it hands to
/// a machine. Only connecting is asked of a gateway — whether it answers at
/// all is what a call finds out — so a slow one is not mistaken for one the
/// hub has no way to. No key is sent. On the catalog's probe rhythm, no more
/// often than [`HUB_REACH_EVERY`].
pub async fn probe_hub_reach(state: &AppState) {
    if state
        .relay_routes
        .tried
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .is_some_and(|at| at.elapsed() < HUB_REACH_EVERY)
    {
        return;
    }
    let snap = state.model_catalog.snapshot().await;
    let gateways: Vec<(String, String)> = snap
        .sources
        .iter()
        .filter(|entry| entry.source.serves("claude") || entry.source.serves("dsh"))
        .filter(|entry| entry.source.relay_machine_id.is_none())
        .filter(|entry| {
            state
                .model_catalog
                .open_key(&snap, &entry.source.id)
                .is_some()
        })
        .map(|entry| (entry.source.id.clone(), entry.source.base_url.clone()))
        .collect();
    if gateways.is_empty() {
        // Nothing to try yet: the first key to arrive is tried on the next tick.
        return;
    }
    *state
        .relay_routes
        .tried
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Instant::now());
    let tries = futures_util::future::join_all(gateways.iter().map(|(id, base)| async move {
        let root = format!("{}/", base.trim().trim_end_matches('/'));
        let tried = reach_http()
            .get(&root)
            .timeout(REACH_ANSWER_TIMEOUT)
            .send()
            .await;
        let (reachable, why) = match tried {
            // Anything back — a refusal included — means the hub got through.
            Ok(response) => (true, format!("http-{}", response.status().as_u16())),
            Err(err) if err.is_connect() => (false, "connect".to_string()),
            // Connected, and no answer in time: a slow gateway, not an
            // unreachable one.
            Err(err) if err.is_timeout() => (true, "slow".to_string()),
            Err(_) => (false, "request".to_string()),
        };
        (id, reachable, why)
    }))
    .await;
    let now = crate::state::now_ms();
    for (id, reachable, why) in tries {
        if state.relay_routes.note_reach(id, reachable, now) {
            tracing::info!(
                source = %id,
                reachable,
                why = %why,
                "what the hub itself can reach changed"
            );
        }
    }
}

/// The client the hub tries its gateways with: no redirects (where it landed
/// is what it asked of), connecting on its own short clock.
pub(super) fn reach_http() -> &'static reqwest::Client {
    static HTTP: OnceLock<reqwest::Client> = OnceLock::new();
    HTTP.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(REACH_CONNECT_TIMEOUT)
            .build()
            .expect("a reach http client")
    })
}
