//! dsh's two sidecar bridges (legacy `cli/src/dsh/utils/dshQuestionBridge.ts`
//! and `dshAssistantStreamBridge.ts`).
//!
//! dsh's ACP profile keeps two things off the ACP wire: its native
//! `ask_user_question` tool (the profile has no question request of its own)
//! and the raw assistant stream — dsh-acp sends committed messages only, so a
//! model step is silent until it ends, and retries and context compaction are
//! never reported. Each is brought back by a small Cordis plugin loaded into
//! the dsh process through a `--patch` overlay, which talks to a loopback HTTP
//! server in the runner under a one-run bearer token handed over in the
//! environment and deleted by the plugin once it has read it:
//!
//! * the question bridge, `POST /question`: a question dsh's model asks the
//!   user becomes a `question.requested` on the hub, answered over the same
//!   `respond_question` path as any other, and mapped back into the shape
//!   dsh's tool returns;
//! * the assistant-stream bridge, `POST /stream`: cumulative snapshots of the
//!   text and the reasoning an attempt produced so far, the attempt's end, and
//!   notices (a model request being retried, context compaction, a tool call
//!   being composed for a long time).
//!
//! The bridges ride only the official `dsh --profile acp` shape; an arbitrary
//! adapter must opt in explicitly (`BERRY_DSH_NATIVE_QUESTIONS=1`,
//! `BERRY_DSH_STREAM_BRIDGE=1`), and either can be switched off with `=0`.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use berry_protocol::{BerryEventPayload, Channel};
use futures_util::future::BoxFuture;
use serde_json::{Map, Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

use crate::adapter::{AdapterEvent, EventSink};
use crate::question::{QuestionBroker, QuestionDecision};

/// The plugin that answers dsh's questions, loaded by Cordis in the dsh child.
const ANSWERER: &str = include_str!("dsh_bridges/answerer.mjs");
/// The plugin that taps dsh's assistant stream.
const STREAMER: &str = include_str!("dsh_bridges/streamer.mjs");

const QUESTION_PATH: &str = "/question";
const STREAM_PATH: &str = "/stream";
const QUESTION_BODY_MAX: usize = 64 * 1024;
const STREAM_BODY_MAX: usize = 2 * 1024 * 1024;
/// Request line and headers of one bridge call.
const HEAD_MAX: usize = 16 * 1024;
const ID_MAX: usize = 256;
const SNAPSHOT_MAX: usize = 256 * 1024;
/// The largest live text or reasoning the runner keeps for a subagent child
/// (UTF-16 units, as the plugin counts them): the child's record rides the
/// parent's projection, so its live fields are kept lighter than the parent's
/// own stream.
pub const SUBAGENT_SNAPSHOT_MAX: usize = 64 * 1024;

/// Where the hub and the session are to a turn: the question bridge asks
/// through it, as the adapter's own question handlers do.
#[derive(Clone)]
pub struct QuestionSide {
    pub broker: Arc<QuestionBroker>,
    pub events: EventSink,
    pub cancel: CancellationToken,
    pub timeout: Duration,
    pub session_id: String,
    /// Updated by a warm dsh process as each new turn starts; the bridge
    /// lives for the process, not just one turn.
    pub turn_id: Arc<Mutex<String>>,
}

/// Applies one assistant-stream event to the turn.
pub type OnStream = Arc<dyn Fn(StreamEvent) + Send + Sync>;

/// One bridge as a dsh process is given it.
#[derive(Debug, Clone)]
pub struct Bridge {
    /// The overlay that inserts the plugin.
    pub patch_path: PathBuf,
    pub url: String,
    pub token: String,
}

/// The bridges of one dsh process: their files, their servers, and the dsh
/// session both serve. Dropped when the turn is over: the servers stop and
/// the files go.
pub struct DshBridges {
    dir: PathBuf,
    pub question: Option<Bridge>,
    pub stream: Option<Bridge>,
    acp_session: Arc<Mutex<Option<String>>>,
    stop: CancellationToken,
}

impl Drop for DshBridges {
    fn drop(&mut self) {
        self.stop.cancel();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Whether each bridge rides a launch. `BERRY_DSH_NATIVE_QUESTIONS` and
/// `BERRY_DSH_STREAM_BRIDGE` say outright (`1` on, `0` off); unsaid, they
/// ride only the stock `dsh --profile acp` shape, perhaps with `--patch`
/// overlays — a plugin that patches the official profile may not be loaded
/// into an arbitrary adapter.
pub fn wanted(command: &[String], env: impl Fn(&str) -> Option<String>) -> (bool, bool) {
    let preference = |name: &str| {
        env(name)
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    };
    let official = official_profile(command);
    (
        match preference("BERRY_DSH_NATIVE_QUESTIONS").as_deref() {
            Some("1") => true,
            Some("0") => false,
            _ => official,
        },
        match preference("BERRY_DSH_STREAM_BRIDGE").as_deref() {
            Some("1") => true,
            Some("0") => false,
            _ => official,
        },
    )
}

/// Whether `command` is the stock `dsh --profile acp` CLI, with `--patch`
/// overlays at most.
fn official_profile(command: &[String]) -> bool {
    let Some(program) = command.first() else {
        return false;
    };
    let stem = Path::new(program)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(program);
    let bare = stem
        .strip_suffix(".exe")
        .or_else(|| stem.strip_suffix(".cmd"))
        .unwrap_or(stem);
    if !bare.eq_ignore_ascii_case("dsh") {
        return false;
    }
    let mut profile = None;
    let mut args = command[1..].iter();
    while let Some(arg) = args.next() {
        if arg == "--profile" || arg.starts_with("--profile=") {
            if profile.is_some() {
                return false;
            }
            let value = if arg == "--profile" {
                let Some(next) = args.next() else {
                    return false;
                };
                next.as_str()
            } else {
                &arg["--profile=".len()..]
            };
            if value != "acp" {
                return false;
            }
            profile = Some(value);
        } else if arg == "--patch" || arg.starts_with("--patch=") {
            let path = if arg == "--patch" {
                match args.next() {
                    Some(next) => next.as_str(),
                    None => return false,
                }
            } else {
                &arg["--patch=".len()..]
            };
            if path.trim().is_empty() || path.starts_with('-') {
                return false;
            }
        } else {
            return false;
        }
    }
    profile.is_some()
}

impl DshBridges {
    /// Start the bridges asked for under `dir`: write the plugin files (this
    /// user's own), bind a loopback server for each. `question` is `None`
    /// when the questions are not bridged — or when there is no one to ask
    /// (no hub); `on_stream` likewise for the stream.
    pub async fn start(
        dir: PathBuf,
        question: Option<QuestionSide>,
        on_stream: Option<OnStream>,
    ) -> Result<Self, String> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        // Each turn owns its own directory under the shared parent: dropping
        // one turn's bridges must never remove another concurrent turn's
        // plugin files.
        let owned = dir.join(format!("turn-{}-{nanos:x}", std::process::id()));
        std::fs::create_dir_all(&owned).map_err(|err| format!("{}: {err}", owned.display()))?;
        let acp_session: Arc<Mutex<Option<String>>> = Arc::default();
        let stop = CancellationToken::new();
        let question = match question {
            Some(side) => {
                let bridge_dir = owned.join(format!("questions-{}-{nanos:x}", std::process::id()));
                let patch_path = write_plugin(
                    &bridge_dir,
                    "answerer.mjs",
                    ANSWERER,
                    &format!(
                        "- insert:\n    - id: tool-ask-user\n      name: '@deepseek-ai/dsh-tool-ask-user'\n      config: {{ mode: legacy }}\n    - id: berry-user-questions\n      name: {}\n",
                        serde_json::to_string(&bridge_dir.join("answerer.mjs"))
                            .map_err(|err| err.to_string())?
                    ),
                )?;
                let acp_session = acp_session.clone();
                let bridge = bind(
                    &stop,
                    QUESTION_PATH,
                    QUESTION_BODY_MAX,
                    Arc::new(move |body| -> BoxFuture<'static, Reply> {
                        let side = side.clone();
                        let acp_session = acp_session.clone();
                        Box::pin(async move { answer_question(side, acp_session, body).await })
                    }),
                )
                .await?;
                Some(Bridge {
                    patch_path,
                    url: bridge.url(QUESTION_PATH),
                    token: bridge.token,
                })
            }
            None => None,
        };
        let stream = match on_stream {
            Some(on_stream) => {
                let bridge_dir = owned.join(format!("stream-{}-{nanos:x}", std::process::id()));
                let patch_path = write_plugin(
                    &bridge_dir,
                    "streamer.mjs",
                    STREAMER,
                    &format!(
                        "- insert:\n    - id: berry-assistant-stream\n      name: {}\n",
                        serde_json::to_string(&bridge_dir.join("streamer.mjs"))
                            .map_err(|err| err.to_string())?
                    ),
                )?;
                let acp_session = acp_session.clone();
                let bridge = bind(
                    &stop,
                    STREAM_PATH,
                    STREAM_BODY_MAX,
                    Arc::new(move |body| -> BoxFuture<'static, Reply> {
                        let acp_session = acp_session.clone();
                        let on_stream = on_stream.clone();
                        Box::pin(async move {
                            match parse_stream_event(&body) {
                                Some(event)
                                    if acp_session
                                        .lock()
                                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                                        .as_deref()
                                        == Some(event.session_id()) =>
                                {
                                    on_stream(event);
                                    Reply::status(200)
                                }
                                _ => Reply::status(400),
                            }
                        })
                    }),
                )
                .await?;
                Some(Bridge {
                    patch_path,
                    url: bridge.url(STREAM_PATH),
                    token: bridge.token,
                })
            }
            None => None,
        };
        Ok(Self {
            dir: owned,
            question,
            stream,
            acp_session,
            stop,
        })
    }

    /// Remove the patch/plugin files after the dsh process has loaded them;
    /// the loopback servers stay up for the life of the process.
    pub fn cleanup_files(&self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }

    /// The overlays to patch the dsh process with, the question bridge's
    /// first.
    pub fn patches(&self) -> Vec<PathBuf> {
        self.question
            .iter()
            .chain(self.stream.iter())
            .map(|bridge| bridge.patch_path.clone())
            .collect()
    }

    /// What the process is told of them in its environment: the address and
    /// the token of each. The plugins delete both once they have read them.
    pub fn envs(&self) -> Vec<(String, String)> {
        let mut env = Vec::new();
        if let Some(question) = &self.question {
            env.push(("BERRY_DSH_QUESTIONS_URL".to_string(), question.url.clone()));
            env.push((
                "BERRY_DSH_QUESTIONS_TOKEN".to_string(),
                question.token.clone(),
            ));
        }
        if let Some(stream) = &self.stream {
            env.push(("BERRY_DSH_STREAM_URL".to_string(), stream.url.clone()));
            env.push(("BERRY_DSH_STREAM_TOKEN".to_string(), stream.token.clone()));
        }
        env
    }

    /// The dsh session the process serves, once it is open: both bridges
    /// answer it alone.
    pub fn set_session(&self, session_id: &str) {
        *self
            .acp_session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(session_id.to_string());
    }
}

