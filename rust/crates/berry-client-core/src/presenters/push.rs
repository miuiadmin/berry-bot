//! `PushDecoder` (W1-07 ⑥): `berry-push-v1` E2E envelope decoding and
//! DeepLink routing for native push payloads.
//!
//! Wire contract (shared with `berry-hub/src/native_push.rs`):
//! `envelope = base64(nonce[12] || ciphertext || tag[16])`, AES-256-GCM with
//! `AAD = b"berry-push-v1"`, plaintext = canonical JSON `PushPayload`.
//!
//! The AES-GCM opening lives on native targets only (the architecture's
//! `berry-client-native` side); on `wasm32` the decoder still routes DeepLinks
//! and reports [`PushDecodeError::UnsupportedPlatform`] for envelope decryption.

use std::fmt;

use serde::{Deserialize, Serialize};

/// AAD bound into every `berry-push-v1` envelope.
pub const PUSH_ENVELOPE_AAD: &[u8] = b"berry-push-v1";
/// Contract version of the push payload.
pub const PUSH_CONTRACT_VERSION: &str = "1";
/// Maximum accepted Base64 envelope length.
pub const PUSH_MAX_ENVELOPE_BASE64_LEN: usize = 3200;
pub const PUSH_NONCE_LEN: usize = 12;
pub const PUSH_TAG_LEN: usize = 16;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushPayload {
    #[serde(rename = "type", default)]
    pub kind: String,
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub session_name: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub severity: Option<String>,
    #[serde(default)]
    pub contract_version: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "code",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum PushDecodeError {
    InvalidKey { message: String },
    InvalidBase64 { message: String },
    TooLarge { len: usize },
    Truncated { len: usize },
    DecryptFailed,
    InvalidPayload { message: String },
    UnsupportedPlatform,
}

impl fmt::Display for PushDecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PushDecodeError::InvalidKey { message } => write!(f, "invalid push key: {message}"),
            PushDecodeError::InvalidBase64 { message } => {
                write!(f, "invalid base64 envelope: {message}")
            }
            PushDecodeError::TooLarge { len } => {
                write!(f, "push envelope too large: {len} bytes")
            }
            PushDecodeError::Truncated { len } => write!(f, "push envelope truncated: {len} bytes"),
            PushDecodeError::DecryptFailed => f.write_str("push envelope authentication failed"),
            PushDecodeError::InvalidPayload { message } => {
                write!(f, "invalid push payload: {message}")
            }
            PushDecodeError::UnsupportedPlatform => {
                f.write_str("push envelope decryption requires a native build")
            }
        }
    }
}

impl std::error::Error for PushDecodeError {}

/// Where a push notification opens in the shell.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum DeepLinkRoute {
    Session {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
    },
    Settings {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        section: Option<String>,
    },
    Unknown {
        url: String,
    },
}

/// Decoded push: payload plus the route it resolves to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecodedPush {
    pub payload: PushPayload,
    pub route: DeepLinkRoute,
}

fn base64_value(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Standard Base64 decoder (padding optional, ASCII whitespace ignored).
pub fn decode_base64_standard(input: &str) -> Result<Vec<u8>, PushDecodeError> {
    let mut out: Vec<u8> = Vec::with_capacity(input.len() / 4 * 3);
    let mut buffer: u32 = 0;
    let mut bits: u32 = 0;
    let mut padding = 0usize;
    for byte in input.bytes() {
        if byte.is_ascii_whitespace() {
            continue;
        }
        if byte == b'=' {
            padding += 1;
            continue;
        }
        let Some(value) = base64_value(byte) else {
            return Err(PushDecodeError::InvalidBase64 {
                message: format!("unexpected byte 0x{byte:02x}"),
            });
        };
        buffer = (buffer << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buffer >> bits) & 0xff) as u8);
        }
    }
    if bits >= 6 || padding > 2 {
        return Err(PushDecodeError::InvalidBase64 {
            message: "invalid base64 length/padding".to_string(),
        });
    }
    Ok(out)
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && let (Some(high), Some(low)) =
                (hex_value(bytes[index + 1]), hex_value(bytes[index + 2]))
        {
            out.push((high << 4) | low);
            index += 3;
            continue;
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn query_param(query: Option<&str>, key: &str) -> Option<String> {
    let query = query?;
    for part in query.split('&') {
        if let Some((name, value)) = part.split_once('=')
            && name == key
            && !value.is_empty()
        {
            return Some(percent_decode(value));
        }
    }
    None
}

fn session_id_from_path(path: &str) -> Option<String> {
    let (_, after) = path.split_once("sessions/")?;
    let segment = after.split('/').next().unwrap_or("");
    let trimmed = segment.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// Route a deep link (`/sessions/<id>`, `berry://session/<id>`,
/// `https://host/sessions/<id>?requestId=...`, `/settings?section=...`).
pub fn route_deep_link(
    url: &str,
    fallback_session_id: Option<&str>,
    fallback_request_id: Option<&str>,
) -> DeepLinkRoute {
    let original = url.trim().to_string();
    let without_fragment = original.split('#').next().unwrap_or("");
    let (path, query) = match without_fragment.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (without_fragment, None),
    };
    let request_id = query_param(query, "requestId")
        .or_else(|| query_param(query, "request_id"))
        .or_else(|| fallback_request_id.map(str::to_string));
    let url_value = (!original.is_empty()).then_some(original.clone());

    let rest = if let Some(rest) = path.strip_prefix("berry://") {
        Some(rest)
    } else {
        path.strip_prefix("berry:")
            .map(|rest| rest.trim_start_matches('/'))
    };
    if let Some(rest) = rest {
        if let Some(segment) = rest
            .strip_prefix("session/")
            .or_else(|| rest.strip_prefix("sessions/"))
        {
            let session_id = segment.split('/').next().unwrap_or("").trim();
            if !session_id.is_empty() {
                return DeepLinkRoute::Session {
                    session_id: percent_decode(session_id),
                    request_id,
                    url: url_value,
                };
            }
        }
        if rest == "settings" || rest.starts_with("settings/") {
            return DeepLinkRoute::Settings {
                section: query_param(query, "section"),
            };
        }
    }

    if let Some(session_id) = session_id_from_path(path) {
        return DeepLinkRoute::Session {
            session_id: percent_decode(&session_id),
            request_id,
            url: url_value,
        };
    }
    if path == "/settings" || path == "settings" || path.starts_with("/settings/") {
        let section = path
            .strip_prefix("/settings/")
            .filter(|rest| !rest.is_empty())
            .map(str::to_string)
            .or_else(|| query_param(query, "section"));
        return DeepLinkRoute::Settings { section };
    }

    if let Some(session_id) = fallback_session_id.filter(|id| !id.trim().is_empty()) {
        return DeepLinkRoute::Session {
            session_id: session_id.to_string(),
            request_id,
            url: url_value,
        };
    }
    DeepLinkRoute::Unknown { url: original }
}

/// Route a decoded push payload (uses `url`, then `sessionId` fallback).
pub fn route_push_payload(payload: &PushPayload) -> DeepLinkRoute {
    let url = payload.url.as_deref().unwrap_or("");
    match route_deep_link(
        url,
        (!payload.session_id.trim().is_empty()).then_some(payload.session_id.as_str()),
        payload.request_id.as_deref(),
    ) {
        DeepLinkRoute::Session {
            session_id,
            request_id,
            url,
        } => DeepLinkRoute::Session {
            session_id,
            request_id: request_id.or_else(|| payload.request_id.clone()),
            url,
        },
        other => other,
    }
}

/// `berry-push-v1` decoder bound to a device's 32-byte push key.
#[derive(Clone)]
pub struct PushDecoder {
    key: [u8; 32],
}

impl fmt::Debug for PushDecoder {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PushDecoder(<redacted 32-byte key>)")
    }
}

