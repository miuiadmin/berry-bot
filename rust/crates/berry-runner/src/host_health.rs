//! Lightweight host health snapshot reported in `runner.hello` and refreshed
//! on every `runner.heartbeat` (`capabilities.hostHealth`, Berry 2.1
//! `2.1-W1-06` / `RC-M8`).
//!
//! Uses only stdlib + `libc` (Unix) / best-effort OS probes with zero extra
//! crate dependencies so it stays fast, non-blocking, and cross-platform.
//! The JSON carries both the legacy raw fields (`cpuCores`, `load1`,
//! `memoryTotalBytes`, `capturedAt`, ...) and the canonical `MachineHealth`
//! fields (`cpuPercent`, `memoryPercent`, `uptimeSeconds`, `collectedAt`, ...)
//! so old and new hubs/web builds can read the same snapshot.

use std::sync::{Mutex, OnceLock};

use serde_json::{Value, json};

#[derive(Debug, Clone, PartialEq)]
pub struct HostHealth {
    pub cpu_cores: usize,
    pub load1: Option<f64>,
    pub load5: Option<f64>,
    pub load15: Option<f64>,
    pub cpu_percent: Option<f64>,
    pub uptime_seconds: Option<u64>,
    pub memory_total_bytes: Option<u64>,
    pub memory_available_bytes: Option<u64>,
    pub disk_total_bytes: Option<u64>,
    pub disk_available_bytes: Option<u64>,
    pub captured_at: i64,
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

impl HostHealth {
    fn memory_percent(&self) -> Option<f64> {
        let total = self.memory_total_bytes?;
        let available = self.memory_available_bytes?;
        if total == 0 {
            return None;
        }
        let used = total.saturating_sub(available.min(total));
        Some(round1((used as f64 / total as f64) * 100.0))
    }

    fn disk_used_bytes(&self) -> Option<u64> {
        let total = self.disk_total_bytes?;
        let available = self.disk_available_bytes?;
        Some(total.saturating_sub(available.min(total)))
    }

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
            // Canonical MachineHealth fields (shared with the web presenter).
            "collectedAt": self.captured_at,
            "cpuCount": self.cpu_cores,
            "load1m": self.load1,
            "cpuPercent": self.cpu_percent,
            "memoryPercent": self.memory_percent(),
            "uptimeSeconds": self.uptime_seconds,
            "diskUsedBytes": self.disk_used_bytes(),
        })
    }
}

