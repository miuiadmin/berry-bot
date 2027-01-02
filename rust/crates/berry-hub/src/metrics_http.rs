//! Prometheus text-format observability endpoint (`GET /metrics`, Berry 2.1 `2.1-W3-02`).
//!
//! Protected by `require_client` (refuses ALL agent tool tokens with `403`).
//! Reports live Hub process gauges without running any expensive database scan.

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header::CONTENT_TYPE};
use axum::response::{IntoResponse, Response};
use axum::{Router, routing::get};
use sqlx::Row;

use crate::alerts::{HTTP_DURATION_BUCKETS, HttpHistogramSnapshot};
use crate::error::ApiError;
use crate::http::require_client;
use crate::relay_metrics::{RELAY_BUCKETS, call_snapshots, first_byte_snapshots};
use crate::rpc_metrics::{
    RPC_BUCKETS, ping_rtt_snapshot, ping_send_wait_snapshot, snapshots as rpc_snapshots,
};
use crate::state::{AppState, now_ms};
use berry_store::{
    INGEST_BUCKETS, IngestLagSnapshot, SQL_BUCKETS, append_tx_snapshot, ingest_lag_snapshots,
    sql_query_snapshots,
};

pub fn router() -> Router<AppState> {
    Router::new().route("/metrics", get(metrics))
}

fn prom_escape(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
}

fn render_http_histograms(rows: &[HttpHistogramSnapshot]) -> String {
    if rows.is_empty() {
        return String::new();
    }
    let mut out = String::from(
        "# HELP berry_hub_http_request_duration_seconds HTTP request duration in seconds by route, method and status class.\n\
         # TYPE berry_hub_http_request_duration_seconds histogram\n",
    );
    for row in rows {
        let labels = format!(
            "route=\"{}\",method=\"{}\",status_class=\"{}\"",
            prom_escape(&row.route),
            prom_escape(&row.method),
            prom_escape(&row.status_class),
        );
        let mut cumulative = 0u64;
        for (index, bound) in HTTP_DURATION_BUCKETS.iter().enumerate() {
            cumulative += row.buckets[index];
            out.push_str(&format!(
                "berry_hub_http_request_duration_seconds_bucket{{{labels},le=\"{bound}\"}} {cumulative}\n"
            ));
        }
        cumulative += row.buckets[HTTP_DURATION_BUCKETS.len()];
        out.push_str(&format!(
            "berry_hub_http_request_duration_seconds_bucket{{{labels},le=\"+Inf\"}} {cumulative}\n"
        ));
        out.push_str(&format!(
            "berry_hub_http_request_duration_seconds_sum{{{labels}}} {:.6}\n",
            row.sum
        ));
        out.push_str(&format!(
            "berry_hub_http_request_duration_seconds_count{{{labels}}} {}\n",
            row.count
        ));
    }
    out
}

fn render_store_histogram(
    out: &mut String,
    name: &str,
    help: &str,
    rows: &[IngestLagSnapshot],
    origin_label: bool,
) {
    if rows.iter().all(|row| row.count == 0) {
        return;
    }
    out.push_str(&format!("# HELP {name} {help}\n# TYPE {name} histogram\n"));
    for row in rows {
        let labels = if origin_label {
            format!("origin=\"{}\"", prom_escape(&row.origin))
        } else {
            String::new()
        };
        let mut cumulative = 0u64;
        for (index, bound) in INGEST_BUCKETS.iter().enumerate() {
            cumulative += row.buckets[index];
            let label_set = if labels.is_empty() {
                format!("le=\"{bound}\"")
            } else {
                format!("{labels},le=\"{bound}\"")
            };
            out.push_str(&format!("{name}_bucket{{{label_set}}} {cumulative}\n"));
        }
        cumulative += row.buckets[INGEST_BUCKETS.len()];
        let inf_set = if labels.is_empty() {
            "le=\"+Inf\"".to_string()
        } else {
            format!("{labels},le=\"+Inf\"")
        };
        out.push_str(&format!("{name}_bucket{{{inf_set}}} {cumulative}\n"));
        if labels.is_empty() {
            out.push_str(&format!("{name}_sum {:.6}\n", row.sum));
            out.push_str(&format!("{name}_count {}\n", row.count));
        } else {
            out.push_str(&format!("{name}_sum{{{labels}}} {:.6}\n", row.sum));
            out.push_str(&format!("{name}_count{{{labels}}} {}\n", row.count));
        }
    }
}

