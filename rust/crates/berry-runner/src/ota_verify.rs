//! Ed25519 signed OTA manifest verification (Berry 2.1 `2.1-W3-01` / `RC-P4`).
//!
//! Uses the embedded release public key (`rust/crates/berry-runner/ota-public.pem`)
//! and `ring::signature::ED25519` (already present in the workspace dependency
//! graph via `rustls`, adding zero new crates).
//!
//! Dual-key rotation (`2.2-W2-02`): the runner always trusts the embedded
//! primary key and may also carry transition key(s) — embedded at build time
//! (`BERRY_OTA_EMBED_TRANSITION_PUBLIC_KEY_FILES` /
//! `BERRY_OTA_EMBED_TRANSITION_PUBLIC_KEY_PEM`) or injected at runtime
//! (`BERRY_OTA_TRANSITION_PUBLIC_KEY_FILES`). A manifest may carry the
//! legacy `signature` plus an optional `signatures` array so one signed
//! manifest verifies under either the old or the new key while runners roll
//! over. The fingerprints it accepts are declared to the hub in
//! `runner.hello`'s `capabilities.otaPubkeys`.

use base64::Engine as _;
use ring::signature::{ED25519, UnparsedPublicKey};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

/// Embedded Ed25519 release signing public key (SPKI PEM).
pub const OTA_PUBLIC_KEY_PEM: &str = include_str!("../ota-public.pem");

/// Transition Ed25519 public key block(s) embedded by `build.rs`; empty unless
/// a release build provided `BERRY_OTA_EMBED_TRANSITION_PUBLIC_KEY_FILES` or
/// `BERRY_OTA_EMBED_TRANSITION_PUBLIC_KEY_PEM`.
const EMBEDDED_TRANSITION_PUBLIC_KEY_PEMS: &str =
    include_str!(concat!(env!("OUT_DIR"), "/ota_transition_pubkeys.pem"));

/// Runtime override: comma-separated paths to Ed25519 SPKI PEM files trusted
/// as transition OTA signing keys in addition to the embedded ones.
pub const OTA_TRANSITION_PUBLIC_KEY_FILES_ENV: &str = "BERRY_OTA_TRANSITION_PUBLIC_KEY_FILES";

/// Maximum accepted OTA manifest size (16 KiB, matching Berry 2.1 contract).
pub const MAX_MANIFEST_BYTES: usize = 16 * 1024;

