//! Hub HTTP surface for the unified `berry-mcp` registry & scoped MCP
//! capability gateway (Berry 2.0 Wave 4 / Constitution G6).

use axum::extract::State;
use axum::http::HeaderMap;
use axum::{Json, Router};
use serde_json::{Value, json};

use crate::error::ApiError;
use crate::http::require_client;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new().route("/api/v1/mcp/catalog", axum::routing::get(get_mcp_catalog))
}

/// `GET /api/v1/mcp/catalog` — returns the single authoritative `berry-mcp`
/// `tool -> route -> capability` enforcement matrix.
async fn get_mcp_catalog(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let _caller = require_client(&state, &headers).await?;
    let tools: Vec<Value> = berry_mcp::catalog()
        .iter()
        .map(|spec| {
            json!({
                "name": spec.name,
                "description": spec.description,
                "site": spec.site,
                "capability": spec.capability,
                "scopedRoute": spec.scoped_route,
                "annotations": spec.annotations,
                "approval": {
                    "ordinary": spec.ordinary_approval,
                    "botHome": spec.bot_home_approval,
                    "worker": spec.worker_approval,
                },
                "inputSchema": spec.input_schema(),
            })
        })
        .collect();
    Ok(Json(json!({
        "tools": tools,
        "unexposedRoutes": berry_mcp::INTENTIONALLY_UNEXPOSED_ROUTES,
    })))
}
