//! A hub that stops reading the runner's socket — a half-open connection, a
//! NAT or a VPN having dropped it without telling either end — must not
//! hold the runner. The writer gives the socket up after
//! `socket_write_wait_ms`, the loop that reads the hub leaves with it, and
//! the runner connects again.
//!
//! It used to hold it for as long as the stack keeps retransmitting to a
//! peer that acknowledges nothing: fifteen minutes, with the watch that
//! reconnects after 45 silent seconds stuck in the same loop as the write.
//! On 2026-12-29 a machine's events reached the hub that late, all at once.

mod support;

use std::time::Duration;

use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

/// One argument stays under the 128 KiB a Linux kernel allows a single one.
const SAID_BYTES: usize = 96 * 1024;
const SESSIONS: usize = 24;

#[tokio::test]
async fn a_hub_that_stops_reading_is_left_within_the_wait_and_connected_to_again() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let mut config = support::isolated();
    config.hub_url = format!("ws://{addr}/ws/v1/runner");
    config.token = "test-token".into();
    config.machine_id = "machine-stuck".into();
    // Every turn answers with a long text: twenty-four turns of it are
    // several megabytes, more than the socket takes from a peer that reads
    // nothing — which is what makes a write stop completing.
    config.agent_spec = format!(
        "acp:{} --say={}",
        support::mock_agent_path(),
        "x".repeat(SAID_BYTES)
    );
    config.heartbeat_ms = 25;
    config.max_concurrent_turns = 0;
    config.socket_write_wait_ms = 1_000;
    let shutdown = CancellationToken::new();
    let runner = tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));

    // Connection 1: prompts to every session at once.
    let mut ws1 = support::accept_ws(&listener).await;
    support::handshake(&mut ws1).await;
    for n in 0..SESSIONS {
        support::send_value(
            &mut ws1,
            &support::prompt_frame(&format!("cmd-{n}"), &format!("sess-{n}"), "hi"),
        )
        .await;
    }
    // Each session's agent hands its native session id up before it says
    // anything, and waits for the hub to keep it: answer every session, so
    // that all of the long answers are on their way…
    let mut answered = 0usize;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while answered < SESSIONS && tokio::time::Instant::now() < deadline {
        let Some(frame) = support::next_frame(&mut ws1).await else {
            panic!("the runner closed before every session was answered ({answered}/{SESSIONS})");
        };
        if frame.method.as_deref() == Some("runner.session.state") {
            support::answer_session_state(&mut ws1, &frame).await;
            answered += 1;
        }
    }
    assert_eq!(answered, SESSIONS, "every session's id was kept");
    // …and stop reading. The stream is held, not dropped: the socket stays
    // open and its buffers fill, which is what a half-open connection is.
    let stopped_reading = tokio::time::Instant::now();

    // Connection 2: the runner has given the first socket up.
    let mut ws2 = tokio::time::timeout(Duration::from_secs(20), support::accept_ws(&listener))
        .await
        .expect("the runner connects again within 20 s of the hub stopping reading");
    let again = stopped_reading.elapsed();
    let hello = support::handshake(&mut ws2).await;
    assert_eq!(hello["machineId"], "machine-stuck", "{hello}");
    assert!(
        again >= Duration::from_millis(900),
        "it waited its write wait ({again:?})"
    );

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(20), runner).await;
}