fn render_store_histograms() -> String {
    let mut out = String::new();
    render_store_histogram(
        &mut out,
        "berry_hub_ingest_lag_seconds",
        "Event ingest lag (ingested_at - timestamp) in seconds by origin.",
        &ingest_lag_snapshots(),
        true,
    );
    render_store_histogram(
        &mut out,
        "berry_hub_append_events_tx_seconds",
        "append_events_in_tx duration in seconds.",
        &[append_tx_snapshot()],
        false,
    );
    for (name, help, snapshot) in [
        (
            "berry_hub_runner_ping_rtt_seconds",
            "Hub hub.ping to runner hub.pong round-trip in seconds.",
            ping_rtt_snapshot(),
        ),
        (
            "berry_hub_runner_ping_send_wait_seconds",
            "Hub-side wait from queuing hub.ping to writing it on the runner socket, in seconds.",
            ping_send_wait_snapshot(),
        ),
    ] {
        if snapshot.count == 0 {
            continue;
        }
        out.push_str(&format!("# HELP {name} {help}\n# TYPE {name} histogram\n"));
        let mut cumulative = 0u64;
        for (index, bound) in RPC_BUCKETS.iter().enumerate() {
            cumulative += snapshot.buckets[index];
            out.push_str(&format!("{name}_bucket{{le=\"{bound}\"}} {cumulative}\n"));
        }
        cumulative += snapshot.buckets[RPC_BUCKETS.len()];
        out.push_str(&format!("{name}_bucket{{le=\"+Inf\"}} {cumulative}\n"));
        out.push_str(&format!("{name}_sum {:.6}\n", snapshot.sum));
        out.push_str(&format!("{name}_count {}\n", snapshot.count));
    }
    out
}

fn render_sql_histograms() -> String {
    let rows = sql_query_snapshots();
    if rows.iter().all(|row| row.count == 0) {
        return String::new();
    }
    let mut out = String::from(
        "# HELP berry_hub_sql_query_duration_seconds Store SQL operation duration in seconds by query label.\n# TYPE berry_hub_sql_query_duration_seconds histogram\n",
    );
    for row in rows {
        let labels = format!("query=\"{}\"", prom_escape(&row.query));
        let mut cumulative = 0u64;
        for (index, bound) in SQL_BUCKETS.iter().enumerate() {
            cumulative += row.buckets[index];
            out.push_str(&format!(
                "berry_hub_sql_query_duration_seconds_bucket{{{labels},le=\"{bound}\"}} {cumulative}\n"
            ));
        }
        cumulative += row.buckets[SQL_BUCKETS.len()];
        out.push_str(&format!(
            "berry_hub_sql_query_duration_seconds_bucket{{{labels},le=\"+Inf\"}} {cumulative}\n"
        ));
        out.push_str(&format!(
            "berry_hub_sql_query_duration_seconds_sum{{{labels}}} {:.6}\n",
            row.sum
        ));
        out.push_str(&format!(
            "berry_hub_sql_query_duration_seconds_count{{{labels}}} {}\n",
            row.count
        ));
    }
    out
}

