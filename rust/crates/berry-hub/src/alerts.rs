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
//! to the hub's webhook and Telegram sinks (`notify.rs`) through the durable
//! `alert.generic` notice-outbox rows. Never to ServerChan: its five pushes a
//! day are what the host's outage alert depends on.
//!
//! The host watchdog (`rust/deploy/scripts/host/hub-alert.sh`) covers what is
//! visible from outside: `/health` through the public URL, disk space and the
//! nightly backup.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use sqlx::Row;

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
/// Turn admission alerts (`2.2-W1-06`): a queue at or above this depth alerts.
pub const TURN_QUEUE_DEPTH_ALERT: i64 = 10;
/// Slot occupancy percent reached while prompts wait counts as saturated.
pub const TURN_SLOT_SATURATED_PERCENT: i64 = 90;
/// Consecutive alert ticks a queue/slot condition must hold before alerting.
pub const TURN_ADMISSION_STREAK_TICKS: u32 = 2;
/// Cooldown between repeats of the same turn admission alert.
pub const TURN_ADMISSION_COOLDOWN_MS: i64 = 15 * 60 * 1000;
/// Alert cooldown bookkeeping older than this is pruned (bounded memory).
pub const ALERT_MEMORY_RETENTION_MS: i64 = 24 * 60 * 60 * 1000;
/// Hard cap on remembered cooldown keys so `AlertMemory` stays bounded.
pub const MAX_ALERT_COOLDOWN_KEYS: usize = 4_096;

/// Fixed histogram buckets for HTTP request duration (seconds).
pub const HTTP_DURATION_BUCKETS: [f64; 12] = [
    0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0,
];
/// One additional slot for the implicit `+Inf` bucket.
pub const HTTP_DURATION_BUCKET_COUNT: usize = HTTP_DURATION_BUCKETS.len() + 1;
/// Bound the number of distinct route/method/status-class histogram series so
/// a misbehaving client cannot grow the Prometheus output without limit.
pub const MAX_HTTP_HISTOGRAM_SERIES: usize = 128;

/// One Prometheus histogram series snapshot.
#[derive(Debug, Clone, PartialEq)]
pub struct HttpHistogramSnapshot {
    pub route: String,
    pub method: String,
    pub status_class: String,
    /// Non-cumulative per-bucket counts: indices 0..12 match the fixed bounds,
    /// the final index is `+Inf`.
    pub buckets: [u64; HTTP_DURATION_BUCKET_COUNT],
    pub count: u64,
    pub sum: f64,
}

#[derive(Debug, Clone, Default)]
struct HttpHistogramState {
    buckets: [u64; HTTP_DURATION_BUCKET_COUNT],
    count: u64,
    sum: f64,
}

impl HttpHistogramState {
    fn observe(&mut self, duration_secs: f64) {
        let value = if duration_secs.is_finite() && duration_secs >= 0.0 {
            duration_secs
        } else {
            0.0
        };
        let index = HTTP_DURATION_BUCKETS
            .iter()
            .position(|bound| value <= *bound)
            .unwrap_or(HTTP_DURATION_BUCKETS.len());
        self.buckets[index] += 1;
        self.count += 1;
        self.sum += value;
    }
}

/// Per-second HTTP request/5xx counters plus bounded route duration histograms.
#[derive(Debug, Default)]
pub struct HttpMetrics {
    buckets: Mutex<Vec<(i64, u64, u64)>>,
    histograms: Mutex<HashMap<(String, String, String), HttpHistogramState>>,
}

impl HttpMetrics {
    /// Record one completed HTTP response with its route/method/status/duration.
    pub fn observe(&self, method: &str, route: &str, status: u16, duration_secs: f64) {
        self.observe_at(method, route, status, duration_secs, now_ms() / 1000);
    }

