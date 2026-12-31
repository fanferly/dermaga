// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The processes started in a local terminal: which are running, and ending all of them, by
//! the rules of `src/core/ptree.js`. A process number can be used again, so the start time is
//! compared before anything is ended.

/// The shell of one terminal.
#[derive(Clone, Debug)]
pub struct Run {
    pub pid: u32,
    /// Seconds since the epoch.
    pub started: u64,
    /// Linux: the start time of the shell as the kernel counts it.
    pub stamp: String,
}

#[cfg(unix)]
mod system {
    use super::Run;
    use std::collections::{HashMap, HashSet};
    use std::time::{Duration, Instant};

    const GRACE: Duration = Duration::from_millis(1500);

    #[derive(Clone)]
    pub struct Stat {
        pub pid: u32,
        pub comm: String,
        state: char,
        pub ppid: u32,
        sid: u32,
        pub tpgid: i64,
        stamp: String,
    }

    /// One line of /proc/<pid>/stat; the program name in brackets may hold anything.
    pub fn stat_of(pid: u32) -> Option<Stat> {
        let line = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let (open, close) = (line.find('(')?, line.rfind(')')?);
        let f: Vec<&str> = line.get(close + 2..)?.split(' ').collect();
        Some(Stat {
            pid,
            comm: line.get(open + 1..close)?.to_string(),
            state: f.first()?.chars().next()?,
            ppid: f.get(1)?.parse().ok()?,
            sid: f.get(3)?.parse().ok()?,
            tpgid: f.get(5)?.parse().ok()?,
            stamp: (*f.get(19)?).to_string(),
        })
    }

    pub fn stamp_of(pid: u32) -> String {
        stat_of(pid).map(|s| s.stamp).unwrap_or_default()
    }

    fn table() -> HashMap<u32, Stat> {
        let pids = std::fs::read_dir("/proc").into_iter().flatten().flatten().filter_map(|e| e.file_name().to_str()?.parse().ok());
        pids.filter_map(|pid| stat_of(pid).map(|s| (pid, s))).collect()
    }

    fn started_in(run: &Run, table: &HashMap<u32, Stat>) -> Vec<Stat> {
        /* The number now belongs to someone else: nothing under it is ours. */
        if table.get(&run.pid).is_some_and(|leader| !run.stamp.is_empty() && leader.stamp != run.stamp) {
            return vec![];
        }
        let mut found: HashSet<u32> = table.values().filter(|p| p.sid == run.pid && p.pid != run.pid).map(|p| p.pid).collect();
        /* Children that made a session of their own are still found while their parent runs. */
        loop {
            let more: Vec<u32> = table
                .values()
                .filter(|p| p.pid != run.pid && !found.contains(&p.pid) && (p.ppid == run.pid || found.contains(&p.ppid)))
                .map(|p| p.pid)
                .collect();
            if more.is_empty() {
                break;
            }
            found.extend(more);
        }
        found.iter().filter_map(|pid| table.get(pid)).filter(|p| p.state != 'Z').cloned().collect()
    }

    /// The programs started in the shell, without the shell itself.
    pub fn members(run: &Run) -> Vec<u32> {
        started_in(run, &table()).iter().map(|p| p.pid).collect()
    }

    fn everything(run: &Run) -> Vec<Stat> {
        let table = table();
        let mut all = started_in(run, &table);
        all.extend(table.get(&run.pid).filter(|l| l.stamp == run.stamp && l.state != 'Z').cloned());
        all
    }

    fn alive(p: &Stat) -> bool {
        stat_of(p.pid).is_some_and(|now| now.stamp == p.stamp && now.state != 'Z')
    }

    fn signal(pid: u32, signal: i32) {
        if let Ok(pid) = i32::try_from(pid) {
            if pid > 1 {
                unsafe { libc::kill(pid, signal) };
            }
        }
    }

    /// Hangs up as a closing terminal does, then ends whatever ignores that. Blocks.
    pub fn end(run: &Run) {
        let mut seen: HashMap<u32, Stat> = everything(run).into_iter().map(|p| (p.pid, p)).collect();
        for pid in seen.keys() {
            signal(*pid, libc::SIGHUP);
            signal(*pid, libc::SIGCONT);
        }
        let until = Instant::now() + GRACE;
        while Instant::now() < until && seen.values().any(alive) {
            std::thread::sleep(Duration::from_millis(50));
        }
        seen.extend(everything(run).into_iter().map(|p| (p.pid, p)));
        for p in seen.values().filter(|p| alive(p)) {
            signal(p.pid, libc::SIGKILL);
        }
    }

    /// For the very end of the program, when nothing can be waited for.
    pub fn end_now(run: &Run) {
        for p in everything(run) {
            signal(p.pid, libc::SIGKILL);
        }
    }
}

#[cfg(windows)]
mod system {
    use super::Run;
    use std::collections::{HashSet, VecDeque};
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

    pub fn stamp_of(_pid: u32) -> String {
        String::new()
    }

    /// Followed from parent to child. Console hosts are part of the terminal, not programs
    /// someone started.
    pub fn members(run: &Run) -> Vec<u32> {
        let Ok(mut system) = System::new() else { return vec![] };
        system.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
        let root = system.process(Pid::from_u32(run.pid)).map(|p| p.start_time());
        /* The number now belongs to someone else. */
        if root.is_some_and(|t| t > run.started + 10) {
            return vec![];
        }
        let mut found = Vec::new();
        let mut seen = HashSet::from([run.pid]);
        let mut queue = VecDeque::from([(run.pid, root.unwrap_or(run.started.saturating_sub(10)))]);
        while let Some((parent, created)) = queue.pop_front() {
            for (pid, p) in system.processes() {
                let pid = pid.as_u32();
                /* A child cannot be older than its parent. */
                if p.parent().map(Pid::as_u32) != Some(parent)
                    || seen.contains(&pid)
                    || (p.start_time() != 0 && p.start_time() + 1 < created)
                {
                    continue;
                }
                seen.insert(pid);
                queue.push_back((pid, p.start_time()));
                let name = p.name().to_string_lossy().to_lowercase();
                if name != "conhost.exe" && name != "openconsole.exe" {
                    found.push(pid);
                }
            }
        }
        found
    }

    fn kill(pid: u32) {
        let Ok(mut system) = System::new() else { return };
        let pid = Pid::from_u32(pid);
        system.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), true, ProcessRefreshKind::nothing());
        if let Some(process) = system.process(pid) {
            process.kill();
        }
    }

    pub fn end(run: &Run) {
        for pid in members(run) {
            kill(pid);
        }
    }

    pub fn end_now(run: &Run) {
        end(run);
    }
}

pub use system::{end, end_now, members, stamp_of};
#[cfg(unix)]
pub use system::{stat_of, Stat};
