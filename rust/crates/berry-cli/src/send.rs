//! Unified media & file delivery engine for `berry send` (`P11` / `2.2-W2-07`).
//!
//! Supports two seamless transports:
//! - **Inside a Runner turn (`BERRY_TOOL_SOCK` set, no foreign `--session`)**:
//!   forwards to Runner's `local/send_file` (or `local/file_put` for `--as relay`)
//!   with zero token exposure to the agent subprocess.
//! - **Standalone (terminal / background script / external agent / explicit `--session`)**:
//!   validates the local path against sensitive credential patterns, sniffs real
//!   MIME + media dimensions/duration + best-effort video poster frame, streams
//!   direct (≤4 MiB) or 4 MiB chunked upload with SHA-256 directly to Hub, and
//!   calls `POST /api/v1/sessions/{id}/files/deliver` to emit a durable
//!   `artifact.file` event in the session timeline.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use berry_protocol::{FileDto, InitFileUploadResponse};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;

use crate::{Cli, EXIT_ERR, EXIT_OK, emit_json, invoke_tool, resolve_hub_and_token};

const DIRECT_UPLOAD_THRESHOLD: u64 = 4 * 1024 * 1024;
const DEFAULT_CHUNK_BYTES: usize = 4 * 1024 * 1024;
const CHUNK_MAX_RETRIES: u32 = 3;
const FFPROBE_TIMEOUT: Duration = Duration::from_secs(5);
const FFMPEG_POSTER_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Debug, Clone)]
pub(crate) struct SendOptions {
    pub paths: Vec<String>,
    pub mode: String,
    pub title: Option<String>,
    pub caption: Option<String>,
    pub filename: Option<String>,
    pub ttl_seconds: Option<i64>,
    pub session_id: Option<String>,
    pub no_poster: bool,
}

/// Parse human-friendly TTL strings (`30d`, `7d`, `24h`, `15m`, `3600`, `0`).
pub(crate) fn parse_ttl_spec(raw: &str) -> Result<i64, String> {
    let s = raw.trim().to_ascii_lowercase();
    if s.is_empty() {
        return Err("ttl must not be empty".to_string());
    }
    if let Ok(secs) = s.parse::<i64>() {
        if secs < 0 {
            return Err("ttl must be >= 0".to_string());
        }
        return Ok(secs);
    }
    let (num_part, mult) = if let Some(n) = s.strip_suffix('d') {
        (n, 86_400i64)
    } else if let Some(n) = s.strip_suffix('h') {
        (n, 3_600i64)
    } else if let Some(n) = s.strip_suffix('m') {
        (n, 60i64)
    } else if let Some(n) = s.strip_suffix('s') {
        (n, 1i64)
    } else {
        return Err(format!(
            "invalid ttl '{raw}': use seconds (e.g. 3600) or suffix s/m/h/d (e.g. 7d, 24h)"
        ));
    };
    let n = num_part
        .trim()
        .parse::<i64>()
        .map_err(|_| format!("invalid ttl '{raw}'"))?;
    if n < 0 {
        return Err("ttl must be >= 0".to_string());
    }
    n.checked_mul(mult)
        .ok_or_else(|| format!("ttl overflow: '{raw}'"))
}

fn normalize_mode(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "auto" => Ok("auto"),
        "inline" => Ok("inline"),
        "card" => Ok("card"),
        "relay" => Ok("relay"),
        other => Err(format!(
            "invalid --as '{other}': expected auto, inline, card, or relay"
        )),
    }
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

fn guess_mime(path: &Path) -> &'static str {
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
        Some("avif") => "image/avif",
        Some("mp4") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        Some("mp3") => "audio/mpeg",
        Some("m4a") => "audio/mp4",
        Some("ogg" | "opus") => "audio/ogg",
        Some("wav") => "audio/wav",
        Some("apk") => "application/vnd.android.package-archive",
        _ => "application/octet-stream",
    }
}