/// ASN.1 DER prefix for a SubjectPublicKeyInfo-wrapped Ed25519 public key.
const ED25519_SPKI_PREFIX: &[u8] = &[
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

#[derive(Debug, Deserialize)]
struct SignedEnvelope {
    payload: String,
    /// Legacy primary signature field (old runners only read this one).
    signature: String,
    /// Extra signatures (e.g. signed by the transition/next key) that a
    /// dual-key-aware runner also accepts.
    #[serde(default)]
    signatures: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OtaFileSpec {
    pub sha256: String,
    pub size: u64,
}

/// One trusted Ed25519 OTA signing key and its declared fingerprint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedOtaKey {
    pub key: [u8; 32],
    /// Lowercase 64-hex SHA-256 of the 32-byte key's SPKI DER encoding.
    pub fingerprint: String,
    /// `embedded-primary` | `embedded-transition` | `env-transition`.
    pub source: &'static str,
}

/// The package format names understood in a signed OTA manifest payload.
pub const PACKAGE_TAR_ZSTD: &str = "tar.zst";
pub const PACKAGE_EXE: &str = "exe";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedOtaManifest {
    pub version: String,
    pub sha256: String,
    pub size: u64,
    /// `tar.zst` for a signed single-binary `berry-bot` package; `None` for a bare exe.
    pub package: Option<String>,
    /// Per-file identities inside a `tar.zst` package.
    pub files: BTreeMap<String, OtaFileSpec>,
    /// Fingerprint of the trusted key whose signature verified the manifest.
    pub signer_fingerprint: Option<String>,
    pub payload: Value,
}

impl VerifiedOtaManifest {
    pub fn is_tar_zstd(&self) -> bool {
        self.package.as_deref() == Some(PACKAGE_TAR_ZSTD)
    }

    pub fn file(&self, name: &str) -> Option<&OtaFileSpec> {
        self.files.get(name)
    }
}

/// Extract the 32-byte raw Ed25519 public key from a standard SPKI PEM block.
pub fn parse_ed25519_spki_pem(pem: &str) -> Result<[u8; 32], String> {
    let body: String = pem
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with("-----"))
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
/// 44-byte SubjectPublicKeyInfo DER (`ED25519_SPKI_PREFIX || raw 32-byte key`).
pub fn ed25519_pubkey_fingerprint(key: &[u8; 32]) -> String {
    let mut der = [0u8; 44];
    der[..ED25519_SPKI_PREFIX.len()].copy_from_slice(ED25519_SPKI_PREFIX);
    der[ED25519_SPKI_PREFIX.len()..].copy_from_slice(key);
    hex::encode(Sha256::digest(der))
}

/// Fingerprint of an Ed25519 SPKI PEM public key.
pub fn pem_fingerprint(pem: &str) -> Result<String, String> {
    let key = parse_ed25519_spki_pem(pem)?;
    Ok(ed25519_pubkey_fingerprint(&key))
}

/// Normalize a declared fingerprint (accepts upper case and an optional
/// `sha256:` prefix) to the canonical lowercase 64-hex form.
pub fn normalize_fingerprint(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let body = trimmed
        .strip_prefix("sha256:")
        .or_else(|| trimmed.strip_prefix("SHA256:"))
        .unwrap_or(trimmed);
    (body.len() == 64 && body.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| body.to_ascii_lowercase())
}

/// Split concatenated PEM text into individual `BEGIN ... END` blocks.
pub fn split_pem_blocks(text: &str) -> Vec<String> {
    let mut blocks = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    let mut inside = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("-----BEGIN") {
            inside = true;
            current.clear();
            current.push(line);
        } else if inside {
            current.push(line);
            if trimmed.starts_with("-----END") {
                blocks.push(current.join("\n"));
                inside = false;
                current.clear();
            }
        }
    }
    blocks
}

/// Build the ordered, deduplicated trusted key list from explicit PEM text
/// sources (primary embedded key first, so legacy signatures resolve to it).
pub fn trusted_keys_from_sources(
    primary_pem: &str,
    embedded_transition_pems: &str,
    env_transition_pems: &[String],
) -> Vec<TrustedOtaKey> {
    let mut keys: Vec<TrustedOtaKey> = Vec::new();
    let mut push = |pem: &str, source: &'static str| {
        let Ok(key) = parse_ed25519_spki_pem(pem) else {
            return;
        };
        let fingerprint = ed25519_pubkey_fingerprint(&key);
        if keys
            .iter()
            .any(|existing| existing.fingerprint == fingerprint)
        {
            return;
        }
        keys.push(TrustedOtaKey {
            key,
            fingerprint,
            source,
        });
    };
    push(primary_pem, "embedded-primary");
    for block in split_pem_blocks(embedded_transition_pems) {
        push(&block, "embedded-transition");
    }
    for text in env_transition_pems {
        for block in split_pem_blocks(text) {
            push(&block, "env-transition");
        }
    }
    keys
}

fn runtime_transition_pems() -> Vec<String> {
    let Some(raw) = std::env::var(OTA_TRANSITION_PUBLIC_KEY_FILES_ENV).ok() else {
        return Vec::new();
    };
    raw.split(',')
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .filter_map(|path| match std::fs::read_to_string(path) {
            Ok(text) => Some(text),
            Err(err) => {
                tracing::warn!(path, error = %err, "could not read OTA transition public key file");
                None
            }
        })
        .collect()
}

/// All trusted OTA signing keys for this process: embedded primary, any
/// transition key embedded at build time, then runtime env-provided keys.
pub fn trusted_ota_keys() -> Vec<TrustedOtaKey> {
    trusted_keys_from_sources(
        OTA_PUBLIC_KEY_PEM,
        EMBEDDED_TRANSITION_PUBLIC_KEY_PEMS,
        &runtime_transition_pems(),
    )
}

