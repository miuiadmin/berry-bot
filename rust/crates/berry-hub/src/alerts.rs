//! Hub-side alerts: the conditions the host watchdog cannot see from outside.
//!
//! Every minute the hub looks at the things only it knows: a machine whose
//! runner has been offline for over two minutes, a prompt still `dispatched`
//! after two minutes with its turn never started, a `turn.started` with no
//! matching `turn.ended` (and no turn the hub still tracks), events reaching
//! MySQL more than five seconds after their timestamp, and an HTTP 5xx ratio
//! over five percent in the last minute. Each fires at most once per
//! cooldown, is logged at WARN, is sent as a Web Push to the owner's
//! subscriptions (namespace `default`) when the hub has a VAPID key, and goes
//! to the hub's webhook and Telegram sinks (`notify.rs`). Never to ServerChan:
//! its five pushes a day are what the host's outage alert depends on.
//!
//! The host watchdog (`rust/deploy/scripts/host/hub-alert.sh`) covers what is
//! visible from outside: `/health` through the public URL, disk space and the
//! nightly backup.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use sqlx::Row;

use crate::push::{PushData, PushPayload, send_to_namespace};
use crate::state::{AppState, now_ms};

/// How often the alerts look.
pub const TICK: Duration = Duration::from_secs(60);
/// A runner offline longer than this alerts (D12: 60s startup/reconnect grace).
pub const RUNNER_OFFLINE_MS: i64 = 60 * 1000;
/// A prompt in `dispatched` this long with its turn never started alerts.
pub const PROMPT_UNTAKEN_MS: i64 = 2 * 60 * 1000;
/// Events may land in MySQL at most this far after their timestamp.
pub const INGEST_LAG_MS: i64 = 5_000;
/// How far back orphaned turns are looked for.
pub const TURN_ORPHAN_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;
/// The sliding window of the HTTP 5xx ratio.
pub const HTTP_WINDOW_SECS: i64 = 60;
/// At least this many requests in the window before a 5xx ratio counts.
pub const HTTP_MIN_REQUESTS: u64 = 20;
/// The 5xx percentage that alerts.
pub const HTTP_5XX_PERCENT: u64 = 5;
/// Cooldown between repeats of the same non-episode alert.
pub const COOLDOWN_MS: i64 = 30 * 60 * 1000;
/// Cooldown of the 5xx alert (shorter: a failing hub should say so again).
pub const HTTP_5XX_COOLDOWN_MS: i64 = 15 * 60 * 1000;

/// Per-second HTTP request and 5xx counters for the current window.
#[derive(Debug, Default)]
pub struct HttpMetrics {
    buckets: Mutex<Vec<(i64, u64, u64)>>,
}

impl HttpMetrics {
    /// Count one response at the current clock.
    pub fn record(&self, status: u16) {
        self.record_at(status, now_ms() / 1000);
    }

    /// Count one response in `second` (epoch seconds); deterministic for tests.
    pub fn record_at(&self, status: u16, second: i64) {
        let mut buckets = self
            .buckets
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let oldest = second - HTTP_WINDOW_SECS;
        // Drop only what is clearly outside the window: tests (and a clock
        // that steps back) may record a second slightly behind the last one.
        buckets.retain(|(at, _, _)| *at > oldest);
        if let Some(bucket) = buckets.iter_mut().find(|(at, _, _)| *at == second) {
            bucket.1 += 1;
            if status >= 500 {
                bucket.2 += 1;
            }
        } else {
            buckets.push((second, 1, u64::from(status >= 500)));
        }
    }

    /// `(total, 5xx)` responses in the last minute up to `now_sec`.
    pub fn window(&self, now_sec: i64) -> (u64, u64) {
        let mut buckets = self
            .buckets
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        buckets.retain(|(at, _, _)| *at > now_sec - HTTP_WINDOW_SECS && *at <= now_sec);
        buckets
            .iter()
            .fold((0, 0), |(total, bad), (_, t, b)| (total + t, bad + b))
    }
}

/// One alert to log and push.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Alert {
    pub key: String,
    pub title: String,
    pub body: String,
}

