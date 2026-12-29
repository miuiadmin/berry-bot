//! A Claude result is followed by trailing harness frames (`command_lifecycle`)
//! and the CLI stays alive on its open input. Those frames must not disarm the
//! quiet stdin close: the turn ends right after the result, not after the
//! silence limit (and a turn the CLI begins after an earlier result keeps the
//! input open for it).

use std::sync::Arc;
use std::time::{Duration, Instant};

use berry_runner::TurnRunner;
use berry_runner::claude::ClaudeAdapter;
use tokio_util::sync::CancellationToken;

fn write_script(name: &str, body: &str) -> std::path::PathBuf {
    let dir =
        std::env::temp_dir().join(format!("berry-claude-frames-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let script = dir.join("fake-claude.sh");
    std::fs::write(&script, body).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    script
}

#[tokio::test]
async fn a_command_lifecycle_frame_after_the_result_does_not_hold_the_turn() {
    // SAFETY: this test binary runs this one test.
    unsafe {
        std::env::set_var("BERRY_CLAUDE_RESULT_SILENCE_MS", "60000");
    }
    // Like the real CLI: prints the result, a trailing `command_lifecycle`
    // frame, then stays up until its input ends (and exits then).
    let script = write_script(
        "trailing",
        r#"#!/bin/sh
read -r first_line
printf '%s\n' '{"type":"system","subtype":"init","session_id":"s-1"}'
printf '%s\n' '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"Done."}],"stop_reason":"end_turn","usage":{"input_tokens":7,"output_tokens":3}}}'
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"duration_ms":42,"usage":{"input_tokens":7,"output_tokens":3}}'
printf '%s\n' '{"type":"command_lifecycle","subtype":"completed"}'
cat > /dev/null
"#,
    );
    let adapter = ClaudeAdapter::from_spec(&format!("claude:{}", script.display()));
    let runner = TurnRunner::new("sess-claude-trailing", Arc::new(adapter));
    let started = Instant::now();
    let outcome = tokio::time::timeout(
        Duration::from_secs(10),
        runner.run_prompt(
            "turn_1".to_string(),
            "hi".to_string(),
            None,
            CancellationToken::new(),
            |_| {},
        ),
    )
    .await
    .expect("the turn ends at the quiet close, well before the 60s silence limit");
    assert_eq!(outcome.outcome, "completed");
    assert!(
        started.elapsed() < Duration::from_secs(8),
        "took {:?}",
        started.elapsed()
    );
    let _ = std::fs::remove_dir_all(script.parent().unwrap());
}

#[tokio::test]
async fn a_second_turn_of_the_same_process_keeps_the_input_open_for_it() {
    // SAFETY: this test binary runs this one test.
    unsafe {
        std::env::set_var("BERRY_CLAUDE_RESULT_SILENCE_MS", "60000");
    }
    // Like a resumed CLI: an empty result and a new `system/init` first (a
    // queued background notice answered), then the real answer's result.
    let script = write_script(
        "second-turn",
        r#"#!/bin/sh
read -r first_line
printf '%s\n' '{"type":"system","subtype":"init","session_id":"s-1"}'
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"num_turns":0,"duration_ms":5,"usage":{"input_tokens":0,"output_tokens":0}}'
sleep 2
printf '%s\n' '{"type":"system","subtype":"init","session_id":"s-1"}'
printf '%s\n' '{"type":"assistant","message":{"id":"m2","content":[{"type":"text","text":"Real answer."}],"stop_reason":"end_turn","usage":{"input_tokens":7,"output_tokens":3}}}'
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"duration_ms":42,"usage":{"input_tokens":7,"output_tokens":3}}'
printf '%s\n' '{"type":"command_lifecycle","subtype":"completed"}'
cat > /dev/null
"#,
    );
    let adapter = ClaudeAdapter::from_spec(&format!("claude:{}", script.display()));
    let runner = TurnRunner::new("sess-claude-second-turn", Arc::new(adapter));
    let outcome = tokio::time::timeout(
        Duration::from_secs(15),
        runner.run_prompt(
            "turn_1".to_string(),
            "hi".to_string(),
            None,
            CancellationToken::new(),
            |_| {},
        ),
    )
    .await
    .expect("the turn ends after the second result");
    assert_eq!(outcome.outcome, "completed");
    let _ = std::fs::remove_dir_all(script.parent().unwrap());
}

