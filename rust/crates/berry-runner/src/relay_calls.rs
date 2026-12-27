//! `hub.relay_open`: a model call made here on the hub's behalf — to a
//! gateway only this machine reaches (one on the machine's own network, or
//! its own loopback). The hub sends the request exactly as it would have
//! sent it, the gateway's key already where the gateway reads it; this
//! machine only carries it. The gateway's head is the answer to the request,
//! its bytes follow in `runner.relay_chunk` frames up to `runner.relay_end`,
//! and nothing of any of it is logged.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine;
use berry_protocol::{
    RunnerRelayAbortParams, RunnerRelayChunk, RunnerRelayEnd, RunnerRelayFailed, RunnerRelayHead,
    RunnerRelayOpenParams, methods,
};
use tokio_util::sync::CancellationToken;

use crate::spool::Outbox;
use crate::util::lock_or_recover;

/// How long the gateway may take to answer at all (the hub's own limit).
const FIRST_BYTE_TIMEOUT: Duration = Duration::from_secs(180);
/// How long a started stream may stay silent.
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(300);
/// Bytes of the answer carried by one frame.
const CHUNK_BYTES: usize = 48 * 1024;
/// Small pieces of the answer are read together for this long before they
/// go out as one frame: a token at a time would be a frame per token.
const GATHER: Duration = Duration::from_millis(8);

/// What belongs to the runner's own hop, or tells of how the bytes were
/// carried: not the hub's to pass back.
const NOT_FORWARDED: &[&str] = &[
    "connection",
    "keep-alive",
    "transfer-encoding",
    "upgrade",
    "te",
    "trailer",
    "content-length",
    "content-encoding",
];

/// The calls being made for the hub right now, by call id.
pub struct RelayCallManager {
    calls: Arc<Mutex<HashMap<String, CancellationToken>>>,
    outbox: Arc<Outbox>,
}

impl RelayCallManager {
    pub fn new(outbox: Arc<Outbox>) -> Self {
        Self {
            calls: Arc::new(Mutex::new(HashMap::new())),
            outbox,
        }
    }

    /// How many calls are open.
    pub fn open_calls(&self) -> usize {
        lock_or_recover(&self.calls).len()
    }

    /// Answer a `hub.relay_open`: make the call and carry the answer back. A
    /// request that cannot even be built is answered with an error, as a
    /// call that cannot be made is.
    pub fn open(&self, id: Option<String>, params: RunnerRelayOpenParams) {
        let Some(id) = id else {
            tracing::warn!("hub.relay_open with no id: nothing to answer");
            return;
        };
        let call_id = params.call_id.clone();
        let request = match build(&params) {
            Ok(request) => request,
            Err(message) => {
                let outbox = self.outbox.clone();
                tokio::spawn(async move {
                    reply(&outbox, &id, ("invalid_params", message)).await;
                });
                return;
            }
        };
        let token = CancellationToken::new();
        {
            let mut calls = lock_or_recover(&self.calls);
            // The hub never reuses an id; one that comes again replaces the
            // call that had it, which has nowhere to send its bytes anymore.
            if let Some(old) = calls.insert(call_id.clone(), token.clone()) {
                old.cancel();
            }
        }
        tracing::debug!(call_id = %call_id, "making a model call for the hub");
        let outbox = self.outbox.clone();
        let calls = self.calls.clone();
        tokio::spawn(async move {
            run(outbox, id, call_id.clone(), request, token).await;
            lock_or_recover(&calls).remove(&call_id);
        });
    }

    /// Drop the call `call_id`: the caller is gone or the hub reads no further.
    pub fn abort(&self, call_id: &str) {
        if let Some(token) = lock_or_recover(&self.calls).get(call_id) {
            token.cancel();
        }
    }

    /// Drop every call: the connection their answer goes out on is gone.
    pub fn abort_all(&self) {
        let tokens: Vec<CancellationToken> = lock_or_recover(&self.calls)
            .drain()
            .map(|(_, token)| token)
            .collect();
        for token in tokens {
            token.cancel();
        }
    }
}

fn build(params: &RunnerRelayOpenParams) -> Result<reqwest::RequestBuilder, String> {
    let method = reqwest::Method::from_bytes(params.method.as_bytes())
        .map_err(|_| format!("{} is not a method", params.method))?;
    let url = reqwest::Url::parse(&params.url)
        .map_err(|err| format!("the gateway's address is not a URL: {err}"))?;
    let body = match (&params.body, &params.body_b64) {
        (Some(text), _) => text.as_bytes().to_vec(),
        (None, Some(encoded)) => base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|err| format!("the body did not decode: {err}"))?,
        (None, None) => Vec::new(),
    };
    let mut request = http().request(method, url).body(body);
    for (name, value) in &params.headers {
        let name = reqwest::header::HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| format!("{name} is not a header name"))?;
        let value = reqwest::header::HeaderValue::from_str(value)
            .map_err(|_| format!("the value of {} cannot be sent", name.as_str()))?;
        request = request.header(name, value);
    }
    Ok(request)
}

