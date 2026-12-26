//! Env override `BERRY_RUNNER_QUESTION_TIMEOUT_MS` drives the Codex question
//! wait timeout. Kept in its own integration-test binary so the process-wide
//! env mutation cannot race other tests.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use berry_protocol::{BerryEvent, BerryEventPayload};
use berry_runner::codex::CodexAdapter;
use berry_runner::{QuestionBroker, TurnRunner};
use tokio_util::sync::CancellationToken;

fn mock_codex_path() -> String {
    if let Some(path) = option_env!("CARGO_BIN_EXE_berry-test-mock-codex")
        && Path::new(path).exists()
    {
        return path.to_string();
    }
    let exe = std::env::current_exe().expect("current exe");
    let deps = exe.parent().expect("deps dir");
    let debug = deps.parent().expect("debug dir");
    let candidate = debug.join("berry-test-mock-codex");
    assert!(
        candidate.exists(),
        "mock codex binary not found at {} (run `cargo build --bins -p berry-runner` first)",
        candidate.display()
    );
    candidate.to_string_lossy().to_string()
}

fn final_answer_text(events: &[BerryEvent]) -> String {
    events
        .iter()
        .rev()
        .find_map(|e| match &e.payload {
            BerryEventPayload::MessageSettled { final_text, .. }
                if final_text.starts_with("answer:") =>
            {
                Some(final_text.clone())
            }
            _ => None,
        })
        .unwrap_or_default()
}

#[tokio::test]
async fn codex_question_timeout_env_override_shortens_wait() {
    // SAFETY: this test binary contains only this test, so no other thread
    // reads or writes the environment concurrently.
    unsafe {
        std::env::set_var("BERRY_RUNNER_QUESTION_TIMEOUT_MS", "80");
    }
    let broker = Arc::new(QuestionBroker::new());
    let bin = mock_codex_path();
    let adapter =
        CodexAdapter::from_spec(&format!("codex:{bin} --question")).expect("codex spec parses");
    let runner =
        TurnRunner::new("sess-codex-env-timeout", Arc::new(adapter)).with_questions(broker.clone());
    let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
    let sink = events.clone();
    let started = std::time::Instant::now();
    let outcome = tokio::time::timeout(
        Duration::from_secs(5),
        runner.run_prompt(
            "turn_1".to_string(),
            "hi".to_string(),
            None,
            CancellationToken::new(),
            move |ev| sink.lock().unwrap().push(ev),
        ),
    )
    .await
    .expect("turn completes after env-shortened question timeout");
    assert_eq!(outcome.outcome, "completed");
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "env timeout should fire quickly; elapsed {:?}",
        started.elapsed()
    );

    let events = events.lock().unwrap().clone();
    let reason = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::QuestionCancelled { reason, .. } => reason.clone(),
            _ => None,
        })
        .expect("question.cancelled emitted");
    assert_eq!(reason, "timeout");
    assert!(
        !events
            .iter()
            .any(|e| matches!(e.payload, BerryEventPayload::QuestionResolved { .. }))
    );
    assert_eq!(broker.pending_count().await, 0);
    assert_eq!(final_answer_text(&events), "answer:{}");
}
