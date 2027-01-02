//! WebSocket route table for the hub, split out of `http.rs` to stay under
//! the A3 monolith cap. Canonical `/ws/v1/runtime*` paths plus legacy
//! `/ws/v1/runner*` aliases kept for the 2.2-W0-12 migration window.

use axum::Router;
use axum::routing::get;

pub(crate) fn router() -> Router<crate::state::AppState> {
    Router::new()
        .route("/ws/v1/runtime", get(crate::ws_runner::runner_ws_handler))
        .route("/ws/v1/runner", get(crate::ws_runner::runner_ws_handler))
        .route(
            "/ws/v1/runtime-relay",
            get(crate::relay_ws::runner_relay_ws_handler),
        )
        .route(
            "/ws/v1/runner-relay",
            get(crate::relay_ws::runner_relay_ws_handler),
        )
        .route("/ws/v1/client", get(crate::ws_client::client_ws_handler))
        .route("/ws/v1/terminal", get(crate::terminal::terminal_ws_handler))
}
