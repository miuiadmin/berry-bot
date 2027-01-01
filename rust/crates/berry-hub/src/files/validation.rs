//! Validation, authorization and HTTP helper utilities for `crate::files`.

use axum::body::{Body, Bytes};
use axum::http::HeaderMap;
use berry_store::{FileRow, FileUploadRow};

use crate::auth::{Caller, bearer_from_headers, resolve_caller};
use crate::blobs;
use crate::error::ApiError;
use crate::http::{fetch_session_for_caller, is_valid_namespace};
use crate::state::{AppState, now_ms};

/// Maximum filename length in characters (matches `files.name VARCHAR(255)`).
pub(crate) const MAX_FILENAME_CHARS: usize = 255;
/// Maximum MIME string length (`files.mime VARCHAR(128)`).
pub(crate) const MAX_MIME_CHARS: usize = 128;
/// Maximum scratchlist content size in UTF-8 bytes (mirrors prompt 256 KiB).
pub(crate) const MAX_SCRATCHLIST_CONTENT_BYTES: usize = 256 * 1024;
/// Hard upper bound on chunk index / chunk count for unknown-size uploads.
pub(crate) const MAX_UPLOAD_CHUNKS: i64 = 10_000;
/// Maximum size of a complete-upload JSON body.
pub(crate) const MAX_COMPLETE_BODY_BYTES: u64 = 64 * 1024;
/// Default TTL for `agent_deliver` files (30 days).
pub(crate) const DEFAULT_DELIVER_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// Default TTL for `peer_relay` files (7 days).
pub(crate) const DEFAULT_RELAY_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;

/// `true` when `id` looks like a hub-generated file id (`file_` + safe chars).
pub fn is_valid_file_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("file_") else {
        return false;
    };
    !rest.is_empty()
        && id.len() <= 64
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub(crate) fn is_valid_upload_id(id: &str) -> bool {
    id.starts_with("upl_") && blobs::is_valid_upload_id(id)
}

/// Validate a client filename: trimmed, 1..=255 chars, no control characters,
/// no `/` or `\`, not `.` / `..`. The filename is stored as metadata only.
pub fn validate_filename(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim();
    let chars = trimmed.chars().count();
    let invalid = chars == 0
        || chars > MAX_FILENAME_CHARS
        || trimmed == "."
        || trimmed == ".."
        || trimmed
            .chars()
            .any(|c| c.is_control() || c == '/' || c == '\\' || c == '\0');
    if invalid {
        return Err(ApiError::bad_request(
            "invalid_filename",
            format!(
                "filename must be 1-{MAX_FILENAME_CHARS} characters without control characters or path separators"
            ),
        ));
    }
    Ok(trimmed.to_string())
}

fn is_mime_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'!' | b'#'
                | b'$'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'-'
                | b'.'
                | b'^'
                | b'_'
                | b'`'
                | b'~'
        )
}

/// Normalize a `Content-Type` / `mime` value: strip parameters, lowercase, and
/// validate `type/subtype` syntax (≤128 chars). Missing/blank defaults to
/// `application/octet-stream`. Malformed values -> 400 `invalid_mime`.
pub fn normalize_mime(raw: Option<&str>) -> Result<String, ApiError> {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok("application/octet-stream".to_string());
    };
    let base = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let valid = !base.is_empty()
        && base.len() <= MAX_MIME_CHARS
        && base
            .split_once('/')
            .map(|(ty, sub)| {
                !ty.is_empty()
                    && !sub.is_empty()
                    && ty.bytes().all(is_mime_token_char)
                    && sub.bytes().all(is_mime_token_char)
            })
            .unwrap_or(false);
    if !valid {
        return Err(ApiError::bad_request(
            "invalid_mime",
            format!("mime must be a valid type/subtype of at most {MAX_MIME_CHARS} characters"),
        ));
    }
    Ok(base)
}

fn mime_matches(entry: &str, mime: &str) -> bool {
    if entry == "*" {
        return true;
    }
    if let Some(prefix) = entry.strip_suffix("/*") {
        return mime
            .split_once('/')
            .map(|(ty, _)| ty == prefix)
            .unwrap_or(false);
    }
    entry == mime
}

