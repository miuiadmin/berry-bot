//! Minimal Windows kernel32 bindings for the Berry runtime (`2.2-W2-06`).
//!
//! Everything here is `std`-only so the file can be type-checked on any host:
//! `rustc --edition 2024 --target x86_64-pc-windows-msvc --crate-type lib \
//!   --emit=metadata rust/crates/berry-runner/src/win_api.rs`.
//!
//! Covers the three Windows runtime seams:
//! - Job Objects (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) for whole process
//!   trees spawned by adapters;
//! - process liveness / creation-time start markers for orphan reaping;
//! - host health probes (`GetSystemTimes`, `GlobalMemoryStatusEx`,
//!   `GetDiskFreeSpaceExW`, `GetTickCount64`).

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr;

type Handle = *mut c_void;
type Lpcwstr = *const u16;

const INVALID_HANDLE_VALUE: Handle = usize::MAX as Handle;
const PROCESS_TERMINATE: u32 = 0x0001;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const STILL_ACTIVE: u32 = 259;
const ERROR_ACCESS_DENIED: u32 = 5;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

#[repr(C)]
struct FileTime {
    low: u32,
    high: u32,
}

impl FileTime {
    fn as_u64(&self) -> u64 {
        (u64::from(self.high) << 32) | u64::from(self.low)
    }
}

#[repr(C)]
struct MemoryStatusEx {
    length: u32,
    memory_load: u32,
    total_phys: u64,
    avail_phys: u64,
    total_page_file: u64,
    avail_page_file: u64,
    total_virtual: u64,
    avail_virtual: u64,
    avail_extended_virtual: u64,
}

#[repr(C)]
struct JobBasicLimitInformation {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: u32,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
}

#[repr(C)]
struct IoCounters {
    read_operation_count: u64,
    write_operation_count: u64,
    other_operation_count: u64,
    read_transfer_count: u64,
    write_transfer_count: u64,
    other_transfer_count: u64,
}

#[repr(C)]
struct JobExtendedLimitInformation {
    basic_limit_information: JobBasicLimitInformation,
    io_info: IoCounters,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

const _: () = assert!(std::mem::size_of::<MemoryStatusEx>() == 64);
const _: () = assert!(std::mem::size_of::<JobExtendedLimitInformation>() == 144);

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateJobObjectW(attributes: *mut c_void, name: Lpcwstr) -> Handle;
    fn SetInformationJobObject(job: Handle, class: i32, info: *const c_void, length: u32) -> i32;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    fn TerminateJobObject(job: Handle, exit_code: u32) -> i32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
    fn TerminateProcess(process: Handle, exit_code: u32) -> i32;
    fn GetExitCodeProcess(process: Handle, exit_code: *mut u32) -> i32;
    fn GetProcessTimes(
        process: Handle,
        creation: *mut FileTime,
        exit: *mut FileTime,
        kernel: *mut FileTime,
        user: *mut FileTime,
    ) -> i32;
    fn CloseHandle(handle: Handle) -> i32;
    fn GetLastError() -> u32;
    fn GetSystemTimes(idle: *mut FileTime, kernel: *mut FileTime, user: *mut FileTime) -> i32;
    fn GlobalMemoryStatusEx(buffer: *mut MemoryStatusEx) -> i32;
    fn GetDiskFreeSpaceExW(
        directory: Lpcwstr,
        available_to_caller: *mut u64,
        total: *mut u64,
        total_free: *mut u64,
    ) -> i32;
    fn GetTickCount64() -> u64;
}

/// Owning wrapper around a Job Object handle.
pub struct JobHandle(Handle);

impl Drop for JobHandle {
    fn drop(&mut self) {
        // SAFETY: `self.0` is a live job handle owned by this value.
        unsafe {
            CloseHandle(self.0);
        }
    }
}

// A job handle is a kernel handle; moving it across threads is sound.
unsafe impl Send for JobHandle {}

/// Create a Job Object that terminates every assigned process when the last
/// handle closes (runner crash, Drop, or explicit close after termination).
pub fn create_kill_on_close_job() -> Option<JobHandle> {
    // SAFETY: null attributes + null name create an unnamed job.
    let raw = unsafe { CreateJobObjectW(ptr::null_mut(), ptr::null()) };
    if raw.is_null() || raw == INVALID_HANDLE_VALUE {
        return None;
    }
    let job = JobHandle(raw);
    let mut info: JobExtendedLimitInformation = unsafe { std::mem::zeroed() };
    info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: `info` is a correctly sized JOBOBJECT_EXTENDED_LIMIT_INFORMATION.
    let ok = unsafe {
        SetInformationJobObject(
            job.0,
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
            &info as *const _ as *const c_void,
            std::mem::size_of::<JobExtendedLimitInformation>() as u32,
        )
    };
    if ok == 0 { None } else { Some(job) }
}

