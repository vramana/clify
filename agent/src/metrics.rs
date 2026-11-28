//! Host metrics for heartbeats, read from `/proc` and `statvfs`.

use std::path::Path;

use crate::protocol::Metrics;

/// Aggregate CPU jiffies from the first line of `/proc/stat`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CpuTimes {
    pub idle: u64,
    pub total: u64,
}

pub fn parse_proc_stat(text: &str) -> Option<CpuTimes> {
    let line = text.lines().find(|l| l.starts_with("cpu "))?;
    let values: Vec<u64> = line
        .split_whitespace()
        .skip(1)
        .map(|v| v.parse().ok())
        .collect::<Option<_>>()?;
    if values.len() < 4 {
        return None;
    }
    // user nice system idle iowait irq softirq steal [guest guest_nice]; guest time is
    // already counted in user and nice.
    let idle = values[3] + values.get(4).copied().unwrap_or(0);
    let total = values.iter().take(8).sum();
    Some(CpuTimes { idle, total })
}

pub fn cpu_percent(before: CpuTimes, after: CpuTimes) -> f64 {
    let total = after.total.saturating_sub(before.total);
    if total == 0 {
        return 0.0;
    }
    let idle = after.idle.saturating_sub(before.idle).min(total);
    let busy = (total - idle) as f64 / total as f64 * 100.0;
    (busy * 10.0).round() / 10.0
}

pub fn parse_loadavg(text: &str) -> Option<f64> {
    text.split_whitespace().next()?.parse().ok()
}

/// `(MemTotal, MemAvailable)` in MiB.
pub fn parse_meminfo(text: &str) -> Option<(u64, u64)> {
    let field = |name: &str| -> Option<u64> {
        let line = text.lines().find(|l| l.starts_with(name))?;
        let kib: u64 = line[name.len()..]
            .trim()
            .trim_end_matches("kB")
            .trim()
            .parse()
            .ok()?;
        Some(kib / 1024)
    };
    Some((field("MemTotal:")?, field("MemAvailable:")?))
}

/// `(total, free)` MiB of the filesystem holding `path`. Free counts blocks available to
/// unprivileged users.
pub fn disk_usage(path: &Path) -> std::io::Result<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c_path` is a valid NUL-terminated string and `stat` is a writable statvfs.
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    let frsize = stat.f_frsize as u64;
    let mib = 1024 * 1024;
    Ok((
        stat.f_blocks as u64 * frsize / mib,
        stat.f_bavail as u64 * frsize / mib,
    ))
}

pub fn read_cpu() -> Option<CpuTimes> {
    parse_proc_stat(&std::fs::read_to_string("/proc/stat").ok()?)
}

/// Collects metrics. CPU usage is measured since `previous` (the last heartbeat), or over a
/// short sample when there is none. Returns the new CPU sample for the next call.
pub async fn collect(data_dir: &Path, previous: Option<CpuTimes>) -> (Metrics, Option<CpuTimes>) {
    let before = match previous {
        Some(p) => Some(p),
        None => {
            let first = read_cpu();
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            first
        }
    };
    let now = read_cpu();
    let cpu = match (before, now) {
        (Some(b), Some(a)) => cpu_percent(b, a),
        _ => 0.0,
    };
    let load1 = std::fs::read_to_string("/proc/loadavg")
        .ok()
        .and_then(|t| parse_loadavg(&t))
        .unwrap_or(0.0);
    let (mem_total_mb, mem_available_mb) = std::fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|t| parse_meminfo(&t))
        .unwrap_or((0, 0));
    let (disk_total_mb, disk_free_mb) = disk_usage(data_dir).unwrap_or((0, 0));
    (
        Metrics {
            cpu_percent: cpu,
            load1,
            mem_total_mb,
            mem_available_mb,
            disk_total_mb,
            disk_free_mb,
        },
        now,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proc_stat() {
        let a = parse_proc_stat(
            "cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 50 0 50 350 50 0 0 0 0 0\nintr 1\n",
        )
        .unwrap();
        assert_eq!(
            a,
            CpuTimes {
                idle: 800,
                total: 1000
            }
        );
        let b = parse_proc_stat("cpu  250 0 250 1200 300 0 0 0 0 0\n").unwrap();
        // 1000 more jiffies, 700 of them idle or iowait.
        assert_eq!(cpu_percent(a, b), 30.0);
        assert_eq!(cpu_percent(a, a), 0.0);
        assert!(parse_proc_stat("intr 1\n").is_none());
    }

    #[test]
    fn loadavg_and_meminfo() {
        assert_eq!(parse_loadavg("0.42 0.30 0.20 1/123 4567\n"), Some(0.42));
        let meminfo = "MemTotal:        3993600 kB\nMemFree:          200000 kB\nMemAvailable:    1433600 kB\n";
        assert_eq!(parse_meminfo(meminfo), Some((3900, 1400)));
        assert_eq!(parse_meminfo("MemTotal: 1 kB\n"), None);
    }

    #[test]
    fn statvfs_of_tmp() {
        let (total, free) = disk_usage(Path::new("/")).unwrap();
        assert!(total > 0 && free <= total);
    }
}
