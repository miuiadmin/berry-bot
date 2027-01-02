//! Streaming file upload / download and local agent file relay tools (P10 / 2.2-W2-07).
//!
//! Provides:
//! - `send_file`: upload a local file to the hub (`agent_deliver`) and emit an
//!   `artifact.file` event in the current session so Web/iOS/Android render a
//!   native download card.
//! - `file_put`: upload a local file as a namespace-scoped `peer_relay` blob
//!   without emitting a chat card, returning `fileId` + `sha256`.
//! - `file_get`: request a short-lived `FileGrant` from the hub and stream the
//!   file to local disk with incremental SHA-256 verification.
//! - `file_ls`: list available files in the calling session's namespace.
//! - `download_stream_to_file`: shared streaming downloader (also used by
//!   `crate::attachments`) with 60s per-chunk idle timeout and constant RAM.

use std::path::{Path, PathBuf};
use std::time::Duration;

use berry_protocol::{FileDto, FileGrantResponse, InitFileUploadResponse};
use futures_util::StreamExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Files up to 4 MiB use direct single-request upload; larger files stream via
/// chunked upload (`POST /api/v1/files/uploads`).
const DIRECT_UPLOAD_THRESHOLD: u64 = 4 * 1024 * 1024;
/// Default chunk size when the hub does not advertise a smaller one (4 MiB).
const DEFAULT_CHUNK_BYTES: usize = 4 * 1024 * 1024;
/// Per-chunk retry attempts on transient network / 5xx errors.
const CHUNK_MAX_RETRIES: u32 = 3;
/// Per-chunk idle timeout while streaming downloads (allows arbitrarily large
/// files over slow links as long as bytes keep arriving).
pub(crate) const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

fn ok(text: String) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": false})
}

fn fail(text: impl Into<String>) -> Value {
    json!({"content": [{"type": "text", "text": text.into()}], "isError": true})
}

fn urlencode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Best-effort MIME inference from filename extension.
pub fn guess_mime(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("pdf") => "application/pdf",
        Some("xlsx") => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        Some("xls") => "application/vnd.ms-excel",
        Some("docx") => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        Some("pptx") => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        Some("csv") => "text/csv",
        Some("txt" | "log") => "text/plain",
        Some("md" | "markdown") => "text/markdown",
        Some("json") => "application/json",
        Some("html" | "htm") => "text/html",
        Some("xml") => "application/xml",
        Some("yaml" | "yml") => "text/yaml",
        Some("zip") => "application/zip",
        Some("tar") => "application/x-tar",
        Some("gz" | "tgz") => "application/gzip",
        Some("zst") => "application/zstd",
        Some("7z") => "application/x-7z-compressed",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("mp4") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        Some("mp3") => "audio/mpeg",
        Some("m4a") => "audio/mp4",
        Some("ogg" | "opus") => "audio/ogg",
        Some("wav") => "audio/wav",
        Some("apk") => "application/vnd.android.package-archive",
        Some("ipa" | "dmg" | "deb" | "wasm") => "application/octet-stream",
        _ => "application/octet-stream",
    }
}

fn extra_sensitive_check(path: &Path) -> bool {
    let has_berry_rust = path
        .components()
        .any(|c| c.as_os_str().to_str() == Some(".berry-rust"));
    if has_berry_rust {
        return true;
    }
    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".credentials.env") || lower.ends_with(".pem") && lower.contains("key") {
            return true;
        }
    }
    false
}

/// Resolve and security-check an outbound local file path before uploading.
///
/// Aligns with P8 (machine-level runtime, arbitrary readable paths) while
/// strictly enforcing `sensitive_paths` to prevent credential exfiltration.
pub fn validate_outbound_path(raw: &str, cwd: &Path) -> Result<(PathBuf, u64), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 4096 {
        return Err("A valid file path is required.".to_string());
    }
    let candidate = if Path::new(trimmed).is_absolute() {
        PathBuf::from(trimmed)
    } else {
        cwd.join(trimmed)
    };
    let canonical = match std::fs::canonicalize(&candidate) {
        Ok(p) => p,
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
            return Err(format!("permission_denied: cannot access {trimmed}"));
        }
        Err(_) => return Err(format!("file not found: {trimmed}")),
    };
    if crate::sensitive_paths::is_credential_sensitive_resolved(&canonical)
        || extra_sensitive_check(&canonical)
    {
        return Err("path is in a protected/sensitive location".to_string());
    }
    let meta = match std::fs::metadata(&canonical) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
            return Err(format!("permission_denied: cannot read {trimmed}"));
        }
        Err(err) => return Err(format!("cannot stat {trimmed}: {err}")),
    };
    if !meta.is_file() {
        return Err("path must refer to a regular file".to_string());
    }
    if meta.len() == 0 {
        return Err("file is empty (0 bytes)".to_string());
    }
    Ok((canonical, meta.len()))
}

