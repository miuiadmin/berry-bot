//! The dsh assistant-stream plugin (`dsh_bridges/streamer.mjs`) against the
//! runner's real stream bridge: a subagent child's stream is sent as a
//! `subagent-snapshot` addressed to the parent session (the ACP session the
//! bridge serves), its end notice says the child finished, and the main
//! stream is untouched. Runs the plugin under node (skipped when node is not
//! installed); the dsh side of the plugin — its `ctx` — is the harness.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use berry_runner::dsh_bridges::{DshBridges, Notice, OnStream, StreamEvent};
use tokio::sync::mpsc;

const HARNESS: &str = r#"
import { pathToFileURL } from 'node:url'

const out = (value) => { process.stdout.write(JSON.stringify(value) + '\n') }
try {
    const mod = await import(pathToFileURL(process.argv[2]).href)
    const handlers = {}
    const ctx = { on(event, handler) { (handlers[event] ||= []).push(handler) } }
    const before = {
        url: typeof process.env.BERRY_DSH_STREAM_URL === 'string',
        token: typeof process.env.BERRY_DSH_STREAM_TOKEN === 'string',
    }
    mod.apply(ctx)
    const after = {
        url: typeof process.env.BERRY_DSH_STREAM_URL === 'string',
        token: typeof process.env.BERRY_DSH_STREAM_TOKEN === 'string',
    }
    const sessionEvent = handlers['session/event'][0]
    const stream = handlers['agent/assistant-stream'][0]
    const child = { session: { id: 'child-1' } }
    const main = { session: { id: 'acp-native-1' } }
    // The parent announces a subagent child, then the child streams.
    sessionEvent({ id: 'acp-native-1' }, { type: 'subagent/catalog', data: { childId: 'child-1', label: 'worker' } })
    stream({ agent: child, frame: { type: 'start', attemptId: 'a1' } })
    stream({ agent: child, frame: { type: 'chunk', attemptId: 'a1', chunk: { type: 'text-delta', text: 'Hello ' } } })
    stream({ agent: child, frame: { type: 'chunk', attemptId: 'a1', chunk: { type: 'reasoning-delta', text: 'why' } } })
    stream({ agent: child, frame: { type: 'chunk', attemptId: 'a1', chunk: { type: 'text-delta', text: 'world' } } })
    sessionEvent({ id: 'child-1' }, { type: 'tool/call', data: { callId: 'call-1', name: 'bash', arguments: '{"cmd":"ls"}' } })
    sessionEvent({ id: 'child-1' }, { type: 'tool/result', data: { message: { toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: 'out' }] } } })
    stream({ agent: child, frame: { type: 'end', attemptId: 'a1', outcome: { kind: 'committed', eventType: 'assistant/message' } } })
    // The main conversation's own attempt still streams as a plain snapshot.
    stream({ agent: main, frame: { type: 'start', attemptId: 'm1' } })
    stream({ agent: main, frame: { type: 'chunk', attemptId: 'm1', chunk: { type: 'text-delta', text: 'main answer' } } })
    stream({ agent: main, frame: { type: 'end', attemptId: 'm1', outcome: { kind: 'abandoned' } } })
    setTimeout(() => {
        out({ before, after, name: mod.name })
        process.exit(0)
    }, 1200)
} catch (error) {
    out({ error: String(error && error.message || error) })
    process.exit(0)
}
"#;