/// The client calls go out with: no timeout of its own (each phase is timed
/// here), no redirects (the gateway's answer is passed on as it came), no
/// decompression (the hub's caller gets the bytes as they came).
pub(crate) fn http() -> &'static reqwest::Client {
    static HTTP: OnceLock<reqwest::Client> = OnceLock::new();
    HTTP.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("a relay http client")
    })
}

async fn run(
    outbox: Arc<Outbox>,
    id: String,
    call_id: String,
    request: reqwest::RequestBuilder,
    token: CancellationToken,
) {
    let sent = tokio::select! {
        _ = token.cancelled() => return,
        sent = tokio::time::timeout(FIRST_BYTE_TIMEOUT, request.send()) => sent,
    };
    let mut response = match sent {
        Ok(Ok(response)) => response,
        Ok(Err(err)) => {
            let code = if err.is_timeout() {
                "gateway-first-byte-timeout"
            } else {
                "gateway-unreachable"
            };
            reply(
                &outbox,
                &id,
                (code, format!("the gateway could not be reached: {err}")),
            )
            .await;
            return;
        }
        Err(_) => {
            reply(
                &outbox,
                &id,
                (
                    "gateway-first-byte-timeout",
                    "the gateway did not answer in time".to_string(),
                ),
            )
            .await;
            return;
        }
    };
    let mut headers = BTreeMap::new();
    for (name, value) in response.headers() {
        if NOT_FORWARDED.contains(&name.as_str()) {
            continue;
        }
        if let Ok(value) = value.to_str() {
            headers.insert(name.as_str().to_string(), value.to_string());
        }
    }
    let head = RunnerRelayHead {
        status: response.status().as_u16(),
        headers,
    };
    if !send(&outbox, &serde_json::json!({"id": id, "result": head})).await {
        return;
    }
    loop {
        let chunk = tokio::select! {
            _ = token.cancelled() => return,
            chunk = tokio::time::timeout(STREAM_IDLE_TIMEOUT, response.chunk()) => chunk,
        };
        match chunk {
            Ok(Ok(Some(bytes))) => {
                let bytes = gather(bytes, &mut response).await;
                for piece in bytes.chunks(CHUNK_BYTES) {
                    let frame = serde_json::json!({
                        "method": methods::RUNNER_RELAY_CHUNK,
                        "params": RunnerRelayChunk {
                            call_id: call_id.clone(),
                            data: base64::engine::general_purpose::STANDARD.encode(piece),
                        }
                    });
                    if !send(&outbox, &frame).await {
                        return;
                    }
                }
            }
            Ok(Ok(None)) => {
                let frame = serde_json::json!({
                    "method": methods::RUNNER_RELAY_END,
                    "params": RunnerRelayEnd {
                        call_id: call_id.clone(),
                    }
                });
                let _ = send(&outbox, &frame).await;
                return;
            }
            Ok(Err(err)) => {
                failed(
                    &outbox,
                    &call_id,
                    &format!("the gateway's stream broke: {err}"),
                )
                .await;
                return;
            }
            Err(_) => {
                failed(&outbox, &call_id, "the gateway's stream went silent").await;
                return;
            }
        }
    }
}

/// What came of the answer so far, with whatever more is at hand right now.
/// Reading ahead is only ever a poll of the body: a poll that finds nothing
/// takes nothing, so giving up on it after [`GATHER`] loses no byte.
async fn gather(first: bytes::Bytes, response: &mut reqwest::Response) -> bytes::Bytes {
    let mut out = first.to_vec();
    while out.len() < CHUNK_BYTES {
        match tokio::time::timeout(GATHER, response.chunk()).await {
            Ok(Ok(Some(more))) => out.extend_from_slice(&more),
            _ => break,
        }
    }
    bytes::Bytes::from(out)
}

/// The answer to the request that opened a call which could not be made.
async fn reply(outbox: &Outbox, id: &str, error: (&str, String)) {
    let frame = serde_json::json!({
        "id": id,
        "error": {"code": error.0, "message": error.1}
    });
    let _ = send(outbox, &frame).await;
}

/// `runner.relay_failed`: the answer broke before it was over.
async fn failed(outbox: &Outbox, call_id: &str, message: &str) {
    let frame = serde_json::json!({
        "method": methods::RUNNER_RELAY_FAILED,
        "params": RunnerRelayFailed {
            call_id: call_id.to_string(),
            message: message.to_string(),
        }
    });
    let _ = send(outbox, &frame).await;
}

async fn send(outbox: &Outbox, frame: &serde_json::Value) -> bool {
    match serde_json::to_string(frame) {
        Ok(text) => outbox.send_raw(text).await,
        Err(err) => {
            tracing::warn!(error = %err, "a relay frame could not be serialized");
            false
        }
    }
}

/// `hub.relay_abort` as the hub sent it, or why it cannot be read.
pub fn abort_params(params: serde_json::Value) -> Result<RunnerRelayAbortParams, String> {
    serde_json::from_value(params).map_err(|err| err.to_string())
}