#[cfg(unix)]
fn sample_loadavg(_estimated: Option<f64>) -> (Option<f64>, Option<f64>, Option<f64>) {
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

/// Windows has no load-average API. Report the average number of busy cores
/// over the CPU sample interval (`busy CPU time / wall time`) as `load1`;
/// the 5/15-minute fields stay null rather than being invented.
#[cfg(windows)]
fn sample_loadavg(estimated: Option<f64>) -> (Option<f64>, Option<f64>, Option<f64>) {
    (estimated, None, None)
}

#[cfg(not(any(unix, windows)))]
fn sample_loadavg(_estimated: Option<f64>) -> (Option<f64>, Option<f64>, Option<f64>) {
    (None, None, None)
}

#[cfg(target_os = "linux")]
fn read_cpu_times() -> Option<(u64, u64)> {
    let raw = std::fs::read_to_string("/proc/stat").ok()?;
    let line = raw.lines().next()?;
    let mut parts = line.split_whitespace();
    if parts.next()? != "cpu" {
        return None;
    }
    let values: Vec<u64> = parts.take(8).filter_map(|s| s.parse().ok()).collect();
    if values.len() < 4 {
        return None;
    }
    let idle = values[3] + values.get(4).copied().unwrap_or(0);
    let total: u64 = values.iter().sum();
    Some((total, idle))
}

#[cfg(target_os = "macos")]
#[allow(deprecated)]
fn read_cpu_times() -> Option<(u64, u64)> {
    let mut info: libc::host_cpu_load_info = unsafe { std::mem::zeroed() };
    let mut count = (std::mem::size_of::<libc::host_cpu_load_info>()
        / std::mem::size_of::<libc::integer_t>())
        as libc::mach_msg_type_number_t;
    let host = unsafe { libc::mach_host_self() };
    // SAFETY: `info` is a valid out buffer for HOST_CPU_LOAD_INFO and `count`
    // is its size in integer words.
    let rc = unsafe {
        libc::host_statistics(
            host,
            libc::HOST_CPU_LOAD_INFO,
            &mut info as *mut _ as libc::host_info_t,
            &mut count,
        )
    };
    if rc != 0 {
        return None;
    }
    let user = info.cpu_ticks[libc::CPU_STATE_USER as usize] as u64;
    let system = info.cpu_ticks[libc::CPU_STATE_SYSTEM as usize] as u64;
    let idle = info.cpu_ticks[libc::CPU_STATE_IDLE as usize] as u64;
    let nice = info.cpu_ticks[libc::CPU_STATE_NICE as usize] as u64;
    Some((user + system + idle + nice, idle))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn read_cpu_times() -> Option<(u64, u64)> {
    #[cfg(windows)]
    {
        crate::win_api::cpu_times()
    }
    #[cfg(not(windows))]
    {
        None
    }
}

#[derive(Clone, Copy)]
#[cfg_attr(not(windows), allow(dead_code))]
struct CpuSample {
    total: u64,
    idle: u64,
    at: std::time::Instant,
}

fn cpu_times_state() -> &'static Mutex<Option<CpuSample>> {
    static STATE: OnceLock<Mutex<Option<CpuSample>>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(None))
}

fn percent_from_delta(previous: (u64, u64), current: (u64, u64)) -> Option<f64> {
    let total_delta = current.0.saturating_sub(previous.0);
    if total_delta == 0 {
        return None;
    }
    let idle_delta = current.1.saturating_sub(previous.1).min(total_delta);
    let busy = total_delta.saturating_sub(idle_delta);
    let percent = (busy as f64 / total_delta as f64) * 100.0;
    Some(round1(percent.clamp(0.0, 100.0)))
}

/// Estimated load from busy CPU ticks over a wall-clock interval
/// (`busy_seconds / wall_seconds`, i.e. average busy cores).
#[cfg_attr(not(windows), allow(dead_code))]
fn load_from_busy_delta(
    busy_delta: u64,
    elapsed_nanos: u128,
    ticks_per_second: u64,
) -> Option<f64> {
    if elapsed_nanos == 0 || ticks_per_second == 0 {
        return None;
    }
    let busy_seconds = busy_delta as f64 / ticks_per_second as f64;
    let wall_seconds = elapsed_nanos as f64 / 1_000_000_000.0;
    if wall_seconds <= 0.0 {
        return None;
    }
    let load = busy_seconds / wall_seconds;
    load.is_finite().then(|| (load * 100.0).round() / 100.0)
}

fn read_cpu_sample() -> Option<CpuSample> {
    let (total, idle) = read_cpu_times()?;
    Some(CpuSample {
        total,
        idle,
        at: std::time::Instant::now(),
    })
}

fn compute_cpu_metrics(previous: CpuSample, current: CpuSample) -> (Option<f64>, Option<f64>) {
    let percent = percent_from_delta(
        (previous.total, previous.idle),
        (current.total, current.idle),
    );
    #[cfg(windows)]
    let load = {
        let total_delta = current.total.saturating_sub(previous.total);
        let idle_delta = current.idle.saturating_sub(previous.idle).min(total_delta);
        let busy_delta = total_delta.saturating_sub(idle_delta);
        // GetSystemTimes reports 100ns ticks.
        load_from_busy_delta(
            busy_delta,
            current.at.duration_since(previous.at).as_nanos(),
            10_000_000,
        )
    };
    #[cfg(not(windows))]
    let load = None;
    (percent, load)
}

