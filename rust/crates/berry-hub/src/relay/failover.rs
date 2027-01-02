//! `2.2-W1-04`: primary/backup gateway failover.
//!
//! A catalog gateway may name a backup (`ModelCatalogSource::backup_source_id`;
//! a chain is followed, bounded and loop-safe). A call still goes to the
//! primary first; when the primary answers 429/503 (or 502 — a connection
//! failure reported by a runtime's embedded gateway), or cannot be reached at
//! all (`gateway-unreachable` / `gateway-offline` / `pinned-machine-offline`),
//! the same call is handed to the next gateway in the chain, with the channel
//! id (`x-berry-source-id`) of that gateway. A timeout after the request may
//! have been delivered is never replayed; a backup is only used when the
//! session's relay token names it (the same token binding as the primary).
//! The circuit breaker is fed for each attempt so an open primary is skipped
//! while a successful half-open probe closes it and restores the primary.

use super::*;
use crate::model_catalog::plan::LIMIT_RELAY_SOURCES;

/// Statuses from a gateway that hand the same call to its backup: rate
/// limited (429), bad gateway (502, a connection failure as reported by a
/// runtime's embedded gateway) and unavailable (503). A timeout is not here:
/// the gateway may already have the call.
pub(super) fn failover_status(status: u16) -> bool {
    matches!(status, 429 | 502 | 503)
}

/// The gateways one relay call may be tried on, in order: the gateway the
/// request names, then its backup chain. A backup is included only when it
/// serves `agent`, is enabled, and the session's token names it (the same
/// token binding as the primary); a loop or a missing backup stops the walk.
pub(super) fn failover_candidates<'a>(
    snap: &'a Snapshot,
    token: &RelayTokenRow,
    agent: &str,
    primary: &'a SourceEntry,
) -> Vec<&'a SourceEntry> {
    let mut out = Vec::new();
    out.push(primary);
    let mut visited: Vec<String> = vec![primary.source.id.clone()];
    let mut cursor = primary.source.backup_source_id.as_deref();
    while let Some(next_id) = cursor {
        if visited.len() >= LIMIT_RELAY_SOURCES || visited.iter().any(|id| id == next_id) {
            break;
        }
        visited.push(next_id.to_string());
        let Some(entry) = snap.sources.iter().find(|entry| entry.source.id == next_id) else {
            break;
        };
        if entry.source.serves(agent) && !entry.source.disabled && token_allows(token, entry, agent)
        {
            out.push(entry);
        }
        cursor = entry.source.backup_source_id.as_deref();
    }
    out
}

/// A failed attempt and what the caller answers when no gateway is left.
pub(super) struct AttemptFailure {
    pub(super) response: Response,
    pub(super) outcome: &'static str,
    pub(super) reason: String,
    pub(super) code: String,
    pub(super) failover: bool,
}

impl From<OpenFailure> for AttemptFailure {
    fn from(failure: OpenFailure) -> Self {
        Self {
            response: failure.response,
            outcome: failure.outcome,
            reason: failure.reason,
            code: failure.code,
            failover: failure.failover,
        }
    }
}

impl AttemptFailure {
    fn refused(response: Response, reason: String, code: &str) -> Self {
        Self {
            response,
            outcome: "refused",
            reason,
            code: code.to_string(),
            failover: false,
        }
    }

    fn error(response: Response, reason: String, code: &str, failover: bool) -> Self {
        Self {
            response,
            outcome: "error",
            reason,
            code: code.to_string(),
            failover,
        }
    }
}

pub(super) enum AttemptOutcome {
    Answer {
        answer: Box<MachineAnswer>,
        provider: String,
    },
    Failed(AttemptFailure),
}

pub(super) struct AttemptContext<'a> {
    pub(super) state: &'a AppState,
    pub(super) snap: &'a Snapshot,
    pub(super) token: &'a RelayTokenRow,
    pub(super) agent: &'a str,
    pub(super) method: &'a Method,
    pub(super) tail: &'a str,
    pub(super) query: &'a str,
    pub(super) headers: &'a HeaderMap,
    pub(super) token_place: &'static str,
    pub(super) body: &'a [u8],
    pub(super) model: &'a str,
    pub(super) now: i64,
}

async fn open_attempt(
    state: &AppState,
    provider: String,
    handle: &RunnerHandle,
    method: &Method,
    url: &str,
    forward: &HeaderMap,
    body: &[u8],
) -> AttemptOutcome {
    match open_via_machine(state, handle, method, url, forward, body).await {
        Ok(answer) => AttemptOutcome::Answer {
            answer: Box::new(answer),
            provider,
        },
        Err(failure) => AttemptOutcome::Failed(failure.into()),
    }
}

