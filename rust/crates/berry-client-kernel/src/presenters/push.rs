//! `PushDecoder` routing half (W1-07 ⑥): DeepLink routing for native push
//! payloads. The `berry-push-v1` E2E envelope decryption (`PushDecoder`)
//! lives in the native layer (`berry-client-native::push`), never in Wasm.

use serde::{Deserialize, Serialize};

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