fn node_installed() -> bool {
    std::process::Command::new("node")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

struct Fixture {
    dir: PathBuf,
    bridges: DshBridges,
    plugin: PathBuf,
    events: mpsc::UnboundedReceiver<StreamEvent>,
}

async fn fixture() -> Fixture {
    let dir = std::env::temp_dir().join(format!(
        "berry-dsh-streamer-test-{}-{:x}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("harness.mjs"), HARNESS).unwrap();
    let (tx, events) = mpsc::unbounded_channel();
    let on_stream: OnStream = Arc::new(move |event| {
        let _ = tx.send(event);
    });
    let bridges = DshBridges::start(dir.clone(), None, Some(on_stream))
        .await
        .expect("the bridges start");
    bridges.set_session("acp-native-1");
    let plugin = bridges
        .stream
        .as_ref()
        .expect("the stream bridge")
        .patch_path
        .parent()
        .unwrap()
        .join("streamer.mjs");
    assert!(plugin.exists(), "the plugin is written for dsh to load");
    Fixture {
        dir,
        bridges,
        plugin,
        events,
    }
}

#[tokio::test]
async fn a_subagents_stream_rides_the_parent_bridge_as_subagent_snapshots() {
    if !node_installed() {
        eprintln!("skip: node is not installed");
        return;
    }
    let mut fixture = fixture().await;
    let mut command = tokio::process::Command::new("node");
    command
        .arg(fixture.dir.join("harness.mjs"))
        .arg(&fixture.plugin)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    for (key, value) in fixture.bridges.envs() {
        command.env(key, value);
    }
    let output = command.output();

    let mut snapshots: Vec<StreamEvent> = Vec::new();
    let collected = async {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut saw_end = false;
        let mut saw_main = false;
        loop {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            if left.is_zero() {
                break;
            }
            match tokio::time::timeout(left, fixture.events.recv()).await {
                Ok(Some(event)) => {
                    if matches!(
                        &event,
                        StreamEvent::Notice {
                            notice: Notice::SubagentEnd { child_id, .. },
                            ..
                        } if child_id == "child-1"
                    ) {
                        saw_end = true;
                    }
                    if matches!(
                        &event,
                        StreamEvent::Snapshot { text: Some(text), .. } if text == "main answer"
                    ) {
                        saw_main = true;
                    }
                    snapshots.push(event);
                    if saw_end && saw_main {
                        break;
                    }
                }
                _ => break,
            }
        }
    };
    let (output, ()) = tokio::join!(output, collected);
    let output = output.expect("node ran");
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr);
    let reported: serde_json::Value = serde_json::from_str(stdout.trim()).unwrap_or_else(|err| {
        panic!("the harness said: {err}\nstdout: {stdout}\nstderr: {stderr}")
    });
    assert!(reported.get("error").is_none(), "{reported}");
    assert_eq!(reported["name"], "berry-assistant-stream");
    assert_eq!(
        reported["before"],
        serde_json::json!({"url": true, "token": true})
    );
    assert_eq!(
        reported["after"],
        serde_json::json!({"url": false, "token": false}),
        "the plugin deletes its configuration once it has read it"
    );

    let child = snapshots
        .iter()
        .filter_map(|event| match event {
            StreamEvent::SubagentSnapshot {
                session_id,
                child_id,
                attempt_id,
                reasoning,
                text,
            } => Some((
                session_id.as_str(),
                child_id.as_str(),
                attempt_id.as_str(),
                reasoning.as_deref(),
                text.as_deref(),
            )),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert!(
        child.contains(&(
            "acp-native-1",
            "child-1",
            "a1",
            Some("why"),
            Some("Hello world")
        )),
        "child snapshots (addressed to the parent): {child:?}"
    );
    assert!(
        child
            .iter()
            .all(|(session_id, ..)| *session_id == "acp-native-1"),
        "no child snapshot is addressed to the child session"
    );
    assert!(
        snapshots.iter().any(|event| matches!(
            event,
            StreamEvent::SubagentTool { session_id, child_id, call_id, name, input }
                if session_id == "acp-native-1"
                    && child_id == "child-1"
                    && call_id == "call-1"
                    && name.as_deref() == Some("bash")
                    && input.as_ref() == Some(&serde_json::json!({"cmd": "ls"}))
        )),
        "the child's tool call reaches the parent: {snapshots:?}"
    );
    assert!(
        snapshots.iter().any(|event| matches!(
            event,
            StreamEvent::SubagentToolResult { session_id, child_id, call_id, is_error, output }
                if session_id == "acp-native-1"
                    && child_id == "child-1"
                    && call_id == "call-1"
                    && !is_error
                    && output.as_deref() == Some("out")
        )),
        "the child's tool result reaches the parent: {snapshots:?}"
    );
    let main = snapshots
        .iter()
        .find_map(|event| match event {
            StreamEvent::Snapshot {
                session_id, text, ..
            } if session_id == "acp-native-1" => text.clone(),
            _ => None,
        })
        .expect("the main stream still sends a plain snapshot");
    assert_eq!(main, "main answer");
    assert!(
        snapshots.iter().any(|event| matches!(
            event,
            StreamEvent::Notice {
                notice: Notice::SubagentEnd { child_id, .. },
                ..
            } if child_id == "child-1"
        )),
        "the child's end notice reaches the parent: {snapshots:?}"
    );
}