/// Enforce the configured MIME allow-list: 415 `unsupported_media_type`.
pub fn check_mime_allowed(allowlist: &[String], mime: &str) -> Result<(), ApiError> {
    if allowlist.iter().any(|entry| mime_matches(entry, mime)) {
        Ok(())
    } else {
        Err(ApiError::unsupported_media_type(
            "unsupported_media_type",
            format!("mime `{mime}` is not allowed"),
        ))
    }
}

/// Validate optional `purpose` field (`user_upload` | `agent_deliver` | `peer_relay` | `inline_media`).
pub(crate) fn normalize_purpose(raw: Option<&str>) -> Result<String, ApiError> {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok("user_upload".to_string());
    };
    match raw {
        "user_upload" | "agent_deliver" | "peer_relay" | "inline_media" => Ok(raw.to_string()),
        other => Err(ApiError::bad_request(
            "invalid_request",
            format!("unknown file purpose `{other}`"),
        )),
    }
}

/// Compute optional `expires_at` (epoch ms) from an explicit `ttl_seconds` or
/// the default retention policy for `purpose`.
pub(crate) fn resolve_expires_at(
    purpose: &str,
    ttl_seconds: Option<i64>,
) -> Result<Option<i64>, ApiError> {
    if let Some(secs) = ttl_seconds {
        if secs < 0 {
            return Err(ApiError::bad_request(
                "invalid_request",
                "ttlSeconds must not be negative",
            ));
        }
        if secs == 0 {
            return Ok(None);
        }
        let max_secs = 365 * 24 * 60 * 60;
        let clamped = secs.min(max_secs);
        return Ok(Some(now_ms().saturating_add(clamped.saturating_mul(1000))));
    }
    match purpose {
        "agent_deliver" => Ok(Some(now_ms().saturating_add(DEFAULT_DELIVER_TTL_MS))),
        "peer_relay" => Ok(Some(now_ms().saturating_add(DEFAULT_RELAY_TTL_MS))),
        _ => Ok(None),
    }
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Decode percent-encoded UTF-8 (`%XX`); returns `None` when malformed.
pub fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// RFC 5987 percent-encoding for `Content-Disposition: filename*`.
fn percent_encode_rfc5987(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push_str(&format!("{b:02X}"));
        }
    }
    out
}

/// Build a CRLF-safe `Content-Disposition` value: an ASCII fallback `filename`
/// plus an RFC 5987 `filename*=UTF-8''...` carrying the original name.
pub(crate) fn content_disposition(disposition: &str, filename: &str) -> String {
    let fallback: String = filename
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '_' | '-' | '(' | ')' | '+') {
                c
            } else {
                '_'
            }
        })
        .take(MAX_FILENAME_CHARS)
        .collect();
    let fallback = fallback.trim();
    let fallback = if fallback.is_empty() {
        "file"
    } else {
        fallback
    };
    format!(
        "{disposition}; filename=\"{fallback}\"; filename*=UTF-8''{}",
        percent_encode_rfc5987(filename)
    )
}

/// Parse a single HTTP `Range: bytes=...` header against a file of `total_len` bytes.
/// Returns `Ok(None)` when absent or malformed/multi-range (caller falls back to 200),
/// `Ok(Some((start, end_inclusive)))` for a satisfiable single byte range, or
/// `Err(())` for an unsatisfiable range (caller responds `416 Range Not Satisfiable`).
pub(crate) fn parse_single_byte_range(
    header: &str,
    total_len: u64,
) -> Result<Option<(u64, u64)>, ()> {
    let Some(spec) = header.trim().strip_prefix("bytes=") else {
        return Ok(None);
    };
    // Multi-range requests fall back to full 200 response.
    if spec.contains(',') {
        return Ok(None);
    }
    let Some((start_raw, end_raw)) = spec.trim().split_once('-') else {
        return Ok(None);
    };
    if total_len == 0 {
        return Err(());
    }
    let start_raw = start_raw.trim();
    let end_raw = end_raw.trim();
    if start_raw.is_empty() {
        // Suffix range: bytes=-N
        let Ok(suffix) = end_raw.parse::<u64>() else {
            return Ok(None);
        };
        if suffix == 0 {
            return Err(());
        }
        let start = total_len.saturating_sub(suffix);
        return Ok(Some((start, total_len - 1)));
    }
    let Ok(start) = start_raw.parse::<u64>() else {
        return Ok(None);
    };
    if start >= total_len {
        return Err(());
    }
    let end = if end_raw.is_empty() {
        total_len - 1
    } else {
        let Ok(parsed_end) = end_raw.parse::<u64>() else {
            return Ok(None);
        };
        if parsed_end < start {
            return Err(());
        }
        parsed_end.min(total_len - 1)
    };
    Ok(Some((start, end)))
}