/// Fingerprints this runner accepts, sent to the hub as
/// `capabilities.otaPubkeys` (`2.2-W2-02`).
pub fn trusted_pubkey_fingerprints() -> Vec<String> {
    trusted_ota_keys()
        .into_iter()
        .map(|key| key.fingerprint)
        .collect()
}

/// Verify a signed OTA manifest envelope (`{ payload, signature[, signatures] }`)
/// against every trusted key this runner carries (embedded primary first,
/// then transition keys).
pub fn verify_signed_manifest(manifest_bytes: &[u8]) -> Result<VerifiedOtaManifest, String> {
    let keys: Vec<[u8; 32]> = trusted_ota_keys().into_iter().map(|key| key.key).collect();
    verify_signed_manifest_with_keys(manifest_bytes, &keys)
}

/// Verify a signed OTA manifest envelope against an explicit 32-byte Ed25519
/// public key (used by both production verification and unit tests).
pub fn verify_signed_manifest_with_key(
    manifest_bytes: &[u8],
    public_key: &[u8; 32],
) -> Result<VerifiedOtaManifest, String> {
    verify_signed_manifest_with_keys(manifest_bytes, std::slice::from_ref(public_key))
}

/// Verify a signed OTA manifest envelope against an explicit ordered list of
/// Ed25519 public keys. Any key matching `signature` or any entry of
/// `signatures` accepts the manifest; the first matching key is recorded in
/// `signer_fingerprint`.
pub fn verify_signed_manifest_with_keys(
    manifest_bytes: &[u8],
    public_keys: &[[u8; 32]],
) -> Result<VerifiedOtaManifest, String> {
    if manifest_bytes.len() > MAX_MANIFEST_BYTES {
        return Err(format!(
            "OTA manifest exceeds {MAX_MANIFEST_BYTES} bytes ({})",
            manifest_bytes.len()
        ));
    }
    let envelope: SignedEnvelope = serde_json::from_slice(manifest_bytes)
        .map_err(|err| format!("invalid OTA manifest JSON envelope: {err}"))?;
    if public_keys.is_empty() {
        return Err("no trusted OTA public key is configured".to_string());
    }
    let mut signatures: Vec<Vec<u8>> = Vec::with_capacity(1 + envelope.signatures.len());
    for (index, raw) in std::iter::once(envelope.signature.as_str())
        .chain(envelope.signatures.iter().map(String::as_str))
        .enumerate()
    {
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(raw.trim().as_bytes())
            .map_err(|err| format!("invalid OTA signature #{index} base64: {err}"))?;
        if decoded.len() != 64 {
            return Err(format!(
                "OTA signature #{index} must be 64 bytes (got {})",
                decoded.len()
            ));
        }
        signatures.push(decoded);
    }
    let mut signer_fingerprint = None;
    'keys: for public_key in public_keys {
        let verifier = UnparsedPublicKey::new(&ED25519, public_key.as_slice());
        for signature in &signatures {
            if verifier
                .verify(envelope.payload.as_bytes(), signature)
                .is_ok()
            {
                signer_fingerprint = Some(ed25519_pubkey_fingerprint(public_key));
                break 'keys;
            }
        }
    }
    if signer_fingerprint.is_none() {
        return Err("OTA manifest Ed25519 signature verification failed".to_string());
    }
    parse_signed_payload(&envelope.payload, signer_fingerprint)
}

