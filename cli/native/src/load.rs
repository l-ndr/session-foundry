//! How busy this machine is (as load.ts measureLoad), sent with the
//! heartbeat so sf new can suggest a less busy machine. Plain numbers, no user
//! content, so the heartbeat still needs no content key. No crates: /proc on
//! Linux, getloadavg and sysctlbyname from the C library on macOS.

use serde_json::{json, Value};

/// load.ts measureLoad: CPU count, 1-minute load average, percent of memory available.
pub fn measure(at: String) -> Value {
    let cpus = std::thread::available_parallelism().map(|n| n.get()).ok();
    json!({ "cpus": cpus, "load1": load1(), "mem_free_pct": mem_free_pct(), "load_at": at })
}

#[cfg(unix)]
fn load1() -> Option<f64> {
    extern "C" {
        fn getloadavg(loadavg: *mut f64, nelem: i32) -> i32;
    }
    let mut avg = [0f64; 1];
    // SAFETY: getloadavg writes at most nelem doubles into the buffer it is given.
    let n = unsafe { getloadavg(avg.as_mut_ptr(), 1) };
    (n == 1).then(|| (avg[0] * 100.0).round() / 100.0)
}

#[cfg(not(unix))]
fn load1() -> Option<f64> {
    None // Windows has no load average (Node reports zeros, load.ts sends null).
}

#[cfg(target_os = "linux")]
fn mem_free_pct() -> Option<u64> {
    // MemAvailable counts the page cache that can be given back.
    let info = std::fs::read_to_string("/proc/meminfo").ok()?;
    let kb = |key: &str| -> Option<u64> {
        info.lines().find_map(|l| l.strip_prefix(key)?.strip_prefix(':')?.split_whitespace().next()?.parse().ok())
    };
    let (total, avail) = (kb("MemTotal")?, kb("MemAvailable")?);
    (total > 0).then(|| ((avail as f64 / total as f64) * 100.0).round() as u64)
}

#[cfg(target_os = "macos")]
fn mem_free_pct() -> Option<u64> {
    extern "C" {
        fn sysctlbyname(name: *const std::ffi::c_char, oldp: *mut std::ffi::c_void, oldlenp: *mut usize, newp: *mut std::ffi::c_void, newlen: usize) -> i32;
    }
    // What Activity Monitor's memory pressure is drawn from (load.ts runs sysctl for the same).
    let mut level: u32 = 0;
    let mut len = std::mem::size_of::<u32>();
    // SAFETY: a NUL-terminated name and a buffer of the length passed.
    let rc = unsafe { sysctlbyname(b"kern.memorystatus_level\0".as_ptr() as *const std::ffi::c_char, &mut level as *mut u32 as *mut std::ffi::c_void, &mut len, std::ptr::null_mut(), 0) };
    (rc == 0 && level <= 100).then_some(level as u64)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn mem_free_pct() -> Option<u64> {
    None
}

/// The heartbeat: last_seen and the load in one update.
pub fn send_seen(sb: &mut crate::supabase::Supabase, machine: &str, now: String) -> crate::supabase::Result<()> {
    let mut patch = measure(now.clone());
    patch["last_seen"] = json!(now);
    sb.update("sf_machines", &format!("id=eq.{machine}"), patch)
}