#[tokio::test]
async fn live_background_work_is_not_ended_by_the_result_silence_limit() {
    // SAFETY: this test binary sets the variable for this test's adapter.
    unsafe {
        std::env::set_var("BERRY_CLAUDE_RESULT_SILENCE_MS", "300");
    }
    // Like a background workflow: the main result is in, the CLI keeps
    // working silently for longer than the post-result bound, then drains.
    let script = write_script(
        "background-live",
        r#"#!/bin/sh
read -r first_line
printf '%s\n' '{"type":"system","subtype":"init","session_id":"s-bg"}'
printf '%s\n' '{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"wf-1","task_type":"local_workflow","description":"nightly","status":"running"}]}'
printf '%s\n' '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"Started in background."}],"stop_reason":"end_turn","usage":{"input_tokens":7,"output_tokens":3}}}'
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"duration_ms":42,"usage":{"input_tokens":7,"output_tokens":3}}'
sleep 6.5
printf '%s\n' '{"type":"system","subtype":"background_tasks_changed","tasks":[]}'
cat > /dev/null
"#,
    );
    let adapter = ClaudeAdapter::from_spec(&format!("claude:{}", script.display()));
    let runner = TurnRunner::new("sess-claude-bg-live", Arc::new(adapter));
    let lost = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let lost_for_emit = lost.clone();
    let started = Instant::now();
    let outcome = tokio::time::timeout(
        Duration::from_secs(15),
        runner.run_prompt(
            "turn_1".to_string(),
            "hi".to_string(),
            None,
            CancellationToken::new(),
            move |event| {
                if matches!(
                    event.payload,
                    berry_protocol::BerryEventPayload::BackgroundLost { .. }
                ) {
                    lost_for_emit.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                }
            },
        ),
    )
    .await
    .expect("the turn ends after the background work drains");
    assert_eq!(outcome.outcome, "completed");
    assert!(
        started.elapsed() >= Duration::from_secs(6),
        "the background work was cut at {:?}",
        started.elapsed()
    );
    assert_eq!(
        lost.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "live background work must not be lost when the result is already in"
    );
    let _ = std::fs::remove_dir_all(script.parent().unwrap());
}

#[tokio::test]
async fn a_preliminary_empty_result_keeps_stdin_open_for_the_real_turn() {
    // SAFETY: this test binary sets the variable for this test's adapter.
    unsafe {
        std::env::set_var("BERRY_CLAUDE_RESULT_SILENCE_MS", "60000");
    }
    let dir = std::env::temp_dir().join(format!(
        "berry-claude-frames-preliminary-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let marker = dir.join("stdin-closed");
    let script = dir.join("fake-claude.sh");
    let script_body = r#"#!/bin/sh
read -r first_line
sleep 2
if python3 -c 'import select,sys; r,_,_=select.select([0],[],[],0); sys.exit(0 if r else 1)'; then
  echo early > 'MARKER'
  exit 99
fi
printf '%s\n' '{"type":"system","subtype":"init","session_id":"s-prelim"}'
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"num_turns":0,"duration_ms":5,"usage":{"input_tokens":0,"output_tokens":0}}'
printf '%s\n' '{"type":"system","subtype":"init","session_id":"s-prelim"}'
printf '%s\n' '{"type":"assistant","message":{"id":"m2","content":[{"type":"text","text":"Real answer."}],"stop_reason":"end_turn","usage":{"input_tokens":7,"output_tokens":3}}}'
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"duration_ms":42,"usage":{"input_tokens":7,"output_tokens":3}}'
printf '%s\n' '{"type":"command_lifecycle","subtype":"completed"}'
cat > /dev/null
echo late > 'MARKER'
"#
        .replace("MARKER", &marker.display().to_string());
    std::fs::write(&script, script_body).unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let adapter = ClaudeAdapter::from_spec(&format!("claude:{}", script.display()));
    let runner = TurnRunner::new("sess-claude-prelim", Arc::new(adapter));
    let started = Instant::now();
    let outcome = tokio::time::timeout(
        Duration::from_secs(12),
        runner.run_prompt(
            "turn_1".to_string(),
            "hi".to_string(),
            None,
            CancellationToken::new(),
            |_| {},
        ),
    )
    .await
    .expect("the real turn completes after the preliminary empty result");
    assert_eq!(outcome.outcome, "completed", "error: {:?}", outcome.error);
    assert_eq!(
        std::fs::read_to_string(&marker).unwrap_or_default().trim(),
        "late",
        "stdin was closed before the second init arrived"
    );
    assert!(
        started.elapsed() < Duration::from_secs(8),
        "took {:?}",
        started.elapsed()
    );
    let _ = std::fs::remove_dir_all(&dir);
}