/// What the alert loop carries between ticks: when each machine went
/// offline and which alerts were already sent recently.
#[derive(Debug, Default)]
pub struct AlertMemory {
    offline_since: HashMap<String, i64>,
    offline_alerted: HashSet<String>,
    last_sent: HashMap<String, i64>,
}

impl AlertMemory {
    fn cooled(&mut self, key: &str, now: i64, cooldown_ms: i64) -> bool {
        match self.last_sent.get(key) {
            Some(at) if now - *at < cooldown_ms => false,
            _ => {
                self.last_sent.insert(key.to_string(), now);
                true
            }
        }
    }
}

/// Look at every signal once, at clock `now`, and say what should alert.
/// `memory` remembers the offline episodes and the cooldowns.
pub async fn evaluate(state: &AppState, memory: &mut AlertMemory, now: i64) -> Vec<Alert> {
    let mut alerts = Vec::new();
    offline_runners(state, memory, now, &mut alerts).await;
    prompts_never_taken(state, memory, now, &mut alerts).await;
    unpaired_turns(state, memory, now, &mut alerts).await;
    ingestion_lag(state, memory, now, &mut alerts).await;
    http_5xx(state, memory, now, &mut alerts);
    alerts
}

async fn offline_runners(
    state: &AppState,
    memory: &mut AlertMemory,
    now: i64,
    alerts: &mut Vec<Alert>,
) {
    let Ok(machines) = state.store.list_machines(None).await else {
        return;
    };
    let mut listed = HashSet::new();
    for machine in machines {
        listed.insert(machine.id.clone());
        let name = machine
            .name
            .clone()
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| machine.id.clone());
        if machine.online_state == "online" {
            memory.offline_since.remove(&machine.id);
            memory.offline_alerted.remove(&machine.id);
            continue;
        }
        let since = *memory
            .offline_since
            .entry(machine.id.clone())
            .or_insert(now);
        if now - since < RUNNER_OFFLINE_MS || memory.offline_alerted.contains(&machine.id) {
            continue;
        }
        memory.offline_alerted.insert(machine.id.clone());
        let last_seen = machine
            .last_seen_at
            .map(|at| format!("，最后在线于 {} 分钟前", ((now - at).max(0)) / 60_000))
            .unwrap_or_default();
        alerts.push(Alert {
            key: format!("runner-offline:{}", machine.id),
            title: "Berry 中枢：runner 离线".to_string(),
            body: format!(
                "机器「{name}」({}) 已离线 {} 分钟{last_seen}。",
                machine.id,
                (now - since) / 60_000
            ),
        });
    }
    // Machines that disappeared from the list have nothing to wait for.
    memory.offline_since.retain(|id, _| listed.contains(id));
    memory.offline_alerted.retain(|id| listed.contains(id));
}