fn sniff_mime(path: &Path, fallback: &'static str) -> &'static str {
    let Ok(mut file) = std::fs::File::open(path) else {
        return fallback;
    };
    let mut head = [0u8; 64];
    let Ok(n) = file.read(&mut head) else {
        return fallback;
    };
    let b = &head[..n];
    if b.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return "image/png";
    }
    if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg";
    }
    if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        return "image/gif";
    }
    if b.len() >= 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        return "image/webp";
    }
    if b.len() >= 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WAVE" {
        return "audio/wav";
    }
    if b.len() >= 12 && &b[4..8] == b"ftyp" {
        let brand = &b[8..12];
        if brand == b"avif" || brand == b"avis" {
            return "image/avif";
        }
        if brand == b"qt  " {
            return "video/quicktime";
        }
        if brand == b"M4A " || brand == b"M4B " {
            return "audio/mp4";
        }
        return "video/mp4";
    }
    if b.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return if fallback == "video/x-matroska" || fallback == "audio/webm" {
            fallback
        } else {
            "video/webm"
        };
    }
    if b.starts_with(b"OggS") {
        return "audio/ogg";
    }
    if b.starts_with(b"%PDF-") {
        return "application/pdf";
    }
    fallback
}

fn is_sensitive_path(canonical: &Path) -> bool {
    let s = canonical.to_string_lossy();
    if s == "/etc/shadow" || s == "/etc/gshadow" {
        return true;
    }
    for comp in canonical.components() {
        if let Some(part) = comp.as_os_str().to_str()
            && matches!(part, ".ssh" | ".aws" | ".gnupg" | ".kube" | ".berry-rust")
        {
            return true;
        }
    }
    if let Some(name) = canonical.file_name().and_then(|n| n.to_str()) {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            ".netrc" | ".git-credentials" | "id_rsa" | "id_ed25519"
        ) || lower.ends_with(".credentials.env")
            || (lower.ends_with(".pem") && lower.contains("key"))
        {
            return true;
        }
    }
    false
}

fn probe_image_dimensions(path: &Path) -> Option<(u32, u32)> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut buf = [0u8; 65536];
    let n = file.read(&mut buf).ok()?;
    let b = &buf[..n];
    if b.len() >= 24 && b.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        let w = u32::from_be_bytes([b[16], b[17], b[18], b[19]]);
        let h = u32::from_be_bytes([b[20], b[21], b[22], b[23]]);
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    if b.len() >= 10 && (b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a")) {
        let w = u16::from_le_bytes([b[6], b[7]]) as u32;
        let h = u16::from_le_bytes([b[8], b[9]]) as u32;
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    if b.len() >= 4 && b[0] == 0xFF && b[1] == 0xD8 {
        let mut i = 2;
        while i + 9 < b.len() {
            if b[i] != 0xFF {
                i += 1;
                continue;
            }
            while i < b.len() && b[i] == 0xFF {
                i += 1;
            }
            if i >= b.len() {
                break;
            }
            let marker = b[i];
            i += 1;
            if marker == 0xD9 || marker == 0xDA {
                break;
            }
            if (0xD0..=0xD8).contains(&marker) || marker == 0x01 {
                continue;
            }
            if i + 2 > b.len() {
                break;
            }
            let seg_len = u16::from_be_bytes([b[i], b[i + 1]]) as usize;
            if seg_len < 2 || i + seg_len > b.len() {
                break;
            }
            if matches!(marker, 0xC0..=0xC3) && seg_len >= 7 {
                let h = u16::from_be_bytes([b[i + 3], b[i + 4]]) as u32;
                let w = u16::from_be_bytes([b[i + 5], b[i + 6]]) as u32;
                if w > 0 && h > 0 {
                    return Some((w, h));
                }
            }
            i += seg_len;
        }
    }
    None
}

async fn probe_av_metadata(path: &Path) -> (Option<u32>, Option<u32>, Option<i64>) {
    let output = tokio::time::timeout(
        FFPROBE_TIMEOUT,
        tokio::process::Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-print_format",
                "json",
                "-show_streams",
                "-show_format",
            ])
            .arg(path)
            .output(),
    )
    .await;
    let Ok(Ok(out)) = output else {
        return (None, None, None);
    };
    if !out.status.success() {
        return (None, None, None);
    }
    let Ok(val) = serde_json::from_slice::<Value>(&out.stdout) else {
        return (None, None, None);
    };
    let mut width = None;
    let mut height = None;
    if let Some(streams) = val.get("streams").and_then(Value::as_array) {
        for s in streams {
            if s.get("codec_type").and_then(Value::as_str) == Some("video") {
                width = s
                    .get("width")
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
                    .filter(|&v| v > 0);
                height = s
                    .get("height")
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
                    .filter(|&v| v > 0);
                break;
            }
        }
    }
    let duration_ms = val
        .get("format")
        .and_then(|f| f.get("duration"))
        .and_then(Value::as_str)
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|d| d.is_finite() && *d > 0.0)
        .map(|d| (d * 1000.0).round() as i64);
    (width, height, duration_ms)
}

