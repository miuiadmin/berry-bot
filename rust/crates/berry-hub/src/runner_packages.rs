//! Signed `tar.zst` runner package validation, manifest headers, Range
//! parsing and per-machine upgrade locking (`P12` / `2.2-W2-02`).

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

use axum::http::HeaderValue;
use base64::Engine as _;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::error::ApiError;

/// Embedded release Ed25519 public key (SPKI PEM), same anchor the runner ships.
pub const DEFAULT_OTA_PUBLIC_KEY_PEM: &str = include_str!("../../berry-runner/ota-public.pem");

const ED25519_SPKI_PREFIX: &[u8] = &[
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

/// Parse an Ed25519 SubjectPublicKeyInfo PEM into its 32 raw bytes.
pub fn parse_ota_public_key_pem(pem: &str) -> Result<[u8; 32], String> {
    let body: String = pem
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("-----"))
        .collect();
    let der = base64::engine::general_purpose::STANDARD
        .decode(body.as_bytes())
        .map_err(|err| format!("invalid PEM base64: {err}"))?;
    if der.len() != ED25519_SPKI_PREFIX.len() + 32 || !der.starts_with(ED25519_SPKI_PREFIX) {
        return Err("unexpected Ed25519 SPKI DER layout".to_string());
    }
    let mut raw = [0u8; 32];
    raw.copy_from_slice(&der[ED25519_SPKI_PREFIX.len()..]);
    Ok(raw)
}

/// Canonical Ed25519 public key fingerprint: lowercase hex SHA-256 of the
/// 44-byte SubjectPublicKeyInfo DER. The runner computes the same value for
/// `RunnerCapabilities.otaPubkeys`.
pub fn pubkey_fingerprint(key: &[u8; 32]) -> String {
    let mut der = [0u8; 44];
    der[..ED25519_SPKI_PREFIX.len()].copy_from_slice(ED25519_SPKI_PREFIX);
    der[ED25519_SPKI_PREFIX.len()..].copy_from_slice(key);
    hex::encode(Sha256::digest(der))
}

/// Fingerprint of an Ed25519 SPKI PEM public key.
pub fn pem_fingerprint(pem: &str) -> Result<String, String> {
    let key = parse_ota_public_key_pem(pem)?;
    Ok(pubkey_fingerprint(&key))
}

/// Normalize a declared fingerprint (accepts upper case and an optional
/// `sha256:` prefix) to the canonical lowercase 64-hex form.
pub fn normalize_ota_fingerprint(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let body = trimmed
        .strip_prefix("sha256:")
        .or_else(|| trimmed.strip_prefix("SHA256:"))
        .unwrap_or(trimmed);
    (body.len() == 64 && body.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| body.to_ascii_lowercase())
}

/// Fingerprint of the embedded legacy release key (`ota-public.pem`).
pub fn default_ota_public_key_fingerprint() -> String {
    parse_ota_public_key_pem(DEFAULT_OTA_PUBLIC_KEY_PEM)
        .map(|key| pubkey_fingerprint(&key))
        .unwrap_or_default()
}

/// Fingerprints of every parseable configured key, in configuration order and
/// deduplicated. The first entry is the legacy/primary key that runners
/// omitting `otaPubkeys` are assumed to carry.
pub fn configured_key_fingerprints(public_keys: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for pem in public_keys {
        if let Ok(fingerprint) = pem_fingerprint(pem)
            && !out.contains(&fingerprint)
        {
            out.push(fingerprint);
        }
    }
    out
}

/// Result of checking a stored/uploaded signed manifest against a key set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestVerification {
    /// Fingerprints of the parseable trusted keys supplied (config order).
    pub trusted_fingerprints: Vec<String>,
    /// Trusted keys that verified at least one signature in the envelope.
    pub matched_fingerprints: Vec<String>,
    /// Trusted key that verified the legacy `signature` field, if any (old
    /// runners only read this field).
    pub primary_signature_fingerprint: Option<String>,
    /// Fingerprints declared by the manifest payload's `otaPubkeys`, if any.
    pub declared_pubkeys: Vec<String>,
    /// Number of signatures in the envelope (legacy `signature` + `signatures`).
    pub signature_count: usize,
}

