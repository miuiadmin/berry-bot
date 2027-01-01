//! Active liveness watchdog + zero-dependency systemd `sd_notify` support.
//!
//! Unlike crash-only `Restart=always`, this watchdog actively probes both MySQL
//! pools (`Store::ping_pools`) and Tokio runtime scheduling every 10 seconds:
//! - While healthy, emits `WATCHDOG=1` and a compact `STATUS=...` summary over
//!   `$NOTIFY_SOCKET` (when started under systemd `Type=notify` + `WatchdogSec=45s`).
//! - If either pool becomes unresponsive, stops petting `WATCHDOG=1`, logs a
//!   structured diagnostic snapshot (pool sizes/idle, active turns, runners,
//!   WS subscribers), and if a pool is actively wedged (`size > 0 && idle == 0`)
//!   for `BERRY_WATCHDOG_FAIL_LIMIT` consecutive ticks (default 6 = 60s),
//!   triggers a controlled self-exit (code 75) so systemd immediately restarts
//!   the process and clears leaked connections.
//! - Deliberately does NOT crash-loop when MySQL itself is offline (`size == 0`).

use std::time::Duration;

use crate::state::AppState;

const DEFAULT_WATCHDOG_INTERVAL_SECS: u64 = 10;
const DEFAULT_WATCHDOG_PING_TIMEOUT_SECS: u64 = 2;
const DEFAULT_WATCHDOG_FAIL_LIMIT: u32 = 6;

/// Send a systemd `sd_notify` datagram to `$NOTIFY_SOCKET` (no-op outside
/// systemd or on non-Unix targets).
pub fn sd_notify(payload: &str) {
    #[cfg(unix)]
    {
        use std::os::unix::net::UnixDatagram;
        let Ok(path) = std::env::var("NOTIFY_SOCKET") else {
            return;
        };
        let path = path.trim();
        if path.is_empty() {
            return;
        }
        let Ok(sock) = UnixDatagram::unbound() else {
            return;
        };
        let _ = sock.send_to(payload.as_bytes(), path);
    }
    #[cfg(not(unix))]
    {
        let _ = payload;
    }
}

/// Spawn the active liveness watchdog background task.
pub fn spawn_liveness_watchdog(state: AppState) {
    let fail_limit = std::env::var("BERRY_WATCHDOG_FAIL_LIMIT")
        .ok()
        .and_then(|v| v.trim().parse::<u32>().ok())
        .unwrap_or(DEFAULT_WATCHDOG_FAIL_LIMIT)
        .clamp(2, 60);
    let interval = Duration::from_secs(DEFAULT_WATCHDOG_INTERVAL_SECS);
    let ping_timeout = Duration::from_secs(DEFAULT_WATCHDOG_PING_TIMEOUT_SECS);

    tokio::spawn(async move {
        let mut shutdown_rx = state.shutdown.subscribe();
        let mut ticker = tokio::time::interval(interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut consecutive_failures: u32 = 0;

        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        sd_notify("STOPPING=1");
                        break;
                    }
                }
                _ = ticker.tick() => {
                    let health = state.store.ping_pools(ping_timeout).await;
                    let snap = health.snapshot;
                    if health.all_ok() {
                        if consecutive_failures > 0 {
                            tracing::info!(
                                prior_failures = consecutive_failures,
                                write_idle = snap.write.idle,
                                write_size = snap.write.size,
                                read_idle = snap.read.idle,
                                read_size = snap.read.size,
                                "liveness watchdog recovered"
                            );
                        }
                        consecutive_failures = 0;
                        sd_notify(&format!(
                            "WATCHDOG=1\nSTATUS=ok write={}/{}/{} read={}/{}/{}",
                            snap.write.idle,
                            snap.write.size,
                            snap.write.max,
                            snap.read.idle,
                            snap.read.size,
                            snap.read.max,
                        ));
                    } else {
                        consecutive_failures = consecutive_failures.saturating_add(1);
                        let runners = state.runners.read().await.len();
                        let active_turns = state.active_turns.read().await.len();
                        let subscribers: usize = state
                            .subscribers
                            .read()
                            .await
                            .values()
                            .map(|m| m.len())
                            .sum();
                        let write_wedged = !health.write_ok && snap.write.size > 0 && snap.write.idle == 0;
                        let read_wedged = !health.read_ok && snap.read.size > 0 && snap.read.idle == 0;
                        let pool_wedged = write_wedged || read_wedged;
                        tracing::error!(
                            consecutive_failures,
                            fail_limit,
                            write_ok = health.write_ok,
                            read_ok = health.read_ok,
                            write_size = snap.write.size,
                            write_idle = snap.write.idle,
                            write_max = snap.write.max,
                            read_size = snap.read.size,
                            read_idle = snap.read.idle,
                            read_max = snap.read.max,
                            runners,
                            active_turns,
                            subscribers,
                            pool_wedged,
                            "liveness watchdog probe failed (not petting systemd WATCHDOG=1)"
                        );
                        sd_notify(&format!(
                            "STATUS=degraded fail={} write_ok={}({}/{}) read_ok={}({}/{})",
                            consecutive_failures,
                            health.write_ok,
                            snap.write.idle,
                            snap.write.size,
                            health.read_ok,
                            snap.read.idle,
                            snap.read.size,
                        ));
                        // Self-heal only when connections are actively wedged inside
                        // the Hub process (pool_wedged == true). If MySQL itself is
                        // unreachable (`size == 0`), stay up and wait for MySQL
                        // instead of entering a useless crash loop.
                        if pool_wedged && consecutive_failures >= fail_limit {
                            tracing::error!(
                                consecutive_failures,
                                write_size = snap.write.size,
                                read_size = snap.read.size,
                                "db pool wedged past self-heal threshold; exiting(75) for systemd restart"
                            );
                            sd_notify("STOPPING=1");
                            std::process::exit(75);
                        }
                    }
                }
            }
        }
    });
}