fn sanitize_filename(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .unwrap_or("file");
    base.chars()
        .filter(|c| !c.is_control() && *c != '/' && *c != '\\' && *c != '\0')
        .take(255)
        .collect()
}

/// Upload a local file to the hub using either direct upload (≤ 4 MiB) or
/// streaming chunked upload (> 4 MiB).
#[allow(clippy::too_many_arguments)]
pub async fn upload_local_file(
    hub_origin: &str,
    token: &str,
    path: &Path,
    size: u64,
    filename_override: Option<&str>,
    purpose: &str,
    title: Option<&str>,
    ttl_seconds: Option<i64>,
) -> Result<FileDto, String> {
    let origin = hub_origin.trim_end_matches('/');
    let filename = filename_override
        .map(sanitize_filename)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            sanitize_filename(path.file_name().and_then(|n| n.to_str()).unwrap_or("file"))
        });
    let mime = crate::media_probe::sniff_mime(path, guess_mime(path));
    let client = crate::relay_calls::http();

    if size <= DIRECT_UPLOAD_THRESHOLD {
        let bytes = tokio::fs::read(path)
            .await
            .map_err(|err| format!("failed to read file: {err}"))?;
        let mut url = format!(
            "{origin}/api/v1/files?filename={}&purpose={}",
            urlencode(&filename),
            urlencode(purpose)
        );
        if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
            url.push_str(&format!("&title={}", urlencode(t)));
        }
        if let Some(ttl) = ttl_seconds {
            url.push_str(&format!("&ttlSeconds={ttl}"));
        }
        let resp = client
            .post(&url)
            .bearer_auth(token)
            .header(reqwest::header::CONTENT_TYPE, mime)
            .body(bytes)
            .send()
            .await
            .map_err(|err| format!("hub upload request failed: {err}"))?;
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            return Err(format!("hub rejected upload (HTTP {status}): {text}"));
        }
        return resp
            .json::<FileDto>()
            .await
            .map_err(|err| format!("invalid upload response from hub: {err}"));
    }

    // Streaming chunked upload for files > 4 MiB.
    let mut init_body = json!({
        "filename": filename,
        "mime": mime,
        "size": size as i64,
        "purpose": purpose,
    });
    if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
        init_body["title"] = json!(t);
    }
    if let Some(ttl) = ttl_seconds {
        init_body["ttlSeconds"] = json!(ttl);
    }
    let init_resp = client
        .post(format!("{origin}/api/v1/files/uploads"))
        .bearer_auth(token)
        .json(&init_body)
        .send()
        .await
        .map_err(|err| format!("failed to initialize chunked upload: {err}"))?;
    if !init_resp.status().is_success() {
        let status = init_resp.status().as_u16();
        let text = init_resp.text().await.unwrap_or_default();
        return Err(format!("hub rejected upload init (HTTP {status}): {text}"));
    }
    let init: InitFileUploadResponse = init_resp
        .json()
        .await
        .map_err(|err| format!("invalid init upload response: {err}"))?;
    let chunk_size = (init.chunk_size as usize)
        .clamp(64 * 1024, DEFAULT_CHUNK_BYTES.max(init.chunk_size as usize));
    let upload_id = init.upload_id.clone();

    let upload_res: Result<FileDto, String> = async {
        let mut file = tokio::fs::File::open(path)
            .await
            .map_err(|err| format!("failed to open file for chunked upload: {err}"))?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; chunk_size];
        let mut chunk_index: i64 = 0;

        loop {
            let mut filled = 0;
            while filled < chunk_size {
                let n = file
                    .read(&mut buf[filled..chunk_size])
                    .await
                    .map_err(|err| format!("failed reading chunk {chunk_index}: {err}"))?;
                if n == 0 {
                    break;
                }
                filled += n;
            }
            if filled == 0 {
                break;
            }
            let slice = &buf[..filled];
            hasher.update(slice);

            let chunk_url = format!(
                "{origin}/api/v1/files/uploads/{}/chunks/{chunk_index}",
                urlencode(&upload_id)
            );
            let mut last_err = String::new();
            let mut ok_chunk = false;
            for attempt in 0..CHUNK_MAX_RETRIES {
                match client
                    .put(&chunk_url)
                    .bearer_auth(token)
                    .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
                    .body(slice.to_vec())
                    .send()
                    .await
                {
                    Ok(r) if r.status().is_success() => {
                        ok_chunk = true;
                        break;
                    }
                    Ok(r) => {
                        let status = r.status().as_u16();
                        let text = r.text().await.unwrap_or_default();
                        last_err = format!("chunk {chunk_index} failed (HTTP {status}): {text}");
                        if status < 500 && status != 429 {
                            break;
                        }
                    }
                    Err(err) => {
                        last_err = format!("chunk {chunk_index} transport error: {err}");
                    }
                }
                tokio::time::sleep(Duration::from_millis(250 * (1u64 << attempt))).await;
            }
            if !ok_chunk {
                return Err(last_err);
            }
            chunk_index += 1;
        }

        let sha256_hex = hex::encode(hasher.finalize());
        let complete_resp = client
            .post(format!(
                "{origin}/api/v1/files/uploads/{}/complete",
                urlencode(&upload_id)
            ))
            .bearer_auth(token)
            .json(&json!({ "sha256": sha256_hex }))
            .send()
            .await
            .map_err(|err| format!("failed to finalize chunked upload: {err}"))?;
        if !complete_resp.status().is_success() {
            let status = complete_resp.status().as_u16();
            let text = complete_resp.text().await.unwrap_or_default();
            return Err(format!(
                "hub rejected upload complete (HTTP {status}): {text}"
            ));
        }
        complete_resp
            .json::<FileDto>()
            .await
            .map_err(|err| format!("invalid complete upload response: {err}"))
    }
    .await;

    if upload_res.is_err() {
        let _ = client
            .delete(format!(
                "{origin}/api/v1/files/uploads/{}",
                urlencode(&upload_id)
            ))
            .bearer_auth(token)
            .send()
            .await;
    }
    upload_res
}