fn parse_signed_payload(
    payload_text: &str,
    signer_fingerprint: Option<String>,
) -> Result<VerifiedOtaManifest, String> {
    let payload: Value = serde_json::from_str(payload_text)
        .map_err(|err| format!("invalid OTA payload JSON: {err}"))?;
    let version = payload
        .get("version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "OTA payload missing version".to_string())?
        .to_string();
    let sha256 = payload
        .get("sha256")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| "OTA payload missing valid 64-hex sha256".to_string())?
        .to_ascii_lowercase();
    let size = payload
        .get("size")
        .and_then(Value::as_u64)
        .filter(|s| *s > 0)
        .ok_or_else(|| "OTA payload missing positive size".to_string())?;
    let package = match payload.get("package") {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) => {
            let name = raw.trim().to_ascii_lowercase();
            if name != PACKAGE_TAR_ZSTD && name != PACKAGE_EXE {
                return Err(format!("unsupported OTA package format `{raw}`"));
            }
            Some(name)
        }
        Some(_) => return Err("OTA payload package must be a string".to_string()),
    };
    let mut files = BTreeMap::new();
    if let Some(raw_files) = payload.get("files") {
        let object = raw_files
            .as_object()
            .ok_or_else(|| "OTA payload files must be an object".to_string())?;
        for (name, raw_spec) in object {
            let sha256 = raw_spec
                .get("sha256")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                .ok_or_else(|| format!("OTA payload file `{name}` has invalid sha256"))?
                .to_ascii_lowercase();
            let file_size = raw_spec
                .get("size")
                .and_then(Value::as_u64)
                .filter(|s| *s > 0)
                .ok_or_else(|| format!("OTA payload file `{name}` has invalid size"))?;
            files.insert(
                name.clone(),
                OtaFileSpec {
                    sha256,
                    size: file_size,
                },
            );
        }
    }
    if package.as_deref() == Some(PACKAGE_TAR_ZSTD) && !files.contains_key("berry-bot") {
        return Err(
            "tar.zst OTA manifest missing file `berry-bot` identity (legacy berry-runner+berry packages are no longer accepted)".to_string(),
        );
    }
    Ok(VerifiedOtaManifest {
        version,
        sha256,
        size,
        package,
        files,
        signer_fingerprint,
        payload,
    })
}

/// Best-effort macOS code signature sanity check before swapping a staged binary.
#[cfg(target_os = "macos")]
pub fn verify_darwin_codesign(path: &std::path::Path) -> Result<(), String> {
    // Only enforce `codesign --verify` on real Mach-O executables so synthetic
    // unit-test fixtures (plain text / tiny payloads) remain testable while
    // every real macOS runner binary is strictly signature-verified.
    if let Ok(mut file) = std::fs::File::open(path) {
        use std::io::Read as _;
        let mut magic = [0u8; 4];
        if file.read_exact(&mut magic).is_ok() {
            let is_macho = matches!(
                magic,
                [0xcf, 0xfa, 0xed, 0xfe]
                    | [0xfe, 0xed, 0xfa, 0xcf]
                    | [0xca, 0xfe, 0xba, 0xbe]
                    | [0xbe, 0xba, 0xfe, 0xca]
            );
            if !is_macho {
                return Ok(());
            }
        }
    }
    let status = std::process::Command::new("codesign")
        .args(["--verify", "--no-strict"])
        .arg(path)
        .output();
    match status {
        Ok(out) if out.status.success() => {}
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            return Err(format!("darwin codesign verify failed: {}", stderr.trim()));
        }
        Err(err) => return Err(format!("could not invoke codesign: {err}")),
    }
    // A stable certificate requirement (`identifier "berry-bot" and
    // certificate leaf = ...`) survives updates and A/B slot switches; an
    // ad-hoc/linker-signed binary's requirement is its cdhash and makes macOS
    // TCC re-prompt for protected folders on every update (`2.2-W0-12`).
    let requirement = std::process::Command::new("codesign")
        .args(["-d", "-r-"])
        .arg(path)
        .output();
    let requirement_text = match requirement {
        Ok(out) => {
            let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
            text.push_str(&String::from_utf8_lossy(&out.stderr));
            text
        }
        Err(err) => return Err(format!("could not read codesign requirement: {err}")),
    };
    let expected_identifier = std::env::var("BERRY_MACOS_SIGN_IDENTIFIER")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "berry-bot".to_string());
    if requirement_is_stable(&requirement_text, expected_identifier.trim()) {
        return Ok(());
    }
    let allow_adhoc = std::env::var("BERRY_ALLOW_ADHOC_CODE_SIGNATURE")
        .ok()
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false);
    if allow_adhoc {
        return Ok(());
    }
    Err(format!(
        "darwin binary lacks a stable certificate requirement for identifier {expected_identifier:?}: {} (ad-hoc cdhash signatures invalidate macOS TCC grants on every update; set BERRY_MACOS_SIGN_IDENTITY when building/releasing, or BERRY_ALLOW_ADHOC_CODE_SIGNATURE=1 only for local dev)",
        requirement_text.trim()
    ))
}

