//! H-08 session persistence / resume + H-12 model configuration tests.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use berry_protocol::{BerryEvent, BerryEventPayload, GoalCommandParams};
use berry_runner::claude::ClaudeAdapter;
use berry_runner::codex::CodexAdapter;
use berry_runner::commands::{SessionRuntimeState, validate_goal_command};
use berry_runner::pi::PiAdapter;
use berry_runner::state::{SessionState, StateStore};
use berry_runner::{AdapterOutcome, AgentAdapter, TurnRunner};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

static NEXT_DIR: AtomicU64 = AtomicU64::new(0);

fn temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "berry-runner-resume-{tag}-{}-{nanos:x}-{seq}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn bin_path(env_key: &str, name: &str) -> String {
    // Cargo sets `CARGO_BIN_EXE_<name>` for integration tests: that path is
    // where the binary really landed (the CI build-dir layout differs from
    // `target/debug/<name>`). Fall back to the old lookup for a plain build.
    let built = match env_key {
        "mock-agent" => option_env!("CARGO_BIN_EXE_berry-test-mock-agent"),
        "mock-codex" => option_env!("CARGO_BIN_EXE_berry-test-mock-codex"),
        "mock-pi" => option_env!("CARGO_BIN_EXE_berry-test-mock-pi"),
        _ => None,
    };
    if let Some(path) = built
        && Path::new(path).exists()
    {
        return path.to_string();
    }
    let exe = std::env::current_exe().expect("current exe");
    let deps = exe.parent().expect("deps dir");
    let debug = deps.parent().expect("debug dir");
    let candidate = debug.join(name);
    assert!(
        candidate.exists(),
        "binary {name} not found at {} (run `cargo build --bins -p berry-runner` first)",
        candidate.display()
    );
    candidate.to_string_lossy().to_string()
}

fn mock_agent_path() -> String {
    bin_path("mock-agent", "berry-test-mock-agent")
}

fn mock_codex_path() -> String {
    bin_path("mock-codex", "berry-test-mock-codex")
}

fn mock_pi_path() -> String {
    bin_path("mock-pi", "berry-test-mock-pi")
}

fn read_jsonl(path: &Path) -> Vec<Value> {
    let raw = std::fs::read_to_string(path).unwrap_or_default();
    raw.lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).expect("marker json line"))
        .collect()
}

fn write_script(dir: &Path, name: &str, body: &str) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, body).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    path
}

async fn run_turn(
    runner: &TurnRunner,
    turn_id: &str,
    prompt: &str,
    cwd: Option<PathBuf>,
) -> (AdapterOutcome, Vec<BerryEvent>) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let outcome = runner
        .run_prompt(
            turn_id.to_string(),
            prompt.to_string(),
            cwd,
            CancellationToken::new(),
            move |ev| sink.lock().unwrap().push(ev),
        )
        .await;
    let events = events.lock().unwrap().clone();
    (outcome, events)
}

fn event_types(events: &[BerryEvent]) -> Vec<&'static str> {
    events.iter().map(|e| e.payload.type_name()).collect()
}

// ---------------------------------------------------------------------------
// ACP: session/new -> session id persisted -> session/load on next turn
// ---------------------------------------------------------------------------