    /// Deterministic-clock variant of [`HttpMetrics::observe`] (tests).
    pub fn observe_at(
        &self,
        method: &str,
        route: &str,
        status: u16,
        duration_secs: f64,
        second: i64,
    ) {
        self.record_at(status, second);
        let status_class = format!("{}xx", status / 100);
        let mut key = (route.to_string(), method.to_ascii_uppercase(), status_class);
        let mut histograms = self
            .histograms
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !histograms.contains_key(&key) && histograms.len() >= MAX_HTTP_HISTOGRAM_SERIES {
            key = (
                "other".to_string(),
                "OTHER".to_string(),
                "other".to_string(),
            );
        }
        histograms.entry(key).or_default().observe(duration_secs);
    }

    /// Sorted snapshot of every recorded duration histogram series.
    pub fn histogram_snapshots(&self) -> Vec<HttpHistogramSnapshot> {
        let histograms = self
            .histograms
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut rows: Vec<HttpHistogramSnapshot> = histograms
            .iter()
            .map(
                |((route, method, status_class), state)| HttpHistogramSnapshot {
                    route: route.clone(),
                    method: method.clone(),
                    status_class: status_class.clone(),
                    buckets: state.buckets,
                    count: state.count,
                    sum: state.sum,
                },
            )
            .collect();
        rows.sort_by(|left, right| {
            (&left.route, &left.method, &left.status_class).cmp(&(
                &right.route,
                &right.method,
                &right.status_class,
            ))
        });
        rows
    }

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
    pool_exhausted_streak: u32,
    turn_queue_streak: u32,
    turn_slot_streak: u32,
}

impl AlertMemory {
    fn cooled(&mut self, key: &str, now: i64, cooldown_ms: i64) -> bool {
        match self.last_sent.get(key) {
            Some(at) if now.saturating_sub(*at) < cooldown_ms => false,
            _ => {
                if !self.last_sent.contains_key(key)
                    && self.last_sent.len() >= MAX_ALERT_COOLDOWN_KEYS
                    && let Some(oldest) = self
                        .last_sent
                        .iter()
                        .min_by_key(|(_, at)| **at)
                        .map(|(key, _)| key.clone())
                {
                    self.last_sent.remove(&oldest);
                }
                self.last_sent.insert(key.to_string(), now);
                true
            }
        }
    }

    /// Drop cooldown bookkeeping that can no longer suppress an alert.
    fn prune_cooled(&mut self, now: i64) {
        self.last_sent
            .retain(|_, at| now.saturating_sub(*at) < ALERT_MEMORY_RETENTION_MS);
    }
}