fn render_relay_histograms() -> String {
    let mut out = String::new();
    let calls = call_snapshots();
    if !calls.is_empty() {
        out.push_str("# HELP berry_hub_relay_call_seconds Finished model relay call duration in seconds by agent and outcome.\n# TYPE berry_hub_relay_call_seconds histogram\n");
        for row in calls {
            let labels = format!(
                "agent=\"{}\",outcome=\"{}\"",
                prom_escape(&row.agent),
                prom_escape(row.outcome.as_deref().unwrap_or("other")),
            );
            let mut cumulative = 0u64;
            for (index, bound) in RELAY_BUCKETS.iter().enumerate() {
                cumulative += row.buckets[index];
                out.push_str(&format!(
                    "berry_hub_relay_call_seconds_bucket{{{labels},le=\"{bound}\"}} {cumulative}\n"
                ));
            }
            cumulative += row.buckets[RELAY_BUCKETS.len()];
            out.push_str(&format!(
                "berry_hub_relay_call_seconds_bucket{{{labels},le=\"+Inf\"}} {cumulative}\n"
            ));
            out.push_str(&format!(
                "berry_hub_relay_call_seconds_sum{{{labels}}} {:.6}\n",
                row.sum
            ));
            out.push_str(&format!(
                "berry_hub_relay_call_seconds_count{{{labels}}} {}\n",
                row.count
            ));
        }
    }
    let first = first_byte_snapshots();
    if !first.is_empty() {
        out.push_str("# HELP berry_hub_relay_first_byte_seconds Model relay first-byte latency in seconds by agent.\n# TYPE berry_hub_relay_first_byte_seconds histogram\n");
        for row in first {
            let labels = format!("agent=\"{}\"", prom_escape(&row.agent));
            let mut cumulative = 0u64;
            for (index, bound) in RELAY_BUCKETS.iter().enumerate() {
                cumulative += row.buckets[index];
                out.push_str(&format!(
                    "berry_hub_relay_first_byte_seconds_bucket{{{labels},le=\"{bound}\"}} {cumulative}\n"
                ));
            }
            cumulative += row.buckets[RELAY_BUCKETS.len()];
            out.push_str(&format!(
                "berry_hub_relay_first_byte_seconds_bucket{{{labels},le=\"+Inf\"}} {cumulative}\n"
            ));
            out.push_str(&format!(
                "berry_hub_relay_first_byte_seconds_sum{{{labels}}} {:.6}\n",
                row.sum
            ));
            out.push_str(&format!(
                "berry_hub_relay_first_byte_seconds_count{{{labels}}} {}\n",
                row.count
            ));
        }
    }
    out
}

