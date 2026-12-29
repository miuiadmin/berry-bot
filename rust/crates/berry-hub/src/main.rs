//! `berry-hub` server entrypoint.

use std::process::ExitCode;
use std::time::Duration;

use berry_hub::{AppState, Config, router};
use berry_store::Store;
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt().with_env_filter(filter).try_init();
}

#[tokio::main]
async fn main() -> ExitCode {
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
    if let Err(err) = state.load_model_catalog().await {
        eprintln!("berry-hub: model catalog error: {err}");
        tracing::error!(error = %err, "failed to load the model catalog");
        return ExitCode::from(2);
    }
    // Before any push can leave: the day's ServerChan count the last process
    // wrote down.
    berry_hub::notify::restore_serverchan_budget(&state).await;
    berry_hub::state::spawn_background_tasks(&state);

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
        build = %berry_hub::http::build_label(),
        "berry-hub listening"
    );

    let shutdown_signal = state.shutdown.clone();
    let app = router(state);

    // systemd stops a service with SIGTERM (SIGINT is only the terminal's).
    // Handling both lets WebSockets send a Close frame and SSE streams end
    // instead of being reset when `deploy-hub.sh` swaps the binary; the
    // clients reconnect on their own anyway, this just keeps them from seeing
    // a dropped connection.
    let shutdown = async move {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{SignalKind, signal};
            match signal(SignalKind::terminate()) {
                Ok(mut term) => {
                    tokio::select! {
                        _ = tokio::signal::ctrl_c() => tracing::info!("shutdown signal received (SIGINT)"),
                        _ = term.recv() => tracing::info!("shutdown signal received (SIGTERM)"),
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "cannot watch SIGTERM; waiting for SIGINT");
                    let _ = tokio::signal::ctrl_c().await;
                    tracing::info!("shutdown signal received (SIGINT)");
                }
            }
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
            tracing::info!("shutdown signal received");
        }
        shutdown_signal.send_replace(true);
    };

    // Long-lived connections close on the signal (WS Close frame, SSE stream
    // end); a cap keeps one stuck client from holding a deploy open.
    match tokio::time::timeout(
        Duration::from_secs(5),
        axum::serve(listener, app).with_graceful_shutdown(shutdown),
    )
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            tracing::error!(error = %err, "server error");
            return ExitCode::from(1);
        }
        Err(_) => tracing::warn!("graceful shutdown timed out after 5s; exiting"),
    }
    ExitCode::SUCCESS
}