/// Write a plugin and the overlay that inserts it, for this user alone.
fn write_plugin(dir: &Path, module: &str, source: &str, patch: &str) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|err| format!("{}: {err}", dir.display()))?;
    write_private(&dir.join(module), source)?;
    let patch_path = dir.join("patch.yml");
    write_private(&patch_path, patch)?;
    Ok(patch_path)
}

fn write_private(path: &Path, text: &str) -> Result<(), String> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true).mode(0o600);
    let mut file = options
        .open(path)
        .map_err(|err| format!("{}: {err}", path.display()))?;
    std::io::Write::write_all(&mut file, text.as_bytes())
        .map_err(|err| format!("{}: {err}", path.display()))
}

/// One loopback server of a bridge.
struct Bound {
    port: u16,
    token: String,
}

impl Bound {
    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.port)
    }
}

type Handler = Arc<dyn Fn(Value) -> BoxFuture<'static, Reply> + Send + Sync>;

/// Bind a loopback server for one bridge and serve until `stop`.
async fn bind(
    stop: &CancellationToken,
    path: &'static str,
    body_max: usize,
    handler: Handler,
) -> Result<Bound, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|err| format!("a loopback address for dsh's bridge: {err}"))?;
    let port = listener.local_addr().map_err(|err| err.to_string())?.port();
    let token = one_run_token();
    let serve_token = token.clone();
    let stop = stop.clone();
    tokio::spawn(async move {
        loop {
            let stream = tokio::select! {
                _ = stop.cancelled() => break,
                accepted = listener.accept() => match accepted {
                    Ok((stream, _)) => stream,
                    Err(_) => break,
                },
            };
            let token = serve_token.clone();
            let handler = handler.clone();
            let stop = stop.clone();
            tokio::spawn(async move {
                tokio::select! {
                    _ = stop.cancelled() => {}
                    _ = serve_one(stream, &token, path, body_max, handler) => {}
                }
            });
        }
    });
    Ok(Bound { port, token })
}

