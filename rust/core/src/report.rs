// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The report of the "Report" button: start times, memory of the whole process tree, idle
//! CPU. It holds no host, user or folder names and no command lines.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};

pub const STEPS: [(&str, &str); 7] = [
    ("main", "Main started"),
    ("splash", "Splash shown"),
    ("ready", "App ready"),
    ("created", "Window created"),
    ("shown", "Window shown"),
    ("loaded", "Page loaded"),
    ("usable", "Usable"),
];
const IDLE: Duration = Duration::from_secs(5);
/* Only these names are shown; anything started in a terminal is "other program". */
const SHOWN: [&str; 16] = [
    "msedgewebview2.exe",
    "webkitwebprocess",
    "webkitnetworkprocess",
    "bwrap",
    "xdg-dbus-proxy",
    "conhost.exe",
    "openconsole.exe",
    "powershell.exe",
    "pwsh.exe",
    "cmd.exe",
    "bash",
    "sh",
    "dash",
    "zsh",
    "fish",
    "dermaga.exe",
];

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// When this program was created, in milliseconds since the epoch.
#[cfg(windows)]
pub fn process_created() -> Option<u64> {
    times(std::process::id()).map(|t| t.created)
}

#[cfg(unix)]
pub fn process_created() -> Option<u64> {
    let start: f64 = stat_fields(std::process::id())?.get(19)?.parse().ok()?;
    let uptime: f64 = std::fs::read_to_string("/proc/uptime").ok()?.split(' ').next()?.parse().ok()?;
    Some(now_ms().saturating_sub(((uptime - start / ticks()).max(0.0) * 1000.0) as u64))
}

#[cfg(unix)]
fn ticks() -> f64 {
    (unsafe { libc::sysconf(libc::_SC_CLK_TCK) }) as f64
}

/* The fields of /proc/<pid>/stat from the state on; the name before it may hold spaces. */
#[cfg(unix)]
fn stat_fields(pid: u32) -> Option<Vec<String>> {
    let text = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    Some(text.get(text.rfind(')')? + 2..)?.split(' ').map(str::to_string).collect())
}

/// Memory in bytes. On Windows working set and private bytes; on Linux PSS and private.
#[derive(Clone, Copy, Default)]
pub struct Memory {
    pub set: u64,
    pub private: u64,
}

#[cfg(windows)]
struct Times {
    created: u64,
    cpu_ms: u64,
}

#[cfg(windows)]
fn with_process<T>(pid: u32, work: impl FnOnce(windows_sys::Win32::Foundation::HANDLE) -> Option<T>) -> Option<T> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }
    let out = work(handle);
    unsafe { CloseHandle(handle) };
    out
}

#[cfg(windows)]
fn times(pid: u32) -> Option<Times> {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::GetProcessTimes;
    with_process(pid, |handle| {
        let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
        if unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
            return None;
        }
        let value = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32 | u64::from(t.dwLowDateTime)) / 10_000;
        /* FILETIME counts from 1601. */
        Some(Times { created: value(created).saturating_sub(11_644_473_600_000), cpu_ms: value(kernel) + value(user) })
    })
}

#[cfg(windows)]
pub fn memory(pid: u32) -> Option<Memory> {
    use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX};
    with_process(pid, |handle| {
        let mut c: PROCESS_MEMORY_COUNTERS_EX = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
        let ok = unsafe { K32GetProcessMemoryInfo(handle, std::ptr::from_mut(&mut c).cast::<PROCESS_MEMORY_COUNTERS>(), size) };
        (ok != 0).then_some(Memory { set: c.WorkingSetSize as u64, private: c.PrivateUsage as u64 })
    })
}

#[cfg(windows)]
fn cpu_ms(pid: u32) -> Option<u64> {
    times(pid).map(|t| t.cpu_ms)
}

#[cfg(unix)]
pub fn memory(pid: u32) -> Option<Memory> {
    let text = std::fs::read_to_string(format!("/proc/{pid}/smaps_rollup")).ok()?;
    let value = |key: &str| {
        text.lines()
            .find_map(|l| l.strip_prefix(key))
            .and_then(|v| v.split_whitespace().next())
            .and_then(|v| v.parse::<u64>().ok())
            .map_or(0, |kib| kib * 1024)
    };
    Some(Memory { set: value("Pss:"), private: value("Private_Clean:") + value("Private_Dirty:") })
}

