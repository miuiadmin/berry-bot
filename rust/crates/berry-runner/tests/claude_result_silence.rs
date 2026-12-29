//! A frame after a Claude result must not leave the turn waiting on stdout
//! forever: the attempt always carries a deadline once a result was seen.

use std::sync::Arc;

use berry_runner::TurnRunner;
use berry_runner::claude::ClaudeAdapter;
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn a_frame_after_the_result_still_ends_the_turn() {
    // Short silence limit for this test process only.
    // SAFETY: this test binary runs this one test.
    unsafe {
        std::env::set_var("BERRY_CLAUDE_RESULT_SILENCE_MS", "1500");
    }
    let dir = std::env::temp_dir().join(format!("berry-claude-silence-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let script = dir.join("fake-claude.sh");
    std::fs::write(
        &script,
        r#"#!/bin/sh
read -r first_line
printf '%s\n' '{"type":"system","subtype":"init","session_id":"s-1"}'
printf '%s\n' '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"Done."}],"stop_reason":"end_turn","usage":{"input_tokens":7,"output_tokens":3}}}'
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"duration_ms":42,"usage":{"input_tokens":7,"output_tokens":3}}'
# A trailing frame after the result (a harness status line): the quiet close
# is disarmed, and the attempt must end on its silence deadline.
printf '%s\n' '{"type":"system","subtype":"status"}'
sleep 60
"#,
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let adapter = ClaudeAdapter::from_spec(&format!("claude:{}", script.display()));
    let runner = TurnRunner::new("sess-claude-silence", Arc::new(adapter));
    let outcome = tokio::time::timeout(
        std::time::Duration::from_secs(15),
        runner.run_prompt(
            "turn_1".to_string(),
            "hi".to_string(),
            None,
            CancellationToken::new(),
            |_| {},
        ),
    )
    .await
    .expect("the turn ends on the silence deadline instead of waiting on stdout");
    assert_eq!(outcome.outcome, "completed");
    let _ = std::fs::remove_dir_all(&dir);
}
