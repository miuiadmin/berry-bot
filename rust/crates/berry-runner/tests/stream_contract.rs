//! The stream contract across crates: what a runner adapter says of a
//! stream's place, the page core (`berry-client-kernel`) reads without losing
//! it — whatever the language. Until c217122e the adapters counted a
//! stream's `offset` in bytes while every reader counted characters, so a
//! Chinese turn read as a stream that had lost its place and the page emptied
//! and rebuilt its window for every delta; no test had both sides in it.
//! Every producer sits here with the one consumer.

mod support;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use berry_client_kernel::{ClientState, StateChange, apply_event};
use berry_protocol::{BerryEvent, Channel};
use berry_runner::acp::AcpAdapter;
use berry_runner::claude::{ClaudeAdapter, ClaudeTurnState, parse_claude_line};
use berry_runner::codex::{CodexTurnState, flush_codex_streams, parse_codex_notification};
use berry_runner::pi::{PiTurnState, flush_pi_streams, parse_pi_event};
use berry_runner::{AdapterEvent, TurnRunner};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

const SESSION: &str = "sess-contract";

/// An answer whose bytes are far more than its characters: Chinese, with
/// spaces and an emoji.
const SAID: [&str; 2] = ["当前目录", "是 /tmp 👍"];
const SAID_WHOLE: &str = "当前目录是 /tmp 👍";
const THOUGHT: [&str; 2] = ["先看", "当前目录"];
const THOUGHT_WHOLE: &str = "先看当前目录";

/// What the page core makes of a session, read the way the old Web reads
/// it: every event in the session's order, and every change the core hands
/// the page.
#[derive(Default)]
struct PageCore {
    state: ClientState,
    seq: i64,
    /// Each place the core said a stream lost its way, or that the session
    /// needs a fresh snapshot.
    lost: Vec<String>,
    /// Per stream, what the core handed the page: its place after each
    /// delta, and the delta.
    said: HashMap<String, Vec<(u64, String)>>,
    /// Per stream, what it was settled as.
    settled: HashMap<String, String>,
}

impl PageCore {
    /// The hub journals each event and gives it its place in the session's
    /// log; the page core reads them with that place.
    fn read(&mut self, events: impl IntoIterator<Item = BerryEvent>) {
        for mut event in events {
            self.seq += 1;
            event.epoch = Some(1);
            event.seq = Some(self.seq);
            for change in apply_event(&mut self.state, &event) {
                match change {
                    StateChange::StreamDelta {
                        stream_id,
                        offset,
                        delta,
                        ..
                    } => {
                        self.said
                            .entry(stream_id)
                            .or_default()
                            .push((offset, delta));
                    }
                    StateChange::StreamDesync { stream_id, .. } => {
                        self.lost.push(format!("stream_desync:{stream_id}"));
                    }
                    StateChange::NeedsResync { reason, .. } => {
                        self.lost.push(format!("needs_resync:{reason}"));
                    }
                    StateChange::MessageSettled {
                        stream_id, text, ..
                    } => {
                        self.settled.insert(stream_id, text);
                    }
                    _ => {}
                }
            }
        }
    }

    /// What an adapter's parser says, on its way to the hub. The runner gives
    /// every event its own id (the core drops a repeated one without a word).
    fn read_parsed(&mut self, turn: &str, events: impl IntoIterator<Item = AdapterEvent>) {
        let first = self.seq + 1;
        self.read(events.into_iter().enumerate().map(|(n, said)| {
            let AdapterEvent {
                payload, channel, ..
            } = said;
            let mut event = BerryEvent::new(
                format!("evt-contract-{turn}-{}", first + n as i64),
                SESSION,
                channel.unwrap_or(Channel::Transcript),
                payload,
            );
            event.turn_id = Some(turn.to_string());
            event.timestamp = 1;
            event
        }));
    }

