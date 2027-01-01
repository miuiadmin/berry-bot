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

#[derive(Debug)]
pub struct KeyCipher {
    key: Option<[u8; 32]>,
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

impl KeyCipher {
    /// Read the secret from `BERRY_SECRET_KEY`: 32 bytes in base64 (standard
    /// or URL-safe), or any other text, hashed to 32 bytes.
    pub fn from_secret(secret: Option<&str>) -> Self {
        let Some(secret) = secret.map(str::trim).filter(|s| !s.is_empty()) else {
            return Self { key: None };
        };
        let decoded = STANDARD
            .decode(secret)
            .or_else(|_| URL_SAFE.decode(secret))
            .or_else(|_| URL_SAFE_NO_PAD.decode(secret))
            .ok()
            .filter(|bytes| bytes.len() == 32);
        let key: [u8; 32] = match decoded {
            Some(bytes) => bytes.try_into().expect("32 bytes"),
            None => Sha256::digest(secret.as_bytes()).into(),
        };
        Self { key: Some(key) }
    }

    pub fn is_configured(&self) -> bool {
        self.key.is_some()
    }

    /// `nonce (24 bytes) || ciphertext || tag (16 bytes)`.
    pub fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, KeyError> {
        let key = self.key.as_ref().ok_or(KeyError::NotConfigured)?;
        let cipher = XChaCha20Poly1305::new(key.into());
        let mut nonce = XNonce::default();
        OsRng.fill_bytes(&mut nonce);
        cipher
            .encrypt(&nonce, plain)
            .map_err(|err| KeyError::Seal(err.to_string()))
            .map(|sealed| {
                let mut out = Vec::with_capacity(nonce.len() + sealed.len());
                out.extend_from_slice(&nonce);
                out.extend_from_slice(&sealed);
                out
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
        let key = self.key.as_ref().ok_or(KeyError::NotConfigured)?;
        if sealed.len() < XNonce::default().len() + 16 {
            return Err(KeyError::Open("too short".into()));
        }
        let cipher = XChaCha20Poly1305::new(key.into());
        let (nonce_bytes, ciphertext) = sealed.split_at(24);
        let mut nonce = XNonce::default();
        nonce.copy_from_slice(nonce_bytes);
        cipher
            .decrypt(&nonce, ciphertext)
            .map_err(|_| KeyError::Open("wrong secret or damaged record".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_seals_and_opens_under_the_same_secret_only() {
        let cipher = KeyCipher::from_secret(Some("correct horse battery staple"));
        assert!(cipher.is_configured());
        let sealed = cipher.seal(b"sk-gateway-key").unwrap();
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
}