/// Authenticate a file upload caller: human/admin clients OR a session's own
/// `session-tools` / `bot-tools` token (pinned strictly to its own namespace
/// and session).
pub(crate) async fn require_file_uploader(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Caller, ApiError> {
    let caller = resolve_caller(state, bearer_from_headers(headers).as_deref()).await?;
    Ok(caller)
}

/// Require a session-scoped tool token (`session-tools` or `bot-tools`).
pub(crate) async fn require_session_tools_caller(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(Caller, String), ApiError> {
    let caller = resolve_caller(state, bearer_from_headers(headers).as_deref()).await?;
    let Some(sid) = caller.session_id().map(str::to_string) else {
        return Err(ApiError::forbidden(
            "session_tools_only",
            "this route is for a session's own token",
        ));
    };
    Ok((caller, sid))
}

pub(crate) fn resolve_write_namespace(
    caller: &Caller,
    requested: Option<&str>,
) -> Result<String, ApiError> {
    let requested = requested.map(str::trim).filter(|s| !s.is_empty());
    match caller {
        Caller::Admin => {
            let namespace = requested.unwrap_or("default").to_string();
            if !is_valid_namespace(&namespace) {
                return Err(ApiError::bad_request(
                    "invalid_namespace",
                    "namespace must match [A-Za-z0-9_.-]{1,64}",
                ));
            }
            Ok(namespace)
        }
        Caller::User { namespace, .. } => {
            if let Some(req) = requested
                && req != namespace
            {
                return Err(ApiError::forbidden(
                    "namespace_forbidden",
                    format!("cannot use namespace {req}"),
                ));
            }
            Ok(namespace.clone())
        }
    }
}

pub(crate) fn list_namespace_filter(
    caller: &Caller,
    requested: Option<&str>,
) -> Result<Option<String>, ApiError> {
    match caller {
        Caller::Admin => match requested.map(str::trim).filter(|s| !s.is_empty()) {
            Some(ns) => {
                if !is_valid_namespace(ns) {
                    return Err(ApiError::bad_request(
                        "invalid_namespace",
                        "namespace must match [A-Za-z0-9_.-]{1,64}",
                    ));
                }
                Ok(Some(ns.to_string()))
            }
            None => Ok(None),
        },
        Caller::User { namespace, .. } => Ok(Some(namespace.clone())),
    }
}

/// Resolve `(namespace, sessionId?)` for an upload. When the caller holds a
/// session-scoped token (`session-tools`), any explicit `sessionId` must match
/// its own session (or be omitted for namespace-wide `peer_relay`).
pub(crate) async fn resolve_upload_target(
    state: &AppState,
    caller: &Caller,
    query_namespace: Option<&str>,
    query_session: Option<&str>,
    body_session: Option<&str>,
    purpose: &str,
) -> Result<(String, Option<String>), ApiError> {
    let qs = query_session.map(str::trim).filter(|s| !s.is_empty());
    let bs = body_session.map(str::trim).filter(|s| !s.is_empty());
    let mut session_id = match (qs, bs) {
        (Some(a), Some(b)) if a != b => {
            return Err(ApiError::bad_request(
                "invalid_request",
                "sessionId in query and body disagree",
            ));
        }
        (Some(a), _) => Some(a.to_string()),
        (None, Some(b)) => Some(b.to_string()),
        (None, None) => None,
    };
    if let Some(own_session) = caller.session_id() {
        if let Some(ref requested_sid) = session_id {
            if requested_sid != own_session {
                return Err(ApiError::forbidden(
                    "not_your_session",
                    "session token may only upload to its own session",
                ));
            }
        } else if purpose != "peer_relay" {
            session_id = Some(own_session.to_string());
        }
    }
    let requested_ns = query_namespace.map(str::trim).filter(|s| !s.is_empty());
    if let Some(sid) = session_id {
        let session = fetch_session_for_caller(state, caller, &sid).await?;
        if let Some(req_ns) = requested_ns
            && req_ns != session.namespace
        {
            if caller.is_admin() {
                return Err(ApiError::bad_request(
                    "invalid_request",
                    format!("sessionId {sid} belongs to namespace {}", session.namespace),
                ));
            }
            return Err(ApiError::forbidden(
                "namespace_forbidden",
                format!("cannot use namespace {req_ns}"),
            ));
        }
        return Ok((session.namespace, Some(session.id)));
    }
    let namespace = resolve_write_namespace(caller, requested_ns)?;
    Ok((namespace, None))
}

fn is_length_limit(err: &str) -> bool {
    err.to_ascii_lowercase().contains("length limit")
}

/// Read a raw `Body` with an explicit byte limit. Over-limit -> 413 `code`.
pub async fn read_limited_body(body: Body, limit: u64, code: &str) -> Result<Bytes, ApiError> {
    let limit_usize = usize::try_from(limit).unwrap_or(usize::MAX);
    match axum::body::to_bytes(body, limit_usize).await {
        Ok(bytes) => Ok(bytes),
        Err(err) => {
            let msg = err.to_string();
            if is_length_limit(&msg) {
                Err(ApiError::payload_too_large(
                    code,
                    format!("request body exceeds {limit} bytes"),
                ))
            } else {
                Err(ApiError::bad_request(
                    "invalid_request",
                    format!("failed to read request body: {msg}"),
                ))
            }
        }
    }
}

pub(crate) async fn fetch_file_for_caller(
    state: &AppState,
    caller: &Caller,
    id: &str,
) -> Result<FileRow, ApiError> {
    if !is_valid_file_id(id) {
        return Err(ApiError::not_found(
            "file_not_found",
            format!("file {id} not found"),
        ));
    }
    let Some(file) = state
        .store
        .get_file(id)
        .await
        .map_err(ApiError::from_store)?
    else {
        return Err(ApiError::not_found(
            "file_not_found",
            format!("file {id} not found"),
        ));
    };
    if !caller.can_access_namespace(&file.namespace) {
        return Err(ApiError::not_found(
            "file_not_found",
            format!("file {id} not found"),
        ));
    }
    Ok(file)
}

pub(crate) async fn fetch_upload_for_caller(
    state: &AppState,
    caller: &Caller,
    id: &str,
) -> Result<FileUploadRow, ApiError> {
    if !is_valid_upload_id(id) {
        return Err(ApiError::not_found(
            "upload_not_found",
            format!("upload {id} not found"),
        ));
    }
    let Some(upload) = state
        .store
        .get_file_upload(id)
        .await
        .map_err(ApiError::from_store)?
    else {
        return Err(ApiError::not_found(
            "upload_not_found",
            format!("upload {id} not found"),
        ));
    };
    if !caller.can_access_namespace(&upload.namespace) {
        return Err(ApiError::not_found(
            "upload_not_found",
            format!("upload {id} not found"),
        ));
    }
    if let Some(own_session) = caller.session_id()
        && let Some(bound_sid) = upload.session_id.as_deref()
        && bound_sid != own_session
    {
        return Err(ApiError::not_found(
            "upload_not_found",
            format!("upload {id} not found"),
        ));
    }
    Ok(upload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn byte_range_parsing_covers_standard_and_edge_cases() {
        assert_eq!(
            parse_single_byte_range("bytes=0-99", 1000),
            Ok(Some((0, 99)))
        );
        assert_eq!(
            parse_single_byte_range("bytes=500-", 1000),
            Ok(Some((500, 999)))
        );
        assert_eq!(
            parse_single_byte_range("bytes=-200", 1000),
            Ok(Some((800, 999)))
        );
        assert_eq!(
            parse_single_byte_range("bytes=-5000", 1000),
            Ok(Some((0, 999)))
        );
        assert_eq!(
            parse_single_byte_range("bytes=0-9999", 1000),
            Ok(Some((0, 999)))
        );
        assert_eq!(parse_single_byte_range("bytes=1000-1005", 1000), Err(()));
        assert_eq!(parse_single_byte_range("bytes=500-100", 1000), Err(()));
        assert_eq!(parse_single_byte_range("bytes=-0", 1000), Err(()));
        assert_eq!(parse_single_byte_range("bytes=0-1, 2-3", 1000), Ok(None));
        assert_eq!(parse_single_byte_range("items=0-5", 1000), Ok(None));
    }
}