fn parse_declared_pubkeys(payload: &Value) -> Result<Vec<String>, ApiError> {
    let Some(raw) = payload.get("otaPubkeys") else {
        return Ok(Vec::new());
    };
    if raw.is_null() {
        return Ok(Vec::new());
    }
    let array = raw.as_array().ok_or_else(|| {
        ApiError::bad_request(
            "invalid_ota_manifest",
            "manifest payload otaPubkeys must be an array of fingerprints",
        )
    })?;
    let mut out = Vec::new();
    for entry in array {
        let fingerprint = entry
            .as_str()
            .and_then(normalize_ota_fingerprint)
            .ok_or_else(|| {
                ApiError::bad_request(
                    "invalid_ota_manifest",
                    "manifest payload otaPubkeys entries must be 64-hex key fingerprints",
                )
            })?;
        if !out.contains(&fingerprint) {
            out.push(fingerprint);
        }
    }
    Ok(out)
}

/// Verify a manifest envelope against configured Ed25519 keys and report
/// which key(s) matched plus any `otaPubkeys` declaration in the payload.
/// Empty key list preserves explicit test/opt-out verification (the envelope
/// is still structurally validated and its declaration audited).
pub fn verify_manifest_detailed(
    raw: &str,
    public_keys: &[String],
) -> Result<ManifestVerification, ApiError> {
    let envelope = parse_manifest_envelope(raw)?;
    let declared_pubkeys = parse_declared_pubkeys(&envelope.payload)?;
    let mut trusted: Vec<([u8; 32], String)> = Vec::new();
    for pem in public_keys {
        let Ok(key) = parse_ota_public_key_pem(pem) else {
            continue;
        };
        let fingerprint = pubkey_fingerprint(&key);
        if !trusted.iter().any(|(_, existing)| existing == &fingerprint) {
            trusted.push((key, fingerprint));
        }
    }
    let mut verification = ManifestVerification {
        trusted_fingerprints: trusted.iter().map(|(_, fp)| fp.clone()).collect(),
        matched_fingerprints: Vec::new(),
        primary_signature_fingerprint: None,
        declared_pubkeys,
        signature_count: envelope.signatures.len(),
    };
    if public_keys.is_empty() {
        return Ok(verification);
    }
    if trusted.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_ota_manifest",
            "no valid OTA Ed25519 public key is configured",
        ));
    }
    let payload_bytes = envelope.payload_text.as_bytes();
    for (key, fingerprint) in &trusted {
        let verifier =
            ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, key.as_slice());
        let mut matched = false;
        for (index, signature) in envelope.signatures.iter().enumerate() {
            if verifier.verify(payload_bytes, signature).is_ok() {
                matched = true;
                if index == 0 {
                    verification.primary_signature_fingerprint = Some(fingerprint.clone());
                }
            }
        }
        if matched && !verification.matched_fingerprints.contains(fingerprint) {
            verification.matched_fingerprints.push(fingerprint.clone());
        }
    }
    if verification.matched_fingerprints.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_ota_manifest",
            "manifest Ed25519 signature verification failed",
        ));
    }
    if !verification.declared_pubkeys.is_empty() {
        if let Some(primary) = &verification.primary_signature_fingerprint
            && !verification.declared_pubkeys.contains(primary)
        {
            return Err(ApiError::bad_request(
                "invalid_ota_manifest",
                "manifest payload otaPubkeys does not include its primary signing key",
            ));
        }
        if !verification
            .matched_fingerprints
            .iter()
            .any(|fingerprint| verification.declared_pubkeys.contains(fingerprint))
        {
            return Err(ApiError::bad_request(
                "invalid_ota_manifest",
                "manifest payload otaPubkeys declares none of the keys that signed it",
            ));
        }
    }
    Ok(verification)
}

/// Verify an uploaded manifest envelope against any configured Ed25519 key.
/// Empty key list preserves explicit test/opt-out behavior; production configs
/// default to the embedded release key.
pub fn verify_manifest_signature(raw: &str, public_keys: &[String]) -> Result<(), ApiError> {
    verify_manifest_detailed(raw, public_keys).map(|_| ())
}

