//! Sealing the gateways' keys at rest (E-08).
//!
//! The hub holds the keys of the model catalog's gateways so that any
//! machine's sessions can reach them through the relay; a key is sealed
//! with XChaCha20-Poly1305 under `BERRY_SECRET_KEY` before it is stored, and
//! opened only for the moment a call is made. An empty secret seals nothing:
//! the hub then serves no key it is not given by a machine at that moment,
//! and refuses to start on a stored key it could not open.

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD};
use chacha20poly1305::{
    XChaCha20Poly1305, XNonce,
    aead::{Aead, KeyInit, rand_core::RngCore},
};
use rand::rngs::OsRng;
use sha2::{Digest, Sha256};

/// Current sealed-key format: `b"v1" || kid[8 ASCII hex] || nonce[24] || ciphertext+tag`.
/// Legacy records (`nonce[24] || ciphertext+tag`) still open under the active
/// key (and then previous keys) for an in-place rotation window.
pub const KEY_FORMAT_V1: &[u8; 2] = b"v1";
const KID_LEN: usize = 8;
const V1_HEADER_LEN: usize = 2 + KID_LEN + 24;

pub struct KeyCipher {
    key: Option<[u8; 32]>,
    kid: Option<String>,
    previous: Vec<([u8; 32], String)>,
    /// When false (rollout default via `BERRY_KEYRING_WRITE_V1=0`), new
    /// records use the legacy `nonce || ciphertext` format; `open` accepts
    /// both formats regardless.
    write_v1: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum KeyError {
    #[error("no secret key is configured (set BERRY_SECRET_KEY to store gateway keys)")]
    NotConfigured,
    #[error("a stored gateway key cannot be opened: {0}")]
    Open(String),
    #[error("cannot seal a gateway key: {0}")]
    Seal(String),
}

impl std::fmt::Debug for KeyCipher {
    /// Never prints key bytes: only whether a key is configured, the active
    /// `kid`, how many keys the ring holds, and the write format.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeyCipher")
            .field("configured", &self.key.is_some())
            .field("active_kid", &self.kid)
            .field("key_count", &self.key_count())
            .field("write_v1", &self.write_v1)
            .finish()
    }
}

fn parse_secret(secret: &str) -> Option<[u8; 32]> {
    let secret = secret.trim();
    if secret.is_empty() {
        return None;
    }
    let decoded = STANDARD
        .decode(secret)
        .or_else(|_| URL_SAFE.decode(secret))
        .or_else(|_| URL_SAFE_NO_PAD.decode(secret))
        .ok()
        .filter(|bytes| bytes.len() == 32);
    Some(match decoded {
        Some(bytes) => bytes.try_into().expect("32 bytes"),
        None => Sha256::digest(secret.as_bytes()).into(),
    })
}

fn key_id(key: &[u8; 32]) -> String {
    let digest = Sha256::digest([b"berry-key-kid-v1".as_slice(), key.as_slice()].concat());
    hex::encode(&digest[..4])
}

impl KeyCipher {
    /// Read the active secret from `BERRY_SECRET_KEY`: 32 bytes in base64
    /// (standard or URL-safe), or any other text, hashed to 32 bytes.
    pub fn from_secret(secret: Option<&str>) -> Self {
        Self::from_secret_with_previous(secret, &[])
    }

    /// Build a key ring: the active secret seals new records with its `kid`,
    /// previous secrets only open old records during rotation.
    pub fn from_secret_with_previous(secret: Option<&str>, previous: &[String]) -> Self {
        let key = secret.and_then(parse_secret);
        let kid = key.as_ref().map(key_id);
        let mut seen: Vec<[u8; 32]> = key.into_iter().collect();
        let mut prev = Vec::new();
        for item in previous {
            let Some(candidate) = parse_secret(item) else {
                continue;
            };
            if seen.contains(&candidate) {
                continue;
            }
            let kid = key_id(&candidate);
            seen.push(candidate);
            prev.push((candidate, kid));
        }
        Self {
            key,
            kid,
            previous: prev,
            write_v1: true,
        }
    }

    /// Select the sealing format during the Expand→Contract rollout. Reading
    /// accepts both `v1||kid` and legacy records either way.
    pub fn with_write_v1(mut self, write_v1: bool) -> Self {
        self.write_v1 = write_v1;
        self
    }

