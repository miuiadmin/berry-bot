//! Lightweight host health snapshot reported in `runner.hello`
//! (`capabilities.hostHealth`, Berry 2.1 `2.1-W1-06` / `RC-M8`).
//!
//! Uses only stdlib + `libc` (Unix) / best-effort OS probes with zero extra
//! crate dependencies so it stays fast, non-blocking, and cross-platform.

use serde_json::{Value, json};

#[derive(Debug, Clone, PartialEq)]
pub struct HostHealth {
    pub cpu_cores: usize,
    pub load1: Option<f64>,
    pub load5: Option<f64>,
    pub load15: Option<f64>,
    pub memory_total_bytes: Option<u64>,
    pub memory_available_bytes: Option<u64>,
    pub disk_total_bytes: Option<u64>,
    pub disk_available_bytes: Option<u64>,
    pub captured_at: i64,
}

impl HostHealth {
    pub fn to_json(&self) -> Value {
        json!({
            "cpuCores": self.cpu_cores,
            "load1": self.load1,
            "load5": self.load5,
            "load15": self.load15,
            "memoryTotalBytes": self.memory_total_bytes,
            "memoryAvailableBytes": self.memory_available_bytes,
            "diskTotalBytes": self.disk_total_bytes,
            "diskAvailableBytes": self.disk_available_bytes,
            "capturedAt": self.captured_at,
        })
    }
}

#[cfg(unix)]
fn sample_loadavg() -> (Option<f64>, Option<f64>, Option<f64>) {
    let mut avg = [0.0_f64; 3];
    // SAFETY: `getloadavg` writes up to `nelem` (3) f64 values into `avg`.
    let n = unsafe { libc::getloadavg(avg.as_mut_ptr(), 3) };
    if n == 3 {
        let round2 = |v: f64| (v * 100.0).round() / 100.0;
        (
            Some(round2(avg[0])),
            Some(round2(avg[1])),
            Some(round2(avg[2])),
        )
    } else {
        (None, None, None)
    }
}

#[cfg(not(unix))]
fn sample_loadavg() -> (Option<f64>, Option<f64>, Option<f64>) {
    (None, None, None)
}

#[cfg(target_os = "linux")]
fn sample_memory_bytes() -> (Option<u64>, Option<u64>) {
    let Ok(raw) = std::fs::read_to_string("/proc/meminfo") else {
        return (None, None);
    };
    let mut total_kib = None;
    let mut avail_kib = None;
    for line in raw.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            total_kib = rest
                .split_whitespace()
                .next()
                .and_then(|s| s.parse::<u64>().ok());
        } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
            avail_kib = rest
                .split_whitespace()
                .next()
                .and_then(|s| s.parse::<u64>().ok());
        }
    }
    (
        total_kib.map(|k| k.saturating_mul(1024)),
        avail_kib.map(|k| k.saturating_mul(1024)),
    )
}

#[cfg(target_os = "macos")]
fn sample_memory_bytes() -> (Option<u64>, Option<u64>) {
    let total = std::process::Command::new("sysctl")
        .args(["-n", "hw.memsize"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| {
            String::from_utf8_lossy(&o.stdout)
                .trim()
                .parse::<u64>()
                .ok()
        });
    (total, None)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn sample_memory_bytes() -> (Option<u64>, Option<u64>) {
    (None, None)
}

#[cfg(unix)]
fn sample_disk_bytes(path: &std::path::Path) -> (Option<u64>, Option<u64>) {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let Ok(cpath) = CString::new(path.as_os_str().as_bytes()) else {
        return (None, None);
    };
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `cpath` is a valid NUL-terminated path and `stat` is a valid out pointer.
    let rc = unsafe { libc::statvfs(cpath.as_ptr(), &mut stat) };
    if rc != 0 {
        return (None, None);
    }
    let frsize = if stat.f_frsize > 0 {
        stat.f_frsize as u64
    } else {
        stat.f_bsize as u64
    };
    let total = (stat.f_blocks as u64).saturating_mul(frsize);
    let avail = (stat.f_bavail as u64).saturating_mul(frsize);
    (Some(total), Some(avail))
}

#[cfg(not(unix))]
fn sample_disk_bytes(_path: &std::path::Path) -> (Option<u64>, Option<u64>) {
    (None, None)
}

/// Capture a lightweight snapshot of the runner host's CPU/load/memory/disk health.
pub fn sample(anchor: Option<&std::path::Path>) -> HostHealth {
    let cpu_cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    let (load1, load5, load15) = sample_loadavg();
    let (memory_total_bytes, memory_available_bytes) = sample_memory_bytes();
    let disk_anchor = anchor.unwrap_or_else(|| std::path::Path::new("/"));
    let (disk_total_bytes, disk_available_bytes) = sample_disk_bytes(disk_anchor);
    let captured_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    HostHealth {
        cpu_cores,
        load1,
        load5,
        load15,
        memory_total_bytes,
        memory_available_bytes,
        disk_total_bytes,
        disk_available_bytes,
        captured_at,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sample_reports_positive_cpu_and_disk() {
        let h = sample(None);
        assert!(h.cpu_cores >= 1);
        assert!(h.captured_at > 0);
        #[cfg(unix)]
        {
            assert!(h.disk_total_bytes.unwrap_or(0) > 0);
            assert!(h.load1.is_some());
        }
        let v = h.to_json();
        assert_eq!(v["cpuCores"], json!(h.cpu_cores));
    }
}