/// Machine `runner.hello` declaration of verifiable OTA key fingerprints
/// (`capabilities.otaPubkeys`). `None` when the runner predates dual-key
/// rotation (omitted); `Some(list)` when it declared any (possibly empty).
pub fn declared_ota_pubkeys(capabilities: Option<&Value>) -> Option<Vec<String>> {
    let raw = capabilities?.get("otaPubkeys")?;
    let mut out = Vec::new();
    if let Some(array) = raw.as_array() {
        for entry in array {
            if let Some(fingerprint) = entry.as_str().and_then(normalize_ota_fingerprint)
                && !out.contains(&fingerprint)
            {
                out.push(fingerprint);
            }
        }
    }
    Some(out)
}

/// Check that a machine can verify the signed manifest of a stored build:
/// - a runner declaring `otaPubkeys` must declare at least one configured key
///   that verifies the manifest (legacy `signature` or `signatures` extras);
/// - an old runner omitting `otaPubkeys` only verifies the legacy `signature`
///   field with the legacy (first configured) key, so the manifest's primary
///   signature must match that key.
///
/// An empty configured key list preserves explicit test/opt-out semantics.
pub fn manifest_compatible_with_machine(
    raw: &str,
    public_keys: &[String],
    capabilities: Option<&Value>,
) -> Result<ManifestVerification, ApiError> {
    if public_keys.is_empty() {
        return verify_manifest_detailed(raw, public_keys);
    }
    let configured: Vec<(String, String)> = public_keys
        .iter()
        .filter_map(|pem| pem_fingerprint(pem).ok().map(|fp| (pem.clone(), fp)))
        .collect();
    if configured.is_empty() {
        return Err(ApiError::conflict(
            "build_signer_unsupported",
            "the hub has no valid OTA Ed25519 public key configured",
        ));
    }
    match declared_ota_pubkeys(capabilities) {
        Some(declared) => {
            let allowed: Vec<String> = configured
                .iter()
                .filter(|(_, fp)| declared.contains(fp))
                .map(|(pem, _)| pem.clone())
                .collect();
            if allowed.is_empty() {
                return Err(ApiError::conflict(
                    "build_signer_unsupported",
                    "the build's OTA signing key is not declared by the runner's otaPubkeys",
                ));
            }
            verify_manifest_detailed(raw, &allowed).map_err(|err| {
                ApiError::conflict(
                    "build_signer_unsupported",
                    format!(
                        "the build manifest does not verify with any key this runner declared in otaPubkeys: {}",
                        err.message
                    ),
                )
            })
        }
        None => {
            let legacy_pem = vec![configured[0].0.clone()];
            let verification = verify_manifest_detailed(raw, &legacy_pem).map_err(|err| {
                ApiError::conflict(
                    "build_signer_unsupported",
                    format!(
                        "this runner predates otaPubkeys and only verifies the legacy key; {}",
                        err.message
                    ),
                )
            })?;
            if verification.primary_signature_fingerprint.is_none() {
                return Err(ApiError::conflict(
                    "build_signer_unsupported",
                    "this runner predates otaPubkeys and only verifies the legacy `signature` field, which is not signed by the legacy key",
                ));
            }
            Ok(verification)
        }
    }
}

/// A parsed upload, before it is stored as a `runner_builds` row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedBuildUpload {
    pub package_format: Option<String>,
    pub runner_sha256: String,
    pub runner_size: i64,
    pub package_sha256: Option<String>,
    pub package_size: Option<i64>,
    pub ota_manifest: Option<String>,
}