    pub fn writes_v1(&self) -> bool {
        self.write_v1
    }

    pub fn is_configured(&self) -> bool {
        self.key.is_some()
    }

    pub fn active_kid(&self) -> Option<&str> {
        self.kid.as_deref()
    }

    pub fn key_count(&self) -> usize {
        self.key.iter().len() + self.previous.len()
    }

    /// Whether a stored record still needs re-sealing under the active key
    /// in the `v1 || kid` format: legacy records and `v1` records sealed
    /// under an older kid do; a `v1` record already under the active kid
    /// does not, which keeps `POST /keys/rotate` idempotent.
    pub fn needs_rotation(&self, sealed: &[u8]) -> bool {
        let Some(kid) = self.kid.as_deref() else {
            return false;
        };
        match sealed.strip_prefix(KEY_FORMAT_V1.as_slice()) {
            Some(rest) => rest.len() < KID_LEN || &rest[..KID_LEN] != kid.as_bytes(),
            None => true,
        }
    }

    fn key_for_kid(&self, kid: &str) -> Option<&[u8; 32]> {
        if self.kid.as_deref() == Some(kid) {
            return self.key.as_ref();
        }
        self.previous
            .iter()
            .find(|(_, candidate)| candidate == kid)
            .map(|(key, _)| key)
    }

    /// Seal using the active secret, honoring `BERRY_KEYRING_WRITE_V1`.
    pub fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, KeyError> {
        self.seal_inner(plain, self.write_v1)
    }

    /// Force the `v1 || kid` format regardless of the rollout write flag
    /// (`POST /api/v1/model-catalog/keys/rotate` re-seals stored keys).
    pub fn seal_v1(&self, plain: &[u8]) -> Result<Vec<u8>, KeyError> {
        self.seal_inner(plain, true)
    }

    fn seal_inner(&self, plain: &[u8], write_v1: bool) -> Result<Vec<u8>, KeyError> {
        let key = self.key.as_ref().ok_or(KeyError::NotConfigured)?;
        let kid = self.kid.as_deref().ok_or(KeyError::NotConfigured)?;
        let cipher = XChaCha20Poly1305::new(key.into());
        let mut nonce = XNonce::default();
        OsRng.fill_bytes(&mut nonce);
        cipher
            .encrypt(&nonce, plain)
            .map_err(|err| KeyError::Seal(err.to_string()))
            .map(|sealed| {
                if write_v1 {
                    let mut out = Vec::with_capacity(V1_HEADER_LEN + sealed.len());
                    out.extend_from_slice(KEY_FORMAT_V1);
                    out.extend_from_slice(kid.as_bytes());
                    out.extend_from_slice(&nonce);
                    out.extend_from_slice(&sealed);
                    out
                } else {
                    let mut out = Vec::with_capacity(nonce.len() + sealed.len());
                    out.extend_from_slice(&nonce);
                    out.extend_from_slice(&sealed);
                    out
                }
            })
    }

    /// A token derived from the secret for `label` (e.g. a runtime's gateway
    /// relay token) — stable across hub restarts, not reversible to a key.
    pub fn derive_token(&self, label: &str) -> Option<String> {
        let key = self.key.as_ref()?;
        let mut hasher = Sha256::new();
        hasher.update(b"berry-gateway-relay-v1");
        hasher.update(key);
        hasher.update(label.as_bytes());
        Some(hex::encode(hasher.finalize()))
    }

    pub fn open(&self, sealed: &[u8]) -> Result<Vec<u8>, KeyError> {
        if let Some(rest) = sealed.strip_prefix(KEY_FORMAT_V1.as_slice()) {
            if rest.len() < KID_LEN + 24 + 16 {
                return Err(KeyError::Open("too short".into()));
            }
            let (kid_bytes, body) = rest.split_at(KID_LEN);
            let kid = std::str::from_utf8(kid_bytes)
                .map_err(|_| KeyError::Open("invalid key id".into()))?;
            let key = self
                .key_for_kid(kid)
                .ok_or_else(|| KeyError::Open(format!("unknown key id {kid}")))?;
            return decrypt_with_key(key, body);
        }
        if sealed.len() < XNonce::default().len() + 16 {
            return Err(KeyError::Open("too short".into()));
        }
        // Legacy format (`nonce || ciphertext`): try active then previous keys.
        let mut last_error = KeyError::NotConfigured;
        let candidates = self
            .key
            .iter()
            .chain(self.previous.iter().map(|(key, _)| key));
        for key in candidates {
            match decrypt_with_key(key, sealed) {
                Ok(plain) => return Ok(plain),
                Err(err) => last_error = err,
            }
        }
        Err(last_error)
    }
}