/// A bearer token for one run, as the plugins read it: hex and dashes.
fn one_run_token() -> String {
    let mut bytes = [0u8; 16];
    let fresh = std::fs::File::open("/dev/urandom")
        .and_then(|mut file| std::io::Read::read_exact(&mut file, &mut bytes))
        .is_ok();
    if !fresh {
        // Nowhere to draw randomness from: time, the process and its address
        // still tell one run from another.
        use sha2::Digest as _;
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let mixed = sha2::Sha256::digest(format!("berry-dsh-{}-{nanos}", std::process::id()));
        bytes.copy_from_slice(&mixed[..16]);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = hex::encode(bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

struct Reply {
    status: u16,
    body: Option<String>,
}

impl Reply {
    fn status(status: u16) -> Self {
        Self { status, body: None }
    }

    fn json(value: Value) -> Self {
        Self {
            status: 200,
            body: Some(value.to_string()),
        }
    }
}

/// Answer one bridge call: the request line and headers, then the body — up
/// to `body_max` — under the run's token, or 404 for anything else.
async fn serve_one(
    mut stream: TcpStream,
    token: &str,
    path: &str,
    body_max: usize,
    handler: Handler,
) -> std::io::Result<()> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let head_end = loop {
        if let Some(at) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
            break at + 4;
        }
        if buf.len() > HEAD_MAX {
            return respond(&mut stream, Reply::status(413)).await;
        }
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&chunk[..read]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.split("\r\n");
    let mut request_line = lines.next().unwrap_or_default().split_whitespace();
    let method = request_line.next().unwrap_or_default();
    let target = request_line.next().unwrap_or_default();
    let mut content_length = 0usize;
    let mut authorized = false;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        match name.trim().to_ascii_lowercase().as_str() {
            "content-length" => content_length = value.trim().parse().unwrap_or(usize::MAX),
            "authorization" => {
                authorized = value.trim() == format!("Bearer {token}");
            }
            _ => {}
        }
    }
    let reply = if method != "POST" || target != path || !authorized {
        Reply::status(404)
    } else if content_length > body_max {
        Reply::status(413)
    } else {
        // What came with the head is the body's beginning; the rest is still
        // on the wire.
        let mut body = Vec::with_capacity(content_length);
        body.extend_from_slice(&buf[head_end..]);
        if body.len() > content_length {
            body.truncate(content_length);
        }
        let rest = content_length.saturating_sub(body.len());
        let complete = if rest == 0 {
            true
        } else {
            let start = body.len();
            body.resize(content_length, 0);
            stream.read_exact(&mut body[start..]).await.is_ok()
        };
        match complete.then(|| serde_json::from_slice::<Value>(&body)) {
            Some(Ok(value)) => handler(value).await,
            _ => Reply::status(400),
        }
    };
    respond(&mut stream, reply).await
}

async fn respond(stream: &mut TcpStream, reply: Reply) -> std::io::Result<()> {
    let reason = match reply.status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        413 => "Payload Too Large",
        _ => "Internal Server Error",
    };
    let mut head = format!(
        "HTTP/1.1 {} {reason}\r\nConnection: close\r\nContent-Length: {}\r\n",
        reply.status,
        reply.body.as_ref().map(String::len).unwrap_or(0)
    );
    if reply.body.is_some() {
        head.push_str("Content-Type: application/json\r\n");
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;
    if let Some(body) = reply.body {
        stream.write_all(body.as_bytes()).await?;
    }
    stream.shutdown().await
}

// ---------------------------------------------------------------------------
// Questions
// ---------------------------------------------------------------------------

/// Answer one `POST /question`: the body is `{sessionId, questions,
/// toolCallId?}`. Anything else is refused, as is any question before this
/// process has opened its session. A subagent child asks under its own session
/// id; the bridge is process-scoped and its token lives only inside this dsh,
/// so any established session of the process is accepted into the main
/// session's question channel. A cancelled question is an error, which the
/// plugin takes as "nobody answered" — a denial is an answer.
async fn answer_question(
    side: QuestionSide,
    acp_session: Arc<Mutex<Option<String>>>,
    body: Value,
) -> Reply {
    let session = body.get("sessionId").and_then(Value::as_str);
    let questions = body
        .get("questions")
        .and_then(Value::as_array)
        .filter(|questions| !questions.is_empty());
    let tool_call_id = match body.get("toolCallId") {
        None | Some(Value::Null) => None,
        Some(Value::String(id)) if !id.is_empty() && id.len() <= ID_MAX => Some(id.clone()),
        Some(_) => return Reply::status(400),
    };
    let (Some(session), Some(questions)) = (session, questions) else {
        return Reply::status(400);
    };
    if session.is_empty() || session.len() > ID_MAX {
        return Reply::status(400);
    }
    if acp_session
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .is_none()
    {
        return Reply::status(400);
    }
    match ask(side, questions, tool_call_id).await {
        Ok(outcome) => Reply::json(outcome),
        Err(_) => Reply::status(400),
    }
}

/// Ask the hub a question dsh's model put to the user: registered in the
/// broker before it is said, as the adapter's own questions are, and waited
/// for under the turn's cancellation and the question timeout.
async fn ask(
    side: QuestionSide,
    questions: &[Value],
    tool_call_id: Option<String>,
) -> Result<Value, String> {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let request_id = format!(
        "q-dsh-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    );
    let turn_id = side
        .turn_id
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    let record = crate::acp::ask_question_record(
        request_id.clone(),
        &side.session_id,
        &turn_id,
        questions,
        tool_call_id.as_deref(),
    );
    let registration = side
        .broker
        .register(side.session_id.clone(), request_id.clone())
        .await;
    let _ = side.events.send(
        AdapterEvent::new(BerryEventPayload::QuestionRequested { question: record })
            .with_item(request_id.clone())
            .with_channel(Channel::Control),
    );

    enum Wait {
        Decision(Result<QuestionDecision, tokio::sync::oneshot::error::RecvError>),
        Cancelled,
        Timeout,
    }
    let outcome = tokio::select! {
        biased;
        decision = registration.receiver => Wait::Decision(decision),
        _ = side.cancel.cancelled() => Wait::Cancelled,
        _ = tokio::time::sleep(side.timeout) => Wait::Timeout,
    };
    let cancelled = |reason: &str| BerryEventPayload::QuestionCancelled {
        request_id: request_id.clone(),
        reason: Some(reason.to_string()),
    };
    let say = |payload| {
        let _ = side
            .events
            .send(AdapterEvent::new(payload).with_channel(Channel::Control));
    };
    let release = || async {
        side.broker
            .cancel_registration(&side.session_id, &request_id, registration.generation)
            .await;
    };
    match outcome {
        Wait::Decision(Ok(decision)) => match decision.answers {
            Some(web) => {
                let (answers, completed) = native_answers(questions, &web);
                say(BerryEventPayload::QuestionResolved {
                    request_id: request_id.clone(),
                    answers: Some(completed),
                });
                let answered = answers.iter().any(|answer| {
                    answer["selected"].as_array().is_some_and(|s| !s.is_empty())
                        || answer.get("custom").is_some()
                });
                Ok(if answered {
                    json!({"status": "answered", "answers": answers})
                } else {
                    json!({"status": "denied", "reason": "No answers were provided."})
                })
            }
            // Declined: an answer too — every question comes back unanswered.
            None => {
                say(cancelled("declined"));
                Ok(json!({"status": "denied"}))
            }
        },
        Wait::Decision(Err(_)) => {
            say(cancelled("cancelled"));
            Err("cancelled".into())
        }
        Wait::Cancelled => {
            release().await;
            say(cancelled("cancelled"));
            Err("cancelled".into())
        }
        Wait::Timeout => {
            release().await;
            say(cancelled("timeout"));
            Err("timeout".into())
        }
    }
}

/// Where the bridges of a turn live and are written to (this user's own):
/// within the runner's state.
pub fn bridges_dir() -> PathBuf {
    crate::state::resolve_state_dir_or_default(None)
        .map(|dir| dir.join("tmp").join("dsh-bridges"))
        .unwrap_or_else(|| {
            std::env::temp_dir()
                .join("berry-runner")
                .join("dsh-bridges")
        })
}

/// The key a client's explicit answers ride in.
const NATIVE_ANSWERS_KEY: &str = "__berry_dsh_ask_user_v1";

/// Map what the client answered onto what dsh's `ask_user_question` tool
/// returns — one `{id, selected, custom?}` per question, `selected` holding
/// option labels — and what the transcript keeps. The web `AskUserQuestion`
/// footer (and the mobile ports) submit `Record<questionIndex, string[]>`:
/// selected option labels, with any free-text "Other" answer appended in the
/// same array; a client that says explicitly what was selected and what was
/// typed carries it under [`NATIVE_ANSWERS_KEY`]. An unanswered question is
/// an empty `selected` — dsh's own spelling of "the user skipped this".
pub fn native_answers(questions: &[Value], web: &Value) -> (Vec<Value>, Value) {
    let flat: BTreeMap<String, Vec<String>> = web
        .as_object()
        .map(|map| {
            map.iter()
                .filter_map(|(key, value)| {
                    let values = match value {
                        Value::Array(items) => items.clone(),
                        Value::Object(_) => value.get("answers")?.as_array()?.clone(),
                        _ => return None,
                    };
                    Some((
                        key.clone(),
                        values
                            .into_iter()
                            .filter_map(|v| v.as_str().map(String::from))
                            .collect(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    let explicit = flat.get(NATIVE_ANSWERS_KEY).map(|values| {
        values
            .first()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .and_then(|parsed| parsed.as_object().cloned())
            .unwrap_or_default()
    });
    let mut answers = Vec::new();
    let mut by_index = Map::new();
    let mut completed = Map::new();
    for (index, question) in questions.iter().enumerate() {
        let Some(question) = question.as_object() else {
            continue;
        };
        let key = index.to_string();
        let id = question
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .unwrap_or(&key)
            .to_string();
        let labels: HashSet<&str> = question
            .get("options")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|option| option.get("label").and_then(Value::as_str))
            .filter(|label| !label.is_empty())
            .collect();
        let (mut selected, mut custom) = match &explicit {
            // A missing entry in the versioned batch is a per-question skip,
            // not a legacy fallback.
            Some(explicit_answers) => match explicit_answers.get(&key).and_then(Value::as_object) {
                Some(entry) => (
                    entry
                        .get("selected")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .filter(|label| labels.contains(label))
                        .map(String::from)
                        .collect(),
                    entry
                        .get("custom")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|custom| !custom.is_empty())
                        .map(String::from),
                ),
                None => (Vec::new(), None),
            },
            None => {
                let values = flat
                    .get(&key)
                    .or_else(|| (id != NATIVE_ANSWERS_KEY).then(|| flat.get(&id)).flatten());
                legacy_answer(values.unwrap_or(&Vec::new()), &labels)
            }
        };
        if question.get("allowFreeText") == Some(&Value::Bool(false)) {
            custom = None;
        }
        if question.get("multiSelect") != Some(&Value::Bool(true)) {
            selected = if custom.is_some() {
                Vec::new()
            } else {
                selected.into_iter().take(1).collect()
            };
        }
        let mut answer = json!({"id": id, "selected": selected});
        let mut entry = Map::new();
        entry.insert("selected".into(), answer["selected"].clone());
        if let Some(custom) = &custom {
            answer["custom"] = json!(custom);
            entry.insert("custom".into(), json!(custom));
        }
        by_index.insert(key.clone(), Value::Object(entry));
        completed.insert(
            key,
            match &custom {
                Some(custom) => answer["selected"]
                    .as_array()
                    .map(|selected| {
                        selected
                            .iter()
                            .cloned()
                            .chain([json!(custom)])
                            .collect::<Vec<_>>()
                    })
                    .map(Value::Array)
                    .unwrap_or_else(|| json!([custom])),
                None => answer["selected"].clone(),
            },
        );
        answers.push(answer);
    }
    completed.insert(
        NATIVE_ANSWERS_KEY.to_string(),
        json!([Value::Object(by_index).to_string()]),
    );
    (answers, Value::Object(completed))
}

/// A label matching an option is a selection; anything else that was said is
/// free text. An older client may trim its labels: recover an unambiguous
/// trimmed label, but prefer exact matches and never guess among aliases.
fn legacy_answer(values: &[String], labels: &HashSet<&str>) -> (Vec<String>, Option<String>) {
    let mut selected = Vec::new();
    let mut custom = Vec::new();
    for value in values {
        if labels.contains(value.as_str()) {
            selected.push(value.clone());
            continue;
        }
        let trimmed = value.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut candidates = labels.iter().filter(|label| label.trim() == trimmed);
        match (candidates.next(), candidates.next()) {
            (Some(one), None) => selected.push(one.to_string()),
            _ => custom.push(trimmed.to_string()),
        }
    }
    (selected, (!custom.is_empty()).then(|| custom.join(" ")))
}

// ---------------------------------------------------------------------------
// The assistant stream
// ---------------------------------------------------------------------------

/// One observable model request attempt, as the stream plugin reports it.
#[derive(Debug, Clone, PartialEq)]
pub enum StreamEvent {
    /// Cumulative text so far.
    Snapshot {
        session_id: String,
        attempt_id: String,
        reasoning: Option<String>,
        text: Option<String>,
    },
    /// A subagent child's cumulative text so far. The frame is addressed to
    /// the parent session (the one the bridge serves); `child_id` is the
    /// child's own DSH session, mapped onto its `SubagentRecord`.
    SubagentSnapshot {
        session_id: String,
        child_id: String,
        attempt_id: String,
        reasoning: Option<String>,
        text: Option<String>,
    },
    /// A subagent child's tool call began (`tool/call` of the child session).
    SubagentTool {
        session_id: String,
        child_id: String,
        call_id: String,
        name: Option<String>,
        input: Option<Value>,
    },
    /// A subagent child's tool call ended (`tool/result` of the child session).
    SubagentToolResult {
        session_id: String,
        child_id: String,
        call_id: String,
        is_error: bool,
        output: Option<String>,
    },
    /// The attempt settled durably (`committed`) or failed / was cancelled
    /// (`abandoned`).
    End {
        session_id: String,
        attempt_id: String,
        committed: bool,
    },
    /// A durable progress event dsh-acp leaves off the wire.
    Notice { session_id: String, notice: Notice },
    /// The stream plugin's loopback steer server (`/steer`): the runner can
    /// put a prompt into the running turn's inbox instead of cancelling it.
    SteerEndpoint {
        session_id: String,
        port: u16,
        token: String,
    },
}

impl StreamEvent {
    pub fn session_id(&self) -> &str {
        match self {
            StreamEvent::Snapshot { session_id, .. }
            | StreamEvent::SubagentSnapshot { session_id, .. }
            | StreamEvent::SubagentTool { session_id, .. }
            | StreamEvent::SubagentToolResult { session_id, .. }
            | StreamEvent::End { session_id, .. }
            | StreamEvent::Notice { session_id, .. }
            | StreamEvent::SteerEndpoint { session_id, .. } => session_id,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Notice {
    ModelRetry {
        retry: f64,
        max_retries: f64,
        delay_ms: f64,
        code: Option<String>,
        message: Option<String>,
        retry_id: Option<String>,
        provider: Option<String>,
        retryable: Option<bool>,
        status_code: Option<i64>,
    },
    /// DSH finished waiting and started the retried model call.
    RetryStarted {
        retry_id: String,
        retry: Option<i64>,
    },
    CompactionStart {
        compaction_id: Option<String>,
        manual: bool,
    },
    CompactionEnd {
        error: String,
        compaction_id: Option<String>,
    },
    /// DSH's compaction summary (`compaction/summary`).
    CompactionSummary {
        compaction_id: Option<String>,
        summary: String,
        tokens_before: Option<i64>,
        model: Option<String>,
        provider: Option<String>,
    },
    /// DSH provider token accounting (`assistant/message.usage`).
    Usage {
        input_tokens: Option<i64>,
        output_tokens: Option<i64>,
        total_tokens: Option<i64>,
        cache_read_tokens: Option<i64>,
        cache_write_tokens: Option<i64>,
        reasoning_tokens: Option<i64>,
        turn: Option<i64>,
        step: Option<i64>,
        model: Option<String>,
    },
    ToolCallPreparing {
        name: Option<String>,
        chars: f64,
        elapsed_ms: f64,
    },
    ToolRunning {
        name: Option<String>,
        elapsed_ms: f64,
    },
    /// A DSH subagent child produced some assistant text (throttled by the
    /// plugin); shown in the parent session so long subagent runs are visible.
    SubagentProgress {
        child_id: String,
        label: Option<String>,
        text: String,
        final_msg: bool,
        elapsed_ms: Option<f64>,
    },
    /// DSH generated or received a session title (`session/title`).
    SessionTitle { title: String },
    /// DSH's whole todo list (`todo/write`, replaced wholesale on each write).
    TodoList { todos: Vec<TodoListItem> },
    /// DSH entered or left plan mode (`plan/mode`).
    PlanMode { active: bool },
    /// A DSH job (background command / subagent / workflow) registered.
    JobStarted {
        job_id: String,
        kind: Option<String>,
        label: Option<String>,
        started_at_ms: Option<i64>,
        tool_call_id: Option<String>,
        root_call_id: Option<String>,
        owner: Option<String>,
    },
    /// A DSH job settled (completed / killed / failed).
    JobSettled {
        job_id: String,
        status: String,
        detail: Option<String>,
        exit_code: Option<i64>,
        finished_at_ms: Option<i64>,
        cause: Option<String>,
        producer_reported: Option<bool>,
        result: Option<String>,
    },
    /// A DSH command (`command/run` → `command/done`) finished.
    CommandDone {
        command_id: Option<String>,
        name: String,
        outcome: String,
        text: Option<String>,
        source_event_seq: Option<i64>,
    },
    /// DSH's durable goal axis (`goal/change`: create/edit/pause/resume/
    /// block/complete/clear).
    GoalChange {
        operation: String,
        goal_id: String,
        objective: Option<String>,
        phase: Option<String>,
        revision: Option<i64>,
        blocked_message: Option<String>,
        max_goal_rounds: Option<i64>,
        rounds_started: Option<i64>,
        created_at: Option<i64>,
        updated_at: Option<i64>,
        blocked_code: Option<String>,
    },
    /// A DSH subagent child started (`subagent/catalog`).
    SubagentStart {
        child_id: String,
        label: Option<String>,
        mode: Option<String>,
        name: Option<String>,
    },
    /// A DSH subagent child ended (`subagent/end` or the child stream end).
    SubagentEnd {
        child_id: String,
        label: Option<String>,
        text: Option<String>,
        outcome: Option<String>,
    },
    /// A non-user message injected into the transcript (`user/message` with
    /// a non-`user` source: goal rounds, cron, subagent completion, ...).
    InjectedMessage {
        source_kind: String,
        text: String,
        turn: Option<i64>,
    },
    /// Structured `tool/result.meta` / error facts the ACP wire does not carry.
    ToolResultMeta {
        call_id: String,
        meta: Option<Value>,
        error_name: Option<String>,
        error_code: Option<String>,
        error_reason: Option<String>,
    },
    /// DSH's exact turn-end reason (`turn/end`).
    TurnEnd {
        reason_kind: String,
        reason_code: Option<String>,
        reason_message: Option<String>,
        abort_reason: Option<String>,
        turn: Option<i64>,
    },
    /// A DSH slash/host command started (`command/run`).
    CommandStart {
        command_id: String,
        name: String,
        args: Option<String>,
        source: Option<String>,
    },
}

/// One entry of a DSH `todo/write` whole-list snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TodoListItem {
    pub content: String,
    pub status: Option<String>,
}

/// Parse and validate one wire frame; `None` for anything unexpected.
pub fn parse_stream_event(raw: &Value) -> Option<StreamEvent> {
    let session_id = bounded(raw.get("sessionId")?, ID_MAX)?;
    match (raw.get("type")?.as_str()?, raw) {
        ("snapshot", raw) => {
            let attempt_id = bounded(raw.get("attemptId")?, ID_MAX)?;
            let reasoning = optional_bounded(raw.get("reasoning"), SNAPSHOT_MAX)?;
            let text = optional_bounded(raw.get("text"), SNAPSHOT_MAX)?;
            (reasoning.is_some() || text.is_some()).then_some(StreamEvent::Snapshot {
                session_id,
                attempt_id,
                reasoning,
                text,
            })
        }
        ("subagent-snapshot", raw) => {
            let child_id = bounded(raw.get("childId")?, 128)?;
            let attempt_id = bounded(raw.get("attemptId")?, ID_MAX)?;
            let reasoning = optional_bounded(raw.get("reasoning"), SUBAGENT_SNAPSHOT_MAX)?;
            let text = optional_bounded(raw.get("text"), SUBAGENT_SNAPSHOT_MAX)?;
            (reasoning.is_some() || text.is_some()).then_some(StreamEvent::SubagentSnapshot {
                session_id,
                child_id,
                attempt_id,
                reasoning,
                text,
            })
        }
        ("subagent-tool", raw) => {
            let child_id = bounded(raw.get("childId")?, 128)?;
            let call_id = bounded(raw.get("callId")?, 128)?;
            let name = optional_short(raw.get("name"), 120)?;
            let input = raw
                .get("input")
                .filter(|value| value.is_object() || value.is_array())
                .filter(|value| {
                    serde_json::to_string(value)
                        .map(|text| text.len() <= 8192)
                        .unwrap_or(false)
                })
                .cloned();
            Some(StreamEvent::SubagentTool {
                session_id,
                child_id,
                call_id,
                name,
                input,
            })
        }
        ("subagent-tool-result", raw) => {
            let child_id = bounded(raw.get("childId")?, 128)?;
            let call_id = bounded(raw.get("callId")?, 128)?;
            let is_error = raw.get("isError").and_then(Value::as_bool).unwrap_or(false);
            let output = optional_bounded(raw.get("output"), 8000)?;
            Some(StreamEvent::SubagentToolResult {
                session_id,
                child_id,
                call_id,
                is_error,
                output,
            })
        }
        ("end", raw) => {
            let attempt_id = bounded(raw.get("attemptId")?, ID_MAX)?;
            match raw.get("outcome")?.as_str()? {
                outcome @ ("committed" | "abandoned") => Some(StreamEvent::End {
                    session_id,
                    attempt_id,
                    committed: outcome == "committed",
                }),
                _ => None,
            }
        }
        ("notice", raw) => Some(StreamEvent::Notice {
            session_id,
            notice: parse_notice(raw.get("notice")?)?,
        }),
        ("steer-endpoint", raw) => {
            let port = raw.get("port")?.as_u64()?;
            if !(1..=65535).contains(&port) {
                return None;
            }
            let token = bounded(raw.get("token")?, ID_MAX)?;
            Some(StreamEvent::SteerEndpoint {
                session_id,
                port: port as u16,
                token,
            })
        }
        _ => None,
    }
}

/// What the plugin's JavaScript measures: `String.length` counts UTF-16 code
/// units, not UTF-8 bytes. A string the JS side cut at 64K units may be up to
/// three times that many bytes.
fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn bounded(value: &Value, max: usize) -> Option<String> {
    value
        .as_str()
        .filter(|value| !value.is_empty() && utf16_len(value) <= max)
        .map(String::from)
}

/// A string within `max` (UTF-16 units), or absent; a longer one, or of
/// another kind, is nothing valid.
fn optional_bounded(value: Option<&Value>, max: usize) -> Option<Option<String>> {
    match value {
        None => Some(None),
        Some(Value::String(text)) if utf16_len(text) <= max => Some(Some(text.clone())),
        Some(_) => None,
    }
}

fn finite_in_range(value: Option<&Value>, max: f64) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0 && *value <= max)
}

fn optional_short(value: Option<&Value>, max: usize) -> Option<Option<String>> {
    match value {
        None => Some(None),
        Some(Value::Null) => None,
        Some(Value::String(text)) if utf16_len(text) <= max => Some(Some(text.clone())),
        Some(_) => None,
    }
}

fn parse_notice(raw: &Value) -> Option<Notice> {
    Some(match raw.get("kind")?.as_str()? {
        "compaction-start" => Notice::CompactionStart {
            compaction_id: optional_short(raw.get("compactionId"), 128)?,
            manual: raw.get("turn").is_some_and(Value::is_null)
                || raw.get("manual").and_then(Value::as_bool).unwrap_or(false),
        },
        "compaction-end" => Notice::CompactionEnd {
            error: optional_bounded(Some(raw.get("error")?), 400)?.unwrap_or_default(),
            compaction_id: optional_short(raw.get("compactionId"), 128)?,
        },
        "compaction-summary" => Notice::CompactionSummary {
            compaction_id: optional_short(raw.get("compactionId"), 128)?,
            summary: optional_bounded(raw.get("summary"), 8000)?.unwrap_or_default(),
            tokens_before: finite_in_range(raw.get("tokensBefore"), 1e15).map(|v| v as i64),
            model: optional_short(raw.get("model"), 200)?,
            provider: optional_short(raw.get("provider"), 200)?,
        },
        "usage" => Notice::Usage {
            input_tokens: finite_in_range(raw.get("inputTokens"), 1e15).map(|v| v as i64),
            output_tokens: finite_in_range(raw.get("outputTokens"), 1e15).map(|v| v as i64),
            total_tokens: finite_in_range(raw.get("totalTokens"), 1e15).map(|v| v as i64),
            cache_read_tokens: finite_in_range(raw.get("cacheReadTokens"), 1e15).map(|v| v as i64),
            cache_write_tokens: finite_in_range(raw.get("cacheWriteTokens"), 1e15)
                .map(|v| v as i64),
            reasoning_tokens: finite_in_range(raw.get("reasoningTokens"), 1e15).map(|v| v as i64),
            turn: finite_in_range(raw.get("turn"), 1e9).map(|v| v as i64),
            step: finite_in_range(raw.get("step"), 1e9).map(|v| v as i64),
            model: optional_short(raw.get("model"), 200)?,
        },
        "retry-started" => Notice::RetryStarted {
            retry_id: bounded(raw.get("retryId")?, 128)?,
            retry: finite_in_range(raw.get("retry"), 1e6).map(|v| v as i64),
        },
        "subagent-start" => Notice::SubagentStart {
            child_id: bounded(raw.get("childId")?, 128)?,
            label: optional_short(raw.get("label"), 200)?,
            mode: optional_short(raw.get("mode"), 64)?,
            name: optional_short(raw.get("name"), 200)?,
        },
        "subagent-end" => Notice::SubagentEnd {
            child_id: bounded(raw.get("childId")?, 128)?,
            label: optional_short(raw.get("label"), 200)?,
            text: optional_short(raw.get("text"), 2000)?,
            outcome: optional_short(raw.get("outcome"), 64)?,
        },
        "injected-message" => Notice::InjectedMessage {
            source_kind: bounded(raw.get("sourceKind")?, 64)?,
            text: bounded(raw.get("text")?, 2000)?,
            turn: finite_in_range(raw.get("turn"), 1e9).map(|v| v as i64),
        },
        "tool-result-meta" => Notice::ToolResultMeta {
            call_id: bounded(raw.get("callId")?, 128)?,
            meta: raw.get("meta").cloned(),
            error_name: optional_short(raw.get("errorName"), 120)?,
            error_code: optional_short(raw.get("errorCode"), 120)?,
            error_reason: optional_short(raw.get("errorReason"), 400)?,
        },
        "turn-end" => Notice::TurnEnd {
            reason_kind: bounded(raw.get("reasonKind")?, 32)?,
            reason_code: optional_short(raw.get("reasonCode"), 120)?,
            reason_message: optional_short(raw.get("reasonMessage"), 400)?,
            abort_reason: optional_short(raw.get("abortReason"), 64)?,
            turn: finite_in_range(raw.get("turn"), 1e9).map(|v| v as i64),
        },
        "command-start" => Notice::CommandStart {
            command_id: bounded(raw.get("commandId")?, 128)?,
            name: bounded(raw.get("name")?, 80)?,
            args: optional_short(raw.get("args"), 1000)?,
            source: optional_short(raw.get("source"), 64)?,
        },
        "tool-call-preparing" => Notice::ToolCallPreparing {
            chars: finite_in_range(raw.get("chars"), 100_000_000.0)?,
            elapsed_ms: finite_in_range(raw.get("elapsedMs"), 86_400_000.0)?,
            name: optional_short(raw.get("name"), 120)?,
        },
        "tool-running" => Notice::ToolRunning {
            elapsed_ms: finite_in_range(raw.get("elapsedMs"), 86_400_000.0)?,
            name: optional_short(raw.get("name"), 120)?,
        },
        "session-title" => Notice::SessionTitle {
            title: bounded(raw.get("title")?, 200)?,
        },
        "subagent-progress" => Notice::SubagentProgress {
            child_id: optional_short(raw.get("childId"), 128)?.unwrap_or_default(),
            label: optional_short(raw.get("label"), 200)?,
            text: optional_bounded(raw.get("text"), 2000)?.unwrap_or_default(),
            final_msg: raw.get("final").and_then(Value::as_bool).unwrap_or(false),
            elapsed_ms: finite_in_range(raw.get("elapsedMs"), 86_400_000.0),
        },
        "model-retry" => Notice::ModelRetry {
            retry: finite_in_range(raw.get("retry"), 1_000_000.0)?,
            max_retries: finite_in_range(raw.get("maxRetries"), 1_000_000.0)?,
            delay_ms: finite_in_range(raw.get("delayMs"), 3_600_000.0)?,
            code: optional_short(raw.get("code"), 120)?,
            message: optional_short(raw.get("message"), 400)?,
            retry_id: optional_short(raw.get("retryId"), 128)?,
            provider: optional_short(raw.get("provider"), 128)?,
            retryable: raw.get("retryable").and_then(Value::as_bool),
            status_code: finite_in_range(raw.get("statusCode"), 1e6).map(|v| v as i64),
        },
        "todo-list" => {
            let todos = raw
                .get("todos")?
                .as_array()?
                .iter()
                .take(200)
                .filter_map(|entry| {
                    let content = entry.get("content").and_then(Value::as_str)?.trim();
                    if content.is_empty() || utf16_len(content) > 500 {
                        return None;
                    }
                    let status = entry
                        .get("status")
                        .and_then(Value::as_str)
                        .filter(|status| utf16_len(status) <= 32)
                        .map(String::from);
                    Some(TodoListItem {
                        content: content.to_string(),
                        status,
                    })
                })
                .collect();
            Notice::TodoList { todos }
        }
        "plan-mode" => Notice::PlanMode {
            active: raw.get("active")?.as_bool()?,
        },
        "job-started" => Notice::JobStarted {
            job_id: bounded(raw.get("jobId")?, 128)?,
            kind: optional_short(raw.get("jobKind"), 64)?,
            label: optional_short(raw.get("label"), 200)?,
            started_at_ms: finite_in_range(raw.get("startedAtMs"), 4_102_444_800_000.0)
                .map(|value| value as i64),
            tool_call_id: optional_short(raw.get("toolCallId"), 128)?,
            root_call_id: optional_short(raw.get("rootCallId"), 128)?,
            owner: optional_short(raw.get("owner"), 128)?,
        },
        "job-settled" => Notice::JobSettled {
            job_id: bounded(raw.get("jobId")?, 128)?,
            status: bounded(raw.get("status")?, 32)?,
            detail: optional_short(raw.get("detail"), 400)?,
            exit_code: finite_in_range(raw.get("exitCode"), 1_000_000.0).map(|value| value as i64),
            finished_at_ms: finite_in_range(raw.get("finishedAtMs"), 4_102_444_800_000.0)
                .map(|value| value as i64),
            cause: optional_short(raw.get("cause"), 64)?,
            producer_reported: raw.get("producerReported").and_then(Value::as_bool),
            result: optional_short(raw.get("result"), 400)?,
        },
        "command-done" => Notice::CommandDone {
            command_id: optional_short(raw.get("commandId"), 128)?,
            name: bounded(raw.get("name")?, 80)?,
            outcome: bounded(raw.get("outcome")?, 32)?,
            text: optional_short(raw.get("text"), 400)?,
            source_event_seq: finite_in_range(raw.get("sourceEventSeq"), 1e15).map(|v| v as i64),
        },
        "goal-change" => Notice::GoalChange {
            operation: bounded(raw.get("operation")?, 32)?,
            goal_id: optional_short(raw.get("goalId"), 128)?.unwrap_or_default(),
            objective: optional_bounded(raw.get("objective"), 2000)?,
            phase: optional_short(raw.get("phase"), 32)?,
            revision: finite_in_range(raw.get("revision"), 1_000_000_000.0)
                .map(|value| value as i64),
            blocked_message: optional_short(raw.get("blockedMessage"), 400)?,
            max_goal_rounds: finite_in_range(raw.get("maxGoalRounds"), 1_000_000.0)
                .map(|value| value as i64),
            rounds_started: finite_in_range(raw.get("roundsStarted"), 1_000_000.0)
                .map(|value| value as i64),
            created_at: finite_in_range(raw.get("goalCreatedAt"), 4_102_444_800_000.0)
                .map(|value| value as i64),
            updated_at: finite_in_range(raw.get("goalUpdatedAt"), 4_102_444_800_000.0)
                .map(|value| value as i64),
            blocked_code: optional_short(raw.get("blockedCode"), 64)?,
        },
        _ => return None,
    })
}

/// How long a tool has to run (or a tool call's arguments to stream) before
/// "still at it" is worth saying, and how often it is said then.
pub const LONG_TOOL_NOTICE_AFTER_MS: i64 = 30_000;
pub const LONG_TOOL_NOTICE_EVERY: Duration = Duration::from_secs(30);

/// Whether a "still running / still composing" notice has run long enough to
/// be news; everything else is, at its own pace.
pub fn notice_worth_saying_yet(notice: &Notice) -> bool {
    match notice {
        Notice::ToolCallPreparing { elapsed_ms, .. } | Notice::ToolRunning { elapsed_ms, .. } => {
            *elapsed_ms >= LONG_TOOL_NOTICE_AFTER_MS as f64
        }
        _ => true,
    }
}

/// Which notices are said how often at most: the same thing happening again
/// is not news for a while.
fn pacing(notice: &Notice) -> (&'static str, Duration) {
    match notice {
        Notice::ModelRetry { .. } => ("model-retry", Duration::from_secs(4)),
        Notice::RetryStarted { .. } => ("retry-started", Duration::ZERO),
        Notice::CompactionStart { .. } => ("compaction", Duration::from_secs(10)),
        Notice::CompactionEnd { .. } => ("compaction-error", Duration::from_secs(10)),
        Notice::CompactionSummary { .. } => ("compaction-summary", Duration::ZERO),
        Notice::Usage { .. } => ("usage", Duration::ZERO),
        Notice::SubagentStart { .. } => ("subagent-start", Duration::ZERO),
        Notice::SubagentEnd { .. } => ("subagent-end", Duration::ZERO),
        Notice::InjectedMessage { .. } => ("injected-message", Duration::ZERO),
        Notice::ToolResultMeta { .. } => ("tool-result-meta", Duration::ZERO),
        Notice::TurnEnd { .. } => ("turn-end", Duration::ZERO),
        Notice::CommandStart { .. } => ("command-start", Duration::ZERO),
        // A tool that takes a while is worth a word once it has, and then
        // every half minute at most — not from its fifth second, which is
        // how long an ordinary command takes (`notice_worth_saying_yet`).
        Notice::ToolCallPreparing { .. } => ("tool-preparing", LONG_TOOL_NOTICE_EVERY),
        Notice::ToolRunning { .. } => ("tool-running", LONG_TOOL_NOTICE_EVERY),
        // State snapshots, not repeated chatter: each write is the new state.
        Notice::TodoList { .. } => ("todo-list", Duration::ZERO),
        Notice::PlanMode { .. } => ("plan-mode", Duration::ZERO),
        Notice::JobStarted { .. } => ("job-started", Duration::ZERO),
        Notice::JobSettled { .. } => ("job-settled", Duration::ZERO),
        Notice::CommandDone { .. } => ("command-done", Duration::ZERO),
        Notice::GoalChange { .. } => ("goal-change", Duration::ZERO),
        Notice::SubagentProgress { .. } => ("subagent-progress", Duration::ZERO),
        Notice::SessionTitle { .. } => ("session-title", Duration::ZERO),
    }
}

/// The pacing key of a notice and the least time between two of its kind.
pub fn notice_pacing(notice: &Notice) -> (&'static str, Duration) {
    pacing(notice)
}

/// A gateway or transport error as a person can read it: markup (a 502 HTML
/// page, for example) is dropped, whitespace is collapsed and the result is
/// bounded. The raw body stays on the wire for transport diagnostics; it is
/// not useful — and is ugly — in a retry notice.
/// A gateway or provider often wraps its human-readable line in JSON
/// (`{"error":{"message":"..."}}` or `{"message":"..."}`) or sends a whole
/// HTML error page. Say the readable line in the notice; raw gateway ids and
/// markup stay out of the user's chat. Anything else is cleaned as before.
fn readable_error_detail(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if !(trimmed.starts_with('{') || trimmed.starts_with('[')) {
        return None;
    }
    let value: Value = serde_json::from_str(trimmed).ok()?;
    if let Value::String(s) = &value
        && !s.trim().is_empty()
    {
        return Some(s.trim().to_string());
    }
    for pointer in [
        "/error/message",
        "/message",
        "/detail",
        "/reason",
        "/error",
        "/error/detail",
    ] {
        if let Some(found) = value.pointer(pointer).and_then(Value::as_str)
            && !found.trim().is_empty()
        {
            return Some(found.trim().to_string());
        }
    }
    None
}

fn clean_error_detail(text: &str) -> String {
    if let Some(readable) = readable_error_detail(text) {
        return clean_detail_limit(&readable, 160);
    }
    clean_detail_limit(text, 160)
}

fn clean_detail_limit(text: &str, max: usize) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if !in_tag
            && c == '<'
            && chars
                .peek()
                .is_some_and(|next| next.is_ascii_alphabetic() || matches!(next, '/' | '!' | '?'))
        {
            in_tag = true;
            if !out.is_empty() && !out.chars().last().is_some_and(char::is_whitespace) {
                out.push(' ');
            }
            continue;
        }
        if in_tag {
            if c == '>' {
                in_tag = false;
            }
            continue;
        }
        out.push(c);
    }
    let joined = out.split_whitespace().collect::<Vec<_>>().join(" ");
    joined.chars().take(max).collect()
}

/// A notice as the session is told of it.
pub fn notice_message(notice: &Notice) -> String {
    match notice {
        Notice::ModelRetry {
            retry,
            max_retries,
            delay_ms,
            code,
            message,
            ..
        } => {
            let attempt = if *max_retries > 0.0 {
                format!("{retry}/{max_retries}")
            } else {
                format!("{retry}")
            };
            let code = code.as_deref().map(clean_error_detail);
            let message = message.as_deref().map(clean_error_detail);
            let details: Vec<String> = [code.as_deref(), message.as_deref()]
                .into_iter()
                .flatten()
                .filter(|part| !part.is_empty())
                .map(str::to_string)
                .collect();
            let detail = if details.is_empty() {
                String::new()
            } else {
                format!(" ({})", details.join(": "))
            };
            let wait = if *delay_ms > 0.0 {
                format!(" in {}s", (*delay_ms / 1000.0).round().max(1.0))
            } else {
                String::new()
            };
            format!("DSH model request failed{detail}; retrying {attempt}{wait}.")
        }
        Notice::RetryStarted { .. } => "DSH retrying the model request.".to_string(),
        Notice::CompactionStart { .. } => {
            "DSH is compacting the conversation context; replies will resume after it finishes."
                .to_string()
        }
        Notice::CompactionEnd { error, .. } => {
            format!(
                "DSH context compaction failed: {}",
                clean_error_detail(error)
            )
        }
        Notice::CompactionSummary { summary, .. } => {
            format!(
                "DSH compaction summary: {}",
                clean_detail_limit(summary, 400)
            )
        }
        Notice::Usage { .. } => "DSH usage update.".to_string(),
        Notice::SubagentStart { label, .. } => format!(
            "DSH subagent ({}) started.",
            label.as_deref().unwrap_or("subagent")
        ),
        Notice::SubagentEnd { label, text, .. } => format!(
            "DSH subagent ({}) finished: {}",
            label.as_deref().unwrap_or("subagent"),
            clean_detail_limit(text.as_deref().unwrap_or(""), 400)
        ),
        Notice::InjectedMessage {
            source_kind, text, ..
        } => {
            format!(
                "DSH injected ({source_kind}): {}",
                clean_detail_limit(text, 400)
            )
        }
        Notice::ToolResultMeta { .. } => "DSH tool result metadata.".to_string(),
        Notice::TurnEnd { reason_kind, .. } => format!("DSH turn ended: {reason_kind}"),
        Notice::CommandStart { name, .. } => format!("DSH running command {name}."),
        Notice::ToolRunning { name, elapsed_ms } => format!(
            "DSH is still running a tool{}: {}s so far without returning.",
            name.as_deref()
                .filter(|name| !name.trim().is_empty())
                .map(|name| format!(" ({name})"))
                .unwrap_or_default(),
            (elapsed_ms / 1000.0).round().max(1.0) as i64
        ),
        Notice::SessionTitle { title } => format!("DSH session title: {title}"),
        Notice::SubagentProgress {
            label,
            text,
            final_msg,
            elapsed_ms,
            ..
        } => format!(
            "DSH subagent ({}){}: {}",
            label
                .as_deref()
                .filter(|label| !label.trim().is_empty())
                .unwrap_or("subagent"),
            if *final_msg {
                match elapsed_ms {
                    Some(ms) => format!(" finished after {}s", (ms / 1000.0).round() as i64),
                    None => " finished".to_string(),
                }
            } else {
                String::new()
            },
            clean_detail_limit(text, 500)
        ),
        Notice::TodoList { todos } => {
            format!("DSH updated its todo list ({} items).", todos.len())
        }
        Notice::PlanMode { active } => format!(
            "DSH plan mode is now {}.",
            if *active { "on" } else { "off" }
        ),
        Notice::JobStarted {
            job_id,
            label,
            kind,
            ..
        } => format!(
            "DSH started a background job {}{}{}.",
            job_id,
            label
                .as_deref()
                .filter(|label| !label.trim().is_empty())
                .map(|label| format!(" ({label})"))
                .unwrap_or_default(),
            kind.as_deref()
                .filter(|kind| !kind.trim().is_empty())
                .map(|kind| format!(" [{kind}]"))
                .unwrap_or_default()
        ),
        Notice::JobSettled {
            job_id,
            status,
            detail,
            exit_code,
            ..
        } => format!(
            "DSH background job {job_id} settled: {status}{}{}.",
            exit_code
                .map(|code| format!(" (exit code {code})"))
                .unwrap_or_default(),
            detail
                .as_deref()
                .map(clean_error_detail)
                .filter(|detail| !detail.is_empty())
                .map(|detail| format!(" — {detail}"))
                .unwrap_or_default()
        ),
        Notice::CommandDone {
            name,
            outcome,
            text,
            ..
        } => {
            if outcome == "success" {
                format!("DSH ran command {name}.")
            } else {
                format!(
                    "DSH command {name} failed{}.",
                    text.as_deref()
                        .map(clean_error_detail)
                        .filter(|detail| !detail.is_empty())
                        .map(|detail| format!(": {detail}"))
                        .unwrap_or_default()
                )
            }
        }
        Notice::GoalChange {
            operation,
            objective,
            phase,
            ..
        } => match operation.as_str() {
            "clear" => "DSH cleared its goal.".to_string(),
            _ => format!(
                "DSH goal {}: {}",
                match phase.as_deref() {
                    Some("complete") => "complete",
                    Some("paused") => "paused",
                    Some("blocked") => "blocked",
                    _ => "updated",
                },
                objective.clone().unwrap_or_default()
            ),
        },
        Notice::ToolCallPreparing {
            name,
            chars,
            elapsed_ms,
        } => format!(
            "DSH is still composing a tool call{}: {} characters of arguments streamed over {}s without committing yet.",
            name.as_deref()
                .map(|name| format!(" ({name})"))
                .unwrap_or_default(),
            thousands(*chars as u64),
            (elapsed_ms / 1000.0).round().max(1.0)
        ),
    }
}

/// A number as it is written with thousands separated.
fn thousands(mut value: u64) -> String {
    let mut groups = Vec::new();
    loop {
        groups.push((value % 1000).to_string());
        value /= 1000;
        if value == 0 {
            break;
        }
    }
    groups.reverse();
    groups.join(",")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The official shape, and what is not.
    #[test]
    fn the_bridges_ride_the_official_profile_unless_said_otherwise() {
        let none = |_: &str| None::<String>;
        assert!(wanted(&["dsh".into(), "--profile".into(), "acp".into()], none).0);
        let patched = [
            "dsh".to_string(),
            "--profile=acp".to_string(),
            "--patch".to_string(),
            "/tmp/a.yml".to_string(),
        ];
        assert_eq!(wanted(&patched, none), (true, true));
        for other in [
            vec!["/opt/wrapper".to_string()],
            vec!["dsh".to_string()],
            vec![
                "dsh".to_string(),
                "--profile".to_string(),
                "other".to_string(),
            ],
            vec![
                "dsh".to_string(),
                "--profile".to_string(),
                "acp".to_string(),
                "--x".to_string(),
            ],
            vec!["dsh".to_string(), "--patch".to_string()],
        ] {
            assert_eq!(wanted(&other, none), (false, false), "{other:?}");
        }
        let env = |name: &str| match name {
            "BERRY_DSH_NATIVE_QUESTIONS" => Some("1".to_string()),
            "BERRY_DSH_STREAM_BRIDGE" => Some(" 0 ".to_string()),
            _ => None,
        };
        assert_eq!(wanted(&["/opt/wrapper".to_string()], env), (true, false));
        assert_eq!(wanted(&patched, env), (true, false));
    }

    #[test]
    fn a_token_is_hex_and_dashes_and_never_twice_the_same() {
        let first = one_run_token();
        let second = one_run_token();
        assert_ne!(first, second);
        assert!(first.len() == 36 && first.starts_with(|c: char| c.is_ascii_hexdigit()));
        assert!(first.chars().all(|c| c.is_ascii_hexdigit() || c == '-'));
    }

    #[test]
    fn answers_are_mapped_from_what_the_client_sent() {
        let questions = vec![
            json!({"id": "q1", "question": "Which?", "options": [{"label": "Red"}, {"label": "Blue"}]}),
            json!({"question": "Why?", "options": [{"label": "A"}], "multiSelect": true}),
            json!({"id": "q3", "question": "Free?", "options": [], "allowFreeText": false}),
            json!({"question": "Skipped?", "options": [{"label": "  Padded  "}]}),
        ];
        // Index-keyed labels, as the web footer submits them; a free-text
        // answer is another string in the same array.
        let web =
            json!({"0": ["Blue"], "1": ["A", "A", "because"], "2": ["typed"], "3": ["Padded"]});
        let (answers, completed) = native_answers(&questions, &web);
        assert_eq!(
            answers,
            vec![
                json!({"id": "q1", "selected": ["Blue"]}),
                json!({"id": "1", "selected": ["A", "A"], "custom": "because"}),
                json!({"id": "q3", "selected": []}),
                json!({"id": "3", "selected": ["  Padded  "]}),
            ]
        );
        assert_eq!(completed["0"], json!(["Blue"]));
        assert_eq!(completed["1"], json!(["A", "A", "because"]));
        assert!(completed.get(NATIVE_ANSWERS_KEY).is_some());

        // Keyed by id; a single selection keeps its first label only.
        let web = json!({"q1": ["Red", "Blue"]});
        let (answers, _) = native_answers(&questions, &web);
        assert_eq!(answers[0], json!({"id": "q1", "selected": ["Red"]}));
        assert_eq!(
            answers[1],
            json!({"id": "1", "selected": []}),
            "nothing said: skipped"
        );
        // The `{answers: [...]}` envelope, and a value under no label being free text.
        let web = json!({"1": {"answers": ["not a label"]}, "2": ["typed"]});
        let (answers, _) = native_answers(&questions, &web);
        assert_eq!(
            answers[1],
            json!({"id": "1", "selected": [], "custom": "not a label"})
        );
        assert_eq!(
            answers[2],
            json!({"id": "q3", "selected": []}),
            "no free text allowed"
        );

        // Explicit answers in the versioned batch: a missing entry is a skip.
        let web = json!({NATIVE_ANSWERS_KEY: [r#"{"0": {"selected": ["Red"], "custom": "  "}, "1": {"selected": ["nope", "A"], "custom": "why not"}}"#]});
        let (answers, completed) = native_answers(&questions, &web);
        assert_eq!(answers[0], json!({"id": "q1", "selected": ["Red"]}));
        assert_eq!(
            answers[1],
            json!({"id": "1", "selected": ["A"], "custom": "why not"})
        );
        assert_eq!(answers[2], json!({"id": "q3", "selected": []}));
        assert_eq!(completed["0"], json!(["Red"]));
        // Undecodable: every question skipped, never read as legacy answers.
        let web = json!({NATIVE_ANSWERS_KEY: ["junk"], "0": ["Red"]});
        let (answers, _) = native_answers(&questions, &web);
        assert_eq!(answers[0], json!({"id": "q1", "selected": []}));
    }

    #[test]
    fn stream_frames_are_parsed_and_refused_as_the_legacy_bridge_did() {
        let snapshot = parse_stream_event(
            &json!({"type": "snapshot", "sessionId": "s1", "attemptId": "a1", "text": "hi", "reasoning": ""}),
        );
        assert_eq!(
            snapshot,
            Some(StreamEvent::Snapshot {
                session_id: "s1".into(),
                attempt_id: "a1".into(),
                reasoning: Some(String::new()),
                text: Some("hi".into()),
            })
        );
        assert_eq!(
            parse_stream_event(
                &json!({"type": "end", "sessionId": "s1", "attemptId": "a1", "outcome": "abandoned"})
            ),
            Some(StreamEvent::End {
                session_id: "s1".into(),
                attempt_id: "a1".into(),
                committed: false,
            })
        );
        assert!(
            parse_stream_event(&json!({"type": "snapshot", "sessionId": "s1", "attemptId": "a1"}))
                .is_none(),
            "nothing said"
        );
        assert!(
            parse_stream_event(
                &json!({"type": "snapshot", "sessionId": "s1", "attemptId": "a1", "text": 5})
            )
            .is_none()
        );
        assert!(
            parse_stream_event(
                &json!({"type": "end", "sessionId": "s1", "attemptId": "a1", "outcome": "maybe"})
            )
            .is_none()
        );
        assert!(parse_stream_event(&json!({"type": "notice", "sessionId": "s1", "notice": {"kind": "model-retry", "retry": 1, "maxRetries": 3, "delayMs": -1}})).is_none());
        assert!(
            parse_stream_event(
                &json!({"type": "notice", "sessionId": "", "notice": {"kind": "compaction-start"}})
            )
            .is_none()
        );
        assert_eq!(
            parse_stream_event(
                &json!({"type": "notice", "sessionId": "s1", "notice": {"kind": "compaction-end", "error": ""}})
            ),
            Some(StreamEvent::Notice {
                session_id: "s1".into(),
                notice: Notice::CompactionEnd {
                    error: String::new(),
                    compaction_id: None,
                },
            }),
            "a compaction that finished is reported with an empty error"
        );
        assert_eq!(
            parse_stream_event(
                &json!({"type": "notice", "sessionId": "s1", "notice": {"kind": "model-retry", "retry": 2, "maxRetries": 3, "delayMs": 5000, "code": "ECONNRESET", "message": " socket hang up "}})
            ),
            Some(StreamEvent::Notice {
                session_id: "s1".into(),
                notice: Notice::ModelRetry {
                    retry: 2.0,
                    max_retries: 3.0,
                    delay_ms: 5000.0,
                    code: Some("ECONNRESET".into()),
                    message: Some(" socket hang up ".into()),
                    retry_id: None,
                    provider: None,
                    retryable: None,
                    status_code: None,
                },
            })
        );
    }

    #[test]
    fn new_structured_notices_parse_from_the_plugin_wire() {
        let parse = |notice: Value| {
            parse_stream_event(&json!({"type": "notice", "sessionId": "s1", "notice": notice}))
        };
        assert!(matches!(
            parse(json!({"kind": "usage", "inputTokens": 10, "outputTokens": 4, "cacheReadTokens": 2, "reasoningTokens": 1, "step": 3, "model": "m"})),
            Some(StreamEvent::Notice { notice: Notice::Usage { input_tokens: Some(10), output_tokens: Some(4), cache_read_tokens: Some(2), reasoning_tokens: Some(1), step: Some(3), model: Some(ref model), .. }, .. }) if model == "m"
        ));
        assert!(matches!(
            parse(json!({"kind": "compaction-start", "compactionId": "c-1", "turn": null})),
            Some(StreamEvent::Notice { notice: Notice::CompactionStart { compaction_id: Some(ref id), manual: true }, .. }) if id == "c-1"
        ));
        assert!(matches!(
            parse(json!({"kind": "compaction-summary", "compactionId": "c-1", "summary": "kept", "tokensBefore": 900})),
            Some(StreamEvent::Notice { notice: Notice::CompactionSummary { compaction_id: Some(ref id), ref summary, tokens_before: Some(900), .. }, .. })
                if id == "c-1" && summary == "kept"
        ));
        assert!(matches!(
            parse(json!({"kind": "compaction-end", "error": "", "compactionId": "c-1"})),
            Some(StreamEvent::Notice { notice: Notice::CompactionEnd { compaction_id: Some(ref id), ref error }, .. })
                if id == "c-1" && error.is_empty()
        ));
        assert!(matches!(
            parse(json!({"kind": "subagent-start", "childId": "ch-1", "label": "worker", "mode": "continuable"})),
            Some(StreamEvent::Notice { notice: Notice::SubagentStart { ref child_id, ref label, ref mode, .. }, .. })
                if child_id == "ch-1" && label.as_deref() == Some("worker") && mode.as_deref() == Some("continuable")
        ));
        assert!(matches!(
            parse(json!({"kind": "subagent-end", "childId": "ch-1", "label": "worker", "text": "result", "outcome": "completed"})),
            Some(StreamEvent::Notice { notice: Notice::SubagentEnd { ref child_id, ref text, .. }, .. })
                if child_id == "ch-1" && text.as_deref() == Some("result")
        ));
        assert!(matches!(
            parse(json!({"kind": "turn-end", "reasonKind": "error", "reasonCode": "RATE_LIMITED", "reasonMessage": "slow down"})),
            Some(StreamEvent::Notice { notice: Notice::TurnEnd { ref reason_kind, ref reason_code, .. }, .. })
                if reason_kind == "error" && reason_code.as_deref() == Some("RATE_LIMITED")
        ));
        assert!(matches!(
            parse(json!({"kind": "tool-result-meta", "callId": "call-1", "meta": {"diff": "x"}, "errorCode": "E1", "errorReason": "bad"})),
            Some(StreamEvent::Notice { notice: Notice::ToolResultMeta { ref call_id, meta: Some(ref meta), ref error_code, .. }, .. })
                if call_id == "call-1" && meta["diff"] == "x" && error_code.as_deref() == Some("E1")
        ));
        assert!(matches!(
            parse(json!({"kind": "command-start", "commandId": "cmd-1", "name": "compact", "args": "", "source": "slash"})),
            Some(StreamEvent::Notice { notice: Notice::CommandStart { ref command_id, ref name, .. }, .. })
                if command_id == "cmd-1" && name == "compact"
        ));
        assert!(matches!(
            parse(json!({"kind": "injected-message", "sourceKind": "goal", "text": "round 2", "turn": 4})),
            Some(StreamEvent::Notice { notice: Notice::InjectedMessage { ref source_kind, ref text, .. }, .. })
                if source_kind == "goal" && text == "round 2"
        ));
        assert!(matches!(
            parse(json!({"kind": "job-settled", "jobId": "j-1", "status": "completed", "exitCode": 0, "cause": "exit", "result": "done"})),
            Some(StreamEvent::Notice { notice: Notice::JobSettled { ref job_id, ref cause, ref result, .. }, .. })
                if job_id == "j-1" && cause.as_deref() == Some("exit") && result.as_deref() == Some("done")
        ));
        assert!(matches!(
            parse(json!({"kind": "goal-change", "operation": "update", "goalId": "g-1", "objective": "ship", "phase": "active", "revision": 3, "maxGoalRounds": 5, "roundsStarted": 2, "blockedCode": "X"})),
            Some(StreamEvent::Notice { notice: Notice::GoalChange { ref goal_id, revision: Some(3), max_goal_rounds: Some(5), rounds_started: Some(2), ref blocked_code, .. }, .. })
                if goal_id == "g-1" && blocked_code.as_deref() == Some("X")
        ));
    }

    #[test]
    fn bridge_text_limits_count_utf16_units_as_the_plugin_does() {
        // 64K CJK characters are 64K UTF-16 units (what the plugin's
        // `String.length` counts) but 192K UTF-8 bytes.
        let at_limit = "汉".repeat(SNAPSHOT_MAX);
        assert_eq!(at_limit.len(), SNAPSHOT_MAX * 3);
        assert!(
            parse_stream_event(&json!({
                "type": "snapshot", "sessionId": "s1", "attemptId": "a1", "text": at_limit
            }))
            .is_some()
        );
        let over = "汉".repeat(SNAPSHOT_MAX + 1);
        assert!(
            parse_stream_event(&json!({
                "type": "snapshot", "sessionId": "s1", "attemptId": "a1", "text": over
            }))
            .is_none()
        );
        // An emoji is one code point but two UTF-16 units.
        let emoji = "😀".repeat(SNAPSHOT_MAX / 2);
        assert!(utf16_len(&emoji) <= SNAPSHOT_MAX);
        assert!(
            parse_stream_event(&json!({
                "type": "snapshot", "sessionId": "s1", "attemptId": "a1", "text": emoji
            }))
            .is_some()
        );
    }

    #[test]
    fn the_largest_snapshot_fits_one_stream_body_and_one_hub_event() {
        // Both fields at the UTF-16 limit, every character a 3-byte CJK BMP
        // char: the worst-case snapshot frame must still fit the bridge body
        // limit and the hub's 2 MiB event payload limit.
        let big = "汉".repeat(SNAPSHOT_MAX);
        let frame = serde_json::json!({
            "type": "snapshot", "sessionId": "s1", "attemptId": "a1",
            "text": big, "reasoning": big
        });
        let bytes = serde_json::to_vec(&frame).expect("json").len();
        assert!(
            bytes < STREAM_BODY_MAX,
            "snapshot {bytes} B fits STREAM_BODY_MAX"
        );
        assert!(
            bytes < 2 * 1024 * 1024,
            "snapshot {bytes} B fits the hub 2 MiB event limit"
        );
        assert!(parse_stream_event(&frame).is_some());
    }

    #[tokio::test]
    async fn dropping_one_turns_bridges_keeps_another_turns_files() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let parent = std::env::temp_dir().join(format!(
            "berry-dsh-bridges-test-{}-{nanos:x}",
            std::process::id()
        ));
        std::fs::create_dir_all(&parent).unwrap();
        let on_stream = || Arc::new(|_: StreamEvent| {}) as OnStream;
        let first = DshBridges::start(parent.clone(), None, Some(on_stream()))
            .await
            .unwrap();
        let second = DshBridges::start(parent.clone(), None, Some(on_stream()))
            .await
            .unwrap();
        let second_patch = second.stream.as_ref().unwrap().patch_path.clone();
        let second_dir = second_patch.parent().unwrap().to_path_buf();
        assert_ne!(first.dir, second.dir);
        drop(first);
        assert!(
            second_patch.exists(),
            "another concurrent turn's bridge files must survive"
        );
        drop(second);
        assert!(!second_dir.exists());
        let _ = std::fs::remove_dir_all(&parent);
    }

    #[test]
    fn notices_are_worded_as_before_and_paced_by_kind() {
        let retry = Notice::ModelRetry {
            retry: 2.0,
            max_retries: 3.0,
            delay_ms: 5000.0,
            code: Some("ECONNRESET".into()),
            message: Some(" socket hang up ".into()),
            retry_id: None,
            provider: None,
            retryable: None,
            status_code: None,
        };
        assert_eq!(
            notice_message(&retry),
            "DSH model request failed (ECONNRESET: socket hang up); retrying 2/3 in 5s."
        );
        assert_eq!(
            notice_pacing(&retry),
            ("model-retry", Duration::from_secs(4))
        );
        let bare = Notice::ModelRetry {
            retry: 4.0,
            max_retries: 0.0,
            delay_ms: 0.0,
            code: None,
            message: None,
            retry_id: None,
            provider: None,
            retryable: None,
            status_code: None,
        };
        assert_eq!(
            notice_message(&bare),
            "DSH model request failed; retrying 4."
        );
        assert_eq!(
            notice_message(&Notice::CompactionStart {
                compaction_id: None,
                manual: false
            }),
            "DSH is compacting the conversation context; replies will resume after it finishes."
        );
        assert_eq!(
            notice_message(&Notice::CompactionEnd {
                error: "disk full".into(),
                compaction_id: None,
            }),
            "DSH context compaction failed: disk full"
        );
        assert_eq!(
            notice_message(&Notice::ModelRetry {
                retry: 1.0,
                max_retries: 5.0,
                delay_ms: 1000.0,
                code: Some("SERVER".into()),
                message: Some(
                    "502 <html>\r\n<head><title>502 Bad Gateway</title></head><body>nginx</body></html>"
                        .into()
                ),
                retry_id: None,
                provider: None,
                retryable: None,
                status_code: None,
            }),
            "DSH model request failed (SERVER: 502 502 Bad Gateway nginx); retrying 1/5 in 1s."
        );
        // A JSON gateway error says its readable message, not the raw object.
        assert_eq!(
            notice_message(&Notice::ModelRetry {
                retry: 1.0,
                max_retries: 5.0,
                delay_ms: 2000.0,
                code: Some("429".into()),
                message: Some(
                    r#"{"error":{"message":"Rate limit exceeded for model gateway key k_123","type":"rate_limit"}}"#
                        .into()
                ),
                retry_id: None,
                provider: None,
                retryable: None,
                status_code: None,
            }),
            "DSH model request failed (429: Rate limit exceeded for model gateway key k_123); retrying 1/5 in 2s."
        );
        assert_eq!(
            notice_message(&Notice::ToolCallPreparing {
                name: Some("write_file".into()),
                chars: 1234567.0,
                elapsed_ms: 8200.0,
            }),
            "DSH is still composing a tool call (write_file): 1,234,567 characters of arguments streamed over 8s without committing yet."
        );
        // A tool is "still at it" only once it has run long, and then every
        // half minute: an ordinary command's fifth second is not news.
        let running = |elapsed_ms| Notice::ToolRunning {
            elapsed_ms,
            name: Some("bash".into()),
        };
        assert!(!notice_worth_saying_yet(&running(5_000.0)));
        assert!(!notice_worth_saying_yet(&running(29_999.0)));
        assert!(notice_worth_saying_yet(&running(30_000.0)));
        assert_eq!(
            notice_pacing(&running(30_000.0)),
            ("tool-running", Duration::from_secs(30))
        );
        assert_eq!(
            notice_pacing(&Notice::ToolCallPreparing {
                name: None,
                chars: 1.0,
                elapsed_ms: 30_000.0
            })
            .1,
            Duration::from_secs(30)
        );
        assert!(notice_worth_saying_yet(&Notice::CommandStart {
            command_id: "c1".into(),
            name: "npm".into(),
            args: None,
            source: None
        }));
        assert_eq!(
            notice_pacing(&Notice::CompactionStart {
                compaction_id: None,
                manual: false
            })
            .0,
            "compaction"
        );
        assert_eq!(
            notice_pacing(&Notice::CompactionEnd {
                error: String::new(),
                compaction_id: None,
            })
            .0,
            "compaction-error"
        );
    }

    /// The server, end to end: the token, the path, the body bound.
    #[tokio::test]
    async fn a_bridge_server_answers_its_own_calls_alone() {
        let stop = CancellationToken::new();
        let bound = bind(
            &stop,
            "/stream",
            16,
            Arc::new(|body| -> BoxFuture<'static, Reply> {
                Box::pin(async move { Reply::json(json!({"echo": body["x"]})) })
            }),
        )
        .await
        .unwrap();
        let url = bound.url("/stream");
        let port = bound.port;

        let call = |path: &'static str, token: &'static str, body: &'static str| async move {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            let head = format!(
                "POST {path} HTTP/1.1\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(head.as_bytes()).await.unwrap();
            let mut response = Vec::new();
            stream.read_to_end(&mut response).await.unwrap();
            String::from_utf8_lossy(&response).to_string()
        };
        let token: &'static str = Box::leak(bound.token.clone().into_boxed_str());
        let ok = call("/stream", token, r#"{"x": 1}"#).await;
        assert!(ok.starts_with("HTTP/1.1 200 OK"), "{ok}");
        assert!(ok.ends_with(r#"{"echo":1}"#), "{ok}");
        assert!(
            call("/question", token, "{}")
                .await
                .starts_with("HTTP/1.1 404")
        );
        assert!(
            call("/stream", "not-the-token", "{}")
                .await
                .starts_with("HTTP/1.1 404")
        );
        assert!(
            call("/stream", token, "{\"x\": \"larger than sixteen\"}")
                .await
                .starts_with("HTTP/1.1 413")
        );
        assert!(
            call("/stream", token, "not json")
                .await
                .starts_with("HTTP/1.1 400")
        );
        let _ = url;
        stop.cancel();
    }

    /// A question through the bridge: said to the hub, answered by it, mapped
    /// for dsh — and refused for a session the process does not serve.
    #[tokio::test]
    async fn a_question_is_asked_through_the_hub_and_answered_in_dshs_shape() {
        let (events, mut received) = tokio::sync::mpsc::unbounded_channel();
        let side = QuestionSide {
            broker: Arc::new(QuestionBroker::new()),
            events: EventSink::new(events),
            cancel: CancellationToken::new(),
            timeout: Duration::from_secs(30),
            session_id: "sess-1".into(),
            turn_id: Arc::new(Mutex::new("turn_1".into())),
        };
        let acp_session: Arc<Mutex<Option<String>>> = Arc::default();
        let body = json!({"sessionId": "native-1", "questions": [{"id": "q1", "question": "Which?", "options": [{"label": "Red"}, {"label": "Blue"}]}], "toolCallId": "call-1"});
        // Not this process's session: refused before anything is asked.
        assert_eq!(
            answer_question(side.clone(), acp_session.clone(), body.clone())
                .await
                .status,
            400
        );
        assert!(received.try_recv().is_err(), "nothing was said");

        *acp_session.lock().unwrap() = Some("native-1".into());
        let asking = tokio::spawn({
            let side = side.clone();
            let acp_session = acp_session.clone();
            async move { answer_question(side, acp_session, body).await }
        });
        let asked = tokio::time::timeout(Duration::from_secs(5), received.recv())
            .await
            .expect("the question is said")
            .expect("an event");
        let BerryEventPayload::QuestionRequested { question } = asked.payload else {
            panic!("{:?}", asked.payload);
        };
        assert_eq!(question.session_id.as_deref(), Some("sess-1"));
        assert_eq!(question.turn_id.as_deref(), Some("turn_1"));
        assert_eq!(question.tool_call_id.as_deref(), Some("call-1"));
        assert_eq!(question.prompt.as_deref(), Some("Which?"));
        assert_eq!(
            question.fields.as_ref().unwrap()["questions"][0]["options"][1]["label"],
            "Blue"
        );
        assert!(
            side.broker
                .resolve("sess-1", &question.request_id, Some(json!({"0": ["Blue"]})))
                .await
        );
        let reply = asking.await.unwrap();
        assert_eq!(reply.status, 200);
        let body: Value = serde_json::from_str(&reply.body.unwrap()).unwrap();
        assert_eq!(
            body,
            json!({"status": "answered", "answers": [{"id": "q1", "selected": ["Blue"]}]})
        );
        let resolved = received.recv().await.unwrap();
        assert!(
            matches!(resolved.payload, BerryEventPayload::QuestionResolved { answers, .. } if answers.as_ref().is_some_and(|answers| answers["0"] == json!(["Blue"])))
        );

        // Declined is an answer too: every question back unanswered.
        let body = json!({"sessionId": "native-1", "questions": [{"id": "q1", "question": "Which?", "options": [{"label": "Red"}]}]});
        let asking = tokio::spawn({
            let side = side.clone();
            let acp_session = acp_session.clone();
            async move { answer_question(side, acp_session, body).await }
        });
        let asked = received.recv().await.unwrap();
        let BerryEventPayload::QuestionRequested { question } = asked.payload else {
            panic!("{:?}", asked.payload);
        };
        assert!(
            side.broker
                .resolve("sess-1", &question.request_id, None)
                .await
        );
        let body: Value = serde_json::from_str(&asking.await.unwrap().body.unwrap()).unwrap();
        assert_eq!(body, json!({"status": "denied"}));
        let cancelled = received.recv().await.unwrap();
        assert!(
            matches!(cancelled.payload, BerryEventPayload::QuestionCancelled { reason: Some(reason), .. } if reason == "declined")
        );

        // A malformed body.
        *acp_session.lock().unwrap() = Some("native-1".into());
        for bad in [
            json!({"sessionId": "native-1", "questions": []}),
            json!({"sessionId": "native-1", "questions": [{"question": "q"}], "toolCallId": ""}),
            json!({"questions": [{"question": "q"}]}),
        ] {
            assert_eq!(
                answer_question(side.clone(), acp_session.clone(), bad)
                    .await
                    .status,
                400
            );
        }
    }

    #[test]
    fn a_subagent_tool_frame_is_addressed_to_the_parent_and_bounded() {
        let call = parse_stream_event(&json!({
            "type": "subagent-tool",
            "sessionId": "parent-1",
            "childId": "child-1",
            "callId": "call-1",
            "name": "bash",
            "input": {"cmd": "ls"}
        }));
        assert_eq!(
            call,
            Some(StreamEvent::SubagentTool {
                session_id: "parent-1".into(),
                child_id: "child-1".into(),
                call_id: "call-1".into(),
                name: Some("bash".into()),
                input: Some(json!({"cmd": "ls"})),
            })
        );
        assert_eq!(call.as_ref().map(StreamEvent::session_id), Some("parent-1"));
        let result = parse_stream_event(&json!({
            "type": "subagent-tool-result",
            "sessionId": "parent-1",
            "childId": "child-1",
            "callId": "call-1",
            "isError": true,
            "output": "boom"
        }));
        assert_eq!(
            result,
            Some(StreamEvent::SubagentToolResult {
                session_id: "parent-1".into(),
                child_id: "child-1".into(),
                call_id: "call-1".into(),
                is_error: true,
                output: Some("boom".into()),
            })
        );
        // A child id and a call id are required; an oversized input is dropped
        // rather than refusing the whole frame.
        assert!(
            parse_stream_event(&json!({
                "type": "subagent-tool", "sessionId": "parent-1", "callId": "call-1", "name": "bash"
            }))
            .is_none()
        );
        assert!(
            parse_stream_event(&json!({
                "type": "subagent-tool-result", "sessionId": "parent-1", "childId": "child-1"
            }))
            .is_none()
        );
        let huge = "x".repeat(9000);
        assert!(matches!(
            parse_stream_event(&json!({
                "type": "subagent-tool", "sessionId": "parent-1", "childId": "child-1",
                "callId": "call-1", "name": "bash", "input": {"cmd": huge}
            })),
            Some(StreamEvent::SubagentTool { input: None, .. })
        ));
        let over_output = "x".repeat(8001);
        assert!(
            parse_stream_event(&json!({
                "type": "subagent-tool-result", "sessionId": "parent-1", "childId": "child-1",
                "callId": "call-1", "output": over_output
            }))
            .is_none()
        );
    }

    #[test]
    fn a_subagent_snapshot_is_addressed_to_the_parent_and_bounded() {
        let parsed = parse_stream_event(&json!({
            "type": "subagent-snapshot",
            "sessionId": "parent-1",
            "childId": "child-1",
            "attemptId": "a1",
            "text": "working",
            "reasoning": "why"
        }));
        assert_eq!(
            parsed,
            Some(StreamEvent::SubagentSnapshot {
                session_id: "parent-1".into(),
                child_id: "child-1".into(),
                attempt_id: "a1".into(),
                reasoning: Some("why".into()),
                text: Some("working".into()),
            })
        );
        assert_eq!(
            parsed.as_ref().map(StreamEvent::session_id),
            Some("parent-1")
        );
        // A child id is required; something must be said.
        assert!(
            parse_stream_event(&json!({
                "type": "subagent-snapshot", "sessionId": "parent-1", "attemptId": "a1", "text": "x"
            }))
            .is_none()
        );
        assert!(parse_stream_event(&json!({
            "type": "subagent-snapshot", "sessionId": "parent-1", "childId": "child-1", "attemptId": "a1"
        })).is_none());
        // Bounded in UTF-16 units, as the plugin measures; one more is refused.
        let at_limit = "汉".repeat(SUBAGENT_SNAPSHOT_MAX);
        assert!(parse_stream_event(&json!({
            "type": "subagent-snapshot", "sessionId": "parent-1", "childId": "child-1", "attemptId": "a1", "text": at_limit
        })).is_some());
        let over = "汉".repeat(SUBAGENT_SNAPSHOT_MAX + 1);
        assert!(parse_stream_event(&json!({
            "type": "subagent-snapshot", "sessionId": "parent-1", "childId": "child-1", "attemptId": "a1", "text": over
        })).is_none());
    }
}
