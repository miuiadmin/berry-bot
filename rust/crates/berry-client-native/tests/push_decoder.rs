//! PushDecoder golden (berry-push-v1 E2E + DeepLink) — native layer (W1-07).
//! Moved from `berry-client-kernel` when the 6th presenter (native push E2E
//! decryption) split into `berry-client-native`.

use berry_client_kernel::presenters::{DeepLinkRoute, route_deep_link};
use berry_client_native::push::{
    PUSH_ENVELOPE_AAD, PUSH_MAX_ENVELOPE_BASE64_LEN, PushDecodeError, PushDecoder,
    decode_base64_standard, push_decode_json,
};
use serde_json::{Value, json};

// ---------------------------------------------------------------------------
// 7. PushDecoder golden (berry-push-v1 E2E + DeepLink)
// ---------------------------------------------------------------------------

fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHABET[((triple >> 18) & 0x3f) as usize] as char);
        out.push(ALPHABET[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(ALPHABET[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(ALPHABET[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn encrypt_for_test(key: &[u8; 32], nonce: &[u8; 12], plaintext: &[u8]) -> String {
    use aes_gcm::aead::consts::U12;
    use aes_gcm::aead::{Aead, KeyInit, Payload};
    use aes_gcm::{Aes256Gcm, Key, Nonce};
    let key = Key::<Aes256Gcm>::from(*key);
    let cipher = Aes256Gcm::new(&key);
    let nonce = Nonce::<U12>::from(*nonce);
    let mut raw = nonce.to_vec();
    raw.extend(
        cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: plaintext,
                    aad: PUSH_ENVELOPE_AAD,
                },
            )
            .unwrap(),
    );
    base64_encode(&raw)
}

#[test]
fn push_decoder_golden_envelope_and_deep_link() {
    let key = [7u8; 32];
    let key_b64 = base64_encode(&key);
    let payload = json!({
        "type": "permission-request",
        "sessionId": "sess-1",
        "sessionName": "Fix the tests",
        "url": "/sessions/sess-1",
        "title": "Approval needed",
        "body": "Allow edit?",
        "severity": "warning",
        "contractVersion": "1",
        "requestId": "req-9"
    });
    let envelope = encrypt_for_test(&key, &[3u8; 12], payload.to_string().as_bytes());
    let decoder = PushDecoder::from_base64(&key_b64).unwrap();
    let decoded = decoder.decode(&envelope).unwrap();
    assert_eq!(decoded.payload.kind, "permission-request");
    assert_eq!(decoded.payload.session_id, "sess-1");
    assert_eq!(
        decoded.payload.session_name.as_deref(),
        Some("Fix the tests")
    );
    assert_eq!(decoded.payload.title.as_deref(), Some("Approval needed"));
    assert_eq!(decoded.payload.request_id.as_deref(), Some("req-9"));
    assert_eq!(
        decoded.route,
        DeepLinkRoute::Session {
            session_id: "sess-1".to_string(),
            request_id: Some("req-9".to_string()),
            url: Some("/sessions/sess-1".to_string()),
        }
    );

    // DeepLink routing variants.
    assert_eq!(
        route_deep_link("/sessions/abc", None, None),
        DeepLinkRoute::Session {
            session_id: "abc".to_string(),
            request_id: None,
            url: Some("/sessions/abc".to_string()),
        }
    );
    assert_eq!(
        route_deep_link("berry://session/abc?requestId=r1", None, None,),
        DeepLinkRoute::Session {
            session_id: "abc".to_string(),
            request_id: Some("r1".to_string()),
            url: Some("berry://session/abc?requestId=r1".to_string()),
        }
    );
    assert_eq!(
        route_deep_link("https://berry.ucyy.cn/sessions/xyz#top", None, None),
        DeepLinkRoute::Session {
            session_id: "xyz".to_string(),
            request_id: None,
            url: Some("https://berry.ucyy.cn/sessions/xyz#top".to_string()),
        }
    );
    assert_eq!(
        route_deep_link("/settings?section=devices", None, None),
        DeepLinkRoute::Settings {
            section: Some("devices".to_string()),
        }
    );
    assert_eq!(
        route_deep_link("", Some("fallback"), None),
        DeepLinkRoute::Session {
            session_id: "fallback".to_string(),
            request_id: None,
            url: None,
        }
    );
    assert_eq!(
        route_deep_link("bogus://nowhere", None, None),
        DeepLinkRoute::Unknown {
            url: "bogus://nowhere".to_string()
        }
    );

    // Error paths.
    assert!(matches!(
        PushDecoder::from_base64("AAAA"),
        Err(PushDecodeError::InvalidKey { .. })
    ));
    assert!(matches!(
        decoder.decode_raw("not base64!!"),
        Err(PushDecodeError::InvalidBase64 { .. })
    ));
    assert!(matches!(
        decoder.decode_raw(&base64_encode(&[0u8; 8])),
        Err(PushDecodeError::Truncated { len: 8 })
    ));
    assert!(matches!(
        decoder.decode_raw(&"A".repeat(PUSH_MAX_ENVELOPE_BASE64_LEN + 1)),
        Err(PushDecodeError::TooLarge { .. })
    ));
    let mut tampered = decode_base64_standard(&envelope).unwrap();
    *tampered.last_mut().unwrap() ^= 0x01;
    assert!(matches!(
        decoder.decode_raw(&base64_encode(&tampered)),
        Err(PushDecodeError::DecryptFailed)
    ));
    let other_decoder = PushDecoder::new([8u8; 32]);
    assert!(matches!(
        other_decoder.decode_envelope(&envelope),
        Err(PushDecodeError::DecryptFailed)
    ));

    // JSON API round-trip.
    let decoded_json = push_decode_json(&key_b64, &envelope).unwrap();
    let decoded_value: Value = serde_json::from_str(&decoded_json).unwrap();
    assert_eq!(decoded_value["payload"]["sessionId"], "sess-1");
    assert_eq!(decoded_value["route"]["kind"], "session");
    assert_eq!(decoded_value["route"]["sessionId"], "sess-1");
}