/// Look at every signal once, at clock `now`, and say what should alert.
/// `memory` remembers the offline episodes and the cooldowns.
pub async fn evaluate(state: &AppState, memory: &mut AlertMemory, now: i64) -> Vec<Alert> {
    let mut alerts = Vec::new();
    memory.prune_cooled(now);
    // Zero-SQL pure-memory pool saturation check runs FIRST so alerts still
    // fire immediately even when MySQL pools are completely wedged.
    db_pool_exhausted(state, memory, now, &mut alerts);
    offline_runners(state, memory, now, &mut alerts).await;
    turn_admission(state, memory, now, &mut alerts).await;
    prompts_never_taken(state, memory, now, &mut alerts).await;
    unpaired_turns(state, memory, now, &mut alerts).await;
    ingestion_lag(state, memory, now, &mut alerts).await;
    http_5xx(state, memory, now, &mut alerts);
    alerts
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct TurnAdmissionSnapshot {
    queued: i64,
    lease_expired: i64,
}

async fn load_turn_admission(
    state: &AppState,
    now: i64,
) -> Result<TurnAdmissionSnapshot, sqlx::Error> {
    // Mirrors the `/metrics` turn admission query so the alert thresholds are
    // derived from the same state-machine fields (`phase`,
    // `lease_expires_at_ms`).
    let row = sqlx::query(
        "SELECT CAST(COALESCE(SUM(CASE WHEN phase = 'queued' THEN 1 ELSE 0 END), 0) AS SIGNED) AS queued, \
                CAST(COALESCE(SUM(CASE WHEN phase IN ('leased','accepted','running') AND lease_expires_at_ms IS NOT NULL AND lease_expires_at_ms < ? THEN 1 ELSE 0 END), 0) AS SIGNED) AS lease_expired \
         FROM turn_jobs",
    )
    .bind(now)
    .fetch_one(state.store.read_pool())
    .await?;
    Ok(TurnAdmissionSnapshot {
        queued: row.try_get("queued").unwrap_or(0),
        lease_expired: row.try_get("lease_expired").unwrap_or(0),
    })
}

async fn turn_admission(
    state: &AppState,
    memory: &mut AlertMemory,
    now: i64,
    alerts: &mut Vec<Alert>,
) {
    let snapshot = match load_turn_admission(state, now).await {
        Ok(snapshot) => snapshot,
        Err(err) => {
            // Leave streaks and cooldowns untouched: a transient MySQL error is
            // retried on the next tick instead of silencing a real alert.
            tracing::warn!(error = %err, "alert check: turn admission lookup failed");
            return;
        }
    };
    let (occupied, capacity) = {
        let runners = state.runners.read().await;
        let active = state.active_turns.read().await;
        let mut capacity = 0i64;
        let mut occupied = 0i64;
        for (machine_id, handle) in runners.iter() {
            if let Some(max) = handle.max_concurrent_turns {
                capacity += i64::from(max);
                occupied += active
                    .values()
                    .filter(|turn| turn.machine_id.as_deref() == Some(machine_id.as_str()))
                    .count() as i64;
            }
        }
        (occupied, capacity)
    };

    if snapshot.queued >= TURN_QUEUE_DEPTH_ALERT {
        memory.turn_queue_streak = memory.turn_queue_streak.saturating_add(1);
    } else {
        memory.turn_queue_streak = 0;
    }
    if memory.turn_queue_streak >= TURN_ADMISSION_STREAK_TICKS
        && memory.cooled("turn-admission-queue", now, TURN_ADMISSION_COOLDOWN_MS)
    {
        alerts.push(Alert {
            key: "turn-admission-queue".to_string(),
            title: "Berry 中枢：回合准入队列积压".to_string(),
            body: format!(
                "turn_jobs 有 {} 个排队回合（阈值 {}，连续 {} 次巡检）。",
                snapshot.queued, TURN_QUEUE_DEPTH_ALERT, memory.turn_queue_streak
            ),
        });
    }

    let slots_saturated = capacity > 0
        && snapshot.queued > 0
        && occupied * 100 >= capacity * TURN_SLOT_SATURATED_PERCENT;
    if slots_saturated {
        memory.turn_slot_streak = memory.turn_slot_streak.saturating_add(1);
    } else {
        memory.turn_slot_streak = 0;
    }
    if memory.turn_slot_streak >= TURN_ADMISSION_STREAK_TICKS
        && memory.cooled("turn-admission-slots", now, TURN_ADMISSION_COOLDOWN_MS)
    {
        alerts.push(Alert {
            key: "turn-admission-slots".to_string(),
            title: "Berry 中枢：回合槽位已占满".to_string(),
            body: format!(
                "在线 runner 回合槽位占用 {}/{}（{}%），仍有 {} 个排队回合等待准入。",
                occupied,
                capacity,
                occupied * 100 / capacity,
                snapshot.queued
            ),
        });
    }

    if snapshot.lease_expired > 0
        && memory.cooled("turn-admission-lease", now, TURN_ADMISSION_COOLDOWN_MS)
    {
        alerts.push(Alert {
            key: "turn-admission-lease".to_string(),
            title: "Berry 中枢：回合租约超时".to_string(),
            body: format!(
                "{} 个已派发回合的 lease 已过期（lease_expires_at_ms 早于当前时间）。",
                snapshot.lease_expired
            ),
        });
    }
}

fn db_pool_exhausted(
    state: &AppState,
    memory: &mut AlertMemory,
    now: i64,
    alerts: &mut Vec<Alert>,
) {
    let snap = state.store.pool_snapshot();
    let write_full = snap.write.size >= snap.write.max && snap.write.idle == 0;
    let read_full = snap.read.size >= snap.read.max && snap.read.idle == 0;
    if write_full || read_full {
        memory.pool_exhausted_streak = memory.pool_exhausted_streak.saturating_add(1);
        if memory.pool_exhausted_streak >= 2 && memory.cooled("db_pool_exhausted", now, 10 * 60_000)
        {
            alerts.push(Alert {
                key: "db_pool_exhausted".to_string(),
                title: "Berry 中枢数据库连接池耗尽".to_string(),
                body: format!(
                    "MySQL 连接池持续满载（write={}/{}/{}, read={}/{}/{}，连续 {} 次巡检）。进程看门狗将在持续异常时自动重启恢复。",
                    snap.write.idle,
                    snap.write.size,
                    snap.write.max,
                    snap.read.idle,
                    snap.read.size,
                    snap.read.max,
                    memory.pool_exhausted_streak,
                ),
            });
        }
    } else {
        memory.pool_exhausted_streak = 0;
    }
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
    .fetch_all(state.store.read_pool())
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
    .fetch_all(state.store.read_pool())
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
    .fetch_one(state.store.read_pool())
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

/// Log one alert and enqueue it as a durable session-less `alert.generic`
/// outbox notice (Web Push to the `default` namespace + webhook/Telegram
/// sinks, never ServerChan). The outbox worker owns retries and dead letters.
pub async fn notify(state: &AppState, alert: &Alert) {
    tracing::warn!(key = %alert.key, title = %alert.title, "{}", alert.body);
    if let Err(err) =
        crate::notice_planner::enqueue_alert(state, &alert.key, &alert.title, &alert.body).await
    {
        tracing::warn!(
            error = %err,
            key = %alert.key,
            "failed to enqueue hub alert into notice outbox"
        );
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

#[cfg(test)]
mod histogram_cardinality_tests {
    use super::*;

    #[test]
    fn route_histogram_series_are_bounded_at_max() {
        let metrics = HttpMetrics::default();
        for index in 0..(MAX_HTTP_HISTOGRAM_SERIES + 40) {
            metrics.observe_at(
                "GET",
                &format!("/api/v1/sessions/:id/route{index}"),
                200,
                0.02,
                100,
            );
        }
        let snapshots = metrics.histogram_snapshots();
        assert_eq!(
            snapshots.len(),
            MAX_HTTP_HISTOGRAM_SERIES + 1,
            "bounded series: cap plus the single overflow bucket"
        );
        let other = snapshots
            .iter()
            .find(|series| series.route == "other")
            .expect("overflow series");
        assert_eq!(other.count, 40);
        assert!(
            snapshots
                .iter()
                .filter(|series| series.route != "other")
                .count()
                <= MAX_HTTP_HISTOGRAM_SERIES
        );
    }
}

#[cfg(test)]
mod alert_memory_tests {
    use super::*;

    #[test]
    fn cooldown_memory_is_pruned_and_bounded() {
        let mut memory = AlertMemory::default();
        let now = 10_000_000;
        assert!(memory.cooled("turn-admission-queue", now, COOLDOWN_MS));
        assert!(!memory.cooled("turn-admission-queue", now + 1_000, COOLDOWN_MS));
        assert!(memory.cooled("turn-admission-queue", now + COOLDOWN_MS + 1, COOLDOWN_MS));
        // After the retention window the entry is pruned.
        memory.prune_cooled(now + ALERT_MEMORY_RETENTION_MS + COOLDOWN_MS + 2);
        assert!(memory.last_sent.is_empty());

        // The map never grows past its hard cap.
        for index in 0..=MAX_ALERT_COOLDOWN_KEYS {
            assert!(memory.cooled(&format!("key-{index}"), now + index as i64, COOLDOWN_MS));
        }
        assert_eq!(memory.last_sent.len(), MAX_ALERT_COOLDOWN_KEYS);
        assert!(!memory.last_sent.contains_key("key-0"));
        assert!(
            memory
                .last_sent
                .contains_key(&format!("key-{MAX_ALERT_COOLDOWN_KEYS}"))
        );
    }
}