async fn metrics(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, ApiError> {
    let _caller = require_client(&state, &headers).await?;

    let runners_connected = state.runners.read().await.len();
    let active_turns = state.active_turns.read().await.len();
    let ws_subscribers_active: usize = state
        .subscribers
        .read()
        .await
        .values()
        .map(|m| m.len())
        .sum();
    let broadcast_dropped_total = state
        .broadcast_dropped_total
        .load(std::sync::atomic::Ordering::Relaxed);
    // Best-effort 1s DB probes: `/metrics` MUST NEVER fail with HTTP 500 when
    // MySQL pools are saturated, otherwise pure-memory pool & 5xx gauges go blind
    // during the exact outage operators need to diagnose.
    let notice_outbox_pending: i64 = match tokio::time::timeout(
        std::time::Duration::from_secs(1),
        sqlx::query(
            "SELECT CAST(COUNT(*) AS SIGNED) AS cnt FROM notice_outbox WHERE state IN ('pending', 'held')",
        )
        .fetch_one(state.store.read_pool()),
    )
    .await
    {
        Ok(Ok(row)) => row.try_get::<i64, _>("cnt").unwrap_or(-1),
        _ => -1,
    };
    // W1-06: turn admission gauges (best-effort, bounded timeout; -1 when DB unavailable).
    let admission_snapshot = match tokio::time::timeout(
        std::time::Duration::from_secs(1),
        sqlx::query(
            "SELECT                CAST(COALESCE(SUM(CASE WHEN phase = 'queued' THEN 1 ELSE 0 END), 0) AS SIGNED) AS queued,                CAST(COALESCE(SUM(CASE WHEN phase = 'accepted' THEN 1 ELSE 0 END), 0) AS SIGNED) AS accepted_not_started,                CAST(COALESCE(SUM(CASE WHEN phase IN ('leased','accepted','running') AND lease_expires_at_ms IS NOT NULL AND lease_expires_at_ms < ? THEN 1 ELSE 0 END), 0) AS SIGNED) AS lease_expired,                CAST(COALESCE(SUM(CASE WHEN first_leased_at_ms IS NOT NULL THEN GREATEST(first_leased_at_ms - queued_at_ms, 0) ELSE 0 END), 0) AS SIGNED) AS wait_ms_sum,                CAST(COALESCE(SUM(CASE WHEN first_leased_at_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS SIGNED) AS wait_ms_count              FROM turn_jobs",
        )
        .bind(now_ms())
        .fetch_one(state.store.read_pool()),
    )
    .await
    {
        Ok(Ok(row)) => (
            row.try_get::<i64, _>("queued").unwrap_or(-1),
            row.try_get::<i64, _>("accepted_not_started").unwrap_or(-1),
            row.try_get::<i64, _>("lease_expired").unwrap_or(-1),
            row.try_get::<i64, _>("wait_ms_sum").unwrap_or(0),
            row.try_get::<i64, _>("wait_ms_count").unwrap_or(0),
        ),
        _ => (-1, -1, -1, 0, 0),
    };
    let turn_job_phase_lines: String = match tokio::time::timeout(
        std::time::Duration::from_secs(1),
        sqlx::query(
            "SELECT phase, CAST(COUNT(*) AS SIGNED) AS cnt FROM turn_jobs GROUP BY phase ORDER BY phase ASC",
        )
        .fetch_all(state.store.read_pool()),
    )
    .await
    {
        Ok(Ok(rows)) => rows
            .into_iter()
            .map(|row| {
                let phase = row.try_get::<String, _>("phase").unwrap_or_default();
                let count = row.try_get::<i64, _>("cnt").unwrap_or(0);
                format!(
                    "berry_hub_turn_jobs{{phase=\"{}\"}} {count}\n",
                    prom_escape(&phase)
                )
            })
            .collect(),
        _ => String::new(),
    };
    let (queued_for_capacity, active_for_capacity) = {
        let now = now_ms();
        let runners = state.runners.read().await;
        let capacity: i64 = runners
            .values()
            .filter_map(|handle| {
                handle.max_concurrent_turns.map(|base| {
                    i64::from(crate::host_pressure::effective_capacity(
                        base,
                        handle.host_health.as_ref(),
                        now,
                    ))
                })
            })
            .sum();
        (capacity, active_turns as i64)
    };
    let (
        admission_queued,
        admission_accepted_not_started,
        admission_lease_expired,
        admission_wait_ms_sum,
        admission_wait_ms_count,
    ) = admission_snapshot;
    let turn_wait_avg_ms = if admission_wait_ms_count > 0 {
        admission_wait_ms_sum as f64 / admission_wait_ms_count as f64
    } else {
        0.0
    };

    let terminals_open = state
        .terminals
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .len();
    let stream_tickets_active = state
        .stream_tickets
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .len();
    let notice_states_cached = state
        .notice_states
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .len();
    let last_visible_progress_cached = state
        .last_visible_progress
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .len();
    let (http_window_requests, http_window_5xx) = state.http_metrics.window(now_ms() / 1000);
    let db_pool_size = state.store.pool().size();
    let db_pool_idle = state.store.pool().num_idle();
    let read_pool_size = state.store.read_pool().size();
    let read_pool_idle = state.store.read_pool().num_idle();
    let relay_calls_active = state
        .relay_calls
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .len();
    let (_, blob_bytes) = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        crate::maintenance::blob_stats(state.blobs.root()),
    )
    .await
    .unwrap_or_default();
    let file_transfer_lines: String = crate::files::file_transfer_totals()
        .into_iter()
        .map(|(kind, count)| format!("berry_hub_file_transfers_total{{kind=\"{kind}\"}} {count}\n"))
        .collect();

    // Berry 2.1 (`2.1-W3-02` / `HB-S3`): MySQL catalog-only storage telemetry
    // (reads `information_schema.tables` metadata, zero full-table scans).
    let mut table_bytes_lines = String::new();
    let mut table_rows_lines = String::new();
    if let Ok(Ok(rows)) = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        sqlx::query(
        "SELECT TABLE_NAME, CAST(COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0) AS SIGNED) AS total_bytes, \
                CAST(COALESCE(TABLE_ROWS, 0) AS SIGNED) AS est_rows \
         FROM information_schema.tables \
        WHERE TABLE_SCHEMA = DATABASE() \
          AND TABLE_NAME IN ('sessions', 'session_events', 'session_state', 'session_state_blobs', 'session_checkpoints', 'session_tool_records', 'commands', 'model_call_audit') \
        ORDER BY TABLE_NAME ASC",
        )
        .fetch_all(state.store.read_pool()),
    )
    .await
    {
        for row in rows {
            if let (Ok(name), Ok(bytes), Ok(est_rows)) = (
                row.try_get::<String, _>("TABLE_NAME"),
                row.try_get::<i64, _>("total_bytes"),
                row.try_get::<i64, _>("est_rows"),
            ) {
                table_bytes_lines.push_str(&format!(
                    "berry_hub_mysql_table_bytes{{table=\"{name}\"}} {bytes}\n"
                ));
                table_rows_lines.push_str(&format!(
                    "berry_hub_mysql_table_rows{{table=\"{name}\"}} {est_rows}\n"
                ));
            }
        }
    }

    fn render_rpc_histograms() -> String {
        let rows = rpc_snapshots();
        if rows.is_empty() {
            return String::new();
        }
        let mut out = String::from(
            "# HELP berry_hub_rpc_duration_seconds Hub to Runner RPC duration in seconds by method and outcome.\n# TYPE berry_hub_rpc_duration_seconds histogram\n",
        );
        for row in rows {
            let labels = format!(
                "method=\"{}\",outcome=\"{}\"",
                prom_escape(&row.method),
                prom_escape(&row.outcome),
            );
            let mut cumulative = 0u64;
            for (index, bound) in RPC_BUCKETS.iter().enumerate() {
                cumulative += row.buckets[index];
                out.push_str(&format!(
                "berry_hub_rpc_duration_seconds_bucket{{{labels},le=\"{bound}\"}} {cumulative}\n"
            ));
            }
            cumulative += row.buckets[RPC_BUCKETS.len()];
            out.push_str(&format!(
                "berry_hub_rpc_duration_seconds_bucket{{{labels},le=\"+Inf\"}} {cumulative}\n"
            ));
            out.push_str(&format!(
                "berry_hub_rpc_duration_seconds_sum{{{labels}}} {:.6}\n",
                row.sum
            ));
            out.push_str(&format!(
                "berry_hub_rpc_duration_seconds_count{{{labels}}} {}\n",
                row.count
            ));
        }
        out
    }

    let http_histogram_lines = render_http_histograms(&state.http_metrics.histogram_snapshots());
    let store_histogram_lines = render_store_histograms();
    let relay_histogram_lines = render_relay_histograms();
    let rpc_histogram_lines = render_rpc_histograms();
    let sql_histogram_lines = render_sql_histograms();
    let build_info = format!(
        "# HELP berry_hub_build_info Hub build and version info.\n\
         # TYPE berry_hub_build_info gauge\n\
         berry_hub_build_info{{build=\"{}\",version=\"{}\"}} 1\n",
        prom_escape(crate::http::build_label()),
        prom_escape(&state.config.hub_version),
    );
    let otlp_dropped = crate::otlp_logs::dropped_total();
    let ping_send_dropped = crate::rpc_metrics::ping_send_dropped_total();
    let query_token_warned = crate::http_guard::query_token_warnings_total();
    let query_token_denied = crate::http_guard::query_token_denials_total();
    let body = format!(
        "{build_info}# HELP berry_hub_runners_connected Number of online runner WebSocket connections.\n\
         # TYPE berry_hub_runners_connected gauge\n\
         berry_hub_runners_connected {runners_connected}\n\
         # HELP berry_hub_active_turns Number of currently active agent turns tracked by Hub.\n\
         # TYPE berry_hub_active_turns gauge\n\
         berry_hub_active_turns {active_turns}\n\
         # HELP berry_hub_ws_subscribers_active Number of active WS/SSE session subscriptions.\n\
         # TYPE berry_hub_ws_subscribers_active gauge\n\
         berry_hub_ws_subscribers_active {ws_subscribers_active}\n\
         # HELP berry_hub_broadcast_dropped_total Cumulative broadcast frames dropped due to slow subscribers.\n\
         # TYPE berry_hub_broadcast_dropped_total counter\n\
         berry_hub_broadcast_dropped_total {broadcast_dropped_total}\n\
         # HELP berry_hub_notice_outbox_pending Number of pending or held rows in notice_outbox.\n\
         # TYPE berry_hub_notice_outbox_pending gauge\n\
         berry_hub_notice_outbox_pending {notice_outbox_pending}\n\
         # HELP berry_hub_turn_jobs Turn admission jobs by phase.\n\
         # TYPE berry_hub_turn_jobs gauge\n\
         {turn_job_phase_lines}\
         # HELP berry_hub_turn_queue_depth Number of queued prompts waiting for a machine slot.\n\
         # TYPE berry_hub_turn_queue_depth gauge\n\
         berry_hub_turn_queue_depth {admission_queued}\n\
         # HELP berry_hub_turn_accepted_not_started Jobs accepted but not yet started.\n\
         # TYPE berry_hub_turn_accepted_not_started gauge\n\
         berry_hub_turn_accepted_not_started {admission_accepted_not_started}\n\
         # HELP berry_hub_turn_lease_expired Active jobs whose lease has expired.\n\
         # TYPE berry_hub_turn_lease_expired gauge\n\
         berry_hub_turn_lease_expired {admission_lease_expired}\n\
         # HELP berry_hub_turn_wait_ms Average queue-to-first-lease wait in milliseconds.\n\
         # TYPE berry_hub_turn_wait_ms gauge\n\
         berry_hub_turn_wait_ms {turn_wait_avg_ms:.3}\n\
         # HELP berry_hub_turn_wait_ms_count Number of jobs that have been leased.\n\
         # TYPE berry_hub_turn_wait_ms_count gauge\n\
         berry_hub_turn_wait_ms_count {admission_wait_ms_count}\n\
         # HELP berry_hub_turn_slots_capacity Sum of advertised machine turn slots.\n\
         # TYPE berry_hub_turn_slots_capacity gauge\n\
         berry_hub_turn_slots_capacity {queued_for_capacity}\n\
         # HELP berry_hub_turn_slots_occupied Currently active turns across machines.\n\
         # TYPE berry_hub_turn_slots_occupied gauge\n\
         berry_hub_turn_slots_occupied {active_for_capacity}\n\
         # HELP berry_hub_otlp_dropped_total OTLP log records dropped because the export queue was full or closed.\n\
         # TYPE berry_hub_otlp_dropped_total counter\n\
         berry_hub_otlp_dropped_total {otlp_dropped}\n\
         # HELP berry_hub_runner_ping_send_dropped_total hub.ping frames dropped because the control-frame queue was full.\n\
         # TYPE berry_hub_runner_ping_send_dropped_total counter\n\
         berry_hub_runner_ping_send_dropped_total {ping_send_dropped}\n\
         # HELP berry_hub_query_token_warnings_total Requests authenticated with deprecated ?token= accepted under warn policy.\n\
         # TYPE berry_hub_query_token_warnings_total counter\n\
         berry_hub_query_token_warnings_total {query_token_warned}\n\
         # HELP berry_hub_query_token_denials_total Requests authenticated with ?token= rejected under deny policy.\n\
         # TYPE berry_hub_query_token_denials_total counter\n\
         berry_hub_query_token_denials_total {query_token_denied}\n\
         # HELP berry_hub_terminals_open Number of open PTY terminal bridges.\n\
         # TYPE berry_hub_terminals_open gauge\n\
         berry_hub_terminals_open {terminals_open}\n\
         # HELP berry_hub_stream_tickets_active Number of unconsumed 30s stream tickets.\n\
         # TYPE berry_hub_stream_tickets_active gauge\n\
         berry_hub_stream_tickets_active {stream_tickets_active}\n\
         # HELP berry_hub_notice_states_cached Number of cached per-session notice states.\n\
         # TYPE berry_hub_notice_states_cached gauge\n\
         berry_hub_notice_states_cached {notice_states_cached}\n\
         # HELP berry_hub_last_visible_progress_cached Number of cached visible-progress entries.\n\
         # TYPE berry_hub_last_visible_progress_cached gauge\n\
         berry_hub_last_visible_progress_cached {last_visible_progress_cached}\n\
         # HELP berry_hub_http_window_requests HTTP requests recorded in the trailing 60s window.\n\
         # TYPE berry_hub_http_window_requests gauge\n\
         berry_hub_http_window_requests {http_window_requests}\n\
         # HELP berry_hub_http_window_5xx HTTP 5xx responses recorded in the trailing 60s window.\n\
         # TYPE berry_hub_http_window_5xx gauge\n\
         berry_hub_http_window_5xx {http_window_5xx}\n\
         # HELP berry_hub_db_pool_connections Total MySQL pool connections currently open.\n\
         # TYPE berry_hub_db_pool_connections gauge\n\
         berry_hub_db_pool_connections {db_pool_size}\n\
         # HELP berry_hub_db_pool_idle Idle MySQL pool connections currently available.\n\
         # TYPE berry_hub_db_pool_idle gauge\n\
         berry_hub_db_pool_idle {db_pool_idle}\n\
         # HELP berry_hub_read_pool_connections Total read-pool MySQL connections currently open.\n\
         # TYPE berry_hub_read_pool_connections gauge\n\
         berry_hub_read_pool_connections {read_pool_size}\n\
         # HELP berry_hub_read_pool_idle Idle read-pool MySQL connections currently available.\n\
         # TYPE berry_hub_read_pool_idle gauge\n\
         berry_hub_read_pool_idle {read_pool_idle}\n\
         # HELP berry_hub_relay_calls_active Number of in-flight cross-machine model relay calls.\n\
         # TYPE berry_hub_relay_calls_active gauge\n\
         berry_hub_relay_calls_active {relay_calls_active}\n\
         # HELP berry_hub_blob_bytes_total Total bytes of content-addressed file blobs under blob_dir.\n\
         # TYPE berry_hub_blob_bytes_total gauge\n\
         berry_hub_blob_bytes_total {blob_bytes}\n\
         # HELP berry_hub_file_transfers_total Successful file transfer operations by bounded kind label.\n\
         # TYPE berry_hub_file_transfers_total counter\n\
         {file_transfer_lines}\
         # HELP berry_hub_mysql_table_bytes Total data+index bytes per core MySQL table (information_schema).\n\
         # TYPE berry_hub_mysql_table_bytes gauge\n\
         {table_bytes_lines}\
         # HELP berry_hub_mysql_table_rows Estimated row count per core MySQL table (information_schema).\n\
         # TYPE berry_hub_mysql_table_rows gauge\n\
         {table_rows_lines}{http_histogram_lines}{store_histogram_lines}{relay_histogram_lines}{rpc_histogram_lines}{sql_histogram_lines}"
    );

    Ok((
        StatusCode::OK,
        [(CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8")],
        body,
    )
        .into_response())
}