/// Stream a hub file response directly to `dest` (via an atomic sibling temp
/// file) with per-chunk idle timeout, byte cap enforcement and incremental
/// SHA-256 verification.
pub async fn download_stream_to_file(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    dest: &Path,
    max_bytes: Option<u64>,
    expected_sha256: Option<&str>,
) -> Result<(u64, String), String> {
    let response = tokio::time::timeout(
        STREAM_IDLE_TIMEOUT,
        client.get(url).bearer_auth(token).send(),
    )
    .await
    .map_err(|_| "could not be fetched in time".to_string())?
    .map_err(|err| format!("could not be fetched: {}", first_line(&err)))?;

    if !response.status().is_success() {
        return Err(format!(
            "could not be fetched (HTTP {})",
            response.status().as_u16()
        ));
    }
    if let Some(cap) = max_bytes
        && response.content_length().is_some_and(|len| len > cap)
    {
        return Err("is larger than the hub said it is".to_string());
    }
    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|err| format!("could not create destination directory: {err}"))?;
    }
    let tmp_name = format!(
        ".{}.berry-tmp.{}",
        dest.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        std::process::id()
    );
    let tmp_path = dest.with_file_name(tmp_name);
    let mut out = tokio::fs::File::create(&tmp_path)
        .await
        .map_err(|err| format!("could not be kept: {err}"))?;

    let mut stream = response.bytes_stream();
    let mut written: u64 = 0;
    let mut hasher = Sha256::new();

    let copy_res: Result<(), String> = async {
        while let Some(next) = tokio::time::timeout(STREAM_IDLE_TIMEOUT, stream.next())
            .await
            .map_err(|_| "stream timed out while downloading".to_string())?
        {
            let chunk = next.map_err(|err| format!("could not be read: {}", first_line(&err)))?;
            written = written.saturating_add(chunk.len() as u64);
            if let Some(cap) = max_bytes
                && written > cap
            {
                return Err("is larger than the hub said it is".to_string());
            }
            hasher.update(&chunk);
            out.write_all(&chunk)
                .await
                .map_err(|err| format!("could not be kept: {err}"))?;
        }
        out.flush()
            .await
            .map_err(|err| format!("could not be kept: {err}"))?;
        Ok(())
    }
    .await;

    drop(out);
    if let Err(err) = copy_res {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(err);
    }

    let actual_sha = hex::encode(hasher.finalize());
    if let Some(expected) = expected_sha256
        && !expected.eq_ignore_ascii_case(&actual_sha)
    {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(format!(
            "sha256 mismatch (expected {expected}, got {actual_sha})"
        ));
    }
    tokio::fs::rename(&tmp_path, dest).await.map_err(|err| {
        let _ = std::fs::remove_file(&tmp_path);
        format!("could not finalize file: {err}")
    })?;
    Ok((written, actual_sha))
}