    /// Nothing lost its way; every stream's places count characters from its
    /// own start; and what a stream was settled as is what it said.
    fn in_step(self) -> Reads {
        assert!(
            self.lost.is_empty(),
            "the page core lost its way: {:?}",
            self.lost
        );
        for (stream, said) in &self.said {
            let mut place = 0;
            for (offset, delta) in said {
                place += delta.chars().count() as u64;
                assert_eq!(
                    *offset, place,
                    "stream {stream}: the page was handed place {offset} after {place} characters"
                );
            }
            if let Some(settled) = self.settled.get(stream) {
                let text: String = said.iter().map(|(_, delta)| delta.as_str()).collect();
                assert_eq!(
                    settled, &text,
                    "stream {stream}: settled as other than what it said"
                );
            }
        }
        Reads {
            said: self.said,
            settled: self.settled,
        }
    }
}

/// What the page core handed the page for one turn.
struct Reads {
    said: HashMap<String, Vec<(u64, String)>>,
    settled: HashMap<String, String>,
}

impl Reads {
    /// What a stream said, delta by delta: its place after each, and the delta.
    fn said(&self, stream: &str) -> &[(u64, String)] {
        self.said.get(stream).expect("the stream said nothing")
    }

    /// What a stream was settled as.
    fn settled(&self, stream: &str) -> &str {
        self.settled
            .get(stream)
            .expect("the stream was not settled")
    }
}

fn mock_agent_path() -> String {
    support::mock_agent_path()
}

fn write_fake_claude(script_body: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "berry-runner-contract-{}-{nanos}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("fake-claude.sh");
    std::fs::write(&path, script_body).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    use std::os::unix::fs::PermissionsExt;
    perms.set_mode(0o755);
    std::fs::set_permissions(&path, perms).unwrap();
    path
}

/// Run one prompt on an adapter and collect what it tells the hub.
async fn run(adapter: Arc<dyn berry_runner::AgentAdapter>, prompt: &str) -> Vec<BerryEvent> {
    let runner = TurnRunner::new(SESSION, adapter);
    let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
    let sink = events.clone();
    let outcome = runner
        .run_prompt(
            "turn_1".to_string(),
            prompt.to_string(),
            None,
            CancellationToken::new(),
            move |ev| sink.lock().unwrap().push(ev),
        )
        .await;
    assert_eq!(outcome.outcome, "completed", "{outcome:?}");
    events.lock().unwrap().clone()
}

#[tokio::test]
async fn claude_streams_chinese_in_step_through_the_real_adapter() {
    let script = format!(
        r#"#!/bin/sh
cat <<'EOF'
{{"type":"system","subtype":"init","session_id":"s1","tools":[]}}
{{"type":"stream_event","event":{{"type":"message_start","message":{{"id":"m1"}}}}}}
{{"type":"stream_event","event":{{"type":"content_block_delta","index":0,"delta":{{"type":"thinking_delta","thinking":"{t0}"}}}}}}
{{"type":"stream_event","event":{{"type":"content_block_delta","index":0,"delta":{{"type":"thinking_delta","thinking":"{t1}"}}}}}}
{{"type":"stream_event","event":{{"type":"content_block_delta","index":1,"delta":{{"type":"text_delta","text":"{s0}"}}}}}}
{{"type":"stream_event","event":{{"type":"content_block_delta","index":1,"delta":{{"type":"text_delta","text":"{s1}"}}}}}}
{{"type":"assistant","message":{{"content":[{{"type":"text","text":"{whole}"}}]}}}}
{{"type":"result","subtype":"success","is_error":false,"num_turns":1,"duration_ms":1,"usage":{{"input_tokens":1,"output_tokens":1}}}}
EOF
"#,
        t0 = THOUGHT[0],
        t1 = THOUGHT[1],
        s0 = SAID[0],
        s1 = SAID[1],
        whole = SAID_WHOLE
    );
    let path = write_fake_claude(&script);
    let adapter = ClaudeAdapter::from_spec(&format!("claude:{}", path.display()));
    let mut core = PageCore::default();
    core.read(run(Arc::new(adapter), "看一下当前目录").await);
    let reads = core.in_step();
    assert_eq!(reads.settled("msg-turn_1"), SAID_WHOLE);
    assert_eq!(reads.settled("think-turn_1"), THOUGHT_WHOLE);
    // In bytes the second text would start at 12.
    assert!(SAID[0].len() > SAID[0].chars().count());
}