/// Validate the uploaded build body (and its optional signed manifest header)
/// against the requested format and version.
pub fn plan_upload(
    bytes: &[u8],
    format: &str,
    manifest_header: Option<&HeaderValue>,
    version: &str,
) -> Result<PlannedBuildUpload, ApiError> {
    let digest = hex::encode(Sha256::digest(bytes));
    let envelope = manifest_header.map(decode_manifest).transpose()?;
    match format {
        "exe" => {
            if let Some(envelope) = &envelope {
                let payload = envelope.payload.as_object().ok_or_else(|| {
                    ApiError::bad_request("invalid_ota_manifest", "manifest payload must be object")
                })?;
                if payload.get("package").and_then(Value::as_str) == Some("tar.zst") {
                    return Err(ApiError::bad_request(
                        "invalid_ota_manifest",
                        "a raw executable build may not carry a tar.zst package manifest",
                    ));
                }
                require_payload_identity(payload, version, &digest, bytes.len() as u64)?;
            }
            Ok(PlannedBuildUpload {
                package_format: None,
                runner_sha256: digest,
                runner_size: bytes.len() as i64,
                package_sha256: None,
                package_size: None,
                ota_manifest: envelope.map(|envelope| envelope.raw),
            })
        }
        "tar.zst" => {
            const ZSTD_MAGIC: [u8; 4] = [0x28, 0xb5, 0x2f, 0xfd];
            if bytes.len() < 4 || bytes[..4] != ZSTD_MAGIC {
                return Err(ApiError::bad_request(
                    "invalid_ota_package",
                    "tar.zst package must begin with the zstd magic",
                ));
            }
            let envelope = envelope.ok_or_else(|| {
                ApiError::bad_request(
                    "invalid_ota_manifest",
                    "a tar.zst package requires X-Berry-Ota-Manifest",
                )
            })?;
            let payload = envelope.payload.as_object().ok_or_else(|| {
                ApiError::bad_request("invalid_ota_manifest", "manifest payload must be object")
            })?;
            if payload.get("package").and_then(Value::as_str) != Some("tar.zst") {
                return Err(ApiError::bad_request(
                    "invalid_ota_manifest",
                    "manifest payload package must be tar.zst",
                ));
            }
            require_payload_identity(payload, version, &digest, bytes.len() as u64)?;
            let runner = payload
                .get("files")
                .and_then(|files| files.get("berry-bot"))
                .ok_or_else(|| {
                    ApiError::bad_request(
                        "invalid_ota_manifest",
                        "manifest missing berry-bot file identity",
                    )
                })?;
            let runner_sha = file_sha(runner).ok_or_else(|| {
                ApiError::bad_request(
                    "invalid_ota_manifest",
                    "manifest berry-bot sha256 is invalid",
                )
            })?;
            let runner_size = file_size(runner).ok_or_else(|| {
                ApiError::bad_request("invalid_ota_manifest", "manifest berry-bot size is invalid")
            })?;
            Ok(PlannedBuildUpload {
                package_format: Some("tar.zst".to_string()),
                runner_sha256: runner_sha,
                runner_size,
                package_sha256: Some(digest),
                package_size: Some(bytes.len() as i64),
                ota_manifest: Some(envelope.raw),
            })
        }
        other => Err(ApiError::bad_request(
            "invalid_request",
            format!("unsupported build format `{other}` (expected exe or tar.zst)"),
        )),
    }
}

struct DecodedEnvelope {
    raw: String,
    payload_text: String,
    payload: Value,
    /// Legacy `signature` first, then any `signatures` array entries.
    signatures: Vec<Vec<u8>>,
}

fn decode_manifest(header: &HeaderValue) -> Result<DecodedEnvelope, ApiError> {
    const MAX_HEADER_BYTES: usize = 64 * 1024;
    let encoded = header.to_str().map_err(|_| {
        ApiError::bad_request(
            "invalid_ota_manifest",
            "X-Berry-Ota-Manifest is not valid ASCII",
        )
    })?;
    if encoded.len() > MAX_HEADER_BYTES {
        return Err(ApiError::bad_request(
            "invalid_ota_manifest",
            "X-Berry-Ota-Manifest is too large",
        ));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim().as_bytes())
        .map_err(|err| {
            ApiError::bad_request(
                "invalid_ota_manifest",
                format!("X-Berry-Ota-Manifest base64 decode failed: {err}"),
            )
        })?;
    if bytes.len() > 16 * 1024 {
        return Err(ApiError::bad_request(
            "invalid_ota_manifest",
            "OTA manifest exceeds 16 KiB",
        ));
    }
    let raw = String::from_utf8(bytes)
        .map_err(|_| ApiError::bad_request("invalid_ota_manifest", "manifest is not UTF-8"))?;
    parse_manifest_envelope(&raw)
}

fn decode_signature_bytes(raw: &str, label: &str) -> Result<Vec<u8>, ApiError> {
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(raw.trim().as_bytes())
        .map_err(|err| {
            ApiError::bad_request(
                "invalid_ota_manifest",
                format!("manifest {label} base64 decode failed: {err}"),
            )
        })?;
    if decoded.len() != 64 {
        return Err(ApiError::bad_request(
            "invalid_ota_manifest",
            format!("manifest Ed25519 {label} must be 64 bytes"),
        ));
    }
    Ok(decoded)
}