fn first_line(err: &reqwest::Error) -> String {
    err.to_string()
        .lines()
        .next()
        .unwrap_or("the hub could not be reached")
        .to_string()
}

// ---------------------------------------------------------------------------
// High-level agent tool executors (shared by MCP bridge & ToolTransport/CLI)
// ---------------------------------------------------------------------------

/// Execute `send_file`: validate -> upload (`agent_deliver`) -> deliver event.
pub async fn tool_send_file(hub: &str, token: &str, cwd: &Path, args: &Value) -> Value {
    let raw_path = args.get("path").and_then(Value::as_str).unwrap_or("");
    let (path, size) = match validate_outbound_path(raw_path, cwd) {
        Ok(pair) => pair,
        Err(msg) => return fail(format!("Failed to send file: {msg}")),
    };
    let title = args
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let caption = args
        .get("caption")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let filename = args
        .get("filename")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let ttl_seconds = args.get("ttlSeconds").and_then(Value::as_i64);
    let display_mode = args
        .get("displayMode")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let no_poster = args
        .get("noPoster")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let uploaded = match upload_local_file(
        hub,
        token,
        &path,
        size,
        filename,
        "agent_deliver",
        title,
        ttl_seconds,
    )
    .await
    {
        Ok(dto) => dto,
        Err(msg) => return fail(format!("Failed to send file: {msg}")),
    };

    // Best-effort media metadata + video poster extraction so chat renders
    // inline players with crisp dimensions and instant cover frames.
    let mime_lower = uploaded.mime.to_ascii_lowercase();
    let mut media = crate::media_probe::MediaMetadata::default();
    let mut poster_file_id: Option<String> = None;
    if mime_lower.starts_with("image/") {
        if let Some((w, h)) = crate::media_probe::probe_image_dimensions(&path) {
            media.width = Some(w);
            media.height = Some(h);
        }
    } else if mime_lower.starts_with("video/") || mime_lower.starts_with("audio/") {
        media = crate::media_probe::probe_av_metadata(&path).await;
        if mime_lower.starts_with("video/")
            && !no_poster
            && let Some(poster_path) = crate::media_probe::extract_video_poster(&path).await
        {
            if let Ok(poster_meta) = std::fs::metadata(&poster_path)
                && poster_meta.len() > 0
                && let Ok(poster_dto) = upload_local_file(
                    hub,
                    token,
                    &poster_path,
                    poster_meta.len(),
                    Some("poster.jpg"),
                    "inline_media",
                    None,
                    ttl_seconds,
                )
                .await
            {
                poster_file_id = Some(poster_dto.file_id);
            }
            let _ = std::fs::remove_file(&poster_path);
        }
    }

    let mut deliver_body = json!({ "fileId": uploaded.file_id });
    if let Some(t) = title {
        deliver_body["title"] = json!(t);
    }
    if let Some(c) = caption {
        deliver_body["caption"] = json!(c);
    }
    if let Some(ttl) = ttl_seconds {
        deliver_body["ttlSeconds"] = json!(ttl);
    }
    if let Some(dm) = display_mode {
        deliver_body["displayMode"] = json!(dm);
    }
    if let Some(w) = media.width {
        deliver_body["width"] = json!(w);
    }
    if let Some(h) = media.height {
        deliver_body["height"] = json!(h);
    }
    if let Some(dur) = media.duration_ms {
        deliver_body["durationMs"] = json!(dur);
    }
    if let Some(ref pid) = poster_file_id {
        deliver_body["posterFileId"] = json!(pid);
    }
    let client = crate::relay_calls::http();
    let deliver_url = format!(
        "{}/api/v1/session-tools/files/deliver",
        hub.trim_end_matches('/')
    );
    match client
        .post(&deliver_url)
        .bearer_auth(token)
        .json(&deliver_body)
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => {
            let payload = r.json::<Value>().await.unwrap_or_else(|_| json!({}));
            let file_val = payload
                .get("file")
                .cloned()
                .unwrap_or_else(|| serde_json::to_value(&uploaded).unwrap_or_else(|_| json!({})));
            let resolved_mode = payload
                .get("displayMode")
                .and_then(Value::as_str)
                .unwrap_or("card");
            ok(json!({
                "delivered": true,
                "displayMode": resolved_mode,
                "file": file_val,
                "width": media.width,
                "height": media.height,
                "durationMs": media.duration_ms,
                "posterFileId": poster_file_id,
            })
            .to_string())
        }
        Ok(r) => {
            let status = r.status().as_u16();
            let text = r.text().await.unwrap_or_default();
            fail(format!(
                "Uploaded file {} but failed to emit delivery card (HTTP {status}): {text}",
                uploaded.file_id
            ))
        }
        Err(err) => fail(format!(
            "Uploaded file {} but failed to notify hub: {err}",
            uploaded.file_id
        )),
    }
}