async fn extract_video_poster(path: &Path) -> Option<PathBuf> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let poster = std::env::temp_dir().join(format!(
        "berry-cli-poster-{}-{nanos:x}.jpg",
        std::process::id()
    ));
    for ss in [Some("0.5"), None] {
        let mut cmd = tokio::process::Command::new("ffmpeg");
        cmd.args(["-y", "-loglevel", "error"]);
        if let Some(t) = ss {
            cmd.args(["-ss", t]);
        }
        cmd.arg("-i")
            .arg(path)
            .args([
                "-frames:v",
                "1",
                "-vf",
                "scale='min(960,iw)':-2",
                "-q:v",
                "4",
            ])
            .arg(&poster);
        if matches!(tokio::time::timeout(FFMPEG_POSTER_TIMEOUT, cmd.output()).await, Ok(Ok(o)) if o.status.success())
            && std::fs::metadata(&poster)
                .map(|m| m.len() > 0)
                .unwrap_or(false)
        {
            return Some(poster);
        }
        let _ = std::fs::remove_file(&poster);
    }
    None
}

#[allow(clippy::too_many_arguments)]
async fn upload_direct_or_chunked(
    client: &reqwest::Client,
    hub: &str,
    token: &str,
    path: &Path,
    size: u64,
    filename_override: Option<&str>,
    purpose: &str,
    title: Option<&str>,
    ttl_seconds: Option<i64>,
) -> Result<FileDto, String> {
    let origin = hub.trim_end_matches('/');
    let filename = filename_override
        .map(sanitize_filename)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            sanitize_filename(path.file_name().and_then(|n| n.to_str()).unwrap_or("file"))
        });
    let mime = sniff_mime(path, guess_mime(path));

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
            .map_err(|err| format!("invalid upload response: {err}"));
    }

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
        .map_err(|err| format!("failed to init chunked upload: {err}"))?;
    if !init_resp.status().is_success() {
        let status = init_resp.status().as_u16();
        let text = init_resp.text().await.unwrap_or_default();
        return Err(format!(
            "hub rejected chunked upload init (HTTP {status}): {text}"
        ));
    }
    let init = init_resp
        .json::<InitFileUploadResponse>()
        .await
        .map_err(|err| format!("invalid upload init response: {err}"))?;
    let chunk_size = usize::try_from(init.chunk_size)
        .ok()
        .filter(|&n| (64 * 1024..=16 * 1024 * 1024).contains(&n))
        .unwrap_or(DEFAULT_CHUNK_BYTES);
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|err| format!("failed to open file: {err}"))?;
    let mut buf = vec![0u8; chunk_size];
    let mut hasher = Sha256::new();
    let mut chunk_index: u64 = 0;
    loop {
        let mut filled = 0usize;
        while filled < chunk_size {
            let n = file
                .read(&mut buf[filled..])
                .await
                .map_err(|err| format!("failed to read file: {err}"))?;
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
            init.upload_id
        );
        let mut last_err = String::new();
        let mut uploaded = false;
        for attempt in 1..=CHUNK_MAX_RETRIES {
            match client
                .put(&chunk_url)
                .bearer_auth(token)
                .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
                .body(slice.to_vec())
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => {
                    uploaded = true;
                    break;
                }
                Ok(r) => {
                    let st = r.status().as_u16();
                    let txt = r.text().await.unwrap_or_default();
                    last_err = format!("HTTP {st}: {txt}");
                    if st < 500 && st != 429 {
                        break;
                    }
                }
                Err(err) => last_err = err.to_string(),
            }
            tokio::time::sleep(Duration::from_millis(250 * u64::from(attempt))).await;
        }
        if !uploaded {
            let _ = client
                .delete(format!("{origin}/api/v1/files/uploads/{}", init.upload_id))
                .bearer_auth(token)
                .send()
                .await;
            return Err(format!("chunk {chunk_index} upload failed: {last_err}"));
        }
        chunk_index += 1;
    }
    let sha256 = format!("{:x}", hasher.finalize());
    let complete_resp = client
        .post(format!(
            "{origin}/api/v1/files/uploads/{}/complete",
            init.upload_id
        ))
        .bearer_auth(token)
        .json(&json!({ "sha256": sha256, "chunks": chunk_index }))
        .send()
        .await
        .map_err(|err| format!("failed to finalize chunked upload: {err}"))?;
    if !complete_resp.status().is_success() {
        let status = complete_resp.status().as_u16();
        let text = complete_resp.text().await.unwrap_or_default();
        return Err(format!(
            "hub rejected chunked upload complete (HTTP {status}): {text}"
        ));
    }
    complete_resp
        .json::<FileDto>()
        .await
        .map_err(|err| format!("invalid complete response: {err}"))
}

