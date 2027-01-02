//! 2.2-W2-07 / P11 hard gate: **5 concurrent 200 MiB downloads keep the hub
//! RSS delta below 30 MiB** (streaming, no whole-file buffering).
//!
//! The 200 MiB blob is written directly into the content-addressed blob store
//! (no HTTP upload), then five `GET /api/v1/files/{id}/content` responses are
//! streamed concurrently with a fixed small client read buffer. A sampler
//! thread records the process RSS during the downloads; the assertion is on
//! `peak_rss - baseline_rss < 30 MiB`, which fails loudly if any handler
//! regresses to `tokio::fs::read` (5 × 200 MiB = +1000 MiB).
//!
//! Skipped unless both conditions hold (matching the ledger convention):
//! * `BERRY_TEST_MYSQL_URL` is set (MySQL-backed hub integration test);
//! * `BERRY_FILES_RSS_STRESS=1` is set (opt-in large-file stress; the normal
//!   workspace test run stays fast and does not write a 200 MiB blob).
//!
//! Receipt line (one per run, stdout):
//! `RSS_RECEIPT W2-07 status=PASS concurrency=5 file_bytes=... total_bytes=...
//!  baseline_rss_mib=... peak_rss_mib=... delta_rss_mib=... limit_mib=30`

mod common;

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use berry_store::NewFile;
use common::*;
use futures_util::StreamExt;
use reqwest::Client;
use sha2::{Digest, Sha256};

const FILE_BYTES: u64 = 200 * 1024 * 1024;
const CONCURRENCY: usize = 5;
const RSS_DELTA_LIMIT_BYTES: u64 = 30 * 1024 * 1024;
const SAMPLE_INTERVAL: Duration = Duration::from_millis(10);

fn large_file_enabled() -> bool {
    matches!(
        std::env::var("BERRY_FILES_RSS_STRESS").ok().as_deref(),
        Some("1" | "true" | "TRUE" | "yes" | "YES")
    )
}

/// Current resident set size of this process in KiB (Linux `/proc/self/statm`,
/// macOS `ps -o rss=`).
fn current_rss_kib() -> u64 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(statm) = std::fs::read_to_string("/proc/self/statm")
            && let Some(pages) = statm
                .split_whitespace()
                .nth(1)
                .and_then(|value| value.parse::<u64>().ok())
        {
            return pages.saturating_mul(4);
        }
    }
    let pid = std::process::id().to_string();
    let output = std::process::Command::new("ps")
        .args(["-o", "rss=", "-p", &pid])
        .output();
    match output {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout)
            .trim()
            .parse::<u64>()
            .unwrap_or(0),
        _ => 0,
    }
}

struct RssSampler {
    stop: Arc<AtomicBool>,
    peak: Arc<AtomicU64>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl RssSampler {
    fn start(baseline_kib: u64) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let peak = Arc::new(AtomicU64::new(baseline_kib));
        let thread_stop = Arc::clone(&stop);
        let thread_peak = Arc::clone(&peak);
        let handle = std::thread::spawn(move || {
            while !thread_stop.load(Ordering::Relaxed) {
                let rss = current_rss_kib();
                thread_peak.fetch_max(rss, Ordering::Relaxed);
                std::thread::sleep(SAMPLE_INTERVAL);
            }
        });
        Self {
            stop,
            peak,
            handle: Some(handle),
        }
    }

    fn stop(mut self) -> u64 {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
        self.peak.load(Ordering::Relaxed)
    }
}

/// Write a deterministic `FILE_BYTES` blob into `<blob_root>/<sha[..2]>/<sha>`
/// and return its SHA-256 hex digest.
fn write_large_blob(blob_root: &Path) -> String {
    let tmp_dir = blob_root.join("tmp");
    std::fs::create_dir_all(&tmp_dir).expect("create blob tmp dir");
    let tmp_path = tmp_dir.join("rss-stress-200mib.bin");

    // 1 MiB block repeated 200 times keeps generation fast and hashing exact.
    let block: Vec<u8> = (0..1024u32 * 1024)
        .map(|i| ((i.wrapping_mul(31).wrapping_add(7)) % 251) as u8)
        .collect();
    let mut hasher = Sha256::new();
    {
        use std::io::Write;
        let mut file = std::fs::File::create(&tmp_path).expect("create temp blob");
        for chunk_index in 0..(FILE_BYTES / block.len() as u64) {
            // Vary the first byte per chunk so Range/short reads cannot be
            // satisfied by a repeated-prefix shortcut.
            let mut chunk = block.clone();
            chunk[0] = (chunk_index % 251) as u8;
            hasher.update(&chunk);
            file.write_all(&chunk).expect("write temp blob");
        }
        file.flush().expect("flush temp blob");
    }
    let sha256 = hex::encode(hasher.finalize());
    let final_dir = blob_root.join(&sha256[..2]);
    std::fs::create_dir_all(&final_dir).expect("create blob prefix dir");
    std::fs::rename(&tmp_path, final_dir.join(&sha256)).expect("rename temp blob");
    sha256
}

