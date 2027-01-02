//! Streaming file download (`GET /api/v1/files/{id}/content`, HTTP 206 Range)
//! and short-lived browser download ticket minting (`POST .../download-ticket`).

use std::collections::HashMap;
use std::io::SeekFrom;

use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::header::{
    ACCEPT_RANGES, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, RANGE,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use berry_protocol::DownloadTicketResponse;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use crate::error::ApiError;
use crate::http::require_client;
use crate::state::{AppState, now_ms};

use super::attachments::file_by_grant;
use super::validation::{content_disposition, fetch_file_for_caller, parse_single_byte_range};

/// Streaming chunk size for file downloads (64 KiB).
const STREAM_CHUNK_BYTES: usize = 64 * 1024;
/// Lifetime of a short-lived browser download ticket (120 seconds).
const DOWNLOAD_TICKET_TTL_MS: i64 = 120 * 1000;
/// Lifetime of a single-file inline media streaming ticket (30 minutes) so
/// `<video>` / `<audio>` Range scrubbing does not break mid-playback.
const STREAM_TICKET_TTL_MS: i64 = 30 * 60 * 1000;
/// Bounded capacity of in-memory download tickets.
const DOWNLOAD_TICKETS_KEPT: usize = 10_000;

/// One short-lived single-file download ticket stored in memory by its SHA-256 hash.
pub struct DownloadTicket {
    pub file_id: String,
    pub namespace: String,
    pub expires_at: i64,
}

fn file_by_ticket(state: &AppState, query: &HashMap<String, String>, id: &str) -> Option<String> {
    let raw = query.get("ticket")?.trim();
    if raw.is_empty() {
        return None;
    }
    let hash = crate::auth::sha256_hex(raw);
    let tickets = state
        .download_tickets
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let ticket = tickets.get(&hash)?;
    if ticket.file_id == id && ticket.expires_at > now_ms() {
        Some(ticket.namespace.clone())
    } else {
        None
    }
}

/// `POST /api/v1/files/{id}/download-ticket` -> 200 `DownloadTicketResponse`.
///
/// Exchanges a normal authenticated client call for a 120-second single-file
/// opaque ticket so native browser/mobile download managers can stream large
/// files directly via `GET /api/v1/files/{id}/content?ticket=...&download=1`
/// without exposing a bearer token in the URL or buffering the file in JS RAM.
pub async fn create_download_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<DownloadTicketResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let file = fetch_file_for_caller(&state, &caller, &id).await?;
    let now = now_ms();
    let wants_stream = query
        .get("stream")
        .map(|v| matches!(v.trim(), "1" | "true" | "yes"))
        .unwrap_or(false);
    let is_media = file.mime.starts_with("video/") || file.mime.starts_with("audio/");
    let ttl_ms = if wants_stream || is_media {
        STREAM_TICKET_TTL_MS
    } else {
        DOWNLOAD_TICKET_TTL_MS
    };
    let expires_at = now + ttl_ms;
    let ticket = format!("dlk_{}", crate::auth::generate_token());
    let hash = crate::auth::sha256_hex(&ticket);
    {
        let mut tickets = state
            .download_tickets
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if tickets.len() >= DOWNLOAD_TICKETS_KEPT {
            tickets.retain(|_, entry| entry.expires_at > now);
        }
        tickets.insert(
            hash,
            DownloadTicket {
                file_id: file.id.clone(),
                namespace: file.namespace.clone(),
                expires_at,
            },
        );
    }
    let download_url = format!(
        "/api/v1/files/{}/content?ticket={ticket}&download=1",
        file.id
    );
    let inline_url = format!("/api/v1/files/{}/content?ticket={ticket}&inline=1", file.id);
    Ok(Json(DownloadTicketResponse {
        file_id: file.id,
        ticket,
        expires_at,
        download_url,
        inline_url,
    }))
}