async fn materialize_stdin(filename_hint: Option<&str>) -> Result<(PathBuf, String), String> {
    let mut data = Vec::new();
    tokio::io::stdin()
        .read_to_end(&mut data)
        .await
        .map_err(|err| format!("failed to read stdin: {err}"))?;
    if data.is_empty() {
        return Err("stdin is empty (0 bytes)".to_string());
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let fname = filename_hint
        .map(sanitize_filename)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "stdin.bin".to_string());
    let tmp = std::env::temp_dir().join(format!(
        "berry-stdin-{}-{nanos:x}-{fname}",
        std::process::id()
    ));
    tokio::fs::write(&tmp, &data)
        .await
        .map_err(|err| format!("failed to spool stdin to temp file: {err}"))?;
    Ok((tmp, fname))
}

fn can_use_runner_sock(session_override: Option<&str>) -> bool {
    #[cfg(unix)]
    {
        let has_sock = std::env::var("BERRY_TOOL_SOCK")
            .ok()
            .is_some_and(|s| !s.trim().is_empty());
        if !has_sock {
            return false;
        }
        let Some(target) = session_override.map(str::trim).filter(|s| !s.is_empty()) else {
            return true;
        };
        std::env::var("BERRY_SESSION_ID")
            .ok()
            .map(|s| s.trim().to_string())
            .as_deref()
            == Some(target)
    }
    #[cfg(not(unix))]
    {
        let _ = session_override;
        false
    }
}