impl PushDecoder {
    pub fn new(key: [u8; 32]) -> Self {
        Self { key }
    }

    /// Build from the Base64 32-byte key registered with `POST /api/v1/devices`.
    pub fn from_base64(key_base64: &str) -> Result<Self, PushDecodeError> {
        let bytes = decode_base64_standard(key_base64)?;
        let key: [u8; 32] =
            bytes
                .try_into()
                .map_err(|bytes: Vec<u8>| PushDecodeError::InvalidKey {
                    message: format!("expected 32 bytes, got {}", bytes.len()),
                })?;
        Ok(Self { key })
    }

    pub fn decode_raw(&self, envelope_b64: &str) -> Result<Vec<u8>, PushDecodeError> {
        if envelope_b64.len() > PUSH_MAX_ENVELOPE_BASE64_LEN {
            return Err(PushDecodeError::TooLarge {
                len: envelope_b64.len(),
            });
        }
        let raw = decode_base64_standard(envelope_b64)?;
        if raw.len() < PUSH_NONCE_LEN + PUSH_TAG_LEN {
            return Err(PushDecodeError::Truncated { len: raw.len() });
        }
        decrypt_envelope_bytes(&self.key, &raw)
    }

    /// Decode one `berry-push-v1` envelope into its payload.
    pub fn decode_envelope(&self, envelope_b64: &str) -> Result<PushPayload, PushDecodeError> {
        let plaintext = self.decode_raw(envelope_b64)?;
        serde_json::from_slice(&plaintext).map_err(|err| PushDecodeError::InvalidPayload {
            message: err.to_string(),
        })
    }

    /// Decode and resolve the DeepLink route in one call.
    pub fn decode(&self, envelope_b64: &str) -> Result<DecodedPush, PushDecodeError> {
        let payload = self.decode_envelope(envelope_b64)?;
        let route = route_push_payload(&payload);
        Ok(DecodedPush { payload, route })
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn decrypt_envelope_bytes(key: &[u8; 32], raw: &[u8]) -> Result<Vec<u8>, PushDecodeError> {
    use aes_gcm::aead::consts::U12;
    use aes_gcm::aead::{Aead, KeyInit, Payload};
    use aes_gcm::{Aes256Gcm, Key, Nonce};

    let mut nonce_bytes = [0u8; PUSH_NONCE_LEN];
    nonce_bytes.copy_from_slice(&raw[..PUSH_NONCE_LEN]);
    let key = Key::<Aes256Gcm>::from(*key);
    let cipher = Aes256Gcm::new(&key);
    let nonce = Nonce::<U12>::from(nonce_bytes);
    cipher
        .decrypt(
            &nonce,
            Payload {
                msg: &raw[PUSH_NONCE_LEN..],
                aad: PUSH_ENVELOPE_AAD,
            },
        )
        .map_err(|_| PushDecodeError::DecryptFailed)
}

#[cfg(target_arch = "wasm32")]
fn decrypt_envelope_bytes(_key: &[u8; 32], _raw: &[u8]) -> Result<Vec<u8>, PushDecodeError> {
    Err(PushDecodeError::UnsupportedPlatform)
}