#[test]
fn claude_whole_answer_in_chinese_is_said_once_from_its_start() {
    // An answer that arrives whole, not streamed: one delta from the start
    // of its stream, whatever its bytes.
    let mut state = ClaudeTurnState::new("turn_1");
    let mut core = PageCore::default();
    core.read_parsed(
        "turn_1",
        parse_claude_line(
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"当前目录是 /tmp 👍"}]}}"#,
            &mut state,
        ),
    );
    let reads = core.in_step();
    assert_eq!(
        reads.said("msg-turn_1"),
        [(SAID_WHOLE.chars().count() as u64, SAID_WHOLE.to_string())]
    );
}

fn codex_says(core: &mut PageCore, state: &mut CodexTurnState, method: &str, params: Value) {
    core.read_parsed("turn_1", parse_codex_notification(method, &params, state));
}

fn pi_says(core: &mut PageCore, state: &mut PiTurnState, event: Value) {
    core.read_parsed("turn_1", parse_pi_event(&event, state));
}

#[test]
fn codex_text_and_reasoning_in_chinese_stay_in_step() {
    let mut state = CodexTurnState::new("turn_1");
    let mut core = PageCore::default();
    codex_says(
        &mut core,
        &mut state,
        "turn/started",
        json!({"threadId": "th-1", "turn": {"id": "turn-abc", "status": "inProgress"}}),
    );
    for text in THOUGHT {
        codex_says(
            &mut core,
            &mut state,
            "item/reasoning/summaryTextDelta",
            json!({"itemId": "r-1", "delta": text}),
        );
    }
    for text in SAID {
        codex_says(
            &mut core,
            &mut state,
            "item/agentMessage/delta",
            json!({"itemId": "msg-1", "delta": text}),
        );
    }
    core.read_parsed("turn_1", flush_codex_streams(&mut state));
    let reads = core.in_step();
    assert_eq!(reads.settled("msg-turn_1"), SAID_WHOLE);
    assert_eq!(reads.settled("think-turn_1"), THOUGHT_WHOLE);
}

#[test]
fn pi_text_and_thinking_in_chinese_stay_in_step() {
    let mut state = PiTurnState::new("turn_1");
    let mut core = PageCore::default();
    pi_says(&mut core, &mut state, json!({"type": "turn_start"}));
    pi_says(
        &mut core,
        &mut state,
        json!({"type": "message_start", "message": {"role": "assistant", "content": []}}),
    );
    for text in THOUGHT {
        pi_says(
            &mut core,
            &mut state,
            json!({
                "type": "message_update",
                "assistantMessageEvent": {"type": "thinking_delta", "contentIndex": 0, "delta": text}
            }),
        );
    }
    for text in SAID {
        pi_says(
            &mut core,
            &mut state,
            json!({
                "type": "message_update",
                "assistantMessageEvent": {"type": "text_delta", "contentIndex": 1, "delta": text}
            }),
        );
    }
    core.read_parsed("turn_1", flush_pi_streams(&mut state));
    let reads = core.in_step();
    assert_eq!(reads.settled("pi-turn_1-m1-text-1"), SAID_WHOLE);
    assert_eq!(reads.settled("pi-turn_1-m1-thinking-0"), THOUGHT_WHOLE);
}

#[tokio::test]
async fn acp_wire_chunks_in_chinese_stay_in_step_through_the_real_adapter() {
    let mut command = vec![mock_agent_path()];
    for text in SAID {
        command.push(format!("--say={text}"));
    }
    let adapter = AcpAdapter::new(command);
    let mut core = PageCore::default();
    core.read(run(Arc::new(adapter), "看一下当前目录").await);
    let reads = core.in_step();
    // The scripted answer ("Hello world") is settled at the tool call; what
    // the agent streams after the plan is another stream, from its own start.
    let streamed: Vec<&str> = reads.settled.values().map(String::as_str).collect();
    assert!(
        streamed.contains(&SAID_WHOLE),
        "the Chinese answer was not settled as said: {:?}",
        reads.settled
    );
}
