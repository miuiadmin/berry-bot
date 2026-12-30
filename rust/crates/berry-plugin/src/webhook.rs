//! Tier 2 Signed Webhook Plugin Runtime (`berry-plugin`, Berry 2.1 `2.1-W2-03`).
//!
//! Security invariants:
//! - RFC 2104 HMAC-SHA256 signing (`X-Berry-Signature-256: sha256=<hex>`) over
//!   `"{timestamp_ms}.{body}"` with constant-time byte comparison and a 5-minute
//!   replay window.
//! - Strict `capabilities.net_egress` host allowlist enforcement — refuses any
//!   request whose destination host is not explicitly allowed in the resolved
//!   plugin manifest (blocks SSRF to cloud metadata / loopback / arbitrary hosts).

use sha2::{Digest, Sha256};

use crate::{PluginRuntime, ResolvedPlugin};

pub const HEADER_SIGNATURE: &str = "x-berry-signature-256";
pub const HEADER_TIMESTAMP: &str = "x-berry-timestamp";
pub const HEADER_DELIVERY_ID: &str = "x-berry-delivery-id";
pub const DEFAULT_REPLAY_WINDOW_MS: i64 = 5 * 60 * 1000;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum WebhookError {
    #[error("plugin `{0}` is not a Tier 2 signed-webhook plugin")]
    NotTier2(String),
    #[error("plugin `{0}` is missing webhook endpoint")]
    MissingEndpoint(String),
    #[error("webhook endpoint `{0}` has invalid URL or missing host")]
    InvalidEndpoint(String),
    #[error("webhook host `{host}` is not allowed by capabilities.netEgress for plugin `{id}`")]
    EgressDenied { id: String, host: String },
    #[error("webhook timestamp outside replay window")]
    TimestampOutOfWindow,
    #[error("webhook signature invalid")]
    InvalidSignature,
}

/// Pure RFC 2104 HMAC-SHA256 (`SHA256((K ^ opad) || SHA256((K ^ ipad) || msg))`).
pub fn hmac_sha256(secret: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if secret.len() > BLOCK_SIZE {
        let hashed = Sha256::digest(secret);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..secret.len()].copy_from_slice(secret);
    }
    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(message);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let out = outer.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Compute `sha256=<64-hex>` signature over `"{timestamp_ms}.{body}"`.
pub fn sign_webhook_payload(secret: &[u8], timestamp_ms: i64, body: &[u8]) -> String {
    let prefix = format!("{timestamp_ms}.");
    let mut payload = Vec::with_capacity(prefix.len() + body.len());
    payload.extend_from_slice(prefix.as_bytes());
    payload.extend_from_slice(body);
    let mac = hmac_sha256(secret, &payload);
    format!("sha256={}", hex::encode(mac))
}

/// Verify an incoming/outgoing `X-Berry-Signature-256` header in constant time
/// with replay-window enforcement.
pub fn verify_webhook_signature(
    secret: &[u8],
    timestamp_ms: i64,
    now_ms: i64,
    replay_window_ms: i64,
    body: &[u8],
    signature_header: &str,
) -> Result<(), WebhookError> {
    if now_ms.saturating_sub(timestamp_ms).abs() > replay_window_ms {
        return Err(WebhookError::TimestampOutOfWindow);
    }
    let expected = sign_webhook_payload(secret, timestamp_ms, body);
    if constant_time_eq(expected.as_bytes(), signature_header.trim().as_bytes()) {
        Ok(())
    } else {
        Err(WebhookError::InvalidSignature)
    }
}

/// Extract host (without port) from an `http://` or `https://` endpoint URL.
fn extract_host(url: &str) -> Option<String> {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let host = if let Some(bracketed) = authority.strip_prefix('[') {
        bracketed.split(']').next()?
    } else {
        authority.split(':').next()?
    };
    if host.is_empty() {
        None
    } else {
        Some(host.to_ascii_lowercase())
    }
}

/// Validate that a resolved Tier 2 webhook plugin has a well-formed endpoint
/// whose host is explicitly allowlisted in `capabilities.net_egress`.
pub fn validate_webhook_plugin(plugin: &ResolvedPlugin) -> Result<String, WebhookError> {
    if plugin.runtime != PluginRuntime::Tier2SignedWebhook {
        return Err(WebhookError::NotTier2(plugin.id.clone()));
    }
    let endpoint = plugin
        .endpoint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| WebhookError::MissingEndpoint(plugin.id.clone()))?;
    let host = extract_host(endpoint)
        .ok_or_else(|| WebhookError::InvalidEndpoint(endpoint.to_string()))?;
    let allowed = plugin
        .capabilities
        .net_egress
        .iter()
        .any(|entry| entry.trim().eq_ignore_ascii_case(&host));
    if !allowed {
        return Err(WebhookError::EgressDenied {
            id: plugin.id.clone(),
            host,
        });
    }
    Ok(endpoint.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{PluginCapabilities, PluginScope, PluginSlot};
    use serde_json::json;

    #[test]
    fn webhook_hmac_signs_verifies_and_rejects_tamper_or_replay() {
        let secret = b"feishu-signing-secret";
        let body = br#"{"event":"turn.ended","sessionId":"s1"}"#;
        let ts = 1_700_000_000_000i64;
        let sig = sign_webhook_payload(secret, ts, body);
        assert!(sig.starts_with("sha256="));
        assert_eq!(sig.len(), 7 + 64);

        // Fresh valid signature passes.
        assert_eq!(
            verify_webhook_signature(
                secret,
                ts,
                ts + 10_000,
                DEFAULT_REPLAY_WINDOW_MS,
                body,
                &sig
            ),
            Ok(())
        );
        // Tampered body fails.
        assert_eq!(
            verify_webhook_signature(
                secret,
                ts,
                ts + 10_000,
                DEFAULT_REPLAY_WINDOW_MS,
                br#"{"event":"turn.ended","sessionId":"s2"}"#,
                &sig,
            ),
            Err(WebhookError::InvalidSignature)
        );
        // Stale timestamp outside replay window fails.
        assert_eq!(
            verify_webhook_signature(
                secret,
                ts,
                ts + DEFAULT_REPLAY_WINDOW_MS + 1,
                DEFAULT_REPLAY_WINDOW_MS,
                body,
                &sig,
            ),
            Err(WebhookError::TimestampOutOfWindow)
        );
    }

    #[test]
    fn webhook_enforces_net_egress_host_allowlist() {
        let allowed_plugin = ResolvedPlugin {
            id: "notify-feishu".into(),
            slot: PluginSlot::NotifyChannel,
            runtime: PluginRuntime::Tier2SignedWebhook,
            scope: PluginScope::Hub,
            command: vec![],
            sha256: None,
            endpoint: Some("https://notify.internal.example/berry/feishu".into()),
            capabilities: PluginCapabilities {
                net_egress: vec!["notify.internal.example".into()],
                ..Default::default()
            },
            volatile_keys: vec![],
            config: json!({}),
            disabled: false,
        };
        assert_eq!(
            validate_webhook_plugin(&allowed_plugin),
            Ok("https://notify.internal.example/berry/feishu".into())
        );

        let mut ssrf_plugin = allowed_plugin.clone();
        ssrf_plugin.endpoint = Some("http://169.254.169.254/latest/meta-data".into());
        assert_eq!(
            validate_webhook_plugin(&ssrf_plugin),
            Err(WebhookError::EgressDenied {
                id: "notify-feishu".into(),
                host: "169.254.169.254".into(),
            })
        );
    }
}