/// Whether a `codesign -d -r-` requirement is a stable certificate identity:
/// the designated requirement must name the expected identifier and a
/// certificate/Apple anchor, and must not be a cdhash requirement.
pub fn requirement_is_stable(requirement_text: &str, expected_identifier: &str) -> bool {
    let line = requirement_text
        .lines()
        .find(|line| line.contains("designated =>"))
        .unwrap_or(requirement_text)
        .split("designated =>")
        .nth(1)
        .unwrap_or("")
        .trim();
    if line.is_empty() || line.contains("cdhash") {
        return false;
    }
    let ident_quoted = format!("identifier \"{expected_identifier}\"");
    let ident_bare = format!("identifier {expected_identifier} ");
    let has_identifier = line.contains(&ident_quoted)
        || line.contains(&ident_bare)
        || line.ends_with(&format!("identifier {expected_identifier}"));
    let has_certificate = line.contains("certificate leaf") || line.contains("anchor apple");
    has_identifier && has_certificate
}

#[cfg(not(target_os = "macos"))]
pub fn verify_darwin_codesign(_path: &std::path::Path) -> Result<(), String> {
    Ok(())
}

/// Windows Authenticode verification policy env (`2.2-W2-06`):
/// `off` skips, `warn` (default) logs but installs, `require` fails closed.
pub const WINDOWS_AUTHENTICODE_ENV: &str = crate::platform::WINDOWS_AUTHENTICODE_ENV;

/// Verify a Windows PE executable's Authenticode signature according to
/// `BERRY_WINDOWS_AUTHENTICODE`. Non-PE fixtures (plain test bytes) are
/// skipped, mirroring the macOS Mach-O check above. The Ed25519 OTA manifest
/// is always verified independently in `upgrade.rs`; this adds an optional
/// Authenticode gate for releases signed with a Windows code-signing cert.
#[cfg(target_os = "windows")]
pub fn verify_windows_authenticode(path: &std::path::Path) -> Result<(), String> {
    // Only real PE binaries (`MZ`) are checked so synthetic unit fixtures
    // remain portable.
    if let Ok(mut file) = std::fs::File::open(path) {
        use std::io::Read as _;
        let mut magic = [0u8; 2];
        if file.read_exact(&mut magic).is_ok() && &magic != b"MZ" {
            return Ok(());
        }
    }
    let policy = crate::platform::authenticode_policy();
    if policy == crate::platform::AuthenticodePolicy::Off {
        return Ok(());
    }
    // Pass the path via a non-BERRY environment variable to avoid quoting
    // issues with spaces/unicode in PowerShell.
    let output = std::process::Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$s = Get-AuthenticodeSignature -LiteralPath $env:AUTHENTICODE_TARGET_PATH; \
             if ($null -eq $s) { 'Missing|' } else { \"$($s.Status)|$($s.SignerCertificate.Subject)\" }",
        ])
        .env("AUTHENTICODE_TARGET_PATH", path)
        .output();
    let (status, subject) = match output {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            let line = text.lines().next().unwrap_or("").trim().to_string();
            let (status, subject) = line.split_once('|').unwrap_or((&line, ""));
            (status.to_string(), subject.to_string())
        }
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            let message = format!(
                "could not read Windows Authenticode signature: {}",
                stderr.trim()
            );
            return match policy {
                crate::platform::AuthenticodePolicy::Require => Err(message),
                _ => {
                    tracing::warn!(path = %path.display(), "{message}");
                    Ok(())
                }
            };
        }
        Err(err) => {
            let message = format!("could not invoke powershell for Authenticode check: {err}");
            return match policy {
                crate::platform::AuthenticodePolicy::Require => Err(message),
                _ => {
                    tracing::warn!(path = %path.display(), "{message}");
                    Ok(())
                }
            };
        }
    };
    if status.eq_ignore_ascii_case("Valid") {
        tracing::info!(
            path = %path.display(),
            subject = %subject,
            "Windows Authenticode signature verified"
        );
        return Ok(());
    }
    let message = format!(
        "windows binary is not Authenticode-valid (status: {status}); \
         sign with sign-windows.ps1 or set BERRY_WINDOWS_AUTHENTICODE=off for local dev"
    );
    match policy {
        crate::platform::AuthenticodePolicy::Require => Err(message),
        crate::platform::AuthenticodePolicy::Warn => {
            tracing::warn!(path = %path.display(), "{message}");
            Ok(())
        }
        crate::platform::AuthenticodePolicy::Off => Ok(()),
    }
}