/// CPU utilization and (on Windows) busy-core estimate since the previous
/// sample. The first call takes a short 100ms baseline so `runner.hello` is
/// not empty.
fn sample_cpu_metrics() -> (Option<f64>, Option<f64>) {
    let Some(mut current) = read_cpu_sample() else {
        return (None, None);
    };
    let existing = cpu_times_state().lock().ok().and_then(|guard| *guard);
    let previous = match existing {
        Some(previous) => previous,
        None => {
            std::thread::sleep(std::time::Duration::from_millis(100));
            let Some(next) = read_cpu_sample() else {
                return (None, None);
            };
            let previous = current;
            current = next;
            previous
        }
    };
    if let Ok(mut guard) = cpu_times_state().lock() {
        *guard = Some(current);
    }
    compute_cpu_metrics(previous, current)
}

#[cfg(target_os = "linux")]
fn sample_uptime_seconds() -> Option<u64> {
    let raw = std::fs::read_to_string("/proc/uptime").ok()?;
    let value = raw.split_whitespace().next()?.parse::<f64>().ok()?;
    if value.is_finite() && value >= 0.0 {
        Some(value as u64)
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
fn sample_uptime_seconds() -> Option<u64> {
    let mut boot: libc::timeval = unsafe { std::mem::zeroed() };
    let mut size = std::mem::size_of::<libc::timeval>();
    let name = std::ffi::CString::new("kern.boottime").ok()?;
    // SAFETY: `name` is a valid C string and `boot`/`size` are valid out values.
    let rc = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            &mut boot as *mut _ as *mut libc::c_void,
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if rc != 0 {
        return None;
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_secs() as i64;
    let boot_secs = boot.tv_sec as i64;
    (now > boot_secs).then(|| (now - boot_secs) as u64)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn sample_uptime_seconds() -> Option<u64> {
    #[cfg(windows)]
    {
        crate::win_api::uptime_seconds()
    }
    #[cfg(not(windows))]
    {
        None
    }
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
#[allow(deprecated)]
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
    let available = (|| -> Option<u64> {
        let mut stats: libc::vm_statistics64 = unsafe { std::mem::zeroed() };
        let mut count = libc::HOST_VM_INFO64_COUNT;
        let host = unsafe { libc::mach_host_self() };
        // SAFETY: `stats` is a valid out buffer for HOST_VM_INFO64 and `count`
        // is its size in integer words.
        let rc = unsafe {
            libc::host_statistics64(
                host,
                libc::HOST_VM_INFO64,
                &mut stats as *mut _ as libc::host_info64_t,
                &mut count,
            )
        };
        if rc != 0 {
            return None;
        }
        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        if page_size <= 0 {
            return None;
        }
        // What Activity Monitor calls available: free + inactive + speculative
        // (plus purgeable), the pages the kernel can hand out without paging.
        let pages = stats.free_count as u64
            + stats.inactive_count as u64
            + stats.speculative_count as u64
            + stats.purgeable_count as u64;
        Some(pages.saturating_mul(page_size as u64))
    })();
    (total, available)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn sample_memory_bytes() -> (Option<u64>, Option<u64>) {
    #[cfg(windows)]
    {
        crate::win_api::memory_bytes()
    }
    #[cfg(not(windows))]
    {
        (None, None)
    }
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

#[cfg(windows)]
fn sample_disk_bytes(path: &std::path::Path) -> (Option<u64>, Option<u64>) {
    crate::win_api::disk_bytes(path)
}

#[cfg(not(any(unix, windows)))]
fn sample_disk_bytes(_path: &std::path::Path) -> (Option<u64>, Option<u64>) {
    (None, None)
}

/// Capture a lightweight snapshot of the runner host's CPU/load/memory/disk health.
pub fn sample(anchor: Option<&std::path::Path>) -> HostHealth {
    let cpu_cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    let (cpu_percent, estimated_load) = sample_cpu_metrics();
    let (load1, load5, load15) = sample_loadavg(estimated_load);
    let uptime_seconds = sample_uptime_seconds();
    let (memory_total_bytes, memory_available_bytes) = sample_memory_bytes();
    #[cfg(windows)]
    let default_anchor = std::path::Path::new(r"C:\");
    #[cfg(not(windows))]
    let default_anchor = std::path::Path::new("/");
    let disk_anchor = anchor.unwrap_or(default_anchor);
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
        cpu_percent,
        uptime_seconds,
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
            assert!(h.uptime_seconds.unwrap_or(0) > 0);
        }
        if let Some(percent) = h.cpu_percent {
            assert!((0.0..=100.0).contains(&percent));
        }
        let v = h.to_json();
        assert_eq!(v["cpuCores"], json!(h.cpu_cores));
        assert_eq!(v["cpuCount"], json!(h.cpu_cores));
        assert_eq!(v["collectedAt"], json!(h.captured_at));
        assert!(v.get("cpuPercent").is_some());
        assert!(v.get("memoryPercent").is_some());
        assert!(v.get("diskUsedBytes").is_some());
    }

    #[test]
    fn memory_and_disk_percentages_are_derived() {
        let h = HostHealth {
            cpu_cores: 4,
            load1: Some(1.0),
            load5: Some(1.0),
            load15: Some(1.0),
            cpu_percent: Some(12.5),
            uptime_seconds: Some(3600),
            memory_total_bytes: Some(8 * 1024 * 1024 * 1024),
            memory_available_bytes: Some(2 * 1024 * 1024 * 1024),
            disk_total_bytes: Some(1000),
            disk_available_bytes: Some(250),
            captured_at: 123,
        };
        let v = h.to_json();
        assert_eq!(v["memoryPercent"], json!(75.0));
        assert_eq!(v["diskUsedBytes"], json!(750));
        assert_eq!(v["load1m"], json!(1.0));
    }

    #[test]
    fn cpu_percent_and_windows_load_estimates_are_derived_from_deltas() {
        // 40 busy ticks + 60 idle ticks out of 100 -> 40% busy.
        assert_eq!(percent_from_delta((1000, 500), (1100, 560)), Some(40.0));
        assert_eq!(percent_from_delta((1000, 500), (1000, 500)), None);
        // 0.5s of busy CPU over a 0.25s wall interval = 2.0 busy cores.
        assert_eq!(
            load_from_busy_delta(5_000_000, 250_000_000, 10_000_000),
            Some(2.0)
        );
        assert_eq!(load_from_busy_delta(10, 0, 10_000_000), None);
        assert_eq!(load_from_busy_delta(10, 100, 0), None);
    }

    #[test]
    fn windows_style_health_json_keeps_absent_load_5_15_null() {
        let h = HostHealth {
            cpu_cores: 8,
            load1: Some(1.5),
            load5: None,
            load15: None,
            cpu_percent: Some(37.5),
            uptime_seconds: Some(900),
            memory_total_bytes: Some(16 * 1024 * 1024 * 1024),
            memory_available_bytes: Some(8 * 1024 * 1024 * 1024),
            disk_total_bytes: Some(2000),
            disk_available_bytes: Some(500),
            captured_at: 456,
        };
        let v = h.to_json();
        assert_eq!(v["cpuPercent"], json!(37.5));
        assert_eq!(v["load1"], json!(1.5));
        assert_eq!(v["load1m"], json!(1.5));
        assert_eq!(v["load5"], json!(null));
        assert_eq!(v["load15"], json!(null));
        assert_eq!(v["memoryPercent"], json!(50.0));
        assert_eq!(v["diskUsedBytes"], json!(1500));
        assert_eq!(v["uptimeSeconds"], json!(900));
    }
}