async fn prompts_never_taken(
    state: &AppState,
    memory: &mut AlertMemory,
    now: i64,
    alerts: &mut Vec<Alert>,
) {
    // Cover both:
    //  1) `dispatched` prompts still named by `sessions.dispatched_command_id`,
    //  2) `accepted` prompts (runner ack cleared `dispatched_command_id`) whose
    //     active turn still has `active_turn_started_at IS NULL` and no
    //     `turn.started` event (owner-1).
    let rows = match sqlx::query(
        "SELECT c.command_id, c.session_id, c.created_at \
         FROM commands c JOIN sessions s ON s.id = c.session_id \
         WHERE c.kind = 'prompt' \
           AND s.active_turn_id IS NOT NULL \
           AND s.active_turn_started_at IS NULL \
           AND ( \
             (c.state = 'dispatched' AND c.command_id = s.dispatched_command_id) \
             OR (c.state = 'accepted' AND s.dispatched_command_id IS NULL \
                 AND c.command_id = ( \
                   SELECT c2.command_id FROM commands c2 \
                   WHERE c2.session_id = c.session_id AND c2.kind = 'prompt' \
                   ORDER BY c2.created_at DESC LIMIT 1)) \
           ) \
           AND c.created_at < ? \
           AND NOT EXISTS ( \
             SELECT 1 FROM session_events e \
             WHERE e.session_id = c.session_id AND e.event_type = 'turn.started' \
               AND e.turn_id = s.active_turn_id) \
         ORDER BY c.created_at ASC LIMIT 20",
    )
    .bind(now - PROMPT_UNTAKEN_MS)
    .fetch_all(state.store.pool())
    .await
    {
        Ok(rows) => rows,
        Err(err) => {
            tracing::warn!(error = %err, "alert check: prompt lookup failed");
            return;
        }
    };
    if rows.is_empty() || !memory.cooled("prompt-unpicked", now, COOLDOWN_MS) {
        return;
    }
    let sample: Vec<String> = rows
        .iter()
        .take(3)
        .filter_map(|row| row.try_get::<String, _>("command_id").ok())
        .collect();
    let oldest_min = rows
        .first()
        .and_then(|row| row.try_get::<i64, _>("created_at").ok())
        .map(|at| ((now - at) / 60_000).max(0))
        .unwrap_or(0);
    alerts.push(Alert {
        key: "prompt-unpicked".to_string(),
        title: "Berry 中枢：prompt 下发后没被取".to_string(),
        body: format!(
            "{} 条 prompt 下发超过 2 分钟仍未开始回合（最久 {oldest_min} 分钟）：{}。",
            rows.len(),
            sample.join(", ")
        ),
    });
}

async fn unpaired_turns(
    state: &AppState,
    memory: &mut AlertMemory,
    now: i64,
    alerts: &mut Vec<Alert>,
) {
    let rows = match sqlx::query(
        "SELECT x.session_id, x.turn_id, x.starts, x.ends, x.started_at FROM ( \
           SELECT e.session_id, e.turn_id, MIN(e.timestamp) AS started_at, \
                  SUM(CASE WHEN e.event_type = 'turn.started' THEN 1 ELSE 0 END) AS starts, \
                  SUM(CASE WHEN e.event_type = 'turn.ended' THEN 1 ELSE 0 END) AS ends \
           FROM session_events e \
           WHERE e.timestamp > ? AND e.origin = 'live' AND e.turn_id IS NOT NULL \
             AND e.event_type IN ('turn.started', 'turn.ended') \
           GROUP BY e.session_id, e.turn_id \
           HAVING starts > ends \
         ) x ORDER BY x.started_at ASC LIMIT 50",
    )
    .bind(now - TURN_ORPHAN_WINDOW_MS)
    .fetch_all(state.store.pool())
    .await
    {
        Ok(rows) => rows,
        Err(err) => {
            tracing::warn!(error = %err, "alert check: turn pairing lookup failed");
            return;
        }
    };
    let active: HashMap<String, String> = {
        let guard = state.active_turns.read().await;
        guard
            .iter()
            .filter_map(|(session, turn)| {
                turn.turn_id
                    .as_ref()
                    .map(|turn_id| (session.clone(), turn_id.clone()))
            })
            .collect()
    };
    let orphans: Vec<(String, String)> = rows
        .iter()
        .filter_map(|row| {
            let session_id: String = row.try_get("session_id").ok()?;
            let turn_id: String = row.try_get("turn_id").ok()?;
            if active.get(&session_id) == Some(&turn_id) {
                // Still the session's live turn: it has not ended yet.
                return None;
            }
            Some((session_id, turn_id))
        })
        .collect();
    if orphans.is_empty() || !memory.cooled("turn-unpaired", now, COOLDOWN_MS) {
        return;
    }
    let sample: Vec<String> = orphans
        .iter()
        .take(3)
        .map(|(session, turn)| format!("{session}/{turn}"))
        .collect();
    alerts.push(Alert {
        key: "turn-unpaired".to_string(),
        title: "Berry 中枢：回合起止不成对".to_string(),
        body: format!(
            "{} 个 turn.started 没有对应的 turn.ended（且不是活跃回合）：{}。",
            orphans.len(),
            sample.join(", ")
        ),
    });
}