#[cfg(unix)]
fn cpu_ms(pid: u32) -> Option<u64> {
    let fields = stat_fields(pid)?;
    let used: u64 = fields.get(11)?.parse::<u64>().ok()? + fields.get(12)?.parse::<u64>().ok()?;
    Some((used as f64 * 1000.0 / ticks()) as u64)
}

pub struct Process {
    pub pid: u32,
    pub parent: Option<u32>,
    pub name: String,
    pub started: u64,
}

fn snapshot() -> (Option<System>, Vec<Process>) {
    let Ok(mut system) = System::new() else { return (None, Vec::new()) };
    system.refresh_memory();
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().without_tasks());
    let list = system
        .processes()
        .iter()
        .filter(|(_, p)| p.thread_kind().is_none())
        .map(|(pid, p)| Process {
            pid: pid.as_u32(),
            parent: p.parent().map(|p| p.as_u32()),
            name: p.name().to_string_lossy().into_owned(),
            started: p.start_time(),
        })
        .collect();
    (Some(system), list)
}

/// The processes of the trees under `roots`. A parent number that has been used again is
/// recognised by the child being older than it.
pub fn tree<'a>(all: &'a [Process], roots: &[u32]) -> Vec<&'a Process> {
    let by_pid: HashMap<u32, &Process> = all.iter().map(|p| (p.pid, p)).collect();
    let mut children: BTreeMap<u32, Vec<&Process>> = BTreeMap::new();
    for p in all {
        if let Some(parent) = p.parent.and_then(|id| by_pid.get(&id)) {
            if p.started >= parent.started {
                children.entry(parent.pid).or_default().push(p);
            }
        }
    }
    let mut out: Vec<&Process> = roots.iter().filter_map(|r| by_pid.get(r).copied()).collect();
    let mut i = 0;
    while i < out.len() {
        for child in children.get(&out[i].pid).into_iter().flatten() {
            if !out.iter().any(|p| p.pid == child.pid) {
                out.push(child);
            }
        }
        i += 1;
    }
    out
}

fn shown(name: &str, own: &str) -> String {
    let lower = name.to_lowercase();
    /* Linux cuts process names after 15 characters. */
    let known = SHOWN.iter().chain([&own]).any(|k| lower == k.to_lowercase() || (name.len() == 15 && k.to_lowercase().starts_with(&lower)));
    if known {
        name.to_string()
    } else {
        "other program".into()
    }
}

pub fn mib(bytes: u64) -> String {
    format!("{:.1} MB", bytes as f64 / 1_048_576.0)
}

type Rows = Vec<(String, String)>;

fn row(rows: &mut Rows, label: impl Into<String>, value: impl Into<String>) {
    rows.push((label.into(), value.into()));
}

fn table(rows: &mut Rows, title: &str, processes: &[&Process], own: &str) {
    let columns = if cfg!(windows) { "working set / private bytes" } else { "PSS / private" };
    let both = |m: Memory| format!("{} / {}", mib(m.set), mib(m.private));
    let mut total = Memory::default();
    let mut unreadable = 0;
    row(rows, title, columns);
    for p in processes {
        match memory(p.pid) {
            Some(m) => {
                total.set += m.set;
                total.private += m.private;
                row(rows, format!("  {}", shown(&p.name, own)), both(m));
            }
            None => unreadable += 1,
        }
    }
    if unreadable > 0 {
        row(rows, "  not readable", format!("{unreadable} processes"));
    }
    row(rows, format!("  Total of {} processes", processes.len() - unreadable), both(total));
}

pub struct Facts<'a> {
    pub app: &'a str,
    pub version: &'a str,
    pub webview: String,
    pub marks: &'a BTreeMap<&'static str, u64>,
    pub exe: &'a Path,
    pub temp: &'a Path,
    pub downloads: Option<&'a Path>,
}

fn runs_from(exe: &Path, temp: &Path, downloads: Option<&Path>) -> &'static str {
    let inside = |dir: &Path| {
        let fold = |p: &Path| if cfg!(windows) { p.to_string_lossy().to_lowercase().into() } else { p.to_path_buf() };
        !dir.as_os_str().is_empty() && fold(exe).starts_with(fold(dir))
    };
    if inside(temp) {
        "a temporary folder"
    } else if downloads.is_some_and(inside) {
        "the Downloads folder"
    } else {
        "another folder"
    }
}

pub struct Report {
    pub rows: Vec<(String, String)>,
    /// The same as text, to be copied.
    pub text: String,
}