/// Execute `file_put`: upload a local file as a `peer_relay` blob without
/// posting a card to the chat, returning its `fileId` and checksum.
pub async fn tool_file_put(hub: &str, token: &str, cwd: &Path, args: &Value) -> Value {
    let raw_path = args.get("path").and_then(Value::as_str).unwrap_or("");
    let (path, size) = match validate_outbound_path(raw_path, cwd) {
        Ok(pair) => pair,
        Err(msg) => return fail(format!("Failed to upload relay file: {msg}")),
    };
    let filename = args
        .get("filename")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let title = args
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let ttl_seconds = args.get("ttlSeconds").and_then(Value::as_i64);

    match upload_local_file(
        hub,
        token,
        &path,
        size,
        filename,
        "peer_relay",
        title,
        ttl_seconds,
    )
    .await
    {
        Ok(dto) => ok(serde_json::to_string(&dto).unwrap_or_else(|_| "{}".to_string())),
        Err(msg) => fail(format!("Failed to upload relay file: {msg}")),
    }
}

/// Execute `file_get`: obtain a short-lived grant from the hub and stream the
/// file to `out` (or `<cwd>/.berry-received/<filename>`).
pub async fn tool_file_get(hub: &str, token: &str, cwd: &Path, args: &Value) -> Value {
    let Some(file_id) = args
        .get("fileId")
        .or_else(|| args.get("file_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return fail("fileId is required.");
    };
    let origin = hub.trim_end_matches('/');
    let client = crate::relay_calls::http();
    let grant_resp = match client
        .post(format!(
            "{origin}/api/v1/session-tools/files/{}/grant",
            urlencode(file_id)
        ))
        .bearer_auth(token)
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => match r.json::<FileGrantResponse>().await {
            Ok(g) => g,
            Err(err) => return fail(format!("Invalid file grant response: {err}")),
        },
        Ok(r) => {
            let status = r.status().as_u16();
            let text = r.text().await.unwrap_or_default();
            return fail(format!(
                "Failed to obtain file grant (HTTP {status}): {text}"
            ));
        }
        Err(err) => return fail(format!("Failed to contact hub for file grant: {err}")),
    };

    let safe_name = sanitize_filename(&grant_resp.filename);
    let dest = match args
        .get("out")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw_out) => {
            let p = if Path::new(raw_out).is_absolute() {
                PathBuf::from(raw_out)
            } else {
                cwd.join(raw_out)
            };
            if p.is_dir() || raw_out.ends_with('/') {
                p.join(&safe_name)
            } else {
                p
            }
        }
        None => cwd.join(".berry-received").join(&safe_name),
    };

    if crate::sensitive_paths::is_credential_sensitive_resolved(&dest)
        || extra_sensitive_check(&dest)
    {
        return fail("Refused to write file into a protected/sensitive location.");
    }

    let dl_url = format!("{origin}{}", grant_resp.download_url);
    let max_bytes = (grant_resp.size > 0).then_some(grant_resp.size as u64 + 1);
    match download_stream_to_file(
        client,
        &dl_url,
        &grant_resp.download_token,
        &dest,
        max_bytes,
        Some(&grant_resp.sha256),
    )
    .await
    {
        Ok((written, sha256)) => ok(json!({
            "fileId": grant_resp.file_id,
            "path": dest.to_string_lossy(),
            "filename": grant_resp.filename,
            "mime": grant_resp.mime,
            "size": written,
            "sha256": sha256,
        })
        .to_string()),
        Err(msg) => fail(format!("Failed to download file {file_id}: {msg}")),
    }
}