fn parse_manifest_envelope(raw: &str) -> Result<DecodedEnvelope, ApiError> {
    let envelope: Value = serde_json::from_str(raw).map_err(|err| {
        ApiError::bad_request(
            "invalid_ota_manifest",
            format!("manifest JSON envelope is invalid: {err}"),
        )
    })?;
    let payload_text = envelope
        .get("payload")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            ApiError::bad_request("invalid_ota_manifest", "manifest envelope missing payload")
        })?
        .to_string();
    let signature = envelope
        .get("signature")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            ApiError::bad_request(
                "invalid_ota_manifest",
                "manifest envelope missing signature",
            )
        })?;
    let mut signatures = vec![decode_signature_bytes(signature, "signature")?];
    if let Some(extra) = envelope.get("signatures")
        && !extra.is_null()
    {
        let array = extra.as_array().ok_or_else(|| {
            ApiError::bad_request(
                "invalid_ota_manifest",
                "manifest envelope signatures must be an array",
            )
        })?;
        for entry in array {
            let signature = entry.as_str().ok_or_else(|| {
                ApiError::bad_request(
                    "invalid_ota_manifest",
                    "manifest envelope signatures entries must be base64 strings",
                )
            })?;
            signatures.push(decode_signature_bytes(signature, "signature")?);
        }
    }
    let payload: Value = serde_json::from_str(&payload_text).map_err(|err| {
        ApiError::bad_request(
            "invalid_ota_manifest",
            format!("manifest payload JSON is invalid: {err}"),
        )
    })?;
    Ok(DecodedEnvelope {
        raw: raw.to_string(),
        payload_text,
        payload,
        signatures,
    })
}

fn require_payload_identity(
    payload: &serde_json::Map<String, Value>,
    version: &str,
    digest: &str,
    size: u64,
) -> Result<(), ApiError> {
    let payload_version = payload.get("version").and_then(Value::as_str).unwrap_or("");
    if payload_version != version {
        return Err(ApiError::bad_request(
            "invalid_ota_manifest",
            format!(
                "manifest version `{payload_version}` does not match upload version `{version}`"
            ),
        ));
    }
    let payload_sha = payload
        .get("sha256")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if payload_sha != digest {
        return Err(ApiError::bad_request(
            "invalid_ota_manifest",
            "manifest sha256 does not match the uploaded bytes",
        ));
    }
    let payload_size = payload.get("size").and_then(Value::as_u64).unwrap_or(0);
    if payload_size != size {
        return Err(ApiError::bad_request(
            "invalid_ota_manifest",
            "manifest size does not match the uploaded bytes",
        ));
    }
    Ok(())
}

fn file_sha(value: &Value) -> Option<String> {
    let sha = value.get("sha256")?.as_str()?.trim();
    (sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| sha.to_ascii_lowercase())
}

fn file_size(value: &Value) -> Option<i64> {
    let size = value.get("size")?.as_u64()?;
    (size > 0 && size <= i64::MAX as u64).then_some(size as i64)
}