/// Stream `remaining` bytes from `file` in 64 KiB chunks so large downloads
/// maintain constant memory usage regardless of file size.
fn stream_file_range(file: tokio::fs::File, remaining: u64) -> Body {
    let stream = futures_util::stream::unfold(
        (file, remaining, vec![0u8; STREAM_CHUNK_BYTES]),
        |(mut file, left, mut buf)| async move {
            if left == 0 {
                return None;
            }
            let want = (left as usize).min(buf.len());
            match file.read(&mut buf[..want]).await {
                Ok(0) => None,
                Ok(n) => {
                    let chunk = Bytes::copy_from_slice(&buf[..n]);
                    Some((
                        Ok::<Bytes, std::io::Error>(chunk),
                        (file, left - n as u64, buf),
                    ))
                }
                Err(err) => Some((Err(err), (file, 0, buf))),
            }
        },
    );
    Body::from_stream(stream)
}

/// MIME types that may execute active scripts when opened inline on the Hub
/// origin (`berry.ucyy.cn`): always force `attachment` so `?inline=1` cannot
/// trigger same-origin stored XSS.
fn is_inline_unsafe_mime(mime: &str) -> bool {
    let lower = mime.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "text/html"
            | "application/xhtml+xml"
            | "image/svg+xml"
            | "text/javascript"
            | "application/javascript"
            | "application/ecmascript"
            | "text/xml"
            | "application/xml"
    )
}

/// `GET /api/v1/files/{id}/content`: streaming bytes with HTTP 206 `Range`
/// support, `Accept-Ranges: bytes`, `Content-Type`, `Content-Length`,
/// `Content-Disposition` (ASCII fallback + RFC 5987 `filename*`; `?inline=1`
/// switches to `inline`, `?download=1` forces `attachment`),
/// `X-Content-Type-Options: nosniff` and `ETag: "<sha256>"`.
///
/// Auth order:
/// 1. Short-lived runner `FileGrant` bearer token (`file_by_grant`).
/// 2. Short-lived single-file `?ticket=` (`file_by_ticket`, for native browser downloads).
/// 3. Authenticated human/admin `Caller` (`require_client`).
pub async fn download_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Response, ApiError> {
    let file = if file_by_grant(&state, &headers, &id).is_some() {
        let Some(file) = state
            .store
            .get_file(&id)
            .await
            .map_err(ApiError::from_store)?
        else {
            return Err(ApiError::not_found(
                "file_not_found",
                format!("file {id} not found"),
            ));
        };
        file
    } else if let Some(ticket_ns) = file_by_ticket(&state, &query, &id) {
        let Some(file) = state
            .store
            .get_file(&id)
            .await
            .map_err(ApiError::from_store)?
        else {
            return Err(ApiError::not_found(
                "file_not_found",
                format!("file {id} not found"),
            ));
        };
        if file.namespace != ticket_ns {
            return Err(ApiError::not_found(
                "file_not_found",
                format!("file {id} not found"),
            ));
        }
        file
    } else {
        let caller = require_client(&state, &headers).await?;
        fetch_file_for_caller(&state, &caller, &id).await?
    };

    serve_file_content(&state, &file, &headers, &query).await
}