/// Execute `file_ls`: list available files in this session's namespace.
pub async fn tool_file_ls(hub: &str, token: &str, args: &Value) -> Value {
    let origin = hub.trim_end_matches('/');
    let mut params: Vec<String> = Vec::new();
    if let Some(sid) = args
        .get("sessionId")
        .or_else(|| args.get("session_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        params.push(format!("sessionId={}", urlencode(sid)));
    }
    if let Some(purpose) = args
        .get("purpose")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        params.push(format!("purpose={}", urlencode(purpose)));
    }
    if let Some(limit) = args.get("limit").and_then(Value::as_i64) {
        params.push(format!("limit={}", limit.clamp(1, 200)));
    }
    let url = if params.is_empty() {
        format!("{origin}/api/v1/session-tools/files")
    } else {
        format!("{origin}/api/v1/session-tools/files?{}", params.join("&"))
    };
    let client = crate::relay_calls::http();
    match client.get(&url).bearer_auth(token).send().await {
        Ok(r) if r.status().is_success() => {
            let text = r.text().await.unwrap_or_else(|_| "{}".to_string());
            ok(text)
        }
        Ok(r) => {
            let status = r.status().as_u16();
            let text = r.text().await.unwrap_or_default();
            fail(format!("Failed to list files (HTTP {status}): {text}"))
        }
        Err(err) => fail(format!("Failed to list files: {err}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outbound_path_blocks_sensitive_credentials() {
        let dir = std::env::temp_dir().join(format!("berry-ft-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let ssh_dir = dir.join(".ssh");
        let _ = std::fs::create_dir_all(&ssh_dir);
        let key_file = ssh_dir.join("id_ed25519");
        let _ = std::fs::write(&key_file, "PRIVATE KEY\n");
        assert!(validate_outbound_path(key_file.to_str().unwrap(), &dir).is_err());
        let env_file = dir.join(".env");
        let _ = std::fs::write(&env_file, "SECRET=1\n");
        assert!(validate_outbound_path(env_file.to_str().unwrap(), &dir).is_err());
        let cred_file = dir.join("shlii.credentials.env");
        let _ = std::fs::write(&cred_file, "KEY=1\n");
        assert!(validate_outbound_path(cred_file.to_str().unwrap(), &dir).is_err());
        let normal = dir.join("report.pdf");
        let _ = std::fs::write(&normal, b"%PDF-1.4\n");
        assert!(validate_outbound_path(normal.to_str().unwrap(), &dir).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mime_guessing_covers_common_office_and_archive_types() {
        assert_eq!(guess_mime(Path::new("a.pdf")), "application/pdf");
        assert_eq!(
            guess_mime(Path::new("a.xlsx")),
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        );
        assert_eq!(guess_mime(Path::new("a.zip")), "application/zip");
        assert_eq!(
            guess_mime(Path::new("unknown.xyz")),
            "application/octet-stream"
        );
    }
}