/// Encode a stored raw manifest envelope for the `X-Berry-Ota-Manifest` header.
pub fn manifest_header(raw: &str) -> Option<HeaderValue> {
    let encoded = base64::engine::general_purpose::STANDARD.encode(raw.as_bytes());
    HeaderValue::from_str(&encoded).ok()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ByteRange {
    Full,
    Partial { start: usize, end: usize },
    Unsatisfiable,
}

/// Parse one HTTP `Range` header (`bytes=start-end`, `start-`, `-suffix`).
pub fn parse_range(header: Option<&HeaderValue>, total: usize) -> ByteRange {
    let Some(header) = header else {
        return ByteRange::Full;
    };
    let Ok(raw) = header.to_str() else {
        return ByteRange::Full;
    };
    let Some(spec) = raw.trim().strip_prefix("bytes=") else {
        return ByteRange::Full;
    };
    if spec.contains(',') || total == 0 {
        return ByteRange::Full;
    }
    let Some((start_raw, end_raw)) = spec.split_once('-') else {
        return ByteRange::Full;
    };
    let start_raw = start_raw.trim();
    let end_raw = end_raw.trim();
    if start_raw.is_empty() {
        let Ok(suffix) = end_raw.parse::<usize>() else {
            return ByteRange::Full;
        };
        if suffix == 0 {
            return ByteRange::Unsatisfiable;
        }
        let start = total.saturating_sub(suffix);
        return ByteRange::Partial {
            start,
            end: total - 1,
        };
    }
    let Ok(start) = start_raw.parse::<usize>() else {
        return ByteRange::Full;
    };
    if start >= total {
        return ByteRange::Unsatisfiable;
    }
    let end = if end_raw.is_empty() {
        total - 1
    } else {
        let Ok(end) = end_raw.parse::<usize>() else {
            return ByteRange::Full;
        };
        if end < start {
            return ByteRange::Unsatisfiable;
        }
        end.min(total - 1)
    };
    ByteRange::Partial { start, end }
}

/// One in-flight upgrade per machine: a second admin request while one is
/// waiting for the runner answers 409 `upgrade_in_progress`.
pub struct MachineUpgradeGuard {
    machine_id: String,
}

impl Drop for MachineUpgradeGuard {
    fn drop(&mut self) {
        let mut guard = upgrade_locks()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.remove(&self.machine_id);
    }
}

fn upgrade_locks() -> &'static Mutex<HashSet<String>> {
    static LOCKS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashSet::new()))
}