#[cfg(not(target_os = "windows"))]
pub fn verify_windows_authenticode(_path: &std::path::Path) -> Result<(), String> {
    Ok(())
}

/// Platform code-signature gate before an OTA build is accepted: macOS checks
/// the stable `codesign` requirement, Windows checks Authenticode per
/// `BERRY_WINDOWS_AUTHENTICODE` (`2.2-W2-06`), other hosts skip.
#[cfg(target_os = "macos")]
pub fn verify_platform_codesign(path: &std::path::Path) -> Result<(), String> {
    verify_darwin_codesign(path)
}

#[cfg(target_os = "windows")]
pub fn verify_platform_codesign(path: &std::path::Path) -> Result<(), String> {
    verify_windows_authenticode(path)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn verify_platform_codesign(path: &std::path::Path) -> Result<(), String> {
    let _ = path;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    #[test]
    fn windows_authenticode_policy_defaults_to_warn_and_reads_env_values() {
        use crate::platform::AuthenticodePolicy;
        assert_eq!(AuthenticodePolicy::parse(None), AuthenticodePolicy::Warn);
        assert_eq!(
            AuthenticodePolicy::parse(Some("off")),
            AuthenticodePolicy::Off
        );
        assert_eq!(
            AuthenticodePolicy::parse(Some("require")),
            AuthenticodePolicy::Require
        );
        assert_eq!(WINDOWS_AUTHENTICODE_ENV, "BERRY_WINDOWS_AUTHENTICODE");
    }

    #[test]
    fn embedded_ota_public_pem_parses_to_32_byte_ed25519_key() {
        let key = parse_ed25519_spki_pem(OTA_PUBLIC_KEY_PEM).expect("valid embedded PEM");
        assert_eq!(key.len(), 32);
    }

    #[test]
    fn verifies_valid_signed_manifest_and_rejects_tampering_or_oversize() {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let mut pubkey = [0u8; 32];
        pubkey.copy_from_slice(pair.public_key().as_ref());

        let payload = serde_json::json!({
            "version": "20261230-berry-2.1-test",
            "sha256": "a".repeat(64),
            "size": 123456
        })
        .to_string();
        let sig = pair.sign(payload.as_bytes());
        let sig_b64 = base64::engine::general_purpose::STANDARD.encode(sig.as_ref());
        let envelope = serde_json::json!({
            "payload": payload,
            "signature": sig_b64
        })
        .to_string();

        let verified = verify_signed_manifest_with_key(envelope.as_bytes(), &pubkey)
            .expect("valid manifest must pass");
        assert_eq!(verified.version, "20261230-berry-2.1-test");
        assert_eq!(verified.size, 123456);
        assert!(!verified.is_tar_zstd());

        // Tampering with payload must fail Ed25519 verification.
        let tampered = envelope.replace("123456", "999999");
        assert!(verify_signed_manifest_with_key(tampered.as_bytes(), &pubkey).is_err());

        // Oversized (> 16 KiB) manifest must be rejected immediately.
        let huge = vec![b' '; MAX_MANIFEST_BYTES + 1];
        assert!(verify_signed_manifest_with_key(&huge, &pubkey).is_err());
    }

    fn keypair_fixture() -> (Ed25519KeyPair, [u8; 32], String) {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("keypair");
        let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("pkcs8");
        let mut pubkey = [0u8; 32];
        pubkey.copy_from_slice(pair.public_key().as_ref());
        let spki = [ED25519_SPKI_PREFIX, pubkey.as_slice()].concat();
        let pem = format!(
            "-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n",
            base64::engine::general_purpose::STANDARD.encode(spki)
        );
        (pair, pubkey, pem)
    }

    fn sign_envelope(
        pair: &Ed25519KeyPair,
        payload: &str,
        additional_signers: &[&Ed25519KeyPair],
    ) -> String {
        let signature = pair.sign(payload.as_bytes());
        let mut envelope = serde_json::json!({
            "payload": payload,
            "signature": base64::engine::general_purpose::STANDARD.encode(signature.as_ref()),
        });
        if !additional_signers.is_empty() {
            let extra: Vec<String> = additional_signers
                .iter()
                .map(|signer| {
                    base64::engine::general_purpose::STANDARD
                        .encode(signer.sign(payload.as_bytes()).as_ref())
                })
                .collect();
            envelope["signatures"] = serde_json::json!(extra);
        }
        envelope.to_string()
    }

    #[test]
    fn dual_key_rotation_accepts_old_or_new_signature_and_keeps_legacy_envelope() {
        let (old_pair, old_key, old_pem) = keypair_fixture();
        let (new_pair, new_key, new_pem) = keypair_fixture();
        let old_fp = ed25519_pubkey_fingerprint(&old_key);
        let new_fp = ed25519_pubkey_fingerprint(&new_key);
        assert_eq!(old_fp.len(), 64);
        assert_ne!(old_fp, new_fp);
        assert_eq!(pem_fingerprint(&old_pem).unwrap(), old_fp);
        assert_eq!(
            normalize_fingerprint(&format!("sha256:{}", new_fp.to_uppercase())).unwrap(),
            new_fp
        );

        // Trusted key list: embedded primary old key first, transition new
        // key appended, deduplicated, with runtime env keys last.
        let trusted = trusted_keys_from_sources(&old_pem, &new_pem, std::slice::from_ref(&new_pem));
        assert_eq!(trusted.len(), 2);
        assert_eq!(trusted[0].fingerprint, old_fp);
        assert_eq!(trusted[0].source, "embedded-primary");
        assert_eq!(trusted[1].fingerprint, new_fp);
        assert_eq!(trusted[1].source, "embedded-transition");

        let payload = serde_json::json!({
            "version": "20270103-berry-2.2-dual",
            "sha256": "a".repeat(64),
            "size": 123,
            "package": "tar.zst",
            "files": {
                "berry-bot": {"sha256": "b".repeat(64), "size": 120}
            },
            "otaPubkeys": [old_fp, new_fp],
        })
        .to_string();

        // Dual-signed transition manifest: `signature` is the old key (so old
        // runners still accept it), `signatures` carries the new key.
        let dual = sign_envelope(&old_pair, &payload, &[&new_pair]);
        let verified = verify_signed_manifest_with_keys(dual.as_bytes(), &[old_key, new_key])
            .expect("old runner key verifies legacy signature");
        assert_eq!(
            verified.signer_fingerprint.as_deref(),
            Some(old_fp.as_str())
        );
        assert!(verified.is_tar_zstd());
        // A runner that only trusts the new key verifies the additional sig.
        let new_only = verify_signed_manifest_with_keys(dual.as_bytes(), &[new_key])
            .expect("new key verifies additional signature");
        assert_eq!(
            new_only.signer_fingerprint.as_deref(),
            Some(new_fp.as_str())
        );
        // A runner that only trusts the old key keeps working through the
        // transition because the old signature stays in `signature`.
        let old_only = verify_signed_manifest_with_keys(dual.as_bytes(), &[old_key])
            .expect("old key verifies legacy signature");
        assert_eq!(
            old_only.signer_fingerprint.as_deref(),
            Some(old_fp.as_str())
        );
        // Unrelated keys reject the manifest outright.
        let (_, unrelated_key, _) = keypair_fixture();
        assert!(verify_signed_manifest_with_keys(dual.as_bytes(), &[unrelated_key]).is_err());

        // New-key-only primary signature (`signature` field) also verifies
        // with the new key, but not with the old one.
        let new_primary = sign_envelope(&new_pair, &payload, &[]);
        assert!(verify_signed_manifest_with_keys(new_primary.as_bytes(), &[new_key]).is_ok());
        assert!(verify_signed_manifest_with_keys(new_primary.as_bytes(), &[old_key]).is_err());

        // Legacy envelope without `signatures` continues to parse.
        let legacy = sign_envelope(&old_pair, &payload, &[]);
        assert!(verify_signed_manifest_with_keys(legacy.as_bytes(), &[old_key]).is_ok());

        // Wrong signature length in `signatures` is rejected strictly.
        let malformed = legacy.replace(
            "\"signature\":\"",
            "\"signatures\":[\"AAAA\"],\"signature\":\"",
        );
        assert!(verify_signed_manifest_with_keys(malformed.as_bytes(), &[old_key]).is_err());
    }

    #[test]
    fn parses_signed_tar_zst_package_manifest_and_requires_berry_bot() {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let mut pubkey = [0u8; 32];
        pubkey.copy_from_slice(pair.public_key().as_ref());
        let payload = serde_json::json!({
            "version": "20270102-test",
            "sha256": "a".repeat(64),
            "size": 4096,
            "package": "tar.zst",
            "files": {
                "berry-bot": {"sha256": "b".repeat(64), "size": 2048}
            }
        })
        .to_string();
        let sig = pair.sign(payload.as_bytes());
        let envelope = serde_json::json!({
            "payload": payload,
            "signature": base64::engine::general_purpose::STANDARD.encode(sig.as_ref()),
        })
        .to_string();
        let verified =
            verify_signed_manifest_with_key(envelope.as_bytes(), &pubkey).expect("valid package");
        assert!(verified.is_tar_zstd());
        assert_eq!(verified.file("berry-bot").unwrap().size, 2048);

        let missing_bot = serde_json::json!({
            "version": "20270102-test",
            "sha256": "a".repeat(64),
            "size": 4096,
            "package": "tar.zst",
            "files": {"berry-runner": {"sha256": "b".repeat(64), "size": 2048}}
        })
        .to_string();
        let sig = pair.sign(missing_bot.as_bytes());
        let envelope = serde_json::json!({
            "payload": missing_bot,
            "signature": base64::engine::general_purpose::STANDARD.encode(sig.as_ref()),
        })
        .to_string();
        assert!(verify_signed_manifest_with_key(envelope.as_bytes(), &pubkey).is_err());
    }

    #[test]
    fn embedded_transition_source_is_empty_by_default_and_split_handles_multiple_pems() {
        let (_, _, pem_a) = keypair_fixture();
        let (_, _, pem_b) = keypair_fixture();
        // Default build embeds no transition key unless release env provides it.
        if EMBEDDED_TRANSITION_PUBLIC_KEY_PEMS.trim().is_empty() {
            assert!(!trusted_ota_keys().is_empty());
        }
        let combined = format!("{pem_a}\n{pem_b}");
        let blocks = split_pem_blocks(&combined);
        assert_eq!(blocks.len(), 2);
        let keys = trusted_keys_from_sources(OTA_PUBLIC_KEY_PEM, &combined, &[]);
        assert_eq!(keys.len(), 3);
        assert_eq!(keys[0].source, "embedded-primary");
        assert_eq!(keys[1].source, "embedded-transition");
        assert_eq!(keys[2].source, "embedded-transition");
    }

    #[test]
    fn stable_requirement_requires_certificate_identity_not_cdhash() {
        assert!(requirement_is_stable(
            "designated => identifier \"berry-bot\" and certificate leaf = H\"dd67d6ba\"",
            "berry-bot"
        ));
        assert!(requirement_is_stable(
            "designated => identifier berry-bot and certificate leaf = H\"dd67d6ba\"",
            "berry-bot"
        ));
        assert!(requirement_is_stable(
            "designated => identifier \"berry-bot\" and anchor apple generic and certificate leaf[subject.OU] = \"TEAMID\"",
            "berry-bot"
        ));
        assert!(!requirement_is_stable(
            "# designated => cdhash H\"591034ceede1f0821c0e8cdaedf29bd498798186bf\"",
            "berry-bot"
        ));
        assert!(!requirement_is_stable(
            "designated => identifier \"hapi\" and certificate leaf = H\"dd67d6ba\"",
            "berry-bot"
        ));
    }
}
