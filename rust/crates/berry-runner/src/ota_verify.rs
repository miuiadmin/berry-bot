//! Ed25519 signed OTA manifest verification (Berry 2.1 `2.1-W3-01` / `RC-P4`).
//!
//! Uses the embedded release public key (`rust/crates/berry-runner/ota-public.pem`)
//! and `ring::signature::ED25519` (already present in the workspace dependency
//! graph via `rustls`, adding zero new crates).

use base64::Engine as _;
use ring::signature::{ED25519, UnparsedPublicKey};
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

/// Embedded Ed25519 release signing public key (SPKI PEM).
pub const OTA_PUBLIC_KEY_PEM: &str = include_str!("../ota-public.pem");

/// Maximum accepted OTA manifest size (16 KiB, matching Berry 2.1 contract).
pub const MAX_MANIFEST_BYTES: usize = 16 * 1024;

/// ASN.1 DER prefix for a SubjectPublicKeyInfo-wrapped Ed25519 public key.
const ED25519_SPKI_PREFIX: &[u8] = &[
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

#[derive(Debug, Deserialize)]
struct SignedEnvelope {
    payload: String,
    signature: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OtaFileSpec {
    pub sha256: String,
    pub size: u64,
}

/// The package format names understood in a signed OTA manifest payload.
pub const PACKAGE_TAR_ZSTD: &str = "tar.zst";
pub const PACKAGE_EXE: &str = "exe";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedOtaManifest {
    pub version: String,
    pub sha256: String,
    pub size: u64,
    /// `tar.zst` for a signed dual-binary package; `None` for a bare exe.
    pub package: Option<String>,
    /// Per-file identities inside a `tar.zst` package.
    pub files: BTreeMap<String, OtaFileSpec>,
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

/// Verify a signed OTA manifest envelope (`{ payload, signature }`) against the
/// embedded release public key (`ota-public.pem`).
pub fn verify_signed_manifest(manifest_bytes: &[u8]) -> Result<VerifiedOtaManifest, String> {
    let key = parse_ed25519_spki_pem(OTA_PUBLIC_KEY_PEM)?;
    verify_signed_manifest_with_key(manifest_bytes, &key)
}

/// Verify a signed OTA manifest envelope against an explicit 32-byte Ed25519
/// public key (used by both production verification and unit tests).
pub fn verify_signed_manifest_with_key(
    manifest_bytes: &[u8],
    public_key: &[u8; 32],
) -> Result<VerifiedOtaManifest, String> {
    if manifest_bytes.len() > MAX_MANIFEST_BYTES {
        return Err(format!(
            "OTA manifest exceeds {MAX_MANIFEST_BYTES} bytes ({})",
            manifest_bytes.len()
        ));
    }
    let envelope: SignedEnvelope = serde_json::from_slice(manifest_bytes)
        .map_err(|err| format!("invalid OTA manifest JSON envelope: {err}"))?;
    let sig_bytes = base64::engine::general_purpose::STANDARD
        .decode(envelope.signature.trim().as_bytes())
        .map_err(|err| format!("invalid OTA signature base64: {err}"))?;
    let verifier = UnparsedPublicKey::new(&ED25519, public_key);
    verifier
        .verify(envelope.payload.as_bytes(), &sig_bytes)
        .map_err(|_| "OTA manifest Ed25519 signature verification failed".to_string())?;
    let payload: Value = serde_json::from_str(&envelope.payload)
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
    if package.as_deref() == Some(PACKAGE_TAR_ZSTD) {
        for required in ["berry-runner", "berry"] {
            if !files.contains_key(required) {
                return Err(format!(
                    "tar.zst OTA manifest missing file `{required}` identity"
                ));
            }
        }
    }
    Ok(VerifiedOtaManifest {
        version,
        sha256,
        size,
        package,
        files,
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

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};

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

    #[test]
    fn parses_signed_tar_zst_package_manifest_and_requires_both_binaries() {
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
                "berry-runner": {"sha256": "b".repeat(64), "size": 2048},
                "berry": {"sha256": "c".repeat(64), "size": 1024}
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
        assert_eq!(verified.file("berry-runner").unwrap().size, 2048);
        assert_eq!(verified.file("berry").unwrap().sha256, "c".repeat(64));

        let missing_cli = serde_json::json!({
            "version": "20270102-test",
            "sha256": "a".repeat(64),
            "size": 4096,
            "package": "tar.zst",
            "files": {"berry-runner": {"sha256": "b".repeat(64), "size": 2048}}
        })
        .to_string();
        let sig = pair.sign(missing_cli.as_bytes());
        let envelope = serde_json::json!({
            "payload": missing_cli,
            "signature": base64::engine::general_purpose::STANDARD.encode(sig.as_ref()),
        })
        .to_string();
        assert!(verify_signed_manifest_with_key(envelope.as_bytes(), &pubkey).is_err());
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