pub fn begin_machine_upgrade(machine_id: &str) -> Option<MachineUpgradeGuard> {
    let mut guard = upgrade_locks()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if !guard.insert(machine_id.to_string()) {
        return None;
    }
    Some(MachineUpgradeGuard {
        machine_id: machine_id.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn envelope(payload: Value, signature_len: usize) -> String {
        let sig = base64::engine::general_purpose::STANDARD.encode(vec![7u8; signature_len]);
        let raw = serde_json::json!({
            "payload": payload.to_string(),
            "signature": sig,
        })
        .to_string();
        base64::engine::general_purpose::STANDARD.encode(raw.as_bytes())
    }

    #[test]
    fn verifies_ed25519_manifest_signature_and_rejects_tamper() {
        use ring::rand::SystemRandom;
        use ring::signature::{Ed25519KeyPair, KeyPair};
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("keypair");
        let keypair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("pkcs8");
        let payload = "{\"version\":\"v1\",\"sha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"size\":1}";
        let signature = keypair.sign(payload.as_bytes());
        let raw = serde_json::json!({
            "payload": payload,
            "signature": base64::engine::general_purpose::STANDARD.encode(signature.as_ref()),
        })
        .to_string();
        let spki = [
            &[
                0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
            ][..],
            keypair.public_key().as_ref(),
        ]
        .concat();
        let pem = format!(
            "-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n",
            base64::engine::general_purpose::STANDARD.encode(spki)
        );
        assert!(verify_manifest_signature(&raw, std::slice::from_ref(&pem)).is_ok());
        let tampered = raw.replace("v1", "v2");
        assert!(verify_manifest_signature(&tampered, std::slice::from_ref(&pem)).is_err());
        let other = [0x24u8; 32];
        let other_pem = format!(
            "-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n",
            base64::engine::general_purpose::STANDARD.encode(
                [
                    &[
                        0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00
                    ][..],
                    other.as_slice()
                ]
                .concat()
            )
        );
        assert!(verify_manifest_signature(&raw, &[other_pem]).is_err());
    }

    #[test]
    fn validates_raw_and_tar_zst_manifests_against_upload_bytes() {
        let body = vec![1u8, 2, 3, 4];
        let sha = hex::encode(Sha256::digest(&body));
        let raw_header = envelope(
            serde_json::json!({
                "version": "v1", "sha256": sha, "size": body.len()
            }),
            64,
        );
        let header = HeaderValue::from_str(&raw_header).unwrap();
        let planned = plan_upload(&body, "exe", Some(&header), "v1").unwrap();
        assert_eq!(planned.runner_sha256, sha);
        assert!(planned.package_format.is_none());
        assert!(planned.ota_manifest.is_some());

        let package_body = vec![0x28, 0xb5, 0x2f, 0xfd, 9, 9];
        let package_sha = hex::encode(Sha256::digest(&package_body));
        let package_header = envelope(
            serde_json::json!({
                "version": "v2",
                "sha256": package_sha,
                "size": package_body.len(),
                "package": "tar.zst",
                "files": {
                    "berry-bot": {"sha256": "a".repeat(64), "size": 10}
                }
            }),
            64,
        );
        let package_header = HeaderValue::from_str(&package_header).unwrap();
        let planned = plan_upload(&package_body, "tar.zst", Some(&package_header), "v2").unwrap();
        assert_eq!(planned.package_format.as_deref(), Some("tar.zst"));
        assert_eq!(planned.runner_sha256, "a".repeat(64));
        assert_eq!(planned.runner_size, 10);
        assert_eq!(
            planned.package_sha256.as_deref(),
            Some(package_sha.as_str())
        );
        assert!(plan_upload(&package_body, "tar.zst", None, "v2").is_err());
    }

    fn keypair_fixture() -> (ring::signature::Ed25519KeyPair, String, String) {
        use ring::rand::SystemRandom;
        use ring::signature::{Ed25519KeyPair, KeyPair};
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("keypair");
        let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("pkcs8");
        let mut key = [0u8; 32];
        key.copy_from_slice(pair.public_key().as_ref());
        let pem = format!(
            "-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n",
            base64::engine::general_purpose::STANDARD
                .encode([ED25519_SPKI_PREFIX, key.as_slice()].concat())
        );
        let fingerprint = pubkey_fingerprint(&key);
        (pair, pem, fingerprint)
    }

    fn signed_raw(
        primary: &ring::signature::Ed25519KeyPair,
        additional: &[&ring::signature::Ed25519KeyPair],
        payload: &str,
    ) -> String {
        let signature = primary.sign(payload.as_bytes());
        let mut envelope = serde_json::json!({
            "payload": payload,
            "signature": base64::engine::general_purpose::STANDARD.encode(signature.as_ref()),
        });
        if !additional.is_empty() {
            let extra: Vec<String> = additional
                .iter()
                .map(|pair| {
                    base64::engine::general_purpose::STANDARD
                        .encode(pair.sign(payload.as_bytes()).as_ref())
                })
                .collect();
            envelope["signatures"] = serde_json::json!(extra);
        }
        envelope.to_string()
    }

    #[test]
    fn dual_key_verification_fingerprints_and_declaration_checks() {
        let (old_pair, old_pem, old_fp) = keypair_fixture();
        let (new_pair, new_pem, new_fp) = keypair_fixture();
        assert_eq!(old_fp.len(), 64);
        assert_ne!(old_fp, new_fp);
        assert_eq!(pem_fingerprint(&old_pem).unwrap(), old_fp);
        assert_eq!(
            normalize_ota_fingerprint(&format!("sha256:{}", new_fp.to_uppercase())).unwrap(),
            new_fp
        );
        assert_eq!(
            configured_key_fingerprints(&[old_pem.clone(), new_pem.clone(), old_pem.clone()]),
            vec![old_fp.clone(), new_fp.clone()]
        );
        let default_fp = default_ota_public_key_fingerprint();
        assert_eq!(default_fp.len(), 64);

        let payload = serde_json::json!({
            "version": "v2",
            "sha256": "a".repeat(64),
            "size": 10,
            "otaPubkeys": [old_fp, new_fp],
        })
        .to_string();
        // Dual-signed: primary `signature` old key, `signatures` new key.
        let dual = signed_raw(&old_pair, &[&new_pair], &payload);
        let keys = vec![old_pem.clone(), new_pem.clone()];
        let detailed = verify_manifest_detailed(&dual, &keys).expect("dual signed verifies");
        assert_eq!(detailed.signature_count, 2);
        assert_eq!(
            detailed.primary_signature_fingerprint.as_deref(),
            Some(old_fp.as_str())
        );
        assert_eq!(
            detailed.matched_fingerprints,
            vec![old_fp.clone(), new_fp.clone()]
        );
        assert_eq!(
            detailed.declared_pubkeys,
            vec![old_fp.clone(), new_fp.clone()]
        );
        // Old runner (no declaration): legacy signature under first key passes.
        let caps_old = serde_json::json!({"otaTarZstd": true});
        assert!(manifest_compatible_with_machine(&dual, &keys, Some(&caps_old)).is_ok());
        // New runner declaring only the new key passes via `signatures`.
        let caps_new = serde_json::json!({"otaTarZstd": true, "otaPubkeys": [new_fp]});
        assert!(manifest_compatible_with_machine(&dual, &keys, Some(&caps_new)).is_ok());
        // Runner declaring neither key is refused.
        let caps_unknown = serde_json::json!({
            "otaPubkeys": ["f".repeat(64)]
        });
        let refused = manifest_compatible_with_machine(&dual, &keys, Some(&caps_unknown))
            .expect_err("undeclared key must be refused");
        assert_eq!(refused.code, "build_signer_unsupported");

        // Manifest signed only by the new key in `signature`: old runner
        // without otaPubkeys cannot verify it and must be refused; new runner
        // declaring the new fingerprint accepts it.
        let new_only_payload = serde_json::json!({
            "version": "v2",
            "sha256": "a".repeat(64),
            "size": 10,
            "otaPubkeys": [new_fp],
        })
        .to_string();
        let new_only = signed_raw(&new_pair, &[], &new_only_payload);
        let refused = manifest_compatible_with_machine(&new_only, &keys, Some(&caps_old))
            .expect_err("old runner cannot verify a new-key-only manifest");
        assert_eq!(refused.code, "build_signer_unsupported");
        assert!(manifest_compatible_with_machine(&new_only, &keys, Some(&caps_new)).is_ok());

        // Declaration mismatch: payload declares only the old key yet the
        // primary signature is by the new key -> rejected.
        let bad_decl = serde_json::json!({
            "version": "v2",
            "sha256": "a".repeat(64),
            "size": 10,
            "otaPubkeys": [old_fp],
        })
        .to_string();
        let bad = signed_raw(&new_pair, &[], &bad_decl);
        assert!(verify_manifest_detailed(&bad, &keys).is_err());
        // Malformed declaration entry rejected.
        let bad_fp = serde_json::json!({
            "version": "v2",
            "sha256": "a".repeat(64),
            "size": 10,
            "otaPubkeys": ["not-a-fingerprint"],
        })
        .to_string();
        let bad = signed_raw(&old_pair, &[], &bad_fp);
        assert!(verify_manifest_detailed(&bad, &keys).is_err());
        // Tampered payload fails both keys.
        let tampered = dual.replace("v2", "v3");
        assert!(verify_manifest_detailed(&tampered, &keys).is_err());

        // Legacy manifest without any `otaPubkeys` declaration signed by the
        // old key still verifies for old and new runners alike.
        let legacy_payload = serde_json::json!({
            "version": "v2",
            "sha256": "a".repeat(64),
            "size": 10,
        })
        .to_string();
        let legacy = signed_raw(&old_pair, &[], &legacy_payload);
        let legacy_verification =
            verify_manifest_detailed(&legacy, &keys).expect("legacy manifest");
        assert!(legacy_verification.declared_pubkeys.is_empty());
        assert!(
            manifest_compatible_with_machine(&legacy, &keys, Some(&caps_old)).is_ok(),
            "old runner accepts legacy signed manifest"
        );
        // A runner declaring only the new key cannot verify an old-key-only
        // legacy manifest and is refused before dispatch.
        let refused = manifest_compatible_with_machine(&legacy, &keys, Some(&caps_new))
            .expect_err("new-key-only runner cannot verify old-only manifest");
        assert_eq!(refused.code, "build_signer_unsupported");
    }

    #[test]
    fn parses_single_byte_ranges() {
        let h = |v: &str| HeaderValue::from_str(v).unwrap();
        assert_eq!(
            parse_range(Some(&h("bytes=2-4")), 10),
            ByteRange::Partial { start: 2, end: 4 }
        );
        assert_eq!(
            parse_range(Some(&h("bytes=5-")), 10),
            ByteRange::Partial { start: 5, end: 9 }
        );
        assert_eq!(
            parse_range(Some(&h("bytes=-3")), 10),
            ByteRange::Partial { start: 7, end: 9 }
        );
        assert_eq!(
            parse_range(Some(&h("bytes=99-")), 10),
            ByteRange::Unsatisfiable
        );
        assert_eq!(parse_range(None, 10), ByteRange::Full);
    }
}
