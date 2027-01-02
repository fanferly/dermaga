// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Copying from one server to another, against two real OpenSSH servers, driven through the
//! same channels as the page.
#![cfg(target_os = "linux")]
mod common;

use common::*;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::os::unix::fs::{symlink, FileExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

macro_rules! need_sshd {
    () => {
        if !possible() {
            return;
        }
    };
}

struct Side {
    sshd: Sshd,
    tab: String,
    server: String,
    folder: PathBuf,
}

impl Side {
    async fn new(h: &Harness, name: &str) -> Side {
        let sshd = Sshd::start(Options::default());
        let server = h.server(&sshd, json!({ "name": name }), json!({ "password": sshd.password })).await;
        let (tab, status, message) = h.connect(&server).await;
        assert_eq!(status, "connected", "{message}");
        let folder = sshd.home.join("files");
        std::fs::create_dir_all(&folder).unwrap();
        sshd.own(&folder);
        Side { sshd, tab, server, folder }
    }

    fn path(&self) -> &str {
        self.folder.to_str().unwrap()
    }

    fn write(&self, name: &str, data: &[u8]) -> PathBuf {
        let file = self.folder.join(name);
        std::fs::write(&file, data).unwrap();
        self.sshd.own(&file);
        file
    }

    fn signal(&self, signal: &str) {
        let _ = std::process::Command::new("pkill").args([signal, "-u", &self.sshd.user]).status();
    }
}

/* The test that reads the memory of this process runs alone; the others run side by side. */
static MEMORY: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

struct Pair {
    h: Harness,
    a: Side,
    b: Side,
    data: PathBuf,
    _turn: Option<tokio::sync::RwLockReadGuard<'static, ()>>,
}

impl Pair {
    async fn new(name: &str) -> Pair {
        let turn = MEMORY.read().await;
        Pair { _turn: Some(turn), ..Pair::now(name).await }
    }

    async fn now(name: &str) -> Pair {
        let data = std::env::temp_dir().join(format!("dnext-copy-{name}-{}", std::process::id()));
        let h = Harness::new(data.clone());
        let a = Side::new(&h, "web-01").await;
        let b = Side::new(&h, "db-01").await;
        Pair { h, a, b, data, _turn: None }
    }

    /* The jobs of the queue of one tab, as the page last heard of them. */
    fn jobs(&self, tab: &str) -> Vec<Value> {
        let mut jobs = BTreeMap::new();
        for (channel, args) in &self.h.seen.lock().unwrap().events {
            if channel == "transfer:update" && args[0] == tab {
                for job in args[1].as_array().unwrap() {
                    jobs.insert(job["id"].as_u64().unwrap(), job.clone());
                }
            }
        }
        jobs.into_values().collect()
    }

    async fn finished(&self, tab: &str, count: usize) -> Vec<Value> {
        let start = Instant::now();
        loop {
            let jobs = self.jobs(tab);
            if jobs.len() >= count && jobs.iter().all(|j| !matches!(j["state"].as_str(), Some("queued" | "active" | "paused"))) {
                return jobs;
            }
            assert!(start.elapsed() < Duration::from_secs(600), "still running: {jobs:?}");
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    }

    async fn until(&self, what: &str, found: impl Fn() -> bool) {
        let start = Instant::now();
        while !found() {
            assert!(start.elapsed() < Duration::from_secs(40), "waiting for {what}");
            tokio::time::sleep(Duration::from_millis(3)).await;
        }
    }

    /* Bytes have moved, and the file is not through yet. */
    async fn moving(&self, tab: &str, id: u64) {
        self.until("bytes", || self.jobs(tab).iter().any(|j| j["id"] == id && j["done"].as_u64() > Some(0))).await;
    }

    async fn copy(&self, from: &Side, to: &Side, names: &[&str]) {
        self.h.ok("transfer:copy", json!([to.tab, to.path(), from.tab, from.path(), names])).await;
    }

    fn end(self) {
        let _ = std::fs::remove_dir_all(&self.data);
    }
}

fn pattern(size: usize) -> Vec<u8> {
    (0..size).map(|i| (i * 31 % 251) as u8).collect()
}

fn states(jobs: &[Value]) -> Vec<&str> {
    jobs.iter().map(|j| j["state"].as_str().unwrap()).collect()
}

fn mode(path: &Path) -> u32 {
    std::fs::symlink_metadata(path).unwrap().permissions().mode() & 0o7777
}

fn names_in(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

fn parts(dir: &Path) -> usize {
    names_in(dir).iter().filter(|n| n.contains(".part")).count()
}

/* Bytes of all files below a folder of this computer. */
fn weight(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    entries.flatten().map(|e| if e.path().is_dir() { weight(&e.path()) } else { e.metadata().map_or(0, |m| m.len()) }).sum()
}

fn resident_kb() -> u64 {
    let status = std::fs::read_to_string("/proc/self/status").unwrap();
    status.lines().find_map(|l| l.strip_prefix("VmRSS:")).unwrap().trim().trim_end_matches(" kB").parse().unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn folders_odd_names_permissions_dates_and_links() {
    need_sshd!();
    let p = Pair::new("tree").await;
    let odd = ["-rf", "a b'c\"d.txt", "héllo ✓.bin", "$(touch x);`y`", ".hidden", "zero"];
    for (i, name) in odd.iter().enumerate() {
        p.a.write(name, &pattern(if *name == "zero" { 0 } else { 1000 * (i + 1) }));
    }
    let tree = p.a.folder.join("tree");
    std::fs::create_dir_all(tree.join("deep/empty")).unwrap();
    std::fs::write(tree.join("deep/file"), pattern(100_000)).unwrap();
    std::fs::write(tree.join("tool"), b"run").unwrap();
    symlink("tool", tree.join("to-tool")).unwrap();
    symlink("deep", tree.join("to-deep")).unwrap();
    symlink("nowhere", tree.join("broken")).unwrap();
    run("mkfifo", &[tree.join("pipe").to_str().unwrap()]);
    p.a.sshd.own(&p.a.folder);
    std::fs::set_permissions(tree.join("tool"), std::fs::Permissions::from_mode(0o4751)).unwrap();
    let old = std::time::UNIX_EPOCH + Duration::from_secs(1_600_000_000);
    std::fs::File::options().write(true).open(tree.join("deep/file")).unwrap().set_modified(old).unwrap();
    p.h.answer(|kind, _| Some(if kind == "links" { json!("follow") } else { Value::Null }));

    let mut all = odd.to_vec();
    all.push("tree");
    p.copy(&p.a, &p.b, &all).await;
    let jobs = p.finished(&p.b.tab, 11).await;
    let named = |name: &str| jobs.iter().find(|j| j["name"] == name).unwrap_or_else(|| panic!("{name}: {jobs:?}"));
    for name in odd.iter().chain(&["file", "tool", "to-tool"]) {
        assert_eq!(named(name)["state"], "done", "{jobs:?}");
    }
    assert_eq!(named("to-deep")["error"], "Link to a folder was not followed");
    assert_eq!(named("broken")["error"], "Broken link");
    assert_eq!(named("pipe")["error"], "Not a regular file");
    assert_eq!((named("file")["dir"].as_str(), named("file")["from"].as_str()), (Some("copy"), Some("web-01")));
    assert_eq!(named("file")["src"], format!("{}/tree/deep/file", p.a.path()));
    for (i, name) in odd.iter().enumerate() {
        let size = if *name == "zero" { 0 } else { 1000 * (i + 1) };
        assert_eq!(std::fs::read(p.b.folder.join(name)).unwrap(), pattern(size), "{name}");
    }
    let got = p.b.folder.join("tree");
    assert_eq!(std::fs::read(got.join("deep/file")).unwrap(), pattern(100_000));
    assert!(got.join("deep/empty").is_dir() && !got.join("to-deep").exists() && !got.join("pipe").exists());
    /* A followed link arrives as a file; setuid is not carried over. */
    assert!(!got.join("to-tool").is_symlink());
    assert_eq!(mode(&got.join("tool")), 0o751);
    assert_eq!(std::fs::metadata(got.join("deep/file")).unwrap().modified().unwrap(), old);
    assert_eq!(parts(&p.b.folder) + parts(&got), 0);
    assert!(!p.b.folder.join("x").exists(), "nothing was run");
    /* Nothing of it came to this computer. */
    assert!(weight(&p.data) < 100_000, "{}", weight(&p.data));
    p.end();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thousand_small_files() {
    need_sshd!();
    let p = Pair::new("many").await;
    std::fs::create_dir(p.a.folder.join("many")).unwrap();
    for i in 0..1000 {
        std::fs::write(p.a.folder.join(format!("many/f{i:04}")), format!("file {i}")).unwrap();
    }
    p.a.sshd.own(&p.a.folder);
    let start = Instant::now();
    p.copy(&p.a, &p.b, &["many"]).await;
    let jobs = p.finished(&p.b.tab, 1000).await;
    println!("1000 small files copied: {:?}", start.elapsed());
    assert!(states(&jobs).iter().all(|s| *s == "done"));
    assert_eq!(std::fs::read(p.b.folder.join("many/f0999")).unwrap(), b"file 999");
    assert_eq!(names_in(&p.b.folder.join("many")).len(), 1000);
    p.end();
}

#[tokio::test(flavor = "multi_thread")]
async fn over_four_gigabytes_in_flat_memory_and_the_speed_beside_download_and_upload() {
    need_sshd!();
    let _alone = MEMORY.write().await;
    let p = Pair::now("big").await;
    const SIZE: u64 = (4 << 30) + 12_345;
    let source = p.a.folder.join("big");
    let file = std::fs::File::create(&source).unwrap();
    file.set_len(SIZE).unwrap();
    file.write_all_at(b"start", 0).unwrap();
    file.write_all_at(b"past four", (4 << 30) + 100).unwrap();
    file.write_all_at(b"end", SIZE - 3).unwrap();
    p.a.sshd.own(&source);
    let speed = |start: Instant| SIZE as f64 / 1e6 / start.elapsed().as_secs_f64();

    let before = resident_kb();
    let mut most = before;
    let start = Instant::now();
    p.copy(&p.a, &p.b, &["big"]).await;
    while p.jobs(&p.b.tab).first().is_none_or(|j| j["state"] != "done" && j["state"] != "failed") {
        most = most.max(resident_kb());
        assert!(weight(&p.data) < 100_000);
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    println!("copy of {SIZE} bytes: {:.0} MB/s; memory {before} kB before, at most {most} kB", speed(start));
    assert_eq!(states(&p.jobs(&p.b.tab)), ["done"], "{:?}", p.jobs(&p.b.tab));
    assert!(most - before < 64 * 1024, "{before} {most}");
    assert_eq!(run("cmp", &[source.to_str().unwrap(), p.b.folder.join("big").to_str().unwrap()]), "");

    /* The same file down from the first server and up to the second, for comparison. */
    let here = p.data.join("here");
    std::fs::create_dir(&here).unwrap();
    let start = Instant::now();
    p.h.ok("transfer:download-local", json!([p.a.tab, p.a.path(), ["big"], here.to_str().unwrap()])).await;
    p.finished(&p.a.tab, 1).await;
    println!("download alone: {:.0} MB/s", speed(start));
    std::fs::remove_file(p.b.folder.join("big")).unwrap();
    let start = Instant::now();
    p.h.ok("transfer:upload-local", json!([p.b.tab, p.b.path(), here.to_str().unwrap(), ["big"]])).await;
    p.finished(&p.b.tab, 2).await;
    println!("upload alone: {:.0} MB/s", speed(start));
    p.end();
}

#[tokio::test(flavor = "multi_thread")]
async fn existing_files_are_asked_about_and_never_emptied_first() {
    need_sshd!();
    let p = Pair::new("conflict").await;
    for name in ["kept", "replaced", "linked"] {
        p.a.write(name, format!("new {name}").as_bytes());
    }
    p.b.write("kept", b"old");
    let replaced = p.b.write("replaced", b"old");
    std::fs::set_permissions(&replaced, std::fs::Permissions::from_mode(0o600)).unwrap();
    let real = p.b.write("real", b"old");
    symlink("real", p.b.folder.join("linked")).unwrap();
    p.b.sshd.own(&p.b.folder);
    p.h.answer(|kind, data| {
        Some(match (kind, data["name"].as_str()) {
            ("conflict", Some("kept")) => json!({ "action": "skip" }),
            ("conflict", _) => json!({ "action": "overwrite" }),
            _ => Value::Null,
        })
    });
    p.copy(&p.a, &p.b, &["kept", "replaced", "linked"]).await;
    let jobs = p.finished(&p.b.tab, 3).await;
    assert_eq!(states(&jobs), ["skipped", "done", "done"], "{jobs:?}");
    assert_eq!(std::fs::read(p.b.folder.join("kept")).unwrap(), b"old");
    assert_eq!(std::fs::read(&replaced).unwrap(), b"new replaced");
    assert_eq!(mode(&replaced), 0o600, "the permissions of the file that was there");
    assert_eq!(std::fs::read(&real).unwrap(), b"new linked");
    assert!(p.b.folder.join("linked").is_symlink());
    assert_eq!(parts(&p.b.folder), 0);

    /* Cancelled in the question: nothing at all is written. */
    p.a.write("third", b"x");
    p.h.answer(|_, _| Some(Value::Null));
    p.copy(&p.a, &p.b, &["kept", "third"]).await;
    assert!(!p.b.folder.join("third").exists());
    p.end();
}

#[tokio::test(flavor = "multi_thread")]
async fn one_server_the_same_folder_and_a_folder_inside_itself() {
    need_sshd!();
    let p = Pair::new("same").await;
    p.a.write("one", b"one");
    std::fs::create_dir_all(p.a.folder.join("dir/inside")).unwrap();
    std::fs::create_dir(p.a.folder.join("other")).unwrap();
    symlink(".", p.a.folder.join("here")).unwrap();
    symlink("dir/inside", p.a.folder.join("shortcut")).unwrap();
    p.a.sshd.own(&p.a.folder);
    let (second, status, _) = p.h.connect(&p.a.server).await;
    assert_eq!(status, "connected");
    let at = |folder: &str| format!("{}/{folder}", p.a.path());
    let copy = |to: &str, names: Value| json!([second, to, p.a.tab, p.a.path(), names]);
    let refused = |args: Value| async { p.h.call("transfer:copy", args).await.unwrap_err() };

    assert_eq!(refused(copy(p.a.path(), json!(["one"]))).await, "The files are already in this folder.");
    assert_eq!(refused(copy(&at("here"), json!(["one"]))).await, "The files are already in this folder.");
    for inside in ["dir", "dir/inside", "shortcut"] {
        assert_eq!(refused(copy(&at(inside), json!(["dir"]))).await, "A folder cannot be copied into itself.", "{inside}");
    }
    for bad in [json!(["../one"]), json!(["a/b"]), json!([".."]), json!([""]), json!(["."]), json!([])] {
        assert_eq!(refused(copy(&at("other"), bad)).await, "Invalid file name");
    }
    p.h.ok("transfer:copy", copy(&at("other"), json!(["one", "dir"]))).await;
    let jobs = p.finished(&second, 1).await;
    assert_eq!(states(&jobs), ["done"]);
    assert_eq!(std::fs::read(p.a.folder.join("other/one")).unwrap(), b"one");
    assert!(p.a.folder.join("other/dir/inside").is_dir());

    let local = p.h.ok("session:open-local", json!([null])).await["tabId"].clone();
    assert!(p.h.call("transfer:copy", json!([second, at("other"), local, "/tmp", ["x"]])).await.is_err());
    assert!(p.h.call("transfer:copy", json!([local, "/tmp", p.a.tab, p.a.path(), ["one"]])).await.is_err());
    let unconnected = p.h.ok("session:open", json!([p.b.server])).await["tabId"].clone();
    assert_eq!(refused(json!([p.b.tab, p.b.path(), unconnected, p.a.path(), ["one"]])).await, "Not connected");
    p.end();
}

/* Big enough to be caught in the middle. */
const BIG: usize = 300 * 1024 * 1024;

#[tokio::test(flavor = "multi_thread")]
async fn pause_resume_cancel_retry_and_a_source_that_changes() {
    need_sshd!();
    let p = Pair::new("pause").await;
    let data = pattern(BIG);
    let source = p.a.write("big", &data);
    let tab = p.b.tab.clone();

    p.copy(&p.a, &p.b, &["big"]).await;
    p.moving(&tab, 1).await;
    p.h.send("transfer:pause", json!([tab, 1]));
    tokio::time::sleep(Duration::from_millis(600)).await;
    let held = p.jobs(&tab)[0]["done"].as_u64().unwrap();
    assert!(held < BIG as u64);
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(p.jobs(&tab)[0]["done"].as_u64(), Some(held), "nothing moves while paused");
    p.h.send("transfer:resume", json!([tab, 1]));
    let jobs = p.finished(&tab, 1).await;
    assert_eq!(states(&jobs), ["done"], "{jobs:?}");
    assert_eq!(std::fs::read(p.b.folder.join("big")).unwrap(), data);

    /* Cancelled: neither the file nor its part is left. */
    p.h.answer(|_, _| Some(json!({ "action": "overwrite" })));
    p.copy(&p.a, &p.b, &["big"]).await;
    p.moving(&tab, 2).await;
    p.h.send("transfer:cancel", json!([tab, 2]));
    let jobs = p.finished(&tab, 2).await;
    assert_eq!(states(&jobs)[1], "cancelled", "{jobs:?}");
    assert_eq!(parts(&p.b.folder), 0);
    assert_eq!(std::fs::metadata(p.b.folder.join("big")).unwrap().len(), BIG as u64, "the file that was there");

    /* The source gets shorter while it is read. */
    p.h.send("transfer:retry", json!([tab, 2]));
    p.moving(&tab, 2).await;
    p.h.send("transfer:pause", json!([tab, 2]));
    tokio::time::sleep(Duration::from_millis(600)).await;
    std::fs::File::options().write(true).open(&source).unwrap().set_len(1000).unwrap();
    p.h.send("transfer:resume", json!([tab, 2]));
    p.until("the end", || p.jobs(&tab)[1]["state"] == "failed").await;
    assert_eq!(p.jobs(&tab)[1]["error"], "The file on the server changed during the transfer");
    assert_eq!(parts(&p.b.folder), 0);
    assert_eq!(std::fs::read(p.b.folder.join("big")).unwrap(), data, "what was there is whole");
    p.end();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_source_that_grows_while_it_is_read() {
    need_sshd!();
    let p = Pair::new("grows").await;
    let source = p.a.write("big", &pattern(BIG));
    let tab = p.b.tab.clone();
    p.copy(&p.a, &p.b, &["big"]).await;
    p.moving(&tab, 1).await;
    p.h.send("transfer:pause", json!([tab, 1]));
    tokio::time::sleep(Duration::from_millis(600)).await;
    std::fs::File::options().write(true).open(&source).unwrap().set_len(BIG as u64 + 5000).unwrap();
    p.h.send("transfer:resume", json!([tab, 1]));
    let jobs = p.finished(&tab, 1).await;
    assert_eq!(jobs[0]["error"], "Size check failed: the copy does not match the source", "{jobs:?}");
    assert!(names_in(&p.b.folder).is_empty(), "{:?}", names_in(&p.b.folder));
    p.end();
}

#[tokio::test(flavor = "multi_thread")]
async fn either_side_goes_away() {
    need_sshd!();
    let p = Pair::new("lost").await;
    p.a.write("big", &pattern(BIG));
    let tab = p.b.tab.clone();
    let done = |id: u64| p.jobs(&tab).into_iter().find(|j| j["id"] == id).unwrap();

    /* The source stops answering and then is gone: the part at the destination is removed. */
    p.copy(&p.a, &p.b, &["big"]).await;
    p.moving(&tab, 1).await;
    p.a.signal("-STOP");
    tokio::time::sleep(Duration::from_millis(500)).await;
    p.a.signal("-KILL");
    let start = Instant::now();
    p.until("the failure", || done(1)["state"] == "failed").await;
    assert_eq!(done(1)["error"], "The connection to web-01 was lost", "{:?}", start.elapsed());
    p.until("the part is gone", || names_in(&p.b.folder).is_empty()).await;

    /* It works again once the source is connected again. */
    let (status, _) = p.h.reconnect(&p.a.tab).await;
    assert_eq!(status, "connected");
    p.h.send("transfer:retry", json!([tab, 1]));
    p.until("done", || done(1)["state"] == "done").await;

    /* The destination is gone while the source does not answer: nothing waits for it. */
    p.h.answer(|_, _| Some(json!({ "action": "overwrite" })));
    p.copy(&p.a, &p.b, &["big"]).await;
    p.moving(&tab, 2).await;
    p.a.signal("-STOP");
    tokio::time::sleep(Duration::from_millis(500)).await;
    p.b.signal("-KILL");
    p.until("the failure", || done(2)["state"] == "failed").await;
    assert_eq!(done(2)["error"], "The connection to db-01 was lost");
    p.a.signal("-CONT");
    assert_eq!(std::fs::metadata(p.b.folder.join("big")).unwrap().len(), BIG as u64, "what was there is whole");
    /* The part left behind is removed by the next try. */
    let (status, _) = p.h.reconnect(&tab).await;
    assert_eq!(status, "connected");
    p.h.send("transfer:retry", json!([tab, 2]));
    p.until("done", || done(2)["state"] == "done").await;
    assert_eq!(names_in(&p.b.folder), ["big"]);

    /* The tab of the source is closed. */
    p.copy(&p.a, &p.b, &["big"]).await;
    p.moving(&tab, 3).await;
    p.h.ok("session:close", json!([p.a.tab])).await;
    p.until("the failure", || done(3)["state"] == "failed").await;
    assert_eq!(done(3)["error"], "The connection to web-01 was lost");
    p.until("no part", || parts(&p.b.folder) == 0).await;
    p.h.send("transfer:retry", json!([tab, 3]));
    p.until("the answer", || done(3)["error"] == "The tab the files come from is closed").await;

    /* The tab of the destination is closed. */
    let (again, _, _) = p.h.connect(&p.a.server).await;
    p.h.ok("transfer:copy", json!([tab, p.b.path(), again, p.a.path(), ["big"]])).await;
    p.moving(&tab, 4).await;
    assert!(p.h.app.quit_question().await.is_some_and(|q| q.contains("transfers are still running")));
    p.h.ok("session:close", json!([tab])).await;
    p.until("no part", || parts(&p.b.folder) == 0).await;
    p.end();
}

#[tokio::test(flavor = "multi_thread")]
async fn both_ways_at_once_and_a_pause_in_one_direction() {
    need_sshd!();
    let p = Pair::new("cross").await;
    let (left, right) = (pattern(BIG), pattern(BIG / 2));
    for i in 0..3 {
        p.a.write(&format!("from-a-{i}"), &left[..BIG / 3]);
        p.b.write(&format!("from-b-{i}"), &right[..BIG / 3]);
    }
    let (a, b) = (p.a.tab.clone(), p.b.tab.clone());
    p.copy(&p.a, &p.b, &["from-a-0", "from-a-1", "from-a-2"]).await;
    p.copy(&p.b, &p.a, &["from-b-0", "from-b-1", "from-b-2"]).await;
    p.moving(&b, 1).await;
    p.h.send("transfer:pause-all", json!([b]));
    /* The other direction goes on while this one is held. */
    let jobs = p.finished(&a, 3).await;
    assert_eq!(states(&jobs), ["done", "done", "done"], "{jobs:?}");
    assert!(states(&p.jobs(&b)).iter().all(|s| *s == "paused"), "{:?}", p.jobs(&b));
    p.h.send("transfer:resume-all", json!([b]));
    let jobs = p.finished(&b, 3).await;
    assert_eq!(states(&jobs), ["done", "done", "done"], "{jobs:?}");
    for i in 0..3 {
        assert_eq!(std::fs::read(p.b.folder.join(format!("from-a-{i}"))).unwrap(), &left[..BIG / 3]);
        assert_eq!(std::fs::read(p.a.folder.join(format!("from-b-{i}"))).unwrap(), &right[..BIG / 3]);
    }
    p.end();
}
