//! `hub.relay_open`: a model call made here on the hub's behalf — to a
//! gateway only this machine reaches (one on the machine's own network, or
//! its own loopback). The hub sends the request exactly as it would have
//! sent it, the gateway's key already where the gateway reads it; this
//! machine only carries it. The gateway's head is the answer to the request,
//! its bytes follow in `runner.relay_chunk` frames up to `runner.relay_end`,
//! and nothing of any of it is logged.

use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine;
use berry_protocol::{
    MAX_RELAY_REASSEMBLED_BYTES, RunnerRelayAbortParams, RunnerRelayChunk, RunnerRelayEnd,
    RunnerRelayFailed, RunnerRelayHead, RunnerRelayOpenParams, RunnerRelayReqChunkParams, methods,
};
use tokio::sync::watch;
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

/// One call being made for the hub: how it is dropped, and whether the hub
/// has asked this machine to hold off reading the gateway — it holds enough
/// of the answer for its caller (the last value of `held`, `false` to read).
struct Live {
    token: CancellationToken,
    held: watch::Sender<bool>,
}

/// In-flight chunked request body reassembly state for one `call_id`
/// (`hub.relay_req_chunk`, Berry 2.1 `2.1-W2-02`).
#[derive(Debug, Default)]
struct ReqChunkBuffer {
    expected_seq: u32,
    bytes: Vec<u8>,
    complete: bool,
}

/// The calls being made for the hub right now, by call id.
pub struct RelayCallManager {
    calls: Arc<Mutex<HashMap<String, Live>>>,
    req_chunks: Arc<Mutex<HashMap<String, ReqChunkBuffer>>>,
    outbox: Arc<Outbox>,
}

impl RelayCallManager {
    pub fn new(outbox: Arc<Outbox>) -> Self {
        Self {
            calls: Arc::new(Mutex::new(HashMap::new())),
            req_chunks: Arc::new(Mutex::new(HashMap::new())),
            outbox,
        }
    }

    /// Buffer one ordered `hub.relay_req_chunk` frame for `call_id`. Enforces
    /// strict monotonic `seq` ordering and the `MAX_RELAY_REASSEMBLED_BYTES`
    /// (32 MiB) cap so an oversized/corrupted stream fails loudly instead of OOMing.
    pub fn push_req_chunk(&self, params: RunnerRelayReqChunkParams) -> Result<bool, String> {
        let piece = base64::engine::general_purpose::STANDARD
            .decode(params.data_b64.as_bytes())
            .map_err(|err| format!("invalid base64 in hub.relay_req_chunk: {err}"))?;
        let mut map = lock_or_recover(&self.req_chunks);
        let entry = map.entry(params.call_id.clone()).or_default();
        let expected = entry.expected_seq;
        if params.seq != expected {
            map.remove(&params.call_id);
            return Err(format!(
                "out-of-order hub.relay_req_chunk: expected seq {}, got {}",
                expected, params.seq
            ));
        }
        if entry.bytes.len().saturating_add(piece.len()) > MAX_RELAY_REASSEMBLED_BYTES {
            map.remove(&params.call_id);
            return Err(format!(
                "chunked relay request body exceeds {} byte limit",
                MAX_RELAY_REASSEMBLED_BYTES
            ));
        }
        entry.bytes.extend_from_slice(&piece);
        entry.expected_seq = entry.expected_seq.saturating_add(1);
        entry.complete = params.last;
        Ok(entry.complete)
    }

    /// Take the completed reassembled request body for `call_id`, if present.
    pub fn take_reassembled_req_body(&self, call_id: &str) -> Option<Vec<u8>> {
        let mut map = lock_or_recover(&self.req_chunks);
        if map.get(call_id).is_some_and(|buf| buf.complete) {
            map.remove(call_id).map(|buf| buf.bytes)
        } else {
            None
        }
    }

    /// Drop any staged request chunks for an aborted `call_id`.
    pub fn discard_req_chunks(&self, call_id: &str) {
        lock_or_recover(&self.req_chunks).remove(call_id);
    }

    /// How many calls are open.
    pub fn open_calls(&self) -> usize {
        lock_or_recover(&self.calls).len()
    }