#[tokio::test]
async fn acp_persists_native_session_id_and_resumes_with_session_load() {
    let dir = temp_dir("acp-load");
    let store = Arc::new(StateStore::open(dir.join("state")));
    let marker = dir.join("rpc.jsonl");
    let spec = format!(
        "acp:{} --load-session --rpc-marker {}",
        mock_agent_path(),
        marker.display()
    );

    // Turn 1: fresh session/new returns mock-session-1 and it is persisted
    // plus stamped on events.
    let adapter = berry_runner::adapters_from_spec_with_permissions(
        &spec,
        berry_runner::PermissionMode::Defer,
    )
    .unwrap();
    let runner = TurnRunner::new("sess-acp", Arc::from(adapter)).with_state(store.clone());
    let (outcome, events) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    let types = event_types(&events);
    assert!(types.contains(&"turn.started"));
    assert!(types.contains(&"turn.ended"));
    let saved = store.load("sess-acp").expect("state persisted");
    assert_eq!(saved.native_session_id.as_deref(), Some("mock-session-1"));
    assert_eq!(saved.agent.as_deref(), Some("acp"));
    assert!(saved.last_source_seq > 0);
    // Adapter events produced after session resolution carry nativeSessionId.
    let end = events.last().unwrap();
    assert_eq!(
        end.source.native_session_id.as_deref(),
        Some("mock-session-1"),
        "turn.ended carries nativeSessionId: {:?}",
        end.source
    );
    let calls = read_jsonl(&marker);
    let method_count = |m: &str| calls.iter().filter(|c| c["method"] == m).count();
    assert_eq!(method_count("session/new"), 1);
    assert_eq!(method_count("session/load"), 0);

    // Turn 2 (fresh runner instance, same state dir): resumes via session/load
    // and does not call session/new again.
    let adapter = berry_runner::adapters_from_spec_with_permissions(
        &spec,
        berry_runner::PermissionMode::Defer,
    )
    .unwrap();
    let runner = TurnRunner::new("sess-acp", Arc::from(adapter)).with_state(store.clone());
    let (outcome, events) = run_turn(&runner, "turn_2", "again", None).await;
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(
        runner.native_session_id().as_deref(),
        Some("mock-session-1")
    );
    assert_eq!(
        events.last().unwrap().source.native_session_id.as_deref(),
        Some("mock-session-1")
    );
    let calls = read_jsonl(&marker);
    let method_count = |m: &str| calls.iter().filter(|c| c["method"] == m).count();
    assert_eq!(method_count("session/new"), 1, "no new session on resume");
    assert_eq!(method_count("session/load"), 1);
    let load = calls
        .iter()
        .find(|c| c["method"] == "session/load")
        .unwrap();
    assert_eq!(load["params"]["sessionId"], "mock-session-1");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn acp_session_load_failure_falls_back_to_session_new() {
    let dir = temp_dir("acp-load-fail");
    let store = Arc::new(StateStore::open(dir.join("state")));
    // Persist a native id that the agent will reject.
    store
        .save(&SessionState {
            native_session_id: Some("gone-session".into()),
            agent: Some("acp".into()),
            ..SessionState::new("sess-acp")
        })
        .unwrap();
    let marker = dir.join("rpc.jsonl");
    let spec = format!(
        "acp:{} --load-session --fail-load --rpc-marker {}",
        mock_agent_path(),
        marker.display()
    );
    let adapter = berry_runner::adapters_from_spec_with_permissions(
        &spec,
        berry_runner::PermissionMode::Defer,
    )
    .unwrap();
    let runner = TurnRunner::new("sess-acp", Arc::from(adapter)).with_state(store.clone());
    let (outcome, _events) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(
        outcome.outcome, "completed",
        "fallback keeps the turn alive"
    );
    let calls = read_jsonl(&marker);
    let methods: Vec<&str> = calls.iter().filter_map(|c| c["method"].as_str()).collect();
    assert!(methods.contains(&"session/load"), "{methods:?}");
    assert!(methods.contains(&"session/new"), "{methods:?}");
    assert!(
        methods.iter().position(|m| *m == "session/load")
            < methods.iter().position(|m| *m == "session/new"),
        "load attempted before fallback: {methods:?}"
    );
    let saved = store.load("sess-acp").unwrap();
    assert_eq!(saved.native_session_id.as_deref(), Some("mock-session-1"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn acp_without_load_session_capability_starts_fresh_session() {
    let dir = temp_dir("acp-noload");
    let store = Arc::new(StateStore::open(dir.join("state")));
    store
        .save(&SessionState {
            native_session_id: Some("old-session".into()),
            ..SessionState::new("sess-acp")
        })
        .unwrap();
    let marker = dir.join("rpc.jsonl");
    let spec = format!(
        "acp:{} --rpc-marker {}",
        mock_agent_path(),
        marker.display()
    );
    let adapter = berry_runner::adapters_from_spec_with_permissions(
        &spec,
        berry_runner::PermissionMode::Defer,
    )
    .unwrap();
    let runner = TurnRunner::new("sess-acp", Arc::from(adapter)).with_state(store.clone());
    let (outcome, _) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    let calls = read_jsonl(&marker);
    let methods: Vec<&str> = calls.iter().filter_map(|c| c["method"].as_str()).collect();
    assert!(!methods.contains(&"session/load"), "{methods:?}");
    assert!(methods.contains(&"session/new"));
    assert_eq!(
        store.load("sess-acp").unwrap().native_session_id.as_deref(),
        Some("mock-session-1")
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// ACP: session/resume where the agent offers it (dsh 0.2.x), the session
// released at the end, the id bound before the first message, dsh held to
// its session
// ---------------------------------------------------------------------------

fn methods_of(calls: &[Value]) -> Vec<&str> {
    calls.iter().filter_map(|c| c["method"].as_str()).collect()
}

fn spec_with(dir: &Path, flavor: &str, flags: &str) -> String {
    format!(
        "{flavor}:{} {flags} --rpc-marker {}",
        mock_agent_path(),
        dir.join("rpc.jsonl").display()
    )
}

/// A turn runner whose turn's files go under the test's own `dir`: never
/// beside a live runner's, nor another test's.
fn runner_on(session_id: &str, dir: &Path, adapter: Arc<dyn AgentAdapter>) -> TurnRunner {
    TurnRunner::new(session_id, adapter).with_turn_files_dir(dir.join("turn-files"))
}

fn adapter_for(spec: &str) -> Arc<dyn AgentAdapter> {
    Arc::from(
        berry_runner::adapters_from_spec_with_permissions(
            spec,
            berry_runner::PermissionMode::Defer,
        )
        .unwrap(),
    )
}

#[tokio::test]
async fn acp_resumes_with_session_resume_where_offered_and_releases_the_session() {
    let dir = temp_dir("acp-resume");
    let store = Arc::new(StateStore::open(dir.join("state")));
    let spec = spec_with(&dir, "acp", "--resume --replay-on-resume");

    // Turn 1: a new session, and once the turn is over the session is
    // released for the next process (`session/close`, where offered).
    let runner = TurnRunner::new("sess-acp", adapter_for(&spec)).with_state(store.clone());
    let (outcome, _) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(
        methods_of(&read_jsonl(&dir.join("rpc.jsonl"))),
        vec![
            "initialize",
            "session/new",
            "session/prompt",
            "session/close"
        ]
    );

    // Turn 2, on a fresh runner: `session/resume` — not `session/load`, which
    // dsh 0.2.x does not offer — and no new session behind the id's back.
    // What the agent replays while resuming is history, not this turn's.
    let runner = TurnRunner::new("sess-acp", adapter_for(&spec)).with_state(store.clone());
    let (outcome, events) = run_turn(&runner, "turn_2", "again", None).await;
    assert_eq!(outcome.outcome, "completed");
    let calls = read_jsonl(&dir.join("rpc.jsonl"));
    let methods = methods_of(&calls);
    assert_eq!(
        methods.iter().filter(|m| **m == "session/resume").count(),
        1
    );
    assert!(!methods.contains(&"session/load"), "{methods:?}");
    assert_eq!(
        methods.iter().filter(|m| **m == "session/new").count(),
        1,
        "no new session on resume: {methods:?}"
    );
    assert_eq!(methods.last(), Some(&"session/close"));
    let resume = calls
        .iter()
        .find(|c| c["method"] == "session/resume")
        .unwrap();
    assert_eq!(resume["params"]["sessionId"], "mock-session-1");
    assert!(
        events
            .iter()
            .all(|ev| !serde_json::to_string(ev).unwrap().contains("replayed:")),
        "the replayed transcript is not emitted as this turn's"
    );
    assert_eq!(
        events.last().unwrap().source.native_session_id.as_deref(),
        Some("mock-session-1")
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_warm_dsh_session_runs_its_next_turn_on_the_same_process() {
    let dir = temp_dir("dsh-warm");
    let store = Arc::new(StateStore::open(dir.join("state")));
    let spec = spec_with(&dir, "dsh", "--resume");
    let runner = runner_on("sess-warm", &dir, adapter_for(&spec)).with_state(store.clone());

    let (outcome, events) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(
        events.last().unwrap().source.native_session_id.as_deref(),
        Some("mock-session-1")
    );
    let calls = read_jsonl(&dir.join("rpc.jsonl"));
    let methods = methods_of(&calls);
    assert_eq!(methods.iter().filter(|m| **m == "session/new").count(), 1);
    assert!(
        !methods.contains(&"session/close"),
        "kept warm: {methods:?}"
    );

    // Turn 2 stays on the same process: no spawn, no resume, no new session.
    let (outcome, events) = run_turn(&runner, "turn_2", "again", None).await;
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(
        events.last().unwrap().source.native_session_id.as_deref(),
        Some("mock-session-1")
    );
    let calls = read_jsonl(&dir.join("rpc.jsonl"));
    let methods = methods_of(&calls);
    assert_eq!(methods.iter().filter(|m| **m == "session/new").count(), 1);
    assert_eq!(
        methods.iter().filter(|m| **m == "session/resume").count(),
        0,
        "warmed process was reused: {methods:?}"
    );
    assert_eq!(
        methods.iter().filter(|m| **m == "session/prompt").count(),
        2,
        "{methods:?}"
    );
    assert!(
        !methods.contains(&"session/close"),
        "still warm: {methods:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn warm_dsh_turn_two_berry_ask_is_attributed_to_turn_two() {
    use berry_protocol::SessionTools;
    use berry_runner::question::QuestionBroker;
    let dir = temp_dir("dsh-warm-ask-tool-sock");
    let store = Arc::new(StateStore::open(dir.join("state")));
    let broker = Arc::new(QuestionBroker::new());
    let spec = spec_with(&dir, "dsh", "--resume --ask-tool-sock");
    let runner = Arc::new(
        runner_on("sess-warm-ask", &dir, adapter_for(&spec))
            .with_state(store)
            .with_questions(broker.clone()),
    );
    runner.apply_prompt_tools(Some(SessionTools {
        tool_token: "t0k3n".into(),
        title_per_turn: false,
        title_tool: false,
    }));
    berry_runner::tool_transport::set_hub_url("wss://hub.example/ws/v1/runner?token=x");

    for (turn, prompt) in [("turn_1", "hi"), ("turn_2", "again")] {
        let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
        let sink = events.clone();
        let r = runner.clone();
        let turn_owned = turn.to_string();
        let handle = tokio::spawn(async move {
            r.run_prompt(
                turn_owned,
                prompt.to_string(),
                None,
                CancellationToken::new(),
                move |event| sink.lock().unwrap().push(event),
            )
            .await
        });
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(20);
        let (request_id, event_turn) = loop {
            let asked = events
                .lock()
                .unwrap()
                .iter()
                .find_map(|event| match &event.payload {
                    BerryEventPayload::QuestionRequested { question } => {
                        Some((question.request_id.clone(), question.turn_id.clone()))
                    }
                    _ => None,
                });
            if let Some(asked) = asked {
                break asked;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "no berry ask question reached the broker on {turn}"
            );
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        };
        assert_eq!(
            event_turn.as_deref(),
            Some(turn),
            "berry ask on warm {turn} carried the wrong turn_id"
        );
        assert!(
            broker
                .resolve(
                    "sess-warm-ask",
                    &request_id,
                    Some(serde_json::json!({"answer": turn}))
                )
                .await
        );
        let outcome = handle.await.unwrap();
        assert_eq!(outcome.outcome, "completed", "{outcome:?}");
    }

    let calls = read_jsonl(&dir.join("rpc.jsonl"));
    let methods = methods_of(&calls);
    assert_eq!(methods.iter().filter(|m| **m == "session/new").count(), 1);
    assert_eq!(
        methods.iter().filter(|m| **m == "session/prompt").count(),
        2
    );
    assert_eq!(
        methods.iter().filter(|m| **m == "session/resume").count(),
        0,
        "warm process reused for turn 2: {methods:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_warm_dsh_session_keeps_its_bridges_and_stream_events_across_turns() {
    use berry_protocol::BerryEventPayload;
    let dir = temp_dir("dsh-warm-bridges");
    let marker = dir.join("rpc.jsonl");
    let adapter = berry_runner::acp::AcpAdapter::with_permission_mode(
        vec![
            mock_agent_path(),
            "--stream-bridge-tool-turn".into(),
            "--rpc-marker".into(),
            marker.to_string_lossy().to_string(),
        ],
        berry_runner::PermissionMode::Defer,
    )
    .with_flavor("dsh")
    .with_dsh_bridges(false, true);
    let store = Arc::new(StateStore::open(dir.join("state")));
    let runner = runner_on("sess-warm-bridges", &dir, Arc::new(adapter)).with_state(store);

    let says = |events: &[BerryEvent]| -> bool {
        events.iter().any(|event| match &event.payload {
            BerryEventPayload::MessageDelta { delta, .. } => delta.contains("TOOL-OK-1"),
            BerryEventPayload::MessageSettled { final_text, .. } => {
                final_text.contains("TOOL-OK-1")
            }
            _ => false,
        })
    };
    let (outcome, events) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    assert!(says(&events), "turn 1 should say the answer");
    let (outcome, events) = run_turn(&runner, "turn_2", "again", None).await;
    assert_eq!(outcome.outcome, "completed");
    assert!(says(&events), "warm turn 2 should say the answer");
    let calls = read_jsonl(&marker);
    let methods = methods_of(&calls);
    assert_eq!(methods.iter().filter(|m| **m == "session/new").count(), 1);
    assert_eq!(
        methods.iter().filter(|m| **m == "session/prompt").count(),
        2
    );
    assert_eq!(
        methods.iter().filter(|m| **m == "session/resume").count(),
        0
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn dsh_is_held_to_its_session() {
    // A dsh session the hub keeps an id for is resumed — or the turn fails
    // with nothing sent. It never runs on a fresh session behind that id's
    // back, nor on another one the agent answers with.
    for (flags, expected) in [
        (
            "--resume --fail-resume",
            "could not resume the session this session runs on",
        ),
        ("--resume --resume-returns-other", "resumed another session"),
        ("", "offers neither session/resume nor session/load"),
    ] {
        let dir = temp_dir("dsh-held");
        let store = Arc::new(StateStore::open(dir.join("state")));
        store
            .save(&SessionState {
                native_session_id: Some("native-before".into()),
                agent: Some("dsh".into()),
                ..SessionState::new("sess-dsh")
            })
            .unwrap();
        let runner = runner_on(
            "sess-dsh",
            &dir,
            adapter_for(&spec_with(&dir, "dsh", flags)),
        )
        .with_state(store.clone());
        let (outcome, events) = run_turn(&runner, "turn_1", "hi", None).await;
        assert_eq!(outcome.outcome, "failed", "{flags:?}");
        assert!(
            outcome
                .error
                .as_deref()
                .unwrap_or_default()
                .contains(expected),
            "{flags:?}: {:?}",
            outcome.error
        );
        let calls = read_jsonl(&dir.join("rpc.jsonl"));
        let methods = methods_of(&calls);
        assert!(
            !methods.contains(&"session/new") && !methods.contains(&"session/prompt"),
            "{flags:?}: nothing was sent: {methods:?}"
        );
        assert!(
            events
                .iter()
                .any(|ev| ev.payload.type_name() == "error.occurred"),
            "the failure is said in the session"
        );
        // The id the hub keeps is not replaced by what the agent said.
        assert_eq!(
            store.load("sess-dsh").unwrap().native_session_id.as_deref(),
            Some("native-before")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[tokio::test]
async fn an_agent_that_cannot_resume_is_still_run_on_a_fresh_session_unless_it_is_dsh() {
    // The other ACP flavors keep the lenient way: a resume that fails falls
    // back to a fresh session.
    let dir = temp_dir("acp-lenient");
    let store = Arc::new(StateStore::open(dir.join("state")));
    store
        .save(&SessionState {
            native_session_id: Some("native-before".into()),
            agent: Some("acp".into()),
            ..SessionState::new("sess-acp")
        })
        .unwrap();
    let runner = TurnRunner::new(
        "sess-acp",
        adapter_for(&spec_with(&dir, "acp", "--resume --fail-resume")),
    )
    .with_state(store.clone());
    let (outcome, _) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    let calls = read_jsonl(&dir.join("rpc.jsonl"));
    let methods = methods_of(&calls);
    assert!(
        methods.iter().position(|m| *m == "session/resume")
            < methods.iter().position(|m| *m == "session/new"),
        "{methods:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// A hub the runner can hand ids up to: it notes each one, and whether the
/// agent had already been sent the session's message when it was asked.
#[derive(Default)]
struct NotingHub {
    handed_up: Mutex<Vec<String>>,
    prompt_seen_when_asked: Mutex<Vec<bool>>,
}

fn noting_binder(
    hub: Arc<NotingHub>,
    marker: PathBuf,
    answer: Result<(), String>,
) -> berry_runner::adapter::NativeSessionBinder {
    berry_runner::adapter::NativeSessionBinder::new(move |native: String| {
        let hub = hub.clone();
        let answer = answer.clone();
        let seen = std::fs::read_to_string(&marker)
            .map(|raw| raw.contains("\"session/prompt\""))
            .unwrap_or(false);
        hub.handed_up.lock().unwrap().push(native);
        hub.prompt_seen_when_asked.lock().unwrap().push(seen);
        Box::pin(async move { answer })
    })
}

#[tokio::test]
async fn the_native_id_is_handed_up_before_the_sessions_first_message() {
    let dir = temp_dir("acp-bind");
    let store = Arc::new(StateStore::open(dir.join("state")));
    let spec = spec_with(&dir, "acp", "--resume");
    let hub = Arc::new(NotingHub::default());

    // The hub keeps none for this session yet: the id is handed up before
    // the message goes, and the hub's answer is waited for.
    let runner = TurnRunner::new("sess-acp", adapter_for(&spec))
        .with_state(store.clone())
        .with_native_session_binder(noting_binder(hub.clone(), dir.join("rpc.jsonl"), Ok(())));
    let (outcome, _) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(
        *hub.handed_up.lock().unwrap(),
        vec!["mock-session-1".to_string()]
    );
    assert_eq!(*hub.prompt_seen_when_asked.lock().unwrap(), vec![false]);
    assert!(runner.native_session_bound());
    // Asked once: the hub keeps it now, the next turn need not hand it up.
    let (outcome, _) = run_turn(&runner, "turn_2", "again", None).await;
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(hub.handed_up.lock().unwrap().len(), 1);
    // What the hub states with a prompt is what it keeps: another id is
    // resumed, and nothing is handed up for it.
    runner.state_native_session(Some("stated-by-hub"));
    assert!(runner.native_session_bound());
    assert_eq!(runner.native_session_id().as_deref(), Some("stated-by-hub"));

    // The hub cannot record the id: nothing is sent on the session.
    let dir2 = temp_dir("acp-bind-refused");
    let hub2 = Arc::new(NotingHub::default());
    let runner = TurnRunner::new(
        "sess-acp",
        adapter_for(&spec_with(&dir2, "acp", "--resume")),
    )
    .with_native_session_binder(noting_binder(
        hub2.clone(),
        dir2.join("rpc.jsonl"),
        Err("store_error: disk full".to_string()),
    ));
    let (outcome, _) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "failed");
    assert!(
        outcome
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("could not be recorded with the hub"),
        "{:?}",
        outcome.error
    );
    let calls = read_jsonl(&dir2.join("rpc.jsonl"));
    let methods = methods_of(&calls);
    assert!(!methods.contains(&"session/prompt"), "{methods:?}");
    assert_eq!(
        methods.last(),
        Some(&"session/close"),
        "the session is released"
    );

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&dir2);
}

// ---------------------------------------------------------------------------
// dsh: its model and its reasoning effort are config options (H-12)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn dsh_takes_its_model_and_its_effort_as_config_options() {
    use berry_runner::adapter::EffortReporter;
    let told = Arc::new(Mutex::new(Vec::<String>::new()));
    let reporter = || {
        let told = told.clone();
        EffortReporter::new(move |effort: String| {
            let told = told.clone();
            Box::pin(async move {
                told.lock().unwrap().push(effort);
                Ok(())
            })
        })
    };
    // Every `session/set_config_option` as `(configId, value)`, in order.
    let sets = |dir: &Path| -> Vec<(String, String)> {
        read_jsonl(&dir.join("rpc.jsonl"))
            .iter()
            .filter(|call| call["method"] == "session/set_config_option")
            .map(|call| {
                (
                    call["params"]["configId"]
                        .as_str()
                        .unwrap_or("")
                        .to_string(),
                    call["params"]["value"].as_str().unwrap_or("").to_string(),
                )
            })
            .collect()
    };
    let model_value = "[\"llm-pi-ai\",\"glm-5.3-flash\"]";

    // A model the session stores (an opaque value, sent back as it is) and
    // an effort the model does not have: the model goes through the agent's
    // model option — dsh has no session/set_model — then the effort, clamped
    // to the model's highest, which is told to the hub.
    let dir = temp_dir("dsh-options");
    let runner = runner_on(
        "sess-dsh",
        &dir,
        adapter_for(&spec_with(&dir, "dsh", "--resume --config-options")),
    )
    .with_effort_reporter(reporter());
    runner.apply_model_config(Some(model_value.into()), Some("max".into()));
    let (outcome, _) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    let calls = read_jsonl(&dir.join("rpc.jsonl"));
    assert_eq!(
        sets(&dir),
        vec![
            ("model".to_string(), model_value.to_string()),
            ("thought".to_string(), "high".to_string())
        ],
        "the model first (a switch resets the level), then the effort clamped"
    );
    assert!(
        !calls
            .iter()
            .any(|call| call["method"] == "session/set_model"),
        "dsh has no session/set_model"
    );
    assert_eq!(*told.lock().unwrap(), vec!["high".to_string()]);

    // An effort the model has is asked for as it is; "default" is no switch.
    // Nothing is told in either case.
    for (effort, asked) in [("high", vec![("thought", "high")]), ("default", vec![])] {
        let dir = temp_dir("dsh-options");
        told.lock().unwrap().clear();
        let runner = runner_on(
            "sess-dsh",
            &dir,
            adapter_for(&spec_with(&dir, "dsh", "--resume --config-options")),
        )
        .with_effort_reporter(reporter());
        runner.apply_model_config(None, Some(effort.into()));
        let (outcome, _) = run_turn(&runner, "turn_1", "hi", None).await;
        assert_eq!(outcome.outcome, "completed");
        let asked: Vec<(String, String)> = asked
            .into_iter()
            .map(|(id, value)| (id.to_string(), value.to_string()))
            .collect();
        assert_eq!(sets(&dir), asked, "effort {effort:?}");
        assert!(told.lock().unwrap().is_empty(), "effort {effort:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // The agent says it does not know the effort (a list behind a model that
    // just changed): the highest other one is asked for once more, and that
    // is what took.
    let dir = temp_dir("dsh-options-refused");
    told.lock().unwrap().clear();
    let runner = runner_on(
        "sess-dsh",
        &dir,
        adapter_for(&spec_with(
            &dir,
            "dsh",
            "--resume --config-options --reject-effort high",
        )),
    )
    .with_effort_reporter(reporter());
    runner.apply_model_config(None, Some("high".into()));
    let (outcome, _) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(
        sets(&dir),
        vec![
            ("thought".to_string(), "high".to_string()),
            ("thought".to_string(), "low".to_string())
        ]
    );
    assert_eq!(*told.lock().unwrap(), vec!["low".to_string()]);
    let _ = std::fs::remove_dir_all(&dir);

    // Another ACP agent keeps `session/set_model`, whatever options it states.
    let dir = temp_dir("acp-set-model");
    let runner = TurnRunner::new(
        "sess-acp",
        adapter_for(&spec_with(&dir, "acp", "--resume --config-options")),
    );
    runner.apply_model_config(Some("m-2".into()), Some("max".into()));
    let (outcome, _) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    let calls = read_jsonl(&dir.join("rpc.jsonl"));
    assert!(sets(&dir).is_empty(), "{calls:?}");
    let set_model = calls
        .iter()
        .find(|call| call["method"] == "session/set_model")
        .expect("session/set_model");
    assert_eq!(set_model["params"]["modelId"], "m-2");
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// dsh: how a session's process is started (routes, keys, permission mode)
// ---------------------------------------------------------------------------

/// A plan with one catalog route through the relay.
fn dsh_route_plan(provider: Option<Value>) -> berry_protocol::ModelLaunchPlan {
    use berry_protocol::{DshLaunch, DshModelEntry, DshRoute, ModelLaunchPlan};
    ModelLaunchPlan {
        catalog_revision: 1,
        model: None,
        claude: None,
        codex: None,
        dsh: Some(DshLaunch {
            routes: vec![DshRoute {
                route: "berry-dddddddd".into(),
                display_name: "gpt".into(),
                source_id: "src_dddddddd".into(),
                base_url: "https://gpt.example.com/v1".into(),
                api_key_env: "BERRY_DSH_KEY_dddddddd".into(),
                api: None,
                provider,
                models: vec![DshModelEntry {
                    id: "gpt-x".into(),
                    ..Default::default()
                }],
                raw_models: None,
                key_here: false,
            }],
            ..Default::default()
        }),
    }
}

fn session_relay() -> berry_protocol::RelayGrant {
    berry_protocol::RelayGrant {
        url_base: "https://hub.test/api/v1/relay".into(),
        token: "session-token".into(),
        sources: vec!["dsh:src_dddddddd".into()],
        expires_at: 0,
    }
}

#[tokio::test]
async fn a_dsh_turn_is_started_with_its_routes_its_keys_and_its_permission_mode() {
    use berry_runner::commands::SessionConfigState;
    // The session's permission mode, and what dsh is pinned to.
    for (mode, pinned) in [
        (Some("read-only"), Some("read-only")),
        (Some("yolo"), Some("danger-full-access")),
        (None, Some("danger-full-access")),
        (Some("default"), Some("workspace-write")),
        (Some("safe-yolo"), Some("workspace-write")),
    ] {
        let dir = temp_dir("dsh-launch");
        let marker = dir.join("launch.jsonl");
        let spec = spec_with(
            &dir,
            "dsh",
            &format!("--resume --launch-marker {}", marker.display()),
        );
        let runner = runner_on("sess-dsh", &dir, adapter_for(&spec));
        runner.apply_model_launch(Some(dsh_route_plan(None)), Some(session_relay()));
        runner.apply_session_config(SessionConfigState {
            permission_mode: mode.map(str::to_string),
            interaction_mode: None,
            ..Default::default()
        });
        let (outcome, _) = run_turn(&runner, "turn_1", "hi", None).await;
        assert_eq!(outcome.outcome, "completed", "mode {mode:?}");

        let launches = read_jsonl(&marker);
        assert_eq!(launches.len(), 1, "one process for the turn");
        let launch = &launches[0];
        let argv: Vec<&str> = launch["argv"]
            .as_array()
            .expect("argv")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        let patch = argv
            .iter()
            .position(|arg| *arg == "--patch")
            .expect("the session's routes are patched in");
        assert_eq!(launch["patches"].as_array().expect("patches").len(), 1);
        let overlay = &launch["patches"][0];
        assert_eq!(overlay["exists"], true, "there while the agent runs");
        assert_eq!(overlay["mode"], 0o600);
        let content = overlay["content"].as_str().expect("content");
        assert!(
            content.contains("llm-pi-ai")
                && content.contains("berry-dddddddd")
                && content.contains("http://127.0.0.1:18790/s/src_dddddddd"),
            "{content}"
        );
        assert!(
            !content.contains("session-token"),
            "the key is in the environment, never in the file"
        );
        assert_eq!(argv[patch + 1], overlay["path"].as_str().unwrap());
        assert!(
            !Path::new(&argv[patch + 1]).exists(),
            "the file goes when the turn is over"
        );
        assert_eq!(
            launch["env"]["BERRY_DSH_KEY_dddddddd"], "session-token",
            "the route's key variable carries the session's token"
        );
        match pinned {
            Some(pinned) => assert_eq!(launch["env"]["DSH_PERMISSION_MODE"], pinned),
            None => assert!(
                launch["env"].get("DSH_PERMISSION_MODE").is_none(),
                "the mode must pin DSH_PERMISSION_MODE: {:?}",
                launch["env"]
            ),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[tokio::test]
async fn a_plan_that_carries_a_credential_mounts_nothing_and_the_turn_still_runs() {
    // Nothing of such a plan is written anywhere; the session is not thrown
    // at either — it starts on the machine's own route, and the session is
    // told why its catalog models will not switch.
    let dir = temp_dir("dsh-refused");
    let marker = dir.join("launch.jsonl");
    let spec = spec_with(
        &dir,
        "dsh",
        &format!("--resume --launch-marker {}", marker.display()),
    );
    let runner = runner_on("sess-dsh", &dir, adapter_for(&spec));
    runner.apply_model_launch(
        Some(dsh_route_plan(Some(
            serde_json::json!({"apiKey": "sk-the-key"}),
        ))),
        Some(session_relay()),
    );
    let (outcome, events) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    let launches = read_jsonl(&marker);
    let launch = &launches[0];
    let argv: Vec<&str> = launch["argv"]
        .as_array()
        .expect("argv")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(!argv.contains(&"--patch"), "{argv:?}");
    assert!(launch["env"].get("BERRY_DSH_KEY_dddddddd").is_none());
    let said: Vec<&str> = events
        .iter()
        .filter_map(|event| match &event.payload {
            BerryEventPayload::Notice { message, .. } => message.as_deref(),
            _ => None,
        })
        .collect();
    assert!(
        said.iter()
            .any(|message| message.contains("could not be mounted")),
        "{said:?}"
    );
    assert!(
        !said.iter().any(|message| message.contains("sk-the-key")),
        "the notice never quotes it: {said:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// dsh: the sidecar bridges, and a turn cut off at the output limit
// ---------------------------------------------------------------------------

/// The mock as a dsh process with both bridges said to ride it (its command
/// is not the official shape, so the bridges would not ride it unsaid).
fn dsh_adapter_with_bridges(flags: &str) -> Arc<dyn AgentAdapter> {
    Arc::new(
        berry_runner::acp::AcpAdapter::with_permission_mode(
            std::iter::once(mock_agent_path())
                .chain(flags.split_whitespace().map(str::to_string))
                .collect(),
            berry_runner::PermissionMode::Defer,
        )
        .with_flavor("dsh")
        .with_dsh_bridges(true, true),
    )
}

/// What a turn streamed, in order: every delta on a stream, and where each
/// stream settled — `(stream id, is the settle, text)`.
fn stream_words(events: &[BerryEvent], reasoning: bool) -> Vec<(String, bool, String)> {
    events
        .iter()
        .filter_map(|event| match &event.payload {
            BerryEventPayload::MessageDelta { stream, delta, .. } if !reasoning => {
                Some((stream.stream_id.clone(), false, delta.clone()))
            }
            BerryEventPayload::MessageSettled {
                stream, final_text, ..
            } if !reasoning => Some((stream.stream_id.clone(), true, final_text.clone())),
            BerryEventPayload::ThinkingDelta { stream, delta, .. } if reasoning => {
                Some((stream.stream_id.clone(), false, delta.clone()))
            }
            BerryEventPayload::ThinkingSettled {
                stream, final_text, ..
            } if reasoning => Some((stream.stream_id.clone(), true, final_text.clone())),
            _ => None,
        })
        .collect()
}

fn deltas(words: &[(String, bool, String)]) -> Vec<String> {
    words
        .iter()
        .filter(|(_, settled, _)| !settled)
        .map(|(_, _, text)| text.clone())
        .collect()
}

fn settled(words: &[(String, bool, String)]) -> Vec<(String, String)> {
    words
        .iter()
        .filter(|(_, settled, _)| *settled)
        .map(|(stream, _, text)| (stream.clone(), text.clone()))
        .collect()
}

/// Each stream settles once, with all that was streamed to it, and is never
/// written to again — a delta after its settle is what the hub would drop,
/// and what a live page would show twice.
fn streams_are_coherent(words: &[(String, bool, String)], what: &str) {
    let mut open: HashMap<String, String> = HashMap::new();
    for (stream, is_settled, text) in words {
        if !is_settled {
            open.entry(stream.clone()).or_default().push_str(text);
            continue;
        }
        let streamed = open.remove(stream).unwrap_or_default();
        assert_eq!(&streamed, text, "{what}: stream {stream}");
    }
    assert!(open.is_empty(), "{what}: left open: {open:?}");
}

#[tokio::test]
async fn dshs_live_stream_shows_what_the_model_writes_as_it_writes_it_and_never_twice() {
    // The bridge's end first, the committed chunks after it.
    let dir = temp_dir("dsh-bridges");
    let runner = runner_on(
        "sess-dsh",
        &dir,
        dsh_adapter_with_bridges("--resume --stream-bridge"),
    );
    let (outcome, events) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");

    // The abandoned attempt's half-sentence is settled as it was shown, and
    // what the next attempt wrote is another stream.
    // (The mock's own message chunks follow the bridged ones.)
    let text = stream_words(&events, false);
    let thinking = stream_words(&events, true);
    assert_eq!(&deltas(&text)[..5], ["Hel", "Hello ", "world", "Nex", "t"]);
    let settled_text = settled(&text);
    assert_eq!(
        settled_text[0],
        ("msg-turn_1".to_string(), "Hel".to_string())
    );
    assert_eq!(settled_text[1].0, "msg-turn_1-1");
    assert!(
        settled_text[1].1.starts_with("Hello worldNext"),
        "{}",
        settled_text[1].1
    );
    assert_eq!(&deltas(&thinking)[..2], ["Think", "ing..."]);
    assert_eq!(
        settled(&thinking)[0],
        ("think-turn_1".to_string(), "Thinking...".to_string())
    );
    streams_are_coherent(&text, "text");
    streams_are_coherent(&thinking, "reasoning");

    // W5-6: `error.retry` is the canonical event for DSH model retries; no
    // duplicate legacy text `Notice` should be emitted alongside it. Each
    // retry attempt is emitted once (pacing must not swallow attempt 3/3).
    let retries: Vec<_> = events
        .iter()
        .filter_map(|event| match &event.payload {
            BerryEventPayload::ErrorRetry {
                error,
                attempt,
                max_attempts,
                retry_after_ms,
            } => Some((
                *attempt,
                *max_attempts,
                *retry_after_ms,
                error.as_ref().and_then(|err| err.native_code.clone()),
                error.as_ref().map(|err| err.message.trim().to_string()),
            )),
            _ => None,
        })
        .collect();
    assert_eq!(
        retries,
        vec![
            (
                Some(2),
                Some(3),
                Some(5_000),
                Some("ECONNRESET".to_string()),
                Some("socket hang up".to_string()),
            ),
            (
                Some(3),
                Some(3),
                Some(5_000),
                None,
                Some("DSH model request failed".to_string()),
            ),
        ],
        "each retry attempt is emitted once as canonical error.retry"
    );
    let legacy_retry_notices: Vec<String> = events
        .iter()
        .filter_map(|event| match &event.payload {
            BerryEventPayload::Notice { message, code, .. }
                if code.as_deref() != Some("turn.ended_without_reply") =>
            {
                message.clone()
            }
            _ => None,
        })
        .collect();
    assert!(
        legacy_retry_notices.is_empty(),
        "retries must not also emit duplicate legacy text notices: {legacy_retry_notices:?}"
    );
    // The bridge's files are gone with the turn. The place is the test's
    // own, so everything in it is this turn's.
    let bridges = berry_runner::turn_files::dsh_bridges_dir(&dir.join("turn-files"));
    let leftovers = std::fs::read_dir(&bridges)
        .map(|entries| entries.flatten().count())
        .unwrap_or(0);
    assert_eq!(leftovers, 0, "the bridges' place: {}", bridges.display());
}

#[tokio::test]
async fn dshs_committed_chunks_are_not_said_twice_when_they_come_before_the_streams_end() {
    // The order recorded from dsh itself: the committed chunks on the ACP
    // wire first, the bridge's final snapshot and the attempt's end after.
    let dir = temp_dir("dsh-bridges-wire");
    let runner = runner_on(
        "sess-dsh",
        &dir,
        dsh_adapter_with_bridges("--resume --stream-bridge-wire-first"),
    );
    let (outcome, events) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");

    let text = stream_words(&events, false);
    let thinking = stream_words(&events, true);
    // The retried attempt's "Hel", then the answer once — not once per
    // channel — and then the mock's own chunks.
    assert_eq!(
        deltas(&text),
        ["Hel", "Hello ", "wor", "ld", "Hello ", "world"]
    );
    assert_eq!(
        deltas(&thinking),
        ["Think", "ing...", "Plan ", "done.", "thinking..."]
    );
    let settled_text = settled(&text);
    assert_eq!(
        settled_text[0],
        ("msg-turn_1".to_string(), "Hel".to_string())
    );
    assert_eq!(settled_text[1].0, "msg-turn_1-1");
    assert_eq!(
        settled(&thinking)[0],
        ("think-turn_1".to_string(), "Thinking...".to_string())
    );
    assert_eq!(
        settled(&thinking)[1],
        (
            "think-turn_1-1".to_string(),
            "Plan done.thinking...".to_string()
        )
    );
    streams_are_coherent(&text, "text");
    streams_are_coherent(&thinking, "reasoning");
}

#[tokio::test]
async fn a_dsh_turn_with_a_tool_call_says_its_answer_once_though_the_bridge_trails_the_turn() {
    // Recorded from a real turn (2026-12-27): the wire committed the second
    // step's answer, the turn ended, and only then did the bridge report the
    // first step's end and show the second step.
    let dir = temp_dir("dsh-bridges-tool");
    let runner = runner_on(
        "sess-dsh",
        &dir,
        dsh_adapter_with_bridges("--resume --stream-bridge-tool-turn"),
    );
    let (outcome, events) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");

    let text = stream_words(&events, false);
    let thinking = stream_words(&events, true);
    assert_eq!(deltas(&text), ["TOOL-OK-1"]);
    assert_eq!(deltas(&thinking), ["Think", "."]);
    assert_eq!(
        settled(&text),
        [("msg-turn_1-1".to_string(), "TOOL-OK-1".to_string())]
    );
    assert_eq!(
        settled(&thinking),
        [("think-turn_1".to_string(), "Think.".to_string())]
    );
    streams_are_coherent(&text, "text");
    streams_are_coherent(&thinking, "reasoning");
    let types = event_types(&events);
    assert!(types.contains(&"tool.started") && types.contains(&"tool.completed"));
}

#[tokio::test]
async fn a_question_dsh_asks_is_answered_through_the_hub_and_comes_back_in_its_shape() {
    use berry_runner::question::QuestionBroker;
    let broker = Arc::new(QuestionBroker::new());
    let dir = temp_dir("dsh-bridges-ask");
    let runner = runner_on(
        "sess-dsh",
        &dir,
        dsh_adapter_with_bridges("--resume --ask-bridge"),
    )
    .with_questions(broker.clone());
    let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
    let sink = events.clone();
    let handle = tokio::spawn(async move {
        runner
            .run_prompt(
                "turn_1".to_string(),
                "hi".to_string(),
                None,
                CancellationToken::new(),
                move |event| sink.lock().unwrap().push(event),
            )
            .await
    });

    // The question reaches the hub as any other: the record Cursor's
    // `ask_question` gives.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    let request_id = loop {
        let asked = events
            .lock()
            .unwrap()
            .iter()
            .find_map(|event| match &event.payload {
                BerryEventPayload::QuestionRequested { question } => Some(question.clone()),
                _ => None,
            });
        if let Some(question) = asked {
            assert_eq!(question.session_id.as_deref(), Some("sess-dsh"));
            assert_eq!(question.turn_id.as_deref(), Some("turn_1"));
            assert_eq!(question.tool_call_id.as_deref(), Some("call-1"));
            assert_eq!(question.prompt.as_deref(), Some("Which?"));
            let fields = question.fields.as_ref().expect("the questions");
            assert_eq!(fields["questions"][0]["options"][1]["label"], "Blue");
            break question.request_id;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the question was never asked"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    };
    assert_eq!(broker.pending_count().await, 1);
    assert!(
        broker
            .resolve(
                "sess-dsh",
                &request_id,
                Some(serde_json::json!({"0": ["Blue"]}))
            )
            .await
    );

    // What the client chose is what dsh's tool returns: the option's label.
    let outcome = handle.await.unwrap();
    assert_eq!(outcome.outcome, "completed");
    let events = events.lock().unwrap();
    let said: Vec<&str> = events
        .iter()
        .filter_map(|event| match &event.payload {
            BerryEventPayload::MessageSettled { final_text, .. } => Some(final_text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(said.len(), 1, "{said:?}");
    assert!(
        said[0].starts_with("Blue"),
        "the label the client chose: {said:?}"
    );
    assert!(
        events.iter().any(|event| matches!(
            &event.payload,
            BerryEventPayload::QuestionResolved { answers, .. } if answers.as_ref().is_some_and(|a| a["0"] == serde_json::json!(["Blue"]))
        )),
        "{events:?}"
    );
}

#[tokio::test]
async fn a_turn_cut_off_at_the_output_limit_says_so() {
    let dir = temp_dir("dsh-truncated");
    let runner = runner_on(
        "sess-dsh",
        &dir,
        adapter_for(&spec_with(&dir, "dsh", "--resume --stop-reason max_tokens")),
    );
    let (outcome, events) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    let notices: Vec<String> = events
        .iter()
        .filter_map(|event| match &event.payload {
            BerryEventPayload::Notice { message, .. } => message.clone(),
            _ => None,
        })
        .collect();
    assert_eq!(
        notices,
        vec![
            "Turn truncated: the model hit its output limit before finishing (max_tokens)."
                .to_string()
        ]
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// Claude: --resume <native id>, fresh fallback when resume fails
// ---------------------------------------------------------------------------

const FAKE_CLAUDE: &str = r#"#!/bin/sh
marker=""
prev=""
resume=""
fail_resume=""
for a in "$@"; do
  if [ "$prev" = "--marker" ]; then marker="$a"; fi
  if [ "$a" = "--resume" ]; then resume="1"; fi
  if [ "$a" = "--fail-resume" ]; then fail_resume="1"; fi
  prev="$a"
done
echo "$@" >> "$marker"
if [ -n "$resume" ] && [ -n "$fail_resume" ]; then
  exit 1
fi
if [ -n "$resume" ]; then
  echo '{"type":"system","subtype":"init","session_id":"claude-resumed-1"}'
else
  echo '{"type":"system","subtype":"init","session_id":"claude-new-1"}'
fi
echo '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"duration_ms":5,"usage":{"input_tokens":2,"output_tokens":3}}'
"#;

#[tokio::test]
async fn claude_passes_resume_flag_from_persisted_state() {
    let dir = temp_dir("claude-resume");
    let store = Arc::new(StateStore::open(dir.join("state")));
    let script = write_script(&dir, "fake-claude.sh", FAKE_CLAUDE);
    let marker = dir.join("argv.log");
    let spec = format!("claude:{} --marker {}", script.display(), marker.display());

    // Turn 1: fresh session, system/init names claude-new-1, persisted.
    let runner = TurnRunner::new(
        "sess-claude",
        Arc::new(ClaudeAdapter::from_spec(&spec)) as Arc<dyn AgentAdapter>,
    )
    .with_state(store.clone());
    let (outcome, events) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(
        store
            .load("sess-claude")
            .unwrap()
            .native_session_id
            .as_deref(),
        Some("claude-new-1")
    );
    assert_eq!(
        events.last().unwrap().source.native_session_id.as_deref(),
        Some("claude-new-1")
    );

    // Turn 2 (new runner, state restored): --resume claude-new-1 passed.
    let runner = TurnRunner::new(
        "sess-claude",
        Arc::new(ClaudeAdapter::from_spec(&spec)) as Arc<dyn AgentAdapter>,
    )
    .with_state(store.clone());
    let (outcome, events) = run_turn(&runner, "turn_2", "again", None).await;
    assert_eq!(outcome.outcome, "completed");
    let log = std::fs::read_to_string(&marker).unwrap();
    let lines: Vec<&str> = log.lines().collect();
    assert_eq!(lines.len(), 2, "{log}");
    assert!(!lines[0].contains("--resume"), "{log}");
    assert!(lines[1].contains("--resume claude-new-1"), "{log}");
    assert_eq!(
        runner.native_session_id().as_deref(),
        Some("claude-resumed-1")
    );
    assert_eq!(
        events.last().unwrap().source.native_session_id.as_deref(),
        Some("claude-resumed-1")
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn claude_failed_resume_retries_fresh_without_failing_turn() {
    let dir = temp_dir("claude-resume-fail");
    let store = Arc::new(StateStore::open(dir.join("state")));
    store
        .save(&SessionState {
            native_session_id: Some("missing-session".into()),
            agent: Some("claude".into()),
            ..SessionState::new("sess-claude")
        })
        .unwrap();
    let script = write_script(&dir, "fake-claude.sh", FAKE_CLAUDE);
    let marker = dir.join("argv.log");
    let spec = format!(
        "claude:{} --marker {} --fail-resume",
        script.display(),
        marker.display()
    );
    let runner = TurnRunner::new(
        "sess-claude",
        Arc::new(ClaudeAdapter::from_spec(&spec)) as Arc<dyn AgentAdapter>,
    )
    .with_state(store.clone());
    let (outcome, events) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed", "fallback keeps turn alive");
    let log = std::fs::read_to_string(&marker).unwrap();
    let lines: Vec<&str> = log.lines().collect();
    assert_eq!(lines.len(), 2, "resume attempt then fresh retry: {log}");
    assert!(lines[0].contains("--resume missing-session"), "{log}");
    assert!(!lines[1].contains("--resume"), "{log}");
    // The fresh attempt's native id replaces the stale one.
    assert_eq!(
        store
            .load("sess-claude")
            .unwrap()
            .native_session_id
            .as_deref(),
        Some("claude-new-1")
    );
    assert!(
        event_types(&events).contains(&"turn.ended"),
        "turn must settle"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// Codex: thread/resume with persisted thread id + thread/start fallback
// ---------------------------------------------------------------------------

#[tokio::test]
async fn codex_resumes_thread_and_falls_back_when_resume_fails() {
    let dir = temp_dir("codex-resume");
    let store = Arc::new(StateStore::open(dir.join("state")));
    let marker = dir.join("rpc.jsonl");
    let spec = format!(
        "codex:{} --rpc-marker {}",
        mock_codex_path(),
        marker.display()
    );

    // Turn 1: thread/start -> mock-thread-1 persisted.
    let runner = TurnRunner::new(
        "sess-codex",
        Arc::new(CodexAdapter::from_spec(&spec).unwrap()) as Arc<dyn AgentAdapter>,
    )
    .with_state(store.clone());
    let (outcome, events) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(
        store
            .load("sess-codex")
            .unwrap()
            .native_session_id
            .as_deref(),
        Some("mock-thread-1")
    );
    assert_eq!(
        events.last().unwrap().source.native_session_id.as_deref(),
        Some("mock-thread-1")
    );

    // Turn 2 (new runner, state restored): thread/resume with threadId.
    let runner = TurnRunner::new(
        "sess-codex",
        Arc::new(CodexAdapter::from_spec(&spec).unwrap()) as Arc<dyn AgentAdapter>,
    )
    .with_state(store.clone());
    let (outcome, _) = run_turn(&runner, "turn_2", "again", None).await;
    assert_eq!(outcome.outcome, "completed");
    let calls = read_jsonl(&marker);
    let starts = calls
        .iter()
        .filter(|c| c["method"] == "thread/start")
        .count();
    let resumes: Vec<&Value> = calls
        .iter()
        .filter(|c| c["method"] == "thread/resume")
        .collect();
    assert_eq!(starts, 1, "second turn must not start a new thread");
    assert_eq!(resumes.len(), 1);
    assert_eq!(resumes[0]["params"]["threadId"], "mock-thread-1");

    // Turn 3: resume is rejected -> warn + fallback to thread/start.
    store
        .save(&SessionState {
            native_session_id: Some("gone-thread".into()),
            agent: Some("codex".into()),
            ..SessionState::new("sess-codex-restart")
        })
        .unwrap();
    let fail_marker = dir.join("rpc-fail.jsonl");
    let fail_spec = format!(
        "codex:{} --reject-resume --rpc-marker {}",
        mock_codex_path(),
        fail_marker.display()
    );
    let runner = TurnRunner::new(
        "sess-codex-restart",
        Arc::new(CodexAdapter::from_spec(&fail_spec).unwrap()) as Arc<dyn AgentAdapter>,
    )
    .with_state(store.clone());
    let (outcome, _) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    let calls = read_jsonl(&fail_marker);
    let methods: Vec<&str> = calls.iter().filter_map(|c| c["method"].as_str()).collect();
    let resume_pos = methods.iter().position(|m| *m == "thread/resume");
    let start_pos = methods.iter().position(|m| *m == "thread/start");
    assert!(resume_pos.is_some(), "{methods:?}");
    assert!(start_pos.is_some(), "{methods:?}");
    assert!(
        resume_pos < start_pos,
        "resume attempted first: {methods:?}"
    );
    assert_eq!(
        store
            .load("sess-codex-restart")
            .unwrap()
            .native_session_id
            .as_deref(),
        Some("mock-thread-1")
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// Pi: --session <id> at spawn + native id from get_state
// ---------------------------------------------------------------------------

#[tokio::test]
async fn pi_resumes_with_session_flag_and_persists_native_id() {
    let dir = temp_dir("pi-resume");
    let store = Arc::new(StateStore::open(dir.join("state")));
    let argv_marker = dir.join("argv.json");
    let spec = format!(
        "pi:{} --argv-marker {}",
        mock_pi_path(),
        argv_marker.display()
    );

    let runner = TurnRunner::new(
        "sess-pi",
        Arc::new(PiAdapter::from_spec(&spec).unwrap()) as Arc<dyn AgentAdapter>,
    )
    .with_state(store.clone());
    let (outcome, events) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    let argv: Vec<String> =
        serde_json::from_str(&std::fs::read_to_string(&argv_marker).unwrap()).unwrap();
    assert!(
        !argv.iter().any(|a| a == "--session"),
        "fresh turn has no --session: {argv:?}"
    );
    assert_eq!(
        store.load("sess-pi").unwrap().native_session_id.as_deref(),
        Some("mock-pi-session-1")
    );
    assert_eq!(
        events.last().unwrap().source.native_session_id.as_deref(),
        Some("mock-pi-session-1")
    );

    // Turn 2 from a fresh runner: --session mock-pi-session-1 passed.
    let runner = TurnRunner::new(
        "sess-pi",
        Arc::new(PiAdapter::from_spec(&spec).unwrap()) as Arc<dyn AgentAdapter>,
    )
    .with_state(store.clone());
    let (outcome, events) = run_turn(&runner, "turn_2", "again", None).await;
    assert_eq!(outcome.outcome, "completed");
    let argv: Vec<String> =
        serde_json::from_str(&std::fs::read_to_string(&argv_marker).unwrap()).unwrap();
    let pos = argv.iter().position(|a| a == "--session");
    assert!(pos.is_some(), "resume passes --session: {argv:?}");
    assert_eq!(argv[pos.unwrap() + 1], "mock-pi-session-1");
    assert_eq!(
        events.last().unwrap().source.native_session_id.as_deref(),
        Some("mock-pi-session-1")
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// State restore: cwd / goal / modes / sourceSeq monotonic; corruption tolerant
// ---------------------------------------------------------------------------

#[tokio::test]
async fn state_restores_cwd_goal_modes_and_source_seq() {
    let dir = temp_dir("restore");
    let state_dir = dir.join("state");
    let store = Arc::new(StateStore::open(&state_dir));
    let cwd = dir.join("work");
    std::fs::create_dir_all(&cwd).unwrap();
    let marker = dir.join("rpc.jsonl");
    let spec = format!(
        "acp:{} --load-session --rpc-marker {}",
        mock_agent_path(),
        marker.display()
    );
    let runner = TurnRunner::new(
        "sess-state",
        Arc::from(
            berry_runner::adapters_from_spec_with_permissions(
                &spec,
                berry_runner::PermissionMode::Defer,
            )
            .unwrap(),
        ),
    )
    .with_state(store.clone());
    runner.apply_session_config(berry_runner::commands::SessionConfigState {
        permission_mode: Some("plan".into()),
        interaction_mode: None,
        ..Default::default()
    });
    runner.apply_model_config(Some("sess-model".into()), Some("high".into()));
    runner
        .apply_goal_command(
            &validate_goal_command(&GoalCommandParams {
                command_id: "cmd-goal".into(),
                session_id: "sess-state".into(),
                command: "set".into(),
                objective: Some("ship it".into()),
                token_budget: Some(42),
            })
            .unwrap(),
        )
        .unwrap();
    let (outcome, events) = run_turn(&runner, "turn_1", "hi", Some(cwd.clone())).await;
    assert_eq!(outcome.outcome, "completed");
    let last_seq = events.last().unwrap().source_seq.unwrap();

    let saved = store.load("sess-state").expect("persisted");
    assert_eq!(saved.cwd.as_deref(), Some(cwd.to_string_lossy().as_ref()));
    assert_eq!(saved.model.as_deref(), Some("sess-model"));
    assert_eq!(saved.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(saved.permission_mode.as_deref(), Some("plan"));
    assert_eq!(saved.goal.as_ref().unwrap().objective, "ship it");
    assert_eq!(saved.goal.as_ref().unwrap().token_budget, Some(42));
    assert_eq!(
        saved.goal.as_ref().unwrap().status.as_deref(),
        Some("active")
    );
    assert_eq!(saved.last_source_seq, last_seq);

    // Fresh runner restores everything from disk.
    let runner2 = TurnRunner::new(
        "sess-state",
        Arc::from(
            berry_runner::adapters_from_spec_with_permissions(
                &spec,
                berry_runner::PermissionMode::Defer,
            )
            .unwrap(),
        ),
    )
    .with_state(store.clone());
    assert_eq!(
        runner2.native_session_id().as_deref(),
        Some("mock-session-1")
    );
    assert_eq!(
        runner2.session_config().permission_mode.as_deref(),
        Some("plan")
    );
    assert_eq!(runner2.effective_model().as_deref(), Some("sess-model"));
    assert_eq!(
        runner2.effective_reasoning_effort().as_deref(),
        Some("high")
    );
    assert_eq!(runner2.tracked_goal().unwrap().objective, "ship it");
    let (outcome, events) = run_turn(&runner2, "turn_2", "continue", None).await;
    assert_eq!(outcome.outcome, "completed");
    assert!(
        events[0].source_seq.unwrap() > last_seq,
        "sourceSeq continues monotonically across restarts: {:?} vs {last_seq}",
        events[0].source_seq
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn corrupt_state_file_is_ignored_and_turn_runs_fresh() {
    let dir = temp_dir("corrupt");
    let store = Arc::new(StateStore::open(dir.join("state")));
    let file = store.session_file("sess-bad");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, "{ this is not json").unwrap();
    let marker = dir.join("rpc.jsonl");
    let spec = format!(
        "acp:{} --rpc-marker {}",
        mock_agent_path(),
        marker.display()
    );
    let runner = TurnRunner::new(
        "sess-bad",
        Arc::from(
            berry_runner::adapters_from_spec_with_permissions(
                &spec,
                berry_runner::PermissionMode::Defer,
            )
            .unwrap(),
        ),
    )
    .with_state(store.clone());
    assert_eq!(runner.native_session_id(), None);
    let (outcome, _) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(
        store.load("sess-bad").unwrap().native_session_id.as_deref(),
        Some("mock-session-1")
    );
    // cleanup removes the corrupt leftover / expired files only; the freshly
    // saved state survives.
    let report = store.cleanup();
    assert_eq!(report.kept, 1, "{report:?}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn runner_config_resolves_state_and_spool_env_defaults() {
    use berry_runner::spool::resolve_spool_dir_with;
    use berry_runner::state::{resolve_state_dir_or_default_with, resolve_state_dir_with};

    // Pure resolution helpers. The environment is a table, not whatever this
    // test binary inherited: on a machine that runs a runner, it is that
    // runner's own directories.
    fn from(names: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> {
        move |name| {
            names
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| value.to_string())
        }
    }
    let nothing = from(&[]);
    assert_eq!(
        resolve_state_dir_with(None, &nothing),
        None,
        "state persistence is disabled unless configured"
    );
    assert_eq!(resolve_spool_dir_with(None, None, &nothing), None);
    assert_eq!(
        resolve_state_dir_or_default_with(None, &nothing),
        None,
        "with no HOME either there is no default"
    );

    // The environment, trimmed; a blank is as good as unset.
    let env = from(&[("BERRY_RUNNER_STATE_DIR", " /env/state ")]);
    assert_eq!(
        resolve_state_dir_with(None, &env),
        Some(PathBuf::from("/env/state"))
    );
    assert_eq!(
        resolve_state_dir_or_default_with(None, &from(&[("BERRY_RUNNER_STATE_DIR", "  ")])),
        None
    );
    // The command line over it; an empty command-line value is no value.
    assert_eq!(
        resolve_state_dir_with(Some(Path::new("/cli/state")), &env),
        Some(PathBuf::from("/cli/state"))
    );
    assert_eq!(
        resolve_state_dir_with(Some(Path::new("")), &env),
        Some(PathBuf::from("/env/state"))
    );

    // Without a state directory the default is `$HOME/.berry-runner`.
    let home = from(&[("HOME", " /home/someone ")]);
    assert_eq!(
        resolve_state_dir_or_default_with(None, &home),
        Some(PathBuf::from("/home/someone").join(berry_runner::state::DEFAULT_STATE_DIR_NAME))
    );
    assert_eq!(
        resolve_state_dir_or_default_with(Some(Path::new("/cli/state")), &home),
        Some(PathBuf::from("/cli/state"))
    );

    // The spool: its own name in the environment, else under the state
    // directory; the command line over both.
    assert_eq!(
        resolve_spool_dir_with(None, None, &nothing),
        None,
        "no state directory and no name: no spool"
    );
    assert_eq!(
        resolve_spool_dir_with(None, Some(Path::new("/state")), &nothing),
        Some(PathBuf::from("/state/spool"))
    );
    let env = from(&[
        ("BERRY_RUNNER_SPOOL_DIR", " /env/spool "),
        ("BERRY_RUNNER_STATE_DIR", "/state"),
    ]);
    assert_eq!(
        resolve_spool_dir_with(None, Some(Path::new("/state")), &env),
        Some(PathBuf::from("/env/spool"))
    );
    assert_eq!(
        resolve_spool_dir_with(None, None, &env),
        Some(PathBuf::from("/env/spool")),
        "the spool's name stands without a state directory"
    );
    assert_eq!(
        resolve_spool_dir_with(
            Some(Path::new("/cli/spool")),
            Some(Path::new("/state")),
            &env
        ),
        Some(PathBuf::from("/cli/spool"))
    );
    assert_eq!(
        resolve_spool_dir_with(Some(Path::new("")), None, &env),
        Some(PathBuf::from("/env/spool"))
    );
    let blank = from(&[("BERRY_RUNNER_SPOOL_DIR", " ")]);
    assert_eq!(
        resolve_spool_dir_with(None, Some(Path::new("/state")), &blank),
        Some(PathBuf::from("/state/spool")),
        "a blank names no directory"
    );
    assert_eq!(berry_runner::state::resolve_state_ttl_ms(Some("0")), 0);
    assert_eq!(
        berry_runner::state::resolve_state_ttl_ms(Some("1234")),
        1234
    );
    assert_eq!(
        berry_runner::state::resolve_state_ttl_ms(Some("bogus")),
        berry_runner::state::DEFAULT_STATE_TTL_MS
    );
    let _ = SessionRuntimeState::default();
}

// ---------------------------------------------------------------------------
// H-12 model configuration
// ---------------------------------------------------------------------------

#[tokio::test]
async fn model_override_reaches_all_four_adapters() {
    let dir = temp_dir("models");
    let store = Arc::new(StateStore::open(dir.join("state")));

    // Claude: --model argv + turn.started.model.
    let script = write_script(&dir, "fake-claude.sh", FAKE_CLAUDE);
    let claude_marker = dir.join("claude-argv.log");
    let claude_spec = format!(
        "claude:{} --marker {}",
        script.display(),
        claude_marker.display()
    );
    let runner = TurnRunner::new(
        "sess-claude",
        Arc::new(ClaudeAdapter::from_spec(&claude_spec)) as Arc<dyn AgentAdapter>,
    )
    .with_state(store.clone())
    .with_default_model(Some("glm-5.4".into()));
    let (outcome, events) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    let log = std::fs::read_to_string(&claude_marker).unwrap();
    assert!(log.contains("--model glm-5.4"), "{log}");
    match &events[0].payload {
        BerryEventPayload::TurnStarted { model, .. } => {
            assert_eq!(model.as_deref(), Some("glm-5.4"))
        }
        other => panic!("expected turn.started, got {other:?}"),
    }

    // Codex: thread/start model + turn/start model & effort.
    let codex_marker = dir.join("codex-rpc.jsonl");
    let codex_spec = format!(
        "codex:{} --rpc-marker {}",
        mock_codex_path(),
        codex_marker.display()
    );
    let runner = TurnRunner::new(
        "sess-codex",
        Arc::new(CodexAdapter::from_spec(&codex_spec).unwrap()) as Arc<dyn AgentAdapter>,
    )
    .with_state(store.clone())
    .with_default_model(Some("glm-5.4".into()));
    runner.apply_model_config(None, Some("high".into()));
    let (outcome, _) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    let calls = read_jsonl(&codex_marker);
    let thread_start = calls
        .iter()
        .find(|c| c["method"] == "thread/start")
        .unwrap();
    assert_eq!(thread_start["params"]["model"], "glm-5.4");
    let turn_start = calls.iter().find(|c| c["method"] == "turn/start").unwrap();
    assert_eq!(turn_start["params"]["model"], "glm-5.4");
    assert_eq!(turn_start["params"]["effort"], "high");

    // Pi: --model argv.
    let pi_marker = dir.join("pi-argv.json");
    let pi_spec = format!(
        "pi:{} --argv-marker {}",
        mock_pi_path(),
        pi_marker.display()
    );
    let runner = TurnRunner::new(
        "sess-pi",
        Arc::new(PiAdapter::from_spec(&pi_spec).unwrap()) as Arc<dyn AgentAdapter>,
    )
    .with_state(store.clone())
    .with_default_model(Some("glm-5.4".into()));
    let (outcome, events) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    let argv: Vec<String> =
        serde_json::from_str(&std::fs::read_to_string(&pi_marker).unwrap()).unwrap();
    let pos = argv
        .iter()
        .position(|a| a == "--model")
        .expect("--model argv");
    assert_eq!(argv[pos + 1], "glm-5.4");
    match &events[0].payload {
        BerryEventPayload::TurnStarted { model, .. } => {
            assert_eq!(model.as_deref(), Some("glm-5.4"))
        }
        other => panic!("expected turn.started, got {other:?}"),
    }

    // ACP: best-effort session/set_model request.
    let acp_marker = dir.join("acp-rpc.jsonl");
    let acp_spec = format!(
        "acp:{} --rpc-marker {}",
        mock_agent_path(),
        acp_marker.display()
    );
    let runner = TurnRunner::new(
        "sess-acp",
        Arc::from(
            berry_runner::adapters_from_spec_with_permissions(
                &acp_spec,
                berry_runner::PermissionMode::Defer,
            )
            .unwrap(),
        ),
    )
    .with_state(store.clone())
    .with_default_model(Some("glm-5.4".into()));
    let (outcome, _) = run_turn(&runner, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    let calls = read_jsonl(&acp_marker);
    let set_model = calls
        .iter()
        .find(|c| c["method"] == "session/set_model")
        .expect("session/set_model sent");
    assert_eq!(set_model["params"]["modelId"], "glm-5.4");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn per_session_model_override_wins_over_runner_default_and_persists() {
    let dir = temp_dir("model-override");
    let store = Arc::new(StateStore::open(dir.join("state")));
    let script = write_script(&dir, "fake-claude.sh", FAKE_CLAUDE);
    let marker = dir.join("argv.log");
    let spec = format!("claude:{} --marker {}", script.display(), marker.display());
    let runner = TurnRunner::new(
        "sess-model",
        Arc::new(ClaudeAdapter::from_spec(&spec)) as Arc<dyn AgentAdapter>,
    )
    .with_state(store.clone())
    .with_default_model(Some("runner-default".into()));
    assert_eq!(runner.effective_model().as_deref(), Some("runner-default"));
    runner.apply_model_config(Some("session-model".into()), None);
    assert_eq!(runner.effective_model().as_deref(), Some("session-model"));
    let saved = store.load("sess-model").unwrap();
    assert_eq!(saved.model.as_deref(), Some("session-model"));

    // Restored runner: session model beats the runner default.
    let runner2 = TurnRunner::new(
        "sess-model",
        Arc::new(ClaudeAdapter::from_spec(&spec)) as Arc<dyn AgentAdapter>,
    )
    .with_state(store.clone())
    .with_default_model(Some("runner-default".into()));
    assert_eq!(runner2.effective_model().as_deref(), Some("session-model"));
    let (outcome, _) = run_turn(&runner2, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    let log = std::fs::read_to_string(&marker).unwrap();
    assert!(log.contains("--model session-model"), "{log}");

    // Operator extra args carrying --model win over the runner override.
    let marker2 = dir.join("argv2.log");
    let spec2 = format!(
        "claude:{} --marker {} --model operator-model",
        script.display(),
        marker2.display()
    );
    let runner3 = TurnRunner::new(
        "sess-operator",
        Arc::new(ClaudeAdapter::from_spec(&spec2)) as Arc<dyn AgentAdapter>,
    )
    .with_default_model(Some("runner-default".into()));
    let (outcome, _) = run_turn(&runner3, "turn_1", "hi", None).await;
    assert_eq!(outcome.outcome, "completed");
    let log = std::fs::read_to_string(&marker2).unwrap();
    assert!(log.contains("--model operator-model"), "{log}");
    assert_eq!(
        log.matches("--model").count(),
        1,
        "no duplicate --model: {log}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