#[allow(clippy::too_many_arguments)]
async fn send_one_standalone(
    cli: &Cli,
    client: &reqwest::Client,
    hub: &str,
    token: &str,
    raw_path: &str,
    mode: &str,
    opts: &SendOptions,
    filename_override: Option<&str>,
) -> Result<Value, String> {
    let canonical =
        std::fs::canonicalize(raw_path).map_err(|_| format!("file not found: {raw_path}"))?;
    if is_sensitive_path(&canonical) {
        return Err("path is in a protected/sensitive location".to_string());
    }
    let meta =
        std::fs::metadata(&canonical).map_err(|err| format!("cannot stat {raw_path}: {err}"))?;
    if !meta.is_file() {
        return Err("path must refer to a regular file".to_string());
    }
    if meta.len() == 0 {
        return Err("file is empty (0 bytes)".to_string());
    }
    let purpose = if mode == "relay" {
        "peer_relay"
    } else {
        "agent_deliver"
    };
    let uploaded = upload_direct_or_chunked(
        client,
        hub,
        token,
        &canonical,
        meta.len(),
        filename_override,
        purpose,
        opts.title.as_deref(),
        opts.ttl_seconds,
    )
    .await?;

    if mode == "relay" {
        return Ok(json!({
            "status": "ok",
            "mode": "relay",
            "file": uploaded,
        }));
    }

    let session_id = opts
        .session_id
        .clone()
        .or_else(|| std::env::var("BERRY_SESSION_ID").ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "missing target session: pass --session <id> or set BERRY_SESSION_ID (or use --as relay)".to_string()
        })?;

    let mime_lower = uploaded.mime.to_ascii_lowercase();
    let (mut width, mut height, mut duration_ms) = (None, None, None);
    let mut poster_file_id = None;
    if mime_lower.starts_with("image/") {
        if let Some((w, h)) = probe_image_dimensions(&canonical) {
            width = Some(w);
            height = Some(h);
        }
    } else if mime_lower.starts_with("video/") || mime_lower.starts_with("audio/") {
        (width, height, duration_ms) = probe_av_metadata(&canonical).await;
        if mime_lower.starts_with("video/")
            && !opts.no_poster
            && let Some(poster_path) = extract_video_poster(&canonical).await
        {
            if let Ok(pm) = std::fs::metadata(&poster_path)
                && pm.len() > 0
                && let Ok(pdto) = upload_direct_or_chunked(
                    client,
                    hub,
                    token,
                    &poster_path,
                    pm.len(),
                    Some("poster.jpg"),
                    "inline_media",
                    None,
                    opts.ttl_seconds,
                )
                .await
            {
                poster_file_id = Some(pdto.file_id);
            }
            let _ = std::fs::remove_file(&poster_path);
        }
    }

    let mut body = json!({
        "fileId": uploaded.file_id,
        "displayMode": mode,
    });
    if let Some(t) = opts
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        body["title"] = json!(t);
    }
    if let Some(c) = opts
        .caption
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        body["caption"] = json!(c);
    }
    if let Some(ttl) = opts.ttl_seconds {
        body["ttlSeconds"] = json!(ttl);
    }
    if let Some(w) = width {
        body["width"] = json!(w);
    }
    if let Some(h) = height {
        body["height"] = json!(h);
    }
    if let Some(d) = duration_ms {
        body["durationMs"] = json!(d);
    }
    if let Some(ref pid) = poster_file_id {
        body["posterFileId"] = json!(pid);
    }
    let deliver_url = format!(
        "{}/api/v1/sessions/{}/files/deliver",
        hub.trim_end_matches('/'),
        urlencode(&session_id)
    );
    let mut req = client.post(&deliver_url).bearer_auth(token).json(&body);
    if let Some(ref key) = cli.idempotency_key {
        req = req.header("x-idempotency-key", key);
    }
    let resp = req.send().await.map_err(|err| {
        format!(
            "uploaded {} but failed to deliver to session: {err}",
            uploaded.file_id
        )
    })?;
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!(
            "uploaded {} but hub rejected session delivery (HTTP {status}): {text}",
            uploaded.file_id
        ));
    }
    let payload = resp.json::<Value>().await.unwrap_or_else(|_| json!({}));
    Ok(json!({
        "status": "ok",
        "delivered": true,
        "sessionId": session_id,
        "displayMode": payload.get("displayMode").and_then(Value::as_str).unwrap_or(mode),
        "file": payload.get("file").cloned().unwrap_or_else(|| serde_json::to_value(&uploaded).unwrap_or(Value::Null)),
        "width": width,
        "height": height,
        "durationMs": duration_ms,
        "posterFileId": poster_file_id,
    }))
}

