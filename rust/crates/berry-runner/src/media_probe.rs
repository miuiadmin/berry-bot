//! Lightweight local media MIME sniffing, image dimension parsing, and
//! best-effort `ffprobe`/`ffmpeg` video metadata + poster frame extraction
//! for unified file/media delivery (`P11` / `2.2-W2-07`).

use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

const FFPROBE_TIMEOUT: Duration = Duration::from_secs(5);
const FFMPEG_POSTER_TIMEOUT: Duration = Duration::from_secs(8);

/// Optional media metadata extracted before emitting `artifact.file`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MediaMetadata {
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub duration_ms: Option<i64>,
}

/// Sniff real MIME from file header magic bytes, falling back to extension.
pub fn sniff_mime(path: &Path, fallback: &'static str) -> &'static str {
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
    if b.starts_with(b"BM") {
        return "image/bmp";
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
        // EBML: WebM vs Matroska — trust extension when specific.
        if fallback == "video/x-matroska" || fallback == "audio/webm" {
            return fallback;
        }
        return "video/webm";
    }
    if b.starts_with(b"OggS") {
        return "audio/ogg";
    }
    if (b.starts_with(b"ID3") || (b.len() >= 2 && b[0] == 0xFF && (b[1] & 0xE0) == 0xE0))
        && (fallback.starts_with("audio/") || fallback == "application/octet-stream")
    {
        return "audio/mpeg";
    }
    if b.starts_with(b"%PDF-") {
        return "application/pdf";
    }
    if b.starts_with(&[0x1F, 0x8B]) {
        return "application/gzip";
    }
    if b.starts_with(&[0x28, 0xB5, 0x2F, 0xFD]) {
        return "application/zstd";
    }
    fallback
}

/// Parse PNG / GIF / JPEG dimensions from the file header without decoding pixels.
pub fn probe_image_dimensions(path: &Path) -> Option<(u32, u32)> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut buf = [0u8; 65536];
    let n = file.read(&mut buf).ok()?;
    let b = &buf[..n];

    // PNG: IHDR chunk width/height at offsets 16..24 (big-endian u32).
    if b.len() >= 24 && b.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        let w = u32::from_be_bytes([b[16], b[17], b[18], b[19]]);
        let h = u32::from_be_bytes([b[20], b[21], b[22], b[23]]);
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    // GIF: logical screen width/height at offsets 6..10 (little-endian u16).
    if b.len() >= 10 && (b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a")) {
        let w = u16::from_le_bytes([b[6], b[7]]) as u32;
        let h = u16::from_le_bytes([b[8], b[9]]) as u32;
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    // JPEG: scan SOF0/SOF1/SOF2 markers.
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

/// Best-effort `ffprobe` for video/audio dimensions and duration.
pub async fn probe_av_metadata(path: &Path) -> MediaMetadata {
    let output = tokio::time::timeout(
        FFPROBE_TIMEOUT,
        tokio::process::Command::new("ffprobe")
            .arg("-v")
            .arg("error")
            .arg("-print_format")
            .arg("json")
            .arg("-show_streams")
            .arg("-show_format")
            .arg(path)
            .output(),
    )
    .await;
    let Ok(Ok(out)) = output else {
        return MediaMetadata::default();
    };
    if !out.status.success() {
        return MediaMetadata::default();
    }
    let Ok(val) = serde_json::from_slice::<Value>(&out.stdout) else {
        return MediaMetadata::default();
    };
    let mut meta = MediaMetadata::default();
    if let Some(streams) = val.get("streams").and_then(Value::as_array) {
        for s in streams {
            if s.get("codec_type").and_then(Value::as_str) == Some("video") {
                meta.width = s
                    .get("width")
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
                    .filter(|&v| v > 0);
                meta.height = s
                    .get("height")
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
                    .filter(|&v| v > 0);
                break;
            }
        }
    }
    if let Some(dur_s) = val
        .get("format")
        .and_then(|f| f.get("duration"))
        .and_then(Value::as_str)
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|d| d.is_finite() && *d > 0.0)
    {
        meta.duration_ms = Some((dur_s * 1000.0).round() as i64);
    }
    meta
}

/// Best-effort JPEG poster thumbnail for a video file using `ffmpeg`.
/// Returns a temporary JPEG path that the caller must remove after uploading.
pub async fn extract_video_poster(path: &Path) -> Option<PathBuf> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let poster =
        std::env::temp_dir().join(format!("berry-poster-{}-{nanos:x}.jpg", std::process::id()));
    let run = tokio::time::timeout(
        FFMPEG_POSTER_TIMEOUT,
        tokio::process::Command::new("ffmpeg")
            .arg("-y")
            .arg("-loglevel")
            .arg("error")
            .arg("-ss")
            .arg("0.5")
            .arg("-i")
            .arg(path)
            .arg("-frames:v")
            .arg("1")
            .arg("-vf")
            .arg("scale='min(960,iw)':-2")
            .arg("-q:v")
            .arg("4")
            .arg(&poster)
            .output(),
    )
    .await;
    let ok = matches!(run, Ok(Ok(out)) if out.status.success())
        && std::fs::metadata(&poster)
            .map(|m| m.len() > 0)
            .unwrap_or(false);
    if ok {
        return Some(poster);
    }
    let _ = std::fs::remove_file(&poster);
    // Retry at t=0 for ultra-short clips (<0.5s).
    let retry = tokio::time::timeout(
        FFMPEG_POSTER_TIMEOUT,
        tokio::process::Command::new("ffmpeg")
            .arg("-y")
            .arg("-loglevel")
            .arg("error")
            .arg("-i")
            .arg(path)
            .arg("-frames:v")
            .arg("1")
            .arg("-vf")
            .arg("scale='min(960,iw)':-2")
            .arg("-q:v")
            .arg("4")
            .arg(&poster)
            .output(),
    )
    .await;
    let retry_ok = matches!(retry, Ok(Ok(out)) if out.status.success())
        && std::fs::metadata(&poster)
            .map(|m| m.len() > 0)
            .unwrap_or(false);
    if retry_ok {
        Some(poster)
    } else {
        let _ = std::fs::remove_file(&poster);
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniffs_mp4_png_gif_and_reads_png_dimensions() {
        let dir = std::env::temp_dir().join(format!("berry-mp-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // Minimal PNG header with 320x240 IHDR
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        png.extend_from_slice(&13u32.to_be_bytes());
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&320u32.to_be_bytes());
        png.extend_from_slice(&240u32.to_be_bytes());
        let png_path = dir.join("sample.bin");
        std::fs::write(&png_path, &png).unwrap();
        assert_eq!(
            sniff_mime(&png_path, "application/octet-stream"),
            "image/png"
        );
        assert_eq!(probe_image_dimensions(&png_path), Some((320, 240)));

        let mp4_path = dir.join("clip.bin");
        std::fs::write(&mp4_path, b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00").unwrap();
        assert_eq!(
            sniff_mime(&mp4_path, "application/octet-stream"),
            "video/mp4"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