    /// `hub.relay_pause` / `hub.relay_resume`: hold off reading the gateway
    /// for the call, or read again.
    pub fn hold(&self, call_id: &str, held: bool) {
        if let Some(live) = lock_or_recover(&self.calls).get(call_id) {
            let _ = live.held.send(held);
        }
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
        let preassembled = self.take_reassembled_req_body(&call_id);
        let request = match build(&params, preassembled) {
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
        let (held, read_when_released) = watch::channel(false);
        {
            let mut calls = lock_or_recover(&self.calls);
            // The hub never reuses an id; one that comes again replaces the
            // call that had it, which has nowhere to send its bytes anymore.
            if let Some(old) = calls.insert(
                call_id.clone(),
                Live {
                    token: token.clone(),
                    held,
                },
            ) {
                old.token.cancel();
            }
        }
        tracing::debug!(call_id = %call_id, "making a model call for the hub");
        let outbox = self.outbox.clone();
        let calls = self.calls.clone();
        tokio::spawn(async move {
            run(
                outbox,
                id,
                call_id.clone(),
                request,
                read_when_released,
                token,
            )
            .await;
            lock_or_recover(&calls).remove(&call_id);
        });
    }

    /// Drop the call `call_id`: the caller is gone or the hub reads no further.
    pub fn abort(&self, call_id: &str) {
        if let Some(live) = lock_or_recover(&self.calls).get(call_id) {
            live.token.cancel();
        }
    }

    /// Drop every call: the connection their answer goes out on is gone.
    pub fn abort_all(&self) {
        let tokens: Vec<CancellationToken> = lock_or_recover(&self.calls)
            .drain()
            .map(|(_, live)| live.token)
            .collect();
        for token in tokens {
            token.cancel();
        }
    }
}

fn build(
    params: &RunnerRelayOpenParams,
    preassembled: Option<Vec<u8>>,
) -> Result<reqwest::RequestBuilder, String> {
    let method = reqwest::Method::from_bytes(params.method.as_bytes())
        .map_err(|_| format!("{} is not a method", params.method))?;
    let url = reqwest::Url::parse(&params.url)
        .map_err(|err| format!("the gateway's address is not a URL: {err}"))?;
    let body = match preassembled {
        Some(bytes) => bytes,
        None => body_of(params)?,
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

/// The most a body the hub hands over unpacks to: as much as the hub takes
/// of a request body.
const MAX_UNPACKED_BODY_BYTES: usize = 32 * 1024 * 1024;

/// The body of the call, as the gateway is to get it: unpacked when the hub
/// sent it compressed (`bodyZstdB64`, to a runner that said it takes it so),
/// else text or base64 as before; empty for a bodyless call.
fn body_of(params: &RunnerRelayOpenParams) -> Result<Vec<u8>, String> {
    if let Some(packed) = &params.body_zstd_b64 {
        let packed = base64::engine::general_purpose::STANDARD
            .decode(packed)
            .map_err(|err| format!("the packed body did not decode: {err}"))?;
        let decoder = zstd::stream::read::Decoder::new(&packed[..])
            .map_err(|err| format!("the packed body did not unpack: {err}"))?;
        // Read no further than a body can be large, whatever the frame says.
        let mut body = Vec::new();
        decoder
            .take(MAX_UNPACKED_BODY_BYTES as u64 + 1)
            .read_to_end(&mut body)
            .map_err(|err| format!("the packed body did not unpack: {err}"))?;
        if body.len() > MAX_UNPACKED_BODY_BYTES {
            return Err("the packed body is larger than any the hub takes".to_string());
        }
        return Ok(body);
    }
    Ok(match (&params.body, &params.body_b64) {
        (Some(text), _) => text.as_bytes().to_vec(),
        (None, Some(encoded)) => base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|err| format!("the body did not decode: {err}"))?,
        (None, None) => Vec::new(),
    })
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
    mut read_when_released: watch::Receiver<bool>,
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
                // Without the URL: a call's address can carry a token (a Bot API
                // URL does), and this line travels back to the hub.
                (
                    code,
                    format!("the gateway could not be reached: {}", err.without_url()),
                ),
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
        // The hub holds enough of the answer for its caller: stand away
        // from the gateway until it reads again. The gateway's connection
        // stays, and it waits in turn.
        if !released(&mut read_when_released, &token).await {
            return;
        }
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

/// Wait until the hub asks this machine to read the gateway again. `false`
/// when the call is dropped meanwhile. A hub that has said its last word of
/// the call (the sender is gone) is taken as asking to read.
async fn released(held: &mut watch::Receiver<bool>, token: &CancellationToken) -> bool {
    loop {
        if !*held.borrow_and_update() {
            return true;
        }
        tokio::select! {
            _ = token.cancelled() => return false,
            changed = held.changed() => {
                if changed.is_err() {
                    return true;
                }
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

/// `hub.relay_abort`, `hub.relay_pause` or `hub.relay_resume` as the hub sent
/// it, or why it cannot be read.
pub fn abort_params(params: serde_json::Value) -> Result<RunnerRelayAbortParams, String> {
    serde_json::from_value(params).map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A `hub.relay_open` with the body fields of `body` (`body`, `bodyB64`, `bodyZstdB64`).
    fn open_params(body: serde_json::Value) -> RunnerRelayOpenParams {
        let mut value = serde_json::json!({
            "callId": "rc_1", "method": "POST", "url": "https://gateway.test/v1/messages"
        });
        for (key, field) in body.as_object().expect("an object") {
            value[key] = field.clone();
        }
        serde_json::from_value(value).expect("a call")
    }

    #[test]
    fn a_body_the_hub_sent_compressed_is_what_the_gateway_gets() {
        let text: String = (0..5_000)
            .map(|i| {
                format!("{{\"role\":\"user\",\"content\":\"line {i} of a long conversation\"}}\n")
            })
            .collect();
        let packed = zstd::stream::encode_all(text.as_bytes(), 3).expect("packs");
        let params = open_params(serde_json::json!({
            "bodyZstdB64": base64::engine::general_purpose::STANDARD.encode(packed)
        }));
        assert_eq!(body_of(&params).expect("unpacks"), text.into_bytes());

        // A frame that is not base64 or not zstd is refused by name, not read as something else.
        let not_b64 = open_params(serde_json::json!({"bodyZstdB64": "***"}));
        assert!(body_of(&not_b64).unwrap_err().contains("did not decode"));
        let not_zstd = open_params(serde_json::json!({"bodyZstdB64": "aGVsbG8="}));
        assert!(body_of(&not_zstd).unwrap_err().contains("did not unpack"));
    }

    #[test]
    fn a_body_sent_as_before_is_read_as_before() {
        let text = open_params(serde_json::json!({"body": "hello"}));
        assert_eq!(body_of(&text).expect("read"), b"hello".to_vec());
        let encoded = open_params(serde_json::json!({"bodyB64": "aGk="}));
        assert_eq!(body_of(&encoded).expect("read"), b"hi".to_vec());
        assert_eq!(
            body_of(&open_params(serde_json::json!({}))).expect("read"),
            Vec::<u8>::new()
        );
        // A compressed body wins over the plain fields, which the hub then leaves out.
        let both = open_params(serde_json::json!({
            "body": "hello",
            "bodyZstdB64": base64::engine::general_purpose::STANDARD.encode(zstd::stream::encode_all(b"hi".as_slice(), 3).expect("packs"))
        }));
        assert_eq!(body_of(&both).expect("unpacks"), b"hi".to_vec());
    }

    #[test]
    fn holds_and_reads_as_the_hub_says() {
        let token = CancellationToken::new();
        let (held, mut read) = watch::channel(false);
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("a runtime")
            .block_on(async {
                assert!(released(&mut read, &token).await, "not held: reads at once");
                held.send(true).expect("the reader is alive");
                assert!(
                    tokio::time::timeout(Duration::from_millis(50), released(&mut read, &token))
                        .await
                        .is_err(),
                    "held: stands away from the gateway"
                );
                held.send(false).expect("the reader is alive");
                assert!(released(&mut read, &token).await, "released: reads again");
                held.send(true).expect("the reader is alive");
                token.cancel();
                assert!(!released(&mut read, &token).await, "dropped while held");
            });
    }

    #[tokio::test]
    async fn a_hub_gone_silent_on_the_call_lets_it_read() {
        let token = CancellationToken::new();
        let (held, mut read) = watch::channel(true);
        drop(held);
        assert!(released(&mut read, &token).await);
    }

    #[test]
    fn pause_and_resume_read_as_the_hub_writes_them() {
        let params = abort_params(serde_json::json!({"callId": "rc_9"})).expect("read");
        assert_eq!(params.call_id, "rc_9");
        assert!(abort_params(serde_json::json!({"id": "rc_9"})).is_err());
    }

    #[test]
    fn chunked_relay_request_reassembles_large_payload_and_rejects_out_of_order() {
        let outbox = Outbox::new(None);
        let mgr = RelayCallManager::new(outbox);
        // Simulate a 7.5 MiB multimodal body split across 4 ordered 2 MiB chunks.
        let chunk_raw = vec![0xABu8; 2 * 1024 * 1024];
        let chunk_b64 = base64::engine::general_purpose::STANDARD.encode(&chunk_raw);
        for seq in 0..3u32 {
            let done = mgr
                .push_req_chunk(RunnerRelayReqChunkParams {
                    call_id: "rc_big".into(),
                    seq,
                    data_b64: chunk_b64.clone(),
                    last: false,
                })
                .expect("ordered chunk");
            assert!(!done);
        }
        let tail = vec![0xCDu8; 1536 * 1024];
        let done = mgr
            .push_req_chunk(RunnerRelayReqChunkParams {
                call_id: "rc_big".into(),
                seq: 3,
                data_b64: base64::engine::general_purpose::STANDARD.encode(&tail),
                last: true,
            })
            .expect("final chunk");
        assert!(done);
        let assembled = mgr
            .take_reassembled_req_body("rc_big")
            .expect("reassembled bytes");
        assert_eq!(assembled.len(), 3 * 2 * 1024 * 1024 + 1536 * 1024);
        assert_eq!(assembled[0], 0xAB);
        assert_eq!(*assembled.last().unwrap(), 0xCD);

        // Out-of-order seq is rejected and drops staged state.
        let err = mgr
            .push_req_chunk(RunnerRelayReqChunkParams {
                call_id: "rc_bad".into(),
                seq: 2,
                data_b64: base64::engine::general_purpose::STANDARD.encode(b"x"),
                last: true,
            })
            .unwrap_err();
        assert!(err.contains("out-of-order"));
    }
}