/// Run `berry send` / `berry send-file` / `berry display-image` across one or
/// more files (or `-` stdin), choosing `BERRY_TOOL_SOCK` inside a turn or
/// direct Hub upload + session delivery outside a turn.
pub(crate) async fn run_send(cli: &Cli, opts: SendOptions) -> u8 {
    let mode = match normalize_mode(&opts.mode) {
        Ok(m) => m,
        Err(msg) => {
            emit_json(
                &json!({"status": "error", "code": "invalid_args", "message": msg}),
                cli.pretty,
            );
            return EXIT_ERR;
        }
    };
    if opts.paths.is_empty() {
        emit_json(
            &json!({"status": "error", "code": "invalid_args", "message": "at least one file path (or '-' for stdin) is required"}),
            cli.pretty,
        );
        return EXIT_ERR;
    }
    if opts.paths.len() > 1 && opts.filename.is_some() {
        emit_json(
            &json!({"status": "error", "code": "invalid_args", "message": "--filename can only be used when sending a single file"}),
            cli.pretty,
        );
        return EXIT_ERR;
    }

    let mut temp_files: Vec<PathBuf> = Vec::new();
    let mut resolved_items: Vec<(String, Option<String>)> = Vec::with_capacity(opts.paths.len());
    for raw in &opts.paths {
        if raw == "-" {
            match materialize_stdin(opts.filename.as_deref()).await {
                Ok((tmp, fname)) => {
                    let s = tmp.to_string_lossy().to_string();
                    temp_files.push(tmp);
                    resolved_items.push((s, Some(fname)));
                }
                Err(msg) => {
                    for t in &temp_files {
                        let _ = std::fs::remove_file(t);
                    }
                    emit_json(
                        &json!({"status": "error", "code": "stdin_error", "message": msg}),
                        cli.pretty,
                    );
                    return EXIT_ERR;
                }
            }
        } else {
            resolved_items.push((raw.clone(), opts.filename.clone()));
        }
    }

    let exit = if can_use_runner_sock(opts.session_id.as_deref()) {
        let mut rc = EXIT_OK;
        for (path, fname) in &resolved_items {
            let mut args = json!({ "path": path });
            if let Some(t) = &opts.title {
                args["title"] = json!(t);
            }
            if let Some(c) = &opts.caption {
                args["caption"] = json!(c);
            }
            if let Some(f) = fname {
                args["filename"] = json!(f);
            }
            if let Some(ttl) = opts.ttl_seconds {
                args["ttlSeconds"] = json!(ttl);
            }
            if mode != "relay" {
                args["displayMode"] = json!(mode);
                if opts.no_poster {
                    args["noPoster"] = json!(true);
                }
            }
            let tool = if mode == "relay" {
                berry_tools::names::FILE_PUT
            } else {
                berry_tools::names::SEND_FILE
            };
            let step_rc = invoke_tool(cli, tool, args, None).await;
            if step_rc != EXIT_OK {
                rc = step_rc;
            }
        }
        rc
    } else {
        let (hub, token) = match resolve_hub_and_token(cli) {
            Ok(v) => v,
            Err(msg) => {
                for t in &temp_files {
                    let _ = std::fs::remove_file(t);
                }
                emit_json(
                    &json!({"status": "error", "code": "config_error", "message": msg}),
                    cli.pretty,
                );
                return EXIT_ERR;
            }
        };
        let client = reqwest::Client::new();
        let mut results = Vec::with_capacity(resolved_items.len());
        let mut any_err = false;
        for (path, fname) in &resolved_items {
            match send_one_standalone(
                cli,
                &client,
                &hub,
                &token,
                path,
                mode,
                &opts,
                fname.as_deref(),
            )
            .await
            {
                Ok(val) => results.push(val),
                Err(msg) => {
                    any_err = true;
                    results.push(json!({"status": "error", "path": path, "message": msg}));
                }
            }
        }
        if results.len() == 1 {
            emit_json(&results[0], cli.pretty);
        } else {
            emit_json(
                &json!({
                    "status": if any_err { "partial_error" } else { "ok" },
                    "results": results,
                }),
                cli.pretty,
            );
        }
        if any_err { EXIT_ERR } else { EXIT_OK }
    };

    for t in &temp_files {
        let _ = std::fs::remove_file(t);
    }
    exit
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_human_ttl_specs() {
        assert_eq!(parse_ttl_spec("30d").unwrap(), 30 * 86_400);
        assert_eq!(parse_ttl_spec("24h").unwrap(), 86_400);
        assert_eq!(parse_ttl_spec("15m").unwrap(), 900);
        assert_eq!(parse_ttl_spec("3600").unwrap(), 3600);
        assert_eq!(parse_ttl_spec("0").unwrap(), 0);
        assert!(parse_ttl_spec("-5").is_err());
        assert!(parse_ttl_spec("3w").is_err());
    }

    #[test]
    fn blocks_sensitive_credential_paths() {
        assert!(is_sensitive_path(Path::new("/Users/me/.ssh/id_ed25519")));
        assert!(is_sensitive_path(Path::new(
            "/Users/me/.berry-rust/hub.env"
        )));
        assert!(is_sensitive_path(Path::new("/tmp/foo.credentials.env")));
        assert!(is_sensitive_path(Path::new("/etc/shadow")));
        assert!(!is_sensitive_path(Path::new(
            "/tmp/berryos-desktop-demo.mp4"
        )));
    }
}
