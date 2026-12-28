//! The dsh answerer plugin (`dsh_bridges/answerer.mjs`) against the runner's
//! real question bridge: what dsh's model asks becomes a question of the
//! turn, and what the person answered comes back in dsh's own shape. Runs
//! the plugin under node (skipped when node is not installed); the dsh side
//! of the plugin — its `ctx` — is the harness.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use berry_protocol::BerryEventPayload;
use berry_runner::QuestionBroker;
use berry_runner::adapter::EventSink;
use berry_runner::dsh_bridges::{DshBridges, QuestionSide, native_answers};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

const HARNESS: &str = r#"
import { pathToFileURL } from 'node:url'

const out = (value) => { process.stdout.write(JSON.stringify(value) + '\n') }
try {
    const mod = await import(pathToFileURL(process.argv[2]).href)
    const dshSession = process.argv[3]
    const questions = JSON.parse(process.argv[4])
    const handlers = {}
    const ctx = { on(event, handler) { (handlers[event] ||= []).push(handler) } }
    const before = {
        url: typeof process.env.BERRY_DSH_QUESTIONS_URL === 'string',
        token: typeof process.env.BERRY_DSH_QUESTIONS_TOKEN === 'string',
    }
    mod.apply(ctx)
    const after = {
        url: typeof process.env.BERRY_DSH_QUESTIONS_URL === 'string',
        token: typeof process.env.BERRY_DSH_QUESTIONS_TOKEN === 'string',
    }
    const ask = handlers['user-questions/request'][0]
    // A plan review (a question with an intent) is dsh's own to handle.
    let passedThrough = 0
    const passed = await ask(
        { agent: { id: dshSession }, questions: [{ id: 'plan', intent: 'plan_review' }] },
        () => { passedThrough++; return 'dsh-own' },
    )
    const result = await ask(
        { agent: { id: dshSession }, questions },
        () => { throw new Error('an ordinary question must not pass through') },
    )
    out({
        before, after, result, passedThrough, passed,
        toolsHook: Array.isArray(handlers['tools/execute']),
        name: mod.name,
    })
} catch (error) {
    out({ error: String(error && error.message || error) })
}
"#;

struct Fixture {
    dir: PathBuf,
    bridges: DshBridges,
    broker: Arc<QuestionBroker>,
    events: mpsc::UnboundedReceiver<berry_runner::AdapterEvent>,
    plugin: PathBuf,
    /// What the turn was told by the bridge, in order (type names).
    said: Vec<&'static str>,
}