/// Make one attempt at `entry` (no breaker gate here; the caller took it).
#[allow(clippy::too_many_lines)]
pub(super) async fn attempt_source(
    ctx: &AttemptContext<'_>,
    entry: &SourceEntry,
) -> AttemptOutcome {
    let state = ctx.state;
    let source_id = entry.source.id.clone();
    match state
        .model_catalog
        .check_budgets(
            &ctx.token.namespace,
            &ctx.token.session_id,
            ctx.agent,
            &source_id,
            ctx.model,
            ctx.now,
        )
        .await
    {
        Ok(Some(over)) => {
            return AttemptOutcome::Failed(AttemptFailure::refused(
                with_retry_after(
                    error_response_for_agent(
                        ctx.agent,
                        StatusCode::TOO_MANY_REQUESTS,
                        "rate_limit_error",
                        "the model budget is exhausted",
                        "budget-exceeded",
                    ),
                    over.retry_after_seconds,
                ),
                format!(
                    "model budget {} is exhausted ({} spent of {})",
                    over.budget_id, over.spent_usd_micros, over.hard_usd_micros
                ),
                "budget-exceeded",
            ));
        }
        Ok(None) => {}
        Err(err) => {
            tracing::warn!(error = %err, "model budget check failed");
            return AttemptOutcome::Failed(AttemptFailure::error(
                error_response_for_agent(
                    ctx.agent,
                    StatusCode::SERVICE_UNAVAILABLE,
                    "api_error",
                    "the model budget could not be checked",
                    "budget-check-failed",
                ),
                "the model budget could not be checked".to_string(),
                "budget-check-failed",
                false,
            ));
        }
    }
    let protocol = protocol_of(ctx.agent, entry);
    // dsh's Anthropic route is spelled without its `/v1` (the incoming path
    // already has it); everything else is the address as catalogued.
    let base = if ctx.agent == "dsh" {
        dsh_route_address(&entry.source.base_url, Some(protocol))
    } else {
        entry
            .source
            .base_url
            .trim()
            .trim_end_matches('/')
            .to_string()
    };
    let url = format!("{base}/{}{}", ctx.tail, ctx.query);
    if reqwest::Url::parse(&url).is_err() {
        return AttemptOutcome::Failed(AttemptFailure::error(
            error_response(
                StatusCode::BAD_GATEWAY,
                "api_error",
                "the gateway's address is not a URL",
                "gateway-address",
            ),
            "the gateway's address is not a URL".to_string(),
            "gateway-address",
            false,
        ));
    }
    let Some(key) = state.model_catalog.open_key(ctx.snap, &source_id) else {
        return AttemptOutcome::Failed(AttemptFailure::error(
            error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "api_error",
                "the hub holds no key for this gateway",
                "gateway-no-key",
            ),
            "the hub holds no key for this gateway".to_string(),
            "gateway-no-key",
            false,
        ));
    };
    let key = String::from_utf8_lossy(&key).to_string();

    // The request as it came, minus what the hop itself owns, with the key
    // exactly where the token was.
    let mut forward = HeaderMap::new();
    for (name, value) in ctx.headers.iter() {
        if HOP_BY_HOP.contains(&name.as_str())
            || TOKEN_PLACES.contains(&name.as_str())
            || name.as_str().starts_with(PRIVATE_PREFIX)
        {
            continue;
        }
        forward.insert(name.clone(), value.clone());
    }
    let key_value = if ctx.token_place == "authorization" {
        format!("Bearer {key}")
    } else {
        key.clone()
    };
    let Ok(key_value) = key_value.parse() else {
        return AttemptOutcome::Failed(AttemptFailure::error(
            error_response(
                StatusCode::BAD_GATEWAY,
                "api_error",
                "the gateway's key cannot be sent as it is",
                "gateway-key",
            ),
            "the gateway's key cannot be sent as it is".to_string(),
            "gateway-key",
            false,
        ));
    };
    forward.insert(ctx.token_place, key_value);

    // The call is always made by a machine: the serving runtime's embedded
    // gateway when it takes pushed routes, else a machine that can reach the
    // gateway (the pinned one, the caller, or one that holds its key).
    let pinned_machine = entry
        .source
        .relay_machine_id
        .as_deref()
        .map(str::trim)
        .filter(|machine| !machine.is_empty());
    let holder = relay_holder(
        state,
        ctx.snap,
        &source_id,
        &ctx.token.machine_id,
        pinned_machine,
    )
    .await;
    let serving_runtime =
        crate::gateway_dispatch::effective_serving_runtime(ctx.snap, &entry.source);
    let runtime_handle: Option<(String, RunnerHandle)> = {
        match serving_runtime.as_deref() {
            Some(serving_id) => {
                let runners = state.runners.read().await;
                runners
                    .get(serving_id)
                    .filter(|handle| handle.relays && handle.gateway_routes)
                    .cloned()
                    .map(|handle| (serving_id.to_string(), handle))
            }
            None => None,
        }
    };
    // A runtime that takes pushed routes (2.2-W1-08 / P10) serves every call
    // itself: the hub hands the call to that runtime's embedded gateway on
    // loopback and never dials the upstream gateway. A legacy engine source
    // (its address is the embedded gateway itself) is called there with the
    // key it was registered with; every other channel goes with the hub's
    // relay token and its channel id (`x-berry-source-id`).
    if let Some((serving_id, handle)) = runtime_handle {
        let legacy_loopback =
            crate::model_catalog::ModelCatalog::is_embedded_gateway_url(&entry.source.base_url);
        let (target_url, target_forward) = if legacy_loopback {
            (url.clone(), forward.clone())
        } else {
            let base = if ctx.agent == "dsh" {
                dsh_route_address("http://127.0.0.1:18790", Some(protocol))
            } else {
                "http://127.0.0.1:18790".to_string()
            };
            let target_url = format!("{base}/{}{}", ctx.tail, ctx.query);
            if reqwest::Url::parse(&target_url).is_err() {
                return AttemptOutcome::Failed(AttemptFailure::error(
                    error_response(
                        StatusCode::BAD_GATEWAY,
                        "api_error",
                        "the runtime gateway's address is not a URL",
                        "gateway-address",
                    ),
                    "the runtime gateway's address is not a URL".to_string(),
                    "gateway-address",
                    false,
                ));
            }
            let Some(relay_token) = state.model_catalog.gateway_relay_token(&serving_id) else {
                return AttemptOutcome::Failed(AttemptFailure::error(
                    error_response(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "api_error",
                        "the hub has no secret to authorize its relay to the runtime",
                        "gateway-no-secret",
                    ),
                    "the hub has no secret to authorize its relay to the runtime".to_string(),
                    "gateway-no-secret",
                    false,
                ));
            };
            let token_value = if ctx.token_place == "authorization" {
                format!("Bearer {relay_token}")
            } else {
                relay_token
            };
            let Ok(token_value) = token_value.parse() else {
                return AttemptOutcome::Failed(AttemptFailure::error(
                    error_response(
                        StatusCode::BAD_GATEWAY,
                        "api_error",
                        "the gateway's key cannot be sent as it is",
                        "gateway-key",
                    ),
                    "the gateway's key cannot be sent as it is".to_string(),
                    "gateway-key",
                    false,
                ));
            };
            let Ok(source_header) = entry.source.id.parse() else {
                return AttemptOutcome::Failed(AttemptFailure::error(
                    error_response(
                        StatusCode::BAD_GATEWAY,
                        "api_error",
                        "the channel id cannot be sent as it is",
                        "gateway-channel",
                    ),
                    "the channel id cannot be sent as it is".to_string(),
                    "gateway-channel",
                    false,
                ));
            };
            let mut fwd = forward.clone();
            fwd.insert(ctx.token_place, token_value);
            fwd.insert(HeaderName::from_static("x-berry-source-id"), source_header);
            (target_url, fwd)
        };
        return open_attempt(
            state,
            serving_id,
            &handle,
            ctx.method,
            &target_url,
            &target_forward,
            ctx.body,
        )
        .await;
    }
    if let Some(pinned) = pinned_machine {
        // A pinned source never calls its address from the hub: every call
        // goes through the pinned machine's runner. If that machine cannot
        // take it, fail clearly rather than silently trying another path.
        let Some((machine_id, handle)) = holder else {
            let reason = format!(
                "the machine pinned to relay this gateway ({pinned}) is not online or cannot relay"
            );
            return AttemptOutcome::Failed(AttemptFailure::error(
                error_response_for_agent(
                    ctx.agent,
                    StatusCode::BAD_GATEWAY,
                    "api_error",
                    &reason,
                    "pinned-machine-offline",
                ),
                reason,
                "pinned-machine-offline",
                true,
            ));
        };
        return open_attempt(
            state, machine_id, &handle, ctx.method, &url, &forward, ctx.body,
        )
        .await;
    }
    if let Some((machine_id, handle)) = holder {
        // No runtime with pushed routes took the call: an older runner that
        // can relay makes it on its machine, with the key where the token was.
        return open_attempt(
            state, machine_id, &handle, ctx.method, &url, &forward, ctx.body,
        )
        .await;
    }
    let reason = match serving_runtime.as_deref() {
        Some(runtime_id) => format!(
            "the gateway's serving runtime ({runtime_id}) is offline or cannot make this call"
        ),
        None => "no machine is online that can reach this gateway".to_string(),
    };
    AttemptOutcome::Failed(AttemptFailure::error(
        error_response_for_agent(
            ctx.agent,
            StatusCode::SERVICE_UNAVAILABLE,
            "api_error",
            &reason,
            "gateway-offline",
        ),
        reason,
        "gateway-offline",
        true,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{CatalogSourceClaude, ModelCatalogSource};

    #[test]
    fn failover_status_is_429_502_503_only() {
        for status in [429, 502, 503] {
            assert!(failover_status(status), "{status} should fail over");
        }
        for status in [200, 400, 401, 403, 404, 408, 500, 504] {
            assert!(!failover_status(status), "{status} must not fail over");
        }
    }

    fn source_entry(id: &str, backup: Option<&str>, claude: bool, disabled: bool) -> SourceEntry {
        SourceEntry {
            source: ModelCatalogSource {
                id: id.to_string(),
                name: id.to_string(),
                base_url: "https://gw.example.com".to_string(),
                claude: claude.then(CatalogSourceClaude::default),
                disabled,
                backup_source_id: backup.map(str::to_string),
                ..Default::default()
            },
            sealed_key: None,
            created_at: 0,
        }
    }

    fn token_for(gateways: &[&str]) -> RelayTokenRow {
        RelayTokenRow {
            token_hash: "h".to_string(),
            session_id: "s".to_string(),
            machine_id: "m".to_string(),
            namespace: "default".to_string(),
            gateways: gateways
                .iter()
                .map(|gateway| (*gateway).to_string())
                .collect(),
            command_id: None,
            issued_at: 0,
            last_used_at: 0,
            revoked_at: None,
        }
    }

    #[test]
    fn candidates_follow_the_token_bound_backup_chain_without_loops() {
        let snap = Snapshot {
            sources: vec![
                source_entry("src_a", Some("src_b"), true, false),
                source_entry("src_b", Some("src_c"), true, false),
                source_entry("src_c", Some("src_a"), true, false),
            ],
            ..Default::default()
        };
        let token = token_for(&["claude:src_a", "claude:src_b"]);
        let primary = &snap.sources[0];
        let ids: Vec<&str> = failover_candidates(&snap, &token, "claude", primary)
            .iter()
            .map(|entry| entry.source.id.as_str())
            .collect();
        assert_eq!(ids, vec!["src_a", "src_b"]);
        // With all three named, the loop back to the primary stops the walk.
        let all = token_for(&["claude:src_a", "claude:src_b", "claude:src_c"]);
        let ids: Vec<&str> = failover_candidates(&snap, &all, "claude", primary)
            .iter()
            .map(|entry| entry.source.id.as_str())
            .collect();
        assert_eq!(ids, vec!["src_a", "src_b", "src_c"]);
    }

    #[test]
    fn candidates_skip_disabled_or_other_agent_backups_and_missing_targets() {
        let snap = Snapshot {
            sources: vec![
                source_entry("src_a", Some("src_b"), true, false),
                source_entry("src_b", Some("src_c"), true, true),
                source_entry("src_c", Some("src_d"), false, false),
                source_entry("src_d", None, true, false),
            ],
            ..Default::default()
        };
        let token = token_for(&[
            "claude:src_a",
            "claude:src_b",
            "claude:src_c",
            "claude:src_d",
        ]);
        let ids: Vec<&str> = failover_candidates(&snap, &token, "claude", &snap.sources[0])
            .iter()
            .map(|entry| entry.source.id.as_str())
            .collect();
        assert_eq!(ids, vec!["src_a", "src_d"]);

        let missing = Snapshot {
            sources: vec![source_entry("src_a", Some("src_gone"), true, false)],
            ..Default::default()
        };
        let ids: Vec<&str> = failover_candidates(&missing, &token, "claude", &missing.sources[0])
            .iter()
            .map(|entry| entry.source.id.as_str())
            .collect();
        assert_eq!(ids, vec!["src_a"]);
    }
}