/// Stream `file`'s blob as an HTTP response with `Range` (206/416),
/// `Accept-Ranges`, `Content-Disposition` (`?inline=1` / `?download=1`),
/// `ETag` and `Content-Length`. Shared by the authenticated download
/// (`GET /api/v1/files/{id}/content`) and public share links (`GET /s/{token}`).
pub(crate) async fn serve_file_content(
    state: &AppState,
    file: &berry_store::FileRow,
    headers: &HeaderMap,
    query: &HashMap<String, String>,
) -> Result<Response, ApiError> {
    let (mut reader, total_len) = match state.blobs.open_reader(&file.sha256).await {
        Ok(Some(pair)) => pair,
        Ok(None) => {
            return Err(ApiError::not_found(
                "file_not_found",
                format!("content for file {} is not available", file.id),
            ));
        }
        Err(err) => {
            tracing::error!(error = %err, file_id = %file.id, "failed to open blob");
            return Err(ApiError::internal("failed to read file content"));
        }
    };

    let range_header = headers.get(RANGE).and_then(|v| v.to_str().ok());
    let range = match range_header {
        Some(raw) => match parse_single_byte_range(raw, total_len) {
            Ok(parsed) => parsed,
            Err(()) => {
                let cr = HeaderValue::from_str(&format!("bytes */{total_len}"))
                    .unwrap_or_else(|_| HeaderValue::from_static("bytes */0"));
                return Ok(Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(CONTENT_RANGE, cr)
                    .header(ACCEPT_RANGES, HeaderValue::from_static("bytes"))
                    .body(Body::empty())
                    .unwrap()
                    .into_response());
            }
        },
        None => None,
    };

    let (status, start, send_len, content_range) = match range {
        Some((start, end)) => {
            if start > 0
                && let Err(err) = reader.seek(SeekFrom::Start(start)).await
            {
                tracing::error!(error = %err, file_id = %file.id, start, "failed to seek blob");
                return Err(ApiError::internal("failed to seek file content"));
            }
            let len = end - start + 1;
            let cr = format!("bytes {start}-{end}/{total_len}");
            (StatusCode::PARTIAL_CONTENT, start, len, Some(cr))
        }
        None => (StatusCode::OK, 0, total_len, None),
    };
    super::record_file_transfer("download");
    let _ = start;

    let force_download = query
        .get("download")
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);
    let inline = !force_download
        && !is_inline_unsafe_mime(&file.mime)
        && query
            .get("inline")
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);
    let disposition =
        content_disposition(if inline { "inline" } else { "attachment" }, &file.filename);
    let content_type = HeaderValue::from_str(&file.mime)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));
    let disposition_value = HeaderValue::from_str(&disposition)
        .unwrap_or_else(|_| HeaderValue::from_static("attachment"));
    let etag = HeaderValue::from_str(&format!("\"{}\"", file.sha256))
        .unwrap_or_else(|_| HeaderValue::from_static("\"0\""));
    let length = HeaderValue::from_str(&send_len.to_string())
        .unwrap_or_else(|_| HeaderValue::from_static("0"));

    let mut builder = Response::builder()
        .status(status)
        .header(CONTENT_TYPE, content_type)
        .header(CONTENT_DISPOSITION, disposition_value)
        .header(CONTENT_LENGTH, length)
        .header(ACCEPT_RANGES, HeaderValue::from_static("bytes"))
        .header("x-content-type-options", "nosniff")
        .header("etag", etag)
        .header("cache-control", "private, max-age=0");
    if inline {
        builder = builder.header(
            "content-security-policy",
            "default-src 'none'; media-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'none'; frame-ancestors 'self'",
        );
    }
    if let Some(cr) = content_range
        && let Ok(hv) = HeaderValue::from_str(&cr)
    {
        builder = builder.header(CONTENT_RANGE, hv);
    }
    let resp = builder
        .body(stream_file_range(reader, send_len))
        .map_err(|_| ApiError::internal("failed to build download response"))?;
    Ok(resp.into_response())
}

#[cfg(test)]
mod tests {
    use super::is_inline_unsafe_mime;

    #[test]
    fn blocks_active_script_mimes_from_inline_serving() {
        assert!(is_inline_unsafe_mime("text/html"));
        assert!(is_inline_unsafe_mime("image/svg+xml"));
        assert!(is_inline_unsafe_mime("application/javascript"));
        assert!(!is_inline_unsafe_mime("video/mp4"));
        assert!(!is_inline_unsafe_mime("image/png"));
        assert!(!is_inline_unsafe_mime("image/gif"));
        assert!(!is_inline_unsafe_mime("audio/mpeg"));
        assert!(!is_inline_unsafe_mime("application/pdf"));
    }
}