async fn stream_download(client: &Client, url: String) -> u64 {
    let resp = client
        .get(url)
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("send download request");
    assert_eq!(resp.status().as_u16(), 200, "download must be 200");
    let mut total = 0u64;
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.expect("stream chunk");
        total += chunk.len() as u64;
    }
    total
}

#[tokio::test]
async fn five_concurrent_200mib_downloads_keep_rss_delta_under_30mib() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping five_concurrent_200mib_downloads_keep_rss_delta_under_30mib: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    if !large_file_enabled() {
        eprintln!(
            "skipping five_concurrent_200mib_downloads_keep_rss_delta_under_30mib: set BERRY_FILES_RSS_STRESS=1 (writes a 200 MiB blob)"
        );
        db.cleanup().await;
        return;
    }

    let blob_dir = fresh_blob_dir("rss_stress");
    let sha256 = write_large_blob(&blob_dir);

    let mut file_ids = Vec::with_capacity(CONCURRENCY);
    for index in 0..CONCURRENCY {
        let file = db
            .store
            .insert_file(NewFile {
                id: format!("file_rss_stress_{index}"),
                namespace: "default".to_string(),
                user_id: None,
                session_id: None,
                filename: format!("rss-stress-{index}.bin"),
                mime: "application/octet-stream".to_string(),
                size: FILE_BYTES as i64,
                sha256: sha256.clone(),
                purpose: "agent_deliver".to_string(),
                source_machine_id: None,
                title: None,
                expires_at: None,
                metadata: None,
            })
            .await
            .expect("insert file row");
        file_ids.push(file.id);
    }

    let mut config = test_config(None);
    config.blob_dir = blob_dir.clone();
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = Client::builder()
        .pool_max_idle_per_host(CONCURRENCY)
        .build()
        .expect("build http client");

    // Warm up the request path with one tiny range request so one-time
    // allocations are part of the baseline, then let RSS settle.
    let warm = client
        .get(hub.url(&format!("/api/v1/files/{}/content", file_ids[0])))
        .bearer_auth(CLIENT_TOKEN)
        .header("Range", "bytes=0-15")
        .send()
        .await
        .expect("warmup request");
    assert_eq!(warm.status().as_u16(), 206);
    let _ = warm.bytes().await.expect("warmup bytes");
    tokio::time::sleep(Duration::from_millis(100)).await;

    let baseline_kib = current_rss_kib();
    assert!(baseline_kib > 0, "failed to read baseline RSS");
    let sampler = RssSampler::start(baseline_kib);

    let downloads = file_ids.iter().map(|id| {
        let client = client.clone();
        let url = hub.url(&format!("/api/v1/files/{id}/content"));
        tokio::spawn(async move { stream_download(&client, url).await })
    });
    let results = futures_util::future::join_all(downloads).await;
    let mut total_bytes = 0u64;
    for result in results {
        let bytes = result.expect("download task");
        assert_eq!(bytes, FILE_BYTES, "each stream must deliver 200 MiB");
        total_bytes += bytes;
    }
    let peak_kib = sampler.stop();
    assert_eq!(total_bytes, FILE_BYTES * CONCURRENCY as u64);

    let baseline_bytes = baseline_kib.saturating_mul(1024);
    let peak_bytes = peak_kib.saturating_mul(1024);
    let delta_bytes = peak_bytes.saturating_sub(baseline_bytes);
    let mib = 1024f64 * 1024f64;
    let status = if delta_bytes < RSS_DELTA_LIMIT_BYTES {
        "PASS"
    } else {
        "FAIL"
    };
    println!(
        "\nRSS_RECEIPT W2-07 status={status} concurrency={CONCURRENCY} file_bytes={FILE_BYTES} total_bytes={total_bytes} baseline_rss_mib={:.2} peak_rss_mib={:.2} delta_rss_mib={:.2} limit_mib=30",
        baseline_bytes as f64 / mib,
        peak_bytes as f64 / mib,
        delta_bytes as f64 / mib,
    );
    assert!(
        delta_bytes < RSS_DELTA_LIMIT_BYTES,
        "5x200 MiB concurrent downloads RSS delta {:.2} MiB exceeded 30 MiB (baseline {:.2} MiB, peak {:.2} MiB) — a handler is buffering whole files",
        delta_bytes as f64 / mib,
        baseline_bytes as f64 / mib,
        peak_bytes as f64 / mib,
    );

    hub.abort();
    let _ = std::fs::remove_dir_all(&blob_dir);
    db.cleanup().await;
}