fn decrypt_with_key(key: &[u8; 32], body: &[u8]) -> Result<Vec<u8>, KeyError> {
    if body.len() < 24 + 16 {
        return Err(KeyError::Open("too short".into()));
    }
    let cipher = XChaCha20Poly1305::new(key.into());
    let (nonce_bytes, ciphertext) = body.split_at(24);
    let mut nonce = XNonce::default();
    nonce.copy_from_slice(nonce_bytes);
    cipher
        .decrypt(&nonce, ciphertext)
        .map_err(|_| KeyError::Open("wrong secret or damaged record".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_seals_and_opens_under_the_same_secret_only() {
        let cipher = KeyCipher::from_secret(Some("correct horse battery staple"));
        assert!(cipher.is_configured());
        let sealed = cipher.seal(b"sk-gateway-key").unwrap();
        assert!(sealed.starts_with(KEY_FORMAT_V1));
        assert_ne!(&sealed[..], b"sk-gateway-key".as_slice());
        assert_eq!(cipher.open(&sealed).unwrap(), b"sk-gateway-key");
        // Sealing twice gives two different records (random nonce).
        assert_ne!(sealed, cipher.seal(b"sk-gateway-key").unwrap());

        let other = KeyCipher::from_secret(Some("another secret"));
        assert!(other.open(&sealed).is_err());
    }

    #[test]
    fn relay_tokens_are_derived_per_label_and_need_the_secret() {
        let cipher = KeyCipher::from_secret(Some("secret"));
        let a = cipher.derive_token("runtime:m-a").unwrap();
        assert_eq!(a, cipher.derive_token("runtime:m-a").unwrap());
        assert_ne!(a, cipher.derive_token("runtime:m-b").unwrap());
        assert_ne!(a, "secret");
        assert!(
            KeyCipher::from_secret(None)
                .derive_token("runtime:m-a")
                .is_none()
        );
    }

    #[test]
    fn a_base64_key_is_taken_as_it_is_and_no_secret_seals_nothing() {
        let raw = [7u8; 32];
        let encoded = STANDARD.encode(raw);
        let cipher = KeyCipher::from_secret(Some(&encoded));
        assert_eq!(cipher.key, Some(raw));

        let none = KeyCipher::from_secret(Some("  "));
        assert!(!none.is_configured());
        assert!(none.seal(b"k").is_err());
        assert!(none.open(&[0u8; 40]).is_err());
        let cipher = KeyCipher::from_secret(Some("text"));
        assert!(cipher.open(&[0u8; 10]).is_err());
    }

    #[test]
    fn write_format_switch_defaults_legacy_and_both_open() {
        let legacy = KeyCipher::from_secret(Some("s")).with_write_v1(false);
        assert!(!legacy.writes_v1());
        let legacy_sealed = legacy.seal(b"legacy").unwrap();
        assert!(!legacy_sealed.starts_with(KEY_FORMAT_V1));
        assert_eq!(legacy.open(&legacy_sealed).unwrap(), b"legacy");
        let v1 = KeyCipher::from_secret(Some("s")).with_write_v1(true);
        assert!(v1.seal(b"x").unwrap().starts_with(KEY_FORMAT_V1));
        assert!(
            legacy
                .seal_v1(b"forced")
                .unwrap()
                .starts_with(KEY_FORMAT_V1)
        );
        assert_eq!(
            legacy.open(&legacy.seal_v1(b"forced").unwrap()).unwrap(),
            b"forced"
        );
        assert_eq!(legacy.open(&v1.seal(b"x").unwrap()).unwrap(), b"x");
    }

    #[test]
    fn keyring_seals_with_active_kid_and_opens_under_previous_secret_after_rotation() {
        let old = KeyCipher::from_secret(Some("old-secret"));
        let sealed_old = old.seal(b"sk-old").unwrap();
        assert!(sealed_old.starts_with(b"v1"));
        assert_eq!(old.open(&sealed_old).unwrap(), b"sk-old");

        // Rotation: new active secret + old secret retained for opening.
        let rotated = KeyCipher::from_secret_with_previous(
            Some("new-secret"),
            &[" old-secret ".to_string(), "new-secret".to_string()],
        );
        assert_eq!(rotated.key_count(), 2);
        assert_eq!(rotated.open(&sealed_old).unwrap(), b"sk-old");
        let sealed_new = rotated.seal(b"sk-new").unwrap();
        assert_ne!(rotated.active_kid(), old.active_kid());
        assert_eq!(rotated.open(&sealed_new).unwrap(), b"sk-new");
        // A cipher with only the old secret cannot open a record sealed under the new kid.
        assert!(old.open(&sealed_new).is_err());
        // Legacy format (nonce||ciphertext) still opens under previous during rotation.
        let cipher = XChaCha20Poly1305::new((&[9u8; 32]).into());
        let mut nonce = XNonce::default();
        nonce.copy_from_slice(&[3u8; 24]);
        let ct = cipher.encrypt(&nonce, b"legacy".as_slice()).unwrap();
        let mut legacy = nonce.to_vec();
        legacy.extend_from_slice(&ct);
        let legacy_cipher =
            KeyCipher::from_secret_with_previous(Some("new-secret"), &[STANDARD.encode([9u8; 32])]);
        assert_eq!(legacy_cipher.open(&legacy).unwrap(), b"legacy");
    }

    #[test]
    fn rotation_needs_only_legacy_or_older_kid_records_and_is_idempotent() {
        let old = KeyCipher::from_secret(Some("old-secret")).with_write_v1(false);
        let legacy = old.seal(b"sk-old").unwrap();
        assert!(!legacy.starts_with(KEY_FORMAT_V1));
        assert!(old.needs_rotation(&legacy), "legacy records are re-sealed");

        let new =
            KeyCipher::from_secret_with_previous(Some("new-secret"), &["old-secret".to_string()]);
        let v1_old_kid = KeyCipher::from_secret(Some("old-secret"))
            .seal_v1(b"sk-old")
            .unwrap();
        assert!(new.needs_rotation(&legacy));
        assert!(
            new.needs_rotation(&v1_old_kid),
            "a record sealed under the previous kid is re-sealed"
        );
        let rotated = new.seal_v1(&new.open(&legacy).unwrap()).unwrap();
        assert!(
            !new.needs_rotation(&rotated),
            "a record under the active kid is left alone"
        );
        assert!(!new.needs_rotation(&new.seal_v1(&new.open(&v1_old_kid).unwrap()).unwrap()));
        assert_eq!(new.open(&rotated).unwrap(), b"sk-old");
        // New writes always use the active key, never a previous one.
        let fresh = new.seal_v1(b"sk-new").unwrap();
        assert!(fresh.starts_with(KEY_FORMAT_V1));
        assert_eq!(new.open(&fresh).unwrap(), b"sk-new");
        assert!(old.open(&fresh).is_err());
        assert!(!new.needs_rotation(&fresh));
    }

    #[test]
    fn debug_never_prints_key_material_or_previous_secrets() {
        let cipher =
            KeyCipher::from_secret_with_previous(Some("new-secret"), &["old-secret".to_string()]);
        let rendered = format!("{cipher:?}");
        assert!(rendered.contains("KeyCipher"), "{rendered}");
        assert!(rendered.contains("key_count: 2"), "{rendered}");
        assert!(rendered.contains("write_v1: true"), "{rendered}");
        assert!(!rendered.contains("new-secret"), "{rendered}");
        assert!(!rendered.contains("old-secret"), "{rendered}");
        let raw = parse_secret("new-secret").unwrap();
        assert!(!rendered.contains(&format!("{raw:?}")), "{rendered}");
        assert!(!rendered.contains("key: Some"), "{rendered}");
    }
}
