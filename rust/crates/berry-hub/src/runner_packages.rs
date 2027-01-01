//! Signed `tar.zst` runner package validation, manifest headers, Range
//! parsing and per-machine upgrade locking (`P12` / `2.2-W2-02`).

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

use axum::http::HeaderValue;
use base64::Engine as _;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::error::ApiError;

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
                .and_then(|files| files.get("berry-runner"))
                .ok_or_else(|| {
                    ApiError::bad_request(
                        "invalid_ota_manifest",
                        "manifest missing berry-runner file identity",
                    )
                })?;
            let runner_sha = file_sha(runner).ok_or_else(|| {
                ApiError::bad_request(
                    "invalid_ota_manifest",
                    "manifest berry-runner sha256 is invalid",
                )
            })?;
            let runner_size = file_size(runner).ok_or_else(|| {
                ApiError::bad_request(
                    "invalid_ota_manifest",
                    "manifest berry-runner size is invalid",
                )
            })?;
            let cli = payload
                .get("files")
                .and_then(|files| files.get("berry"))
                .ok_or_else(|| {
                    ApiError::bad_request(
                        "invalid_ota_manifest",
                        "manifest missing berry CLI file identity",
                    )
                })?;
            if file_sha(cli).is_none() || file_size(cli).is_none() {
                return Err(ApiError::bad_request(
                    "invalid_ota_manifest",
                    "manifest berry CLI sha256/size is invalid",
                ));
            }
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
    payload: Value,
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
    let envelope: Value = serde_json::from_str(&raw).map_err(|err| {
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
        })?;
    let signature = envelope
        .get("signature")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            ApiError::bad_request(
                "invalid_ota_manifest",
                "manifest envelope missing signature",
            )
        })?;
    let signature_bytes = base64::engine::general_purpose::STANDARD
        .decode(signature.trim().as_bytes())
        .map_err(|err| {
            ApiError::bad_request(
                "invalid_ota_manifest",
                format!("manifest signature base64 decode failed: {err}"),
            )
        })?;
    if signature_bytes.len() != 64 {
        return Err(ApiError::bad_request(
            "invalid_ota_manifest",
            "manifest Ed25519 signature must be 64 bytes",
        ));
    }
    let payload: Value = serde_json::from_str(payload_text).map_err(|err| {
        ApiError::bad_request(
            "invalid_ota_manifest",
            format!("manifest payload JSON is invalid: {err}"),
        )
    })?;
    Ok(DecodedEnvelope { raw, payload })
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
                    "berry-runner": {"sha256": "a".repeat(64), "size": 10},
                    "berry": {"sha256": "b".repeat(64), "size": 5}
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