async fn fixture() -> Fixture {
    let dir = std::env::temp_dir().join(format!(
        "berry-dsh-answerer-test-{}-{:x}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("harness.mjs"), HARNESS).unwrap();
    let broker = Arc::new(QuestionBroker::new());
    let (tx, events) = mpsc::unbounded_channel();
    let side = QuestionSide {
        broker: broker.clone(),
        events: EventSink::new(tx),
        cancel: CancellationToken::new(),
        timeout: Duration::from_secs(20),
        session_id: "sess-dsh".to_string(),
        turn_id: Arc::new(Mutex::new("turn_1".to_string())),
    };
    let bridges = DshBridges::start(dir.clone(), Some(side), None)
        .await
        .expect("the bridges start");
    bridges.set_session("acp-native-1");
    let plugin = bridges
        .question
        .as_ref()
        .expect("the question bridge")
        .patch_path
        .parent()
        .unwrap()
        .join("answerer.mjs");
    assert!(plugin.exists(), "the plugin is written for dsh to load");
    Fixture {
        dir,
        bridges,
        broker,
        events,
        plugin,
        said: Vec::new(),
    }
}

/// Run the plugin under node with the bridge's configuration, answering the
/// question it asks with `answer` once it reaches the turn.
async fn ask_the_person(
    fixture: &mut Fixture,
    questions: Value,
    // `Some(answer)` answers the question the plugin asks; `None` declines
    // it. With `expect_question` off nothing is waited for — the call is
    // meant never to reach the turn.
    answer: Option<Value>,
    expect_question: bool,
    token_override: Option<&str>,
) -> Value {
    let mut command = tokio::process::Command::new("node");
    command
        .arg(fixture.dir.join("harness.mjs"))
        .arg(&fixture.plugin)
        .arg("acp-native-1")
        .arg(questions.to_string())
        .stdin(Stdio::null())
        .kill_on_drop(true);
    for (key, value) in fixture.bridges.envs() {
        let value = if key.ends_with("TOKEN") && token_override.is_some() {
            token_override.unwrap_or_default().to_string()
        } else {
            value
        };
        command.env(key, value);
    }
    let child = command.output();
    let answered = async {
        // An earlier question's resolution may still be ahead in the queue.
        let question = loop {
            let event = tokio::time::timeout(Duration::from_secs(15), fixture.events.recv())
                .await
                .expect("the question reaches the turn")
                .expect("the turn is open");
            let kind = event.payload.type_name();
            if let BerryEventPayload::QuestionRequested { question } = event.payload {
                fixture.said.push(kind);
                break question;
            }
            fixture.said.push(kind);
        };
        assert_eq!(question.session_id.as_deref(), Some("sess-dsh"));
        assert_eq!(question.turn_id.as_deref(), Some("turn_1"));
        assert_eq!(
            question.tool_call_id, None,
            "no tool call was in flight in the harness"
        );
        let request_id = question.request_id.clone();
        assert!(
            fixture
                .broker
                .resolve("sess-dsh", &request_id, answer)
                .await,
            "the question was waiting"
        );
    };
    let output = if expect_question {
        let (output, ()) = tokio::join!(child, answered);
        output.expect("node ran")
    } else {
        child.await.expect("node ran")
    };
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr);
    serde_json::from_str(stdout.trim())
        .unwrap_or_else(|err| panic!("the harness said: {err}\nstdout: {stdout}\nstderr: {stderr}"))
}

fn node_installed() -> bool {
    std::process::Command::new("node")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[tokio::test]
async fn what_dsh_asks_the_person_is_asked_of_the_turn_and_answered_in_dsh_s_shape() {
    if !node_installed() {
        eprintln!("skip: node is not installed");
        return;
    }
    let mut fixture = fixture().await;
    let questions = json!([
        {"id": "q1", "question": "Which way?", "options": [{"label": "A"}, {"label": "B"}]},
        {"id": "q2", "question": "Anything else?"}
    ]);

    // Answered on the web as the old Web's footer submits: index → labels.
    let web = json!({"0": ["B"]});
    let out = ask_the_person(
        &mut fixture,
        questions.clone(),
        Some(web.clone()),
        true,
        None,
    )
    .await;
    assert!(out.get("error").is_none(), "{out}");
    assert_eq!(out["name"], "berry-user-questions");
    assert_eq!(out["before"], json!({"url": true, "token": true}), "{out}");
    assert_eq!(
        out["after"],
        json!({"url": false, "token": false}),
        "the plugin deletes its configuration once it has read it"
    );
    assert_eq!(
        out["result"],
        json!({"answers": native_answers(questions.as_array().unwrap(), &web).0}),
        "{out}"
    );
    assert_eq!(out["result"]["answers"][0]["selected"], json!(["B"]));
    assert_eq!(out["result"]["answers"][1]["selected"], json!([]));
    assert_eq!(out["passed"], "dsh-own", "a plan review stays dsh's own");
    assert_eq!(out["passedThrough"], 1);
    assert_eq!(out["toolsHook"], true, "the tool call id is propagated");

    // Declined: every question comes back unanswered — dsh's own "skipped".
    let out = ask_the_person(&mut fixture, questions.clone(), None, true, None).await;
    assert_eq!(
        out["result"],
        json!({"answers": [{"id": "q1", "selected": []}, {"id": "q2", "selected": []}]}),
        "{out}"
    );

    // A token that is not the bridge's opens nothing: the plugin says so,
    // and the turn is never asked.
    let out = ask_the_person(&mut fixture, questions, None, false, Some("not-the-token")).await;
    assert!(
        out["error"]
            .as_str()
            .is_some_and(|error| error.contains("could not deliver")),
        "{out}"
    );

    // What the turn was told: asked, resolved, asked, declined — and nothing
    // for the call the bridge refused.
    while let Ok(event) = fixture.events.try_recv() {
        let kind = event.payload.type_name();
        fixture.said.push(kind);
    }
    assert_eq!(
        fixture.said,
        vec![
            "question.requested",
            "question.resolved",
            "question.requested",
            "question.cancelled",
        ],
        "{:?}",
        fixture.said
    );
    drop(fixture.bridges);
    let _ = std::fs::remove_dir_all(&fixture.dir);
}