/// Assign an already-spawned process to `job`.
pub fn assign_process_to_job(job: &JobHandle, process_handle: *mut c_void) -> bool {
    // SAFETY: both handles are valid kernel handles owned by the caller.
    unsafe { AssignProcessToJobObject(job.0, process_handle) != 0 }
}

/// Terminate every process in `job`.
pub fn terminate_job(job: &JobHandle) -> bool {
    // SAFETY: `job.0` is a live job handle.
    unsafe { TerminateJobObject(job.0, 1) != 0 }
}

/// Terminate one pid (fallback when no job handle was registered).
pub fn terminate_pid(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    // SAFETY: opening by pid with terminate access; handle is closed below.
    let handle = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return false;
    }
    // SAFETY: `handle` is a valid process handle.
    let ok = unsafe { TerminateProcess(handle, 1) != 0 };
    // SAFETY: owns `handle`.
    unsafe {
        CloseHandle(handle);
    }
    ok
}

/// `pid_alive`: open with query rights (an access-denied open still means the
/// process exists) and check its exit code is still `STILL_ACTIVE`.
pub fn pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    // SAFETY: query-only open; the handle is closed below.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        // SAFETY: reads the thread-local last error from the failed open.
        return unsafe { GetLastError() } == ERROR_ACCESS_DENIED;
    }
    let mut exit_code: u32 = 0;
    // SAFETY: valid process handle + out pointer.
    let ok = unsafe { GetExitCodeProcess(handle, &mut exit_code) != 0 };
    // SAFETY: owns `handle`.
    unsafe {
        CloseHandle(handle);
    }
    ok && exit_code == STILL_ACTIVE
}

/// Creation-time start marker (`win-<100ns since 1601>`) guarding against pid
/// reuse, the Windows counterpart of `ps -o lstart=`.
pub fn process_start_marker(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    // SAFETY: query-only open; the handle is closed below.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return None;
    }
    let mut creation: FileTime = unsafe { std::mem::zeroed() };
    let mut exit: FileTime = unsafe { std::mem::zeroed() };
    let mut kernel: FileTime = unsafe { std::mem::zeroed() };
    let mut user: FileTime = unsafe { std::mem::zeroed() };
    // SAFETY: all four out pointers are valid FileTime values.
    let ok =
        unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) != 0 };
    // SAFETY: owns `handle`.
    unsafe {
        CloseHandle(handle);
    }
    if !ok {
        return None;
    }
    // Same format as `platform::windows_creation_marker` (kept local so this
    // file type-checks on its own for the Windows target).
    Some(format!("win-{}", creation.as_u64()))
}

/// `(total, idle)` CPU ticks in 100ns units from `GetSystemTimes`; kernel time
/// already includes idle time, so `total = kernel + user`.
pub fn cpu_times() -> Option<(u64, u64)> {
    let mut idle: FileTime = unsafe { std::mem::zeroed() };
    let mut kernel: FileTime = unsafe { std::mem::zeroed() };
    let mut user: FileTime = unsafe { std::mem::zeroed() };
    // SAFETY: three distinct out values.
    let ok = unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) != 0 };
    if !ok {
        return None;
    }
    let total = kernel.as_u64().saturating_add(user.as_u64());
    Some((total, idle.as_u64()))
}

/// `(total, available)` physical memory bytes.
pub fn memory_bytes() -> (Option<u64>, Option<u64>) {
    let mut status = MemoryStatusEx {
        length: std::mem::size_of::<MemoryStatusEx>() as u32,
        memory_load: 0,
        total_phys: 0,
        avail_phys: 0,
        total_page_file: 0,
        avail_page_file: 0,
        total_virtual: 0,
        avail_virtual: 0,
        avail_extended_virtual: 0,
    };
    // SAFETY: `length` is set to the struct size as required by the API.
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) != 0 };
    if ok {
        (Some(status.total_phys), Some(status.avail_phys))
    } else {
        (None, None)
    }
}

/// `(total, available to caller)` bytes of the volume holding `path`.
pub fn disk_bytes(path: &Path) -> (Option<u64>, Option<u64>) {
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut available: u64 = 0;
    let mut total: u64 = 0;
    let mut total_free: u64 = 0;
    // SAFETY: `wide` is a NUL-terminated UTF-16 path; out pointers are valid.
    let ok = unsafe {
        GetDiskFreeSpaceExW(wide.as_ptr(), &mut available, &mut total, &mut total_free) != 0
    };
    if ok {
        (Some(total), Some(available))
    } else {
        (None, None)
    }
}

/// Seconds since boot (`GetTickCount64` milliseconds).
pub fn uptime_seconds() -> Option<u64> {
    // SAFETY: no pointers; returns milliseconds since boot wrapped at 2^64.
    let ms = unsafe { GetTickCount64() };
    Some(ms / 1000)
}