async fn ingestion_lag(
    state: &AppState,
    memory: &mut AlertMemory,
    now: i64,
    alerts: &mut Vec<Alert>,
) {
    let since = now - 5 * 60 * 1000;
    // Only measure live ingestion lag (`origin = 'live'`). Replayed offline
    // spool batches are tagged `origin = 'replay'` so reconnect catch-up does
    // not fire false 180s ingestion-lag alarms (Track 0 T0-5 / A6).
    let row = match sqlx::query(
        "SELECT COUNT(*) AS slow, COALESCE(MAX(ingested_at - timestamp), 0) AS worst \
         FROM session_events \
         WHERE origin = 'live' AND timestamp > ? AND ingested_at > ? AND ingested_at - timestamp > ?",
    )
    .bind(since)
    .bind(since)
    .bind(INGEST_LAG_MS)
    .fetch_one(state.store.pool())
    .await
    {
        Ok(row) => row,
        Err(err) => {
            tracing::warn!(error = %err, "alert check: event lag lookup failed");
            return;
        }
    };
    let slow: i64 = row.try_get("slow").unwrap_or(0);
    let worst: i64 = row.try_get("worst").unwrap_or(0);
    if slow == 0 || !memory.cooled("ingest-lag", now, COOLDOWN_MS) {
        return;
    }
    alerts.push(Alert {
        key: "ingest-lag".to_string(),
        title: "Berry 中枢：事件落库滞后".to_string(),
        body: format!(
            "近 5 分钟有 {slow} 条事件落库比时间戳晚超过 5 秒（最晚 {} 秒）。",
            worst / 1000
        ),
    });
}

fn http_5xx(state: &AppState, memory: &mut AlertMemory, now: i64, alerts: &mut Vec<Alert>) {
    let (total, bad) = state.http_metrics.window(now / 1000);
    if total < HTTP_MIN_REQUESTS || bad == 0 || bad * 100 < total * HTTP_5XX_PERCENT {
        return;
    }
    if !memory.cooled("http-5xx", now, HTTP_5XX_COOLDOWN_MS) {
        return;
    }
    alerts.push(Alert {
        key: "http-5xx".to_string(),
        title: "Berry 中枢：HTTP 5xx 偏多".to_string(),
        body: format!(
            "最近 1 分钟 {total} 个 HTTP 请求里有 {bad} 个 5xx（{}%）。",
            bad * 100 / total
        ),
    });
}

/// Log one alert, push it to the owner's subscriptions (`default` namespace)
/// and hand it to the hub's webhook and Telegram sinks.
pub async fn notify(state: &AppState, alert: &Alert) {
    tracing::warn!(key = %alert.key, title = %alert.title, "{}", alert.body);
    if let Some(notifier) = state.notifier.as_ref() {
        notifier.notify_text_detached(
            crate::notify::Sinks::NoServerChan,
            "alert",
            &alert.title,
            &alert.body,
        );
    }
    if !state.config.push.enabled() {
        return;
    }
    let payload = PushPayload {
        title: alert.title.clone(),
        body: alert.body.clone(),
        tag: alert.key.clone(),
        data: PushData {
            kind: "alert",
            session_id: None,
            url: "/sessions".to_string(),
            request_id: None,
        },
    };
    let result = send_to_namespace(state, Some("default"), &payload).await;
    if result.subscriptions == 0 {
        tracing::debug!(key = %alert.key, "alert not pushed: no subscription in the default namespace");
    }
}

/// Start the alert loop (`BERRY_ALERTS_DISABLED=1` turns it off).
pub fn spawn(state: AppState) {
    if matches!(
        std::env::var("BERRY_ALERTS_DISABLED").ok().as_deref(),
        Some("1" | "true" | "TRUE" | "yes" | "YES")
    ) {
        return;
    }
    tokio::spawn(async move {
        let mut memory = AlertMemory::default();
        let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + TICK, TICK);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            let now = now_ms();
            for alert in evaluate(&state, &mut memory, now).await {
                notify(&state, &alert).await;
            }
        }
    });
}