/// Takes about five seconds, for the idle CPU figure.
pub fn report(facts: &Facts) -> Report {
    let marks = facts.marks;
    let start = marks.get("process").or_else(|| marks.get("main")).copied().unwrap_or(0);
    let mut rows = Rows::new();
    if marks.contains_key("process") {
        row(&mut rows, "Process created", "0 ms");
    }
    for (key, label) in STEPS {
        if let Some(at) = marks.get(key) {
            row(&mut rows, label, format!("{} ms", at.saturating_sub(start)));
        }
    }
    row(&mut rows, "Runs from", runs_from(facts.exe, facts.temp, facts.downloads));
    if let Ok(meta) = std::fs::metadata(facts.exe) {
        row(&mut rows, "Executable size", mib(meta.len()));
    }
    row(&mut rows, "WebView", facts.webview.clone());

    /* Idle CPU first: reading the memory of every process is work of its own. */
    let me = std::process::id();
    let (_, all) = snapshot();
    let pids: Vec<u32> = tree(&all, &[me]).iter().map(|p| p.pid).collect();
    let used = |pids: &[u32]| pids.iter().filter_map(|&p| cpu_ms(p).map(|t| (p, t))).collect::<HashMap<_, _>>();
    let before = used(&pids);
    let began = std::time::Instant::now();
    std::thread::sleep(IDLE);
    let after = used(&pids);
    let spent: u64 = after.iter().filter_map(|(p, t)| before.get(p).map(|b| t.saturating_sub(*b))).sum();
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    let share = spent as f64 * 100.0 / began.elapsed().as_millis() as f64;
    row(&mut rows, "CPU while idle (5 s)", format!("{share:.1}% of one core ({cores} cores)"));

    let (system, all) = snapshot();
    if let Some(system) = system {
        let ram = format!("{} total, {} used", mib(system.total_memory()), mib(system.used_memory()));
        row(&mut rows, "RAM of this computer", ram);
    }
    let own = facts.exe.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    table(&mut rows, "Memory of this program and its children", &tree(&all, &[me]), &own);

    let electron = |p: &&Process| p.name.eq_ignore_ascii_case("Dermaga.exe");
    let other: Vec<u32> = all
        .iter()
        .filter(electron)
        .filter(|p| !p.parent.and_then(|id| all.iter().find(|q| q.pid == id)).as_ref().is_some_and(electron))
        .map(|p| p.pid)
        .collect();
    if !other.is_empty() {
        table(&mut rows, "Memory of the running Dermaga.exe and its children", &tree(&all, &other), &own);
    }

    let system = System::long_os_version().unwrap_or_else(|_| std::env::consts::OS.into());
    let text = std::iter::once(format!("{} {} on {system}", facts.app, facts.version))
        .chain(rows.iter().map(|(label, value)| format!("{label}: {value}")))
        .collect::<Vec<_>>()
        .join("\n");
    Report { rows, text }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pid: u32, parent: u32, started: u64, name: &str) -> Process {
        Process { pid, parent: Some(parent), name: name.into(), started }
    }

    #[test]
    fn tree_follows_children_and_skips_reused_numbers() {
        let all = [p(10, 1, 100, "app"), p(11, 10, 101, "a"), p(12, 11, 102, "b"), p(13, 10, 5, "older")];
        let pids: Vec<u32> = tree(&all, &[10]).iter().map(|p| p.pid).collect();
        assert_eq!(pids, [10, 11, 12]);
        assert_eq!(shown("secret-tool", "app"), "other program");
        assert_eq!(shown("WebKitWebProces", "app"), "WebKitWebProces");
    }

    #[test]
    fn report_has_no_paths() {
        let marks = BTreeMap::from([("process", 1000), ("main", 1010), ("usable", 1200)]);
        let exe = std::env::current_exe().unwrap();
        let Report { rows, text } = report(&Facts {
            app: "Test",
            version: "0",
            webview: "none".into(),
            marks: &marks,
            exe: &exe,
            temp: &std::env::temp_dir(),
            downloads: None,
        });
        assert!(text.contains("Usable: 200 ms"), "{text}");
        assert!(text.contains("Total of"), "{text}");
        assert!(!text.contains(exe.parent().unwrap().to_str().unwrap()));
        assert_eq!(rows[0], ("Process created".into(), "0 ms".into()));
        assert!(memory(std::process::id()).unwrap().set > 0);
    }
}
