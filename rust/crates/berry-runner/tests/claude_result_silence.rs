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
    let dir = std::env::temp_dir().join(format!(
        "berry-claude-frames-{name}-{}",
        std::process::id()
    ));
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
