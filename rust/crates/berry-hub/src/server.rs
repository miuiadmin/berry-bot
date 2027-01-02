//! Berry Hub HTTP/WebSocket server entrypoint (also used by `berry-bot hub`).

use std::process::ExitCode;
use std::time::Duration;

use crate::{AppState, Config, router};
use berry_store::Store;
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

fn log_format_is_json(raw: Option<&str>) -> bool {
    matches!(
        raw.map(str::trim),
        Some(value) if value.eq_ignore_ascii_case("json")
    )
}

fn init_tracing() {
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;

    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let json = log_format_is_json(std::env::var("BERRY_LOG_FORMAT").ok().as_deref());
    let otlp = crate::otlp_logs::layer_from_env();
    if let Some(otlp) = otlp {
        // BERRY_OTLP_LOGS_URL: stdout layer plus background OTLP/HTTP JSON export.
        let registry = tracing_subscriber::registry().with(filter).with(otlp);
        if json {
            let _ = registry
                .with(
                    tracing_subscriber::fmt::layer()
                        .json()
                        .with_current_span(true)
                        .with_span_list(false),
                )
                .try_init();
        } else {
            let _ = registry.with(tracing_subscriber::fmt::layer()).try_init();
        }
        return;
    }
    // BERRY_LOG_FORMAT=json emits one JSON object per line (NDJSON) with the
    // current span attached, for log collectors; the default stays plain text.
    if json {
        let _ = tracing_subscriber::fmt()
            .json()
            .with_current_span(true)
            .with_span_list(false)
            .with_env_filter(filter)
            .try_init();
    } else {
        let _ = tracing_subscriber::fmt().with_env_filter(filter).try_init();
    }
}

pub async fn run_server() -> ExitCode {
    init_tracing();

    let config = match Config::from_env() {
        Ok(config) => config,
        Err(err) => {
            eprintln!("berry-hub: configuration error: {err}");
            return ExitCode::from(2);
        }
    };

    let notify = &config.notify;
    tracing::info!(
        notify_enabled = notify.has_any_sink(),
        notify_webhook = notify.webhook_enabled(),
        notify_telegram = notify.telegram_enabled(),
        notify_serverchan = notify.serverchan_enabled(),
        notify_turn_end = notify.turn_end.as_str(),
        notify_timeout_ms = notify.timeout_ms,
        "outbound notification sinks"
    );

    let store = match Store::connect_and_migrate(&config.mysql_url).await {
        Ok(store) => store,
        Err(err) => {
            eprintln!("berry-hub: failed to connect or migrate MySQL: {err}");
            tracing::error!(error = %err, "failed to connect or migrate MySQL");
            return ExitCode::from(1);
        }
    };

    let state = match AppState::new(store, config.clone()) {
        Ok(state) => state,
        Err(err) => {
            eprintln!("berry-hub: model catalog error: {err}");
            tracing::error!(error = %err, "failed to load model catalog");
            return ExitCode::from(2);
        }
    };
    state.hydrate_active_turns().await;
    // D12: reset stale `online` machine rows on hub startup; healthy runners
    // flip back to `online` on `runner.hello` well within the 2-minute alert
    // grace window.
    match state.store.mark_all_machines_offline().await {
        Ok(count) if count > 0 => {
            tracing::info!(
                machines = count,
                "marked stale online machines offline on startup"
            );
        }
        Ok(_) => {}
        Err(err) => {
            tracing::warn!(error = %err, "failed to reset machine online states on startup");
        }
    }
    if let Err(err) = state.load_model_catalog().await {
        eprintln!("berry-hub: model catalog error: {err}");
        tracing::error!(error = %err, "failed to load the model catalog");
        return ExitCode::from(2);
    }
    // Before any push can leave: the day's ServerChan count the last process
    // wrote down.
    crate::notify::restore_serverchan_budget(&state).await;
    crate::state::spawn_background_tasks(&state);
    crate::watchdog::spawn_liveness_watchdog(state.clone());

    let listener = match TcpListener::bind(&config.bind).await {
        Ok(listener) => listener,
        Err(err) => {
            eprintln!("berry-hub: failed to bind {}: {err}", config.bind);
            tracing::error!(error = %err, bind = %config.bind, "failed to bind listener");
            return ExitCode::from(1);
        }
    };
    let addr = match listener.local_addr() {
        Ok(addr) => addr,
        Err(_) => return ExitCode::from(1),
    };
    tracing::info!(
        %addr,
        version = %config.hub_version,
        build = %crate::http::build_label(),
        "berry-hub listening"
    );
    crate::watchdog::sd_notify("READY=1");

    let shutdown_signal = state.shutdown.clone();
    // A started relay stream may outlive the stop signal by the configured
    // drain window; the watchdog gives it that much plus the close grace.
    let shutdown_grace =
        Duration::from_millis(state.config.relay_drain_ms) + Duration::from_millis(1_500);
    let app = router(state);

    // systemd stops a service with SIGTERM (SIGINT is only the terminal's).
    // Once a stop arrives, WebSockets send a Close frame and SSE streams end
    // instead of being reset when `deploy-hub.sh` swaps the binary. A
    // watchdog gives connections 1 s to close (Close frames flush in ~300 ms;
    // an in-flight relayed model answer would otherwise hold the swap open).
    tokio::spawn({
        let shutdown_signal = shutdown_signal.clone();
        async move {
            wait_for_stop_signal().await;
            shutdown_signal.send_replace(true);
            tokio::time::sleep(shutdown_grace).await;
            tracing::warn!(
                grace_ms = shutdown_grace.as_millis(),
                "graceful shutdown timed out; exiting"
            );
            crate::otlp_logs::flush_on_exit(Duration::from_millis(500)).await;
            std::process::exit(0);
        }
    });

    let drain = async move {
        let mut rx = shutdown_signal.subscribe();
        let _ = rx.wait_for(|stopping| *stopping).await;
    };
    let serve_result = axum::serve(listener, app)
        .with_graceful_shutdown(drain)
        .await;
    // Flush any OTLP log records queued since the last periodic tick before
    // returning to systemd/process exit.
    crate::otlp_logs::flush_on_exit(Duration::from_secs(3)).await;
    if let Err(err) = serve_result {
        tracing::error!(error = %err, "server error");
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}

async fn wait_for_stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => tracing::info!("shutdown signal received (SIGINT)"),
                _ = term.recv() => tracing::info!("shutdown signal received (SIGTERM)"),
            }
            return;
        }
        tracing::warn!("cannot watch SIGTERM; waiting for SIGINT");
    }
    let _ = tokio::signal::ctrl_c().await;
    tracing::info!("shutdown signal received");
}

#[cfg(test)]
mod tests {
    use super::log_format_is_json;

    #[test]
    fn log_format_json_is_opt_in_case_insensitive() {
        assert!(log_format_is_json(Some("json")));
        assert!(log_format_is_json(Some(" JSON ")));
        assert!(!log_format_is_json(None));
        assert!(!log_format_is_json(Some("text")));
    }
}
