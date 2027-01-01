// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Transfers, work on server files, the panel of this computer and editing, against a real
//! OpenSSH server, driven through the same channels as the page.
#![cfg(target_os = "linux")]
mod common;

use common::*;
use serde_json::{json, Value};
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

macro_rules! need_sshd {
    () => {
        if !possible() {
            return;
        }
    };
}

struct Bench {
    h: Harness,
    tab: String,
    server: String,
    /* A folder of this computer and one of the server. */
    here: PathBuf,
    there: PathBuf,
    sshd: Sshd,
}

impl Bench {
    async fn new(name: &str) -> Bench {
        let sshd = Sshd::start(Options::default());
        let h = Harness::new(sshd.dir.join(name));
        let server = h.server(&sshd, json!({}), json!({ "password": sshd.password })).await;
        let (tab, status, message) = h.connect(&server).await;
        assert_eq!(status, "connected", "{message}");
        let here = sshd.dir.join("here");
        let there = sshd.home.join("there");
        std::fs::create_dir_all(&here).unwrap();
        std::fs::create_dir_all(&there).unwrap();
        sshd.own(&there);
        Bench { h, tab, server, here, there, sshd }
    }

    fn remote(&self) -> &str {
        self.there.to_str().unwrap()
    }

    fn local(&self) -> &str {
        self.here.to_str().unwrap()
    }

    fn jobs(&self) -> Vec<Value> {
        let mut jobs = std::collections::BTreeMap::new();
        for (channel, args) in &self.h.seen.lock().unwrap().events {
            if channel == "transfer:update" {
                for job in args[1].as_array().unwrap() {
                    jobs.insert(job["id"].as_u64().unwrap(), job.clone());
                }
            }
        }
        jobs.into_values().collect()
    }

    /* Waits until there are `count` jobs and none of them is waiting or running. */
    async fn finished(&self, count: usize) -> Vec<Value> {
        let start = Instant::now();
        loop {
            let jobs = self.jobs();
            if jobs.len() >= count && jobs.iter().all(|j| !matches!(j["state"].as_str(), Some("queued" | "active" | "paused"))) {
                return jobs;
            }
            assert!(start.elapsed() < Duration::from_secs(600), "still running: {jobs:?}");
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    }

    fn states(jobs: &[Value]) -> Vec<&str> {
        jobs.iter().map(|j| j["state"].as_str().unwrap()).collect()
    }

    async fn upload(&self, names: &[&str]) {
        self.h.ok("transfer:upload-local", json!([self.tab, self.remote(), self.local(), names])).await;
    }

    async fn download(&self, names: &[&str]) {
        self.h.ok("transfer:download-local", json!([self.tab, self.remote(), names, self.local()])).await;
    }

    async fn until(&self, what: &str, found: impl Fn(&Bench) -> bool) {
        let start = Instant::now();
        while !found(self) {
            assert!(start.elapsed() < Duration::from_secs(60), "waiting for {what}: {:?}", self.jobs());
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    fn write_remote(&self, name: &str, data: &[u8]) -> PathBuf {
        let file = self.there.join(name);
        std::fs::write(&file, data).unwrap();
        self.sshd.own(&file);
        file
    }
}

fn pattern(size: usize) -> Vec<u8> {
    (0..size).map(|i| (i * 31 % 251) as u8).collect()
}

fn mode(path: &Path) -> u32 {
    std::fs::symlink_metadata(path).unwrap().permissions().mode() & 0o7777
}

fn leftovers(dir: &Path) -> Vec<String> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().into_owned();
        if name.ends_with(".part") {
            found.push(name);
        }
    }
    found
}

#[tokio::test(flavor = "multi_thread")]
async fn files_and_folders_go_both_ways_with_odd_names_and_nothing_left_behind() {
    need_sshd!();
    let b = Bench::new("t1").await;
    let odd = ["-rf", "a b'c\"d.txt", "héllo ✓.bin", "$(touch x);`y`", ".hidden"];
    for (i, name) in odd.iter().enumerate() {
        std::fs::write(b.here.join(name), pattern(1000 * i)).unwrap();
    }
    std::fs::create_dir_all(b.here.join("tree/deep/empty")).unwrap();
    std::fs::write(b.here.join("tree/deep/file"), pattern(100_000)).unwrap();
    std::fs::write(b.here.join("zero"), b"").unwrap();
    let mut all: Vec<&str> = odd.to_vec();
    all.extend(["tree", "zero"]);
    b.upload(&all).await;
    let jobs = b.finished(7).await;
    assert!(Bench::states(&jobs).iter().all(|s| *s == "done"), "{jobs:?}");
    for (i, name) in odd.iter().enumerate() {
        assert_eq!(std::fs::read(b.there.join(name)).unwrap(), pattern(1000 * i), "{name}");
    }
    assert_eq!(std::fs::read(b.there.join("tree/deep/file")).unwrap(), pattern(100_000));
    assert!(b.there.join("tree/deep/empty").is_dir());
    assert_eq!(std::fs::metadata(b.there.join("zero")).unwrap().len(), 0);
    assert!(leftovers(&b.there).is_empty());
    /* Nothing was run. */
    assert!(!b.there.join("x").exists() && !b.here.join("x").exists());

    /* Back into an empty folder, and the note that it is done. */
    for name in &all {
        let path = b.here.join(name);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir_all(&path);
    }
    b.h.app.set_notify_after(Duration::ZERO);
    b.h.send("transfer:clear", json!([b.tab]));
    b.h.seen.lock().unwrap().events.clear();
    b.download(&all).await;
    let jobs = b.finished(7).await;
    assert!(Bench::states(&jobs).iter().all(|s| *s == "done"), "{jobs:?}");
    assert_eq!(std::fs::read(b.here.join("tree/deep/file")).unwrap(), pattern(100_000));
    assert!(b.here.join("tree/deep/empty").is_dir());
    assert!(leftovers(&b.here).is_empty());
    let id = jobs[0]["id"].as_u64().unwrap();
    b.h.ok("transfer:reveal", json!([b.tab, id])).await;
    assert_eq!(b.h.host.revealed.lock().unwrap().len(), 1);
    assert!(b.h.host.notices.lock().unwrap().iter().any(|(_, body)| body.contains("Invented")), "{:?}", b.h.host.notices);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thousand_small_files() {
    need_sshd!();
    let b = Bench::new("t2").await;
    std::fs::create_dir(b.here.join("many")).unwrap();
    for i in 0..1000 {
        std::fs::write(b.here.join(format!("many/f{i:04}")), format!("file {i}")).unwrap();
    }
    let start = Instant::now();
    b.upload(&["many"]).await;
    let jobs = b.finished(1000).await;
    println!("1000 small files up: {:?}", start.elapsed());
    assert!(Bench::states(&jobs).iter().all(|s| *s == "done"));
    assert_eq!(std::fs::read(b.there.join("many/f0999")).unwrap(), b"file 999");
    std::fs::remove_dir_all(b.here.join("many")).unwrap();
    let start = Instant::now();
    b.download(&["many"]).await;
    let jobs = b.finished(2000).await;
    println!("1000 small files down: {:?}", start.elapsed());
    assert!(Bench::states(&jobs).iter().all(|s| *s == "done"));
    assert_eq!(std::fs::read_dir(b.here.join("many")).unwrap().count(), 1000);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_over_four_gigabytes() {
    need_sshd!();
    let b = Bench::new("t3").await;
    const SIZE: u64 = (4 << 30) + 12_345;
    let source = b.there.join("big");
    /* Sparse, with marks where 32-bit offsets would fold over. */
    let file = std::fs::File::create(&source).unwrap();
    file.set_len(SIZE).unwrap();
    use std::os::unix::fs::FileExt;
    file.write_all_at(b"start", 0).unwrap();
    file.write_all_at(b"past four", (4 << 30) + 100).unwrap();
    file.write_all_at(b"end", SIZE - 3).unwrap();
    b.sshd.own(&source);
    let start = Instant::now();
    b.download(&["big"]).await;
    let jobs = b.finished(1).await;
    let took = start.elapsed().as_secs_f64();
    println!("download of {SIZE} bytes: {took:.1} s, {:.0} MB/s", SIZE as f64 / 1e6 / took);
    assert_eq!(Bench::states(&jobs), ["done"], "{jobs:?}");
    assert_eq!(jobs[0]["size"].as_u64(), Some(SIZE));
    let got = b.here.join("big");
    assert_eq!(std::fs::metadata(&got).unwrap().len(), SIZE);
    assert_eq!(run("cmp", &[source.to_str().unwrap(), got.to_str().unwrap()]), "");
    std::fs::remove_file(&source).unwrap();
    let start = Instant::now();
    b.upload(&["big"]).await;
    let jobs = b.finished(2).await;
    let took = start.elapsed().as_secs_f64();
    println!("upload of {SIZE} bytes: {took:.1} s, {:.0} MB/s", SIZE as f64 / 1e6 / took);
    assert_eq!(Bench::states(&jobs), ["done", "done"], "{jobs:?}");
    assert_eq!(run("cmp", &[source.to_str().unwrap(), got.to_str().unwrap()]), "");
}

#[tokio::test(flavor = "multi_thread")]
async fn pause_resume_cancel_retry_and_a_lost_connection() {
    need_sshd!();
    let b = Bench::new("t4").await;
    const SIZE: usize = 200 * 1024 * 1024;
    let data = pattern(SIZE);
    std::fs::write(b.here.join("big"), &data).unwrap();

    b.upload(&["big"]).await;
    b.until("bytes", |b| b.jobs().first().is_some_and(|j| j["done"].as_u64() > Some(0))).await;
    b.h.send("transfer:pause", json!([b.tab, 1]));
    b.until("the pause", |b| b.jobs()[0]["state"] == "paused").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let held = b.jobs()[0]["done"].as_u64();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(b.jobs()[0]["done"].as_u64(), held, "nothing moves while paused");
    assert!(held < Some(SIZE as u64));
    assert!(!b.there.join("big").exists(), "not under its name before it is whole");
    b.h.send("transfer:resume", json!([b.tab, 1]));
    assert_eq!(Bench::states(&b.finished(1).await), ["done"]);
    assert_eq!(std::fs::read(b.there.join("big")).unwrap(), data);

    /* Cancelled: nothing of it stays, neither here nor there. */
    std::fs::remove_file(b.here.join("big")).unwrap();
    b.download(&["big"]).await;
    b.until("bytes", |b| b.jobs().get(1).is_some_and(|j| j["done"].as_u64() > Some(0))).await;
    b.h.send("transfer:cancel", json!([b.tab, 2]));
    assert_eq!(Bench::states(&b.finished(2).await), ["done", "cancelled"]);
    b.until("the part file going", |b| leftovers(&b.here).is_empty()).await;
    assert!(!b.here.join("big").exists());
    b.h.send("transfer:retry", json!([b.tab, 2]));
    b.until("the retry", |b| b.jobs()[1]["state"] != "cancelled").await;
    assert_eq!(Bench::states(&b.finished(2).await), ["done", "done"]);
    assert_eq!(std::fs::read(b.here.join("big")).unwrap(), data);

    /* The server goes away in the middle. */
    std::fs::remove_file(b.there.join("big")).unwrap();
    b.upload(&["big"]).await;
    b.until("bytes", |b| b.jobs().get(2).is_some_and(|j| j["done"].as_u64() > Some(0))).await;
    let before = b.h.statuses(&b.tab);
    run("pkill", &["-KILL", "-u", &b.sshd.user]);
    b.h.settled(&b.tab, before).await;
    let jobs = b.finished(3).await;
    assert!(matches!(jobs[2]["state"].as_str(), Some("failed" | "incomplete")), "{jobs:?}");
    assert!(!jobs[2]["error"].as_str().unwrap().is_empty());
    assert!(!b.there.join("big").exists(), "a cut-off file never gets the name");
    assert_eq!(b.h.reconnect(&b.tab).await.0, "connected");
    b.h.send("transfer:retry", json!([b.tab, 3]));
    b.until("the retry", |b| b.jobs()[2]["state"] != jobs[2]["state"]).await;
    assert_eq!(Bench::states(&b.finished(3).await)[2], "done");
    assert_eq!(std::fs::read(b.there.join("big")).unwrap(), data);
}

#[tokio::test(flavor = "multi_thread")]
async fn existing_files_are_asked_about_and_links_are_not_written_through() {
    need_sshd!();
    let b = Bench::new("t5").await;
    std::fs::write(b.here.join("note"), "mine").unwrap();
    let target = b.write_remote("note", b"theirs");
    b.h.answer(|kind, data| {
        assert_eq!(kind, "conflict", "{data}");
        assert_eq!(data["info"]["target"]["size"], 6);
        Some(json!({ "action": "skip", "all": false }))
    });
    b.upload(&["note"]).await;
    assert_eq!(Bench::states(&b.finished(1).await), ["skipped"]);
    assert_eq!(std::fs::read(&target).unwrap(), b"theirs");
    b.h.answer(|_, _| Some(json!({ "action": "overwrite", "all": false })));
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o640)).unwrap();
    b.upload(&["note"]).await;
    assert_eq!(Bench::states(&b.finished(2).await)[1], "done");
    assert_eq!(std::fs::read(&target).unwrap(), b"mine");
    assert_eq!(mode(&target), 0o640, "an overwritten file keeps its permissions");
    /* Dismissing the question leaves the file alone. */
    b.write_remote("note", b"theirs again");
    b.h.answer(|_, _| Some(Value::Null));
    b.upload(&["note"]).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(std::fs::read(b.there.join("note")).unwrap(), b"theirs again");

    /* A link in the place of the file: as in 0.6.0, "overwrite" writes the file it points
     * at, and the link stays a link. */
    let secret = b.write_remote("secret", b"keep me");
    symlink(&secret, b.there.join("pointer")).unwrap();
    std::fs::write(b.here.join("pointer"), "overwritten").unwrap();
    b.h.answer(|_, _| Some(json!({ "action": "overwrite", "all": true })));
    b.upload(&["pointer"]).await;
    b.until("the upload", |b| b.jobs().iter().any(|j| j["name"] == "pointer" && !matches!(j["state"].as_str(), Some("queued" | "active"))))
        .await;
    assert_eq!(std::fs::read(&secret).unwrap(), b"overwritten");
    assert!(std::fs::symlink_metadata(b.there.join("pointer")).unwrap().is_symlink());

    /* A link inside a folder being uploaded is asked about. */
    std::fs::create_dir(b.here.join("folder")).unwrap();
    std::fs::write(b.here.join("folder/real"), "real").unwrap();
    std::fs::write(b.sshd.dir.join("outside"), "outside").unwrap();
    symlink(b.sshd.dir.join("outside"), b.here.join("folder/link")).unwrap();
    b.h.answer(|kind, data| {
        assert_eq!(kind, "links", "{data}");
        assert_eq!(data["dir"], "up");
        Some(json!("skip"))
    });
    b.upload(&["folder"]).await;
    b.until("the folder", |b| b.there.join("folder/real").exists()).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!b.there.join("folder/link").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn new_folder_rename_permissions_and_delete() {
    need_sshd!();
    let b = Bench::new("t6").await;
    b.h.ok("files:mkdir", json!([b.tab, b.remote(), "made"])).await;
    b.write_remote("one", b"1");
    let err = b.h.call("files:rename", json!([b.tab, b.remote(), "one", "made"])).await.unwrap_err();
    assert_eq!(err, "\"made\" already exists");
    b.h.ok("files:rename", json!([b.tab, b.remote(), "one", "two"])).await;
    assert!(b.there.join("two").exists() && !b.there.join("one").exists());
    for bad in ["..", "a/b", ""] {
        assert!(b.h.call("files:mkdir", json!([b.tab, b.remote(), bad])).await.is_err(), "{bad}");
        assert!(b.h.call("files:delete", json!([b.tab, b.remote(), [bad]])).await.is_err(), "{bad}");
    }
    assert!(b.h.call("files:delete", json!([b.tab, "there", ["two"]])).await.is_err(), "not an absolute folder");

    b.write_remote("made/inner", b"x");
    let report = b.h.ok("files:chmod", json!([b.tab, b.remote(), ["made"], 0o750, { "recursive": true, "fileMode": 0o600 }])).await;
    assert_eq!((report["done"].as_u64(), report["failed"].clone()), (Some(2), json!([])), "{report}");
    assert_eq!((mode(&b.there.join("made")), mode(&b.there.join("made/inner"))), (0o750, 0o600));
    assert!(b.h.call("files:chmod", json!([b.tab, b.remote(), ["made"], 0o10000])).await.is_err());

    /* A link is removed as a link. */
    std::fs::create_dir(b.there.join("kept")).unwrap();
    b.sshd.own(&b.there.join("kept"));
    b.write_remote("kept/file", b"keep");
    symlink(b.there.join("kept"), b.there.join("made/into")).unwrap();
    let report = b.h.ok("files:delete", json!([b.tab, b.remote(), ["made", "two"]])).await;
    assert_eq!(report["failed"], json!([]), "{report}");
    assert!(!b.there.join("made").exists() && !b.there.join("two").exists());
    assert_eq!(std::fs::read(b.there.join("kept/file")).unwrap(), b"keep");

    /* What the server refuses is named. */
    std::fs::create_dir(b.there.join("locked")).unwrap();
    std::fs::write(b.there.join("locked/file"), "root's").unwrap();
    let report = b.h.ok("files:delete", json!([b.tab, b.remote(), ["locked"]])).await;
    assert!(!report["failed"].as_array().unwrap().is_empty(), "{report}");
    assert!(b.there.join("locked/file").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn duplicate_move_and_properties() {
    need_sshd!();
    let b = Bench::new("t7").await;
    std::fs::create_dir_all(b.there.join("dir/sub")).unwrap();
    std::fs::write(b.there.join("dir/sub/file"), pattern(5000)).unwrap();
    symlink("file", b.there.join("dir/sub/link")).unwrap();
    b.sshd.own(&b.there.join("dir"));
    /* One item is copied to a new path; several, into a folder. */
    let report = b.h.ok("ops:duplicate", json!([b.tab, b.remote(), ["dir"], format!("{}/dir - copy", b.remote())])).await;
    assert_eq!((report["done"].as_u64(), report["failed"].clone()), (Some(1), json!([])), "{report}");
    let copy = b.there.join("dir - copy");
    assert_eq!(std::fs::read(copy.join("sub/file")).unwrap(), pattern(5000));
    assert!(std::fs::symlink_metadata(copy.join("sub/link")).unwrap().is_symlink());

    std::fs::create_dir(b.there.join("to")).unwrap();
    b.sshd.own(&b.there.join("to"));
    let report = b.h.ok("ops:move", json!([b.tab, b.remote(), ["dir"], format!("{}/to", b.remote())])).await;
    assert_eq!(report["failed"], json!([]), "{report}");
    assert!(b.there.join("to/dir/sub/file").exists() && !b.there.join("dir").exists());
    let report = b.h.call("ops:move", json!([b.tab, format!("{}/to", b.remote()), ["dir"], format!("{}/to/dir/sub", b.remote())])).await;
    assert!(report.is_err() || report.as_ref().unwrap()["failed"] != json!([]), "into itself: {report:?}");
    assert!(b.there.join("to/dir/sub/file").exists());

    let info = b.h.ok("props:info", json!([b.tab, format!("{}/to/dir/sub", b.remote()), "link"])).await;
    assert_eq!((info["type"].as_str(), info["link"].as_str()), (Some("link"), Some("file")), "{info}");
    let size = b.h.ok("props:size", json!(["r1", b.tab, format!("{}/to", b.remote()), "dir"])).await;
    assert_eq!((size["files"].as_u64(), size["folders"].as_u64()), (Some(2), Some(1)), "{size}");
    let hash = b.h.ok("props:hash", json!(["r2", b.tab, format!("{}/to/dir/sub", b.remote()), "file"])).await;
    let expected = run("sha256sum", &[b.there.join("to/dir/sub/file").to_str().unwrap()]);
    assert!(expected.starts_with(hash["hash"].as_str().unwrap()), "{hash}");
    assert_eq!(hash["via"], "sha256sum");
}

#[tokio::test(flavor = "multi_thread")]
async fn this_computer() {
    need_sshd!();
    let b = Bench::new("t8").await;
    let h = &b.h;
    assert_eq!(h.ok("local:roots", json!([])).await["drives"], json!(["/"]));
    let listed = h.ok("local:list", json!([b.tab, b.local()])).await;
    assert_eq!(listed["path"], b.local());
    h.ok("local:mkdir", json!([b.local(), "new"])).await;
    std::fs::write(b.here.join("a"), "abc").unwrap();
    assert_eq!(h.call("local:rename", json!([b.local(), "a", "new"])).await.unwrap_err(), "\"new\" already exists");
    h.ok("local:rename", json!([b.local(), "a", "b"])).await;
    let hash = h.ok("local:hash", json!(["l1", b.local(), "b"])).await;
    assert_eq!(hash["hash"], "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    assert_eq!(h.ok("local:info", json!([b.local(), "b"])).await["size"], 3);
    assert_eq!(h.ok("local:size", json!(["l2", b.local(), "new"])).await["files"], 0);
    h.ok("local:trash", json!([b.local(), ["b"]])).await;
    assert!(!b.here.join("b").exists() && b.h.data.join("home/.trash/b").exists());
    for bad in ["..", "a/b"] {
        assert!(h.call("local:trash", json!([b.local(), [bad]])).await.is_err());
    }
    /* The panel comes back to the folder it was in for this server. */
    assert_eq!(h.ok("local:list", json!([b.tab, null])).await["path"], b.local());
    /* Bookmarks of this computer. */
    h.ok("bookmarks:add", json!([null, b.local()])).await;
    assert!(h.ok("bookmarks:get", json!([null])).await.to_string().contains(b.local()));
    h.ok("bookmarks:remove", json!([null, b.local()])).await;
    assert!(h.call("bookmarks:add", json!([null, "relative"])).await.is_err());
    assert!(b.server.len() > 1);
}

/* ---------- editing ---------- */
impl Bench {
    /* The local copy of an edit, which is what the editor would have open. */
    async fn copy_of(&self, id: &str) -> PathBuf {
        let dir = self.h.data.join("data/edit").join(id).join("file");
        std::fs::read_dir(dir).unwrap().next().unwrap().unwrap().path()
    }

    async fn edit(&self, name: &str) -> String {
        let opened = self.h.ok("edit:open", json!([self.tab, self.remote(), name, "default"])).await;
        opened["id"].as_str().unwrap().to_string()
    }

    async fn state(&self, id: &str) -> (String, String) {
        let list = self.h.ok("edit:list", json!([])).await;
        let edit = list["edits"].as_array().unwrap().iter().find(|e| e["id"] == id).cloned();
        edit.map_or_else(Default::default, |e| (e["state"].as_str().unwrap().into(), e["note"].as_str().unwrap().into()))
    }

    async fn becomes(&self, id: &str, wanted: &str) -> String {
        let start = Instant::now();
        loop {
            let (state, note) = self.state(id).await;
            if state == wanted {
                return note;
            }
            assert!(start.elapsed() < Duration::from_secs(30), "waiting for {wanted}: {state} {note}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /* The tests have no editor to open: the program chosen in the settings does nothing. */
    fn harmless_editor(&self) {
        self.h.host.pick.lock().unwrap().replace("/bin/true".into());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_saved_file_is_uploaded_and_a_conflict_is_asked_about() {
    need_sshd!();
    let b = Bench::new("e1").await;
    b.harmless_editor();
    b.h.ok("edit:set-default", json!(["choose"])).await;
    let target = b.write_remote("conf", b"one\n");
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o604)).unwrap();
    let id = b.edit("conf").await;
    let copy = b.copy_of(&id).await;
    assert_eq!(std::fs::read(&copy).unwrap(), b"one\n");
    assert_eq!(mode(&copy), 0o600, "only for this account");
    assert_eq!(b.edit("conf").await, id, "one copy for a file");

    /* A save, and one made by writing another file over it. */
    std::fs::write(&copy, "two\n").unwrap();
    b.becomes(&id, "uploaded").await;
    assert_eq!(std::fs::read(&target).unwrap(), b"two\n");
    assert_eq!(mode(&target), 0o604);
    let beside = copy.with_file_name("conf~");
    std::fs::write(&beside, "three\n").unwrap();
    std::fs::rename(&beside, &copy).unwrap();
    b.until("the second save", |_| std::fs::read(&target).unwrap() == b"three\n").await;
    assert!(b.h.asked().iter().all(|k| k != "edit-conflict"));

    /* Not to be moved while it is edited. */
    std::fs::create_dir(b.there.join("to")).unwrap();
    b.sshd.own(&b.there.join("to"));
    let moved = b.h.ok("ops:move", json!([b.tab, b.remote(), ["conf"], format!("{}/to", b.remote())])).await;
    assert!(moved["failed"].to_string().contains("being edited"), "{moved}");
    assert!(target.exists());

    /* The same size and most likely the same second: the content tells. */
    b.write_remote("conf", b"THEIR\n");
    b.h.answer(|kind, _| Some(if kind == "edit-conflict" { json!("keep") } else { json!(true) }));
    std::fs::write(&copy, "four\n").unwrap();
    assert!(b.becomes(&id, "not-uploaded").await.starts_with("Server version kept"));
    assert_eq!(std::fs::read(&target).unwrap(), b"THEIR\n");
    b.h.answer(|_, _| Some(json!("copy")));
    b.h.ok("edit:retry", json!([id])).await;
    let note = b.becomes(&id, "uploaded").await;
    let name = note.strip_prefix("Saved as ").unwrap_or_else(|| panic!("{note}"));
    assert_eq!(std::fs::read(b.there.join(name)).unwrap(), b"four\n");
    assert_eq!(std::fs::read(&target).unwrap(), b"THEIR\n");
    b.h.answer(|_, _| Some(json!("overwrite")));
    std::fs::write(&copy, "five\n").unwrap();
    b.until("the overwrite", |_| std::fs::read(&target).unwrap() == b"five\n").await;
    b.becomes(&id, "uploaded").await;
    assert_eq!(std::fs::read(&target).unwrap(), b"five\n");

    /* Emptied: asked before the server file is emptied. */
    b.h.answer(|kind, _| {
        assert_eq!(kind, "edit-empty");
        Some(json!(false))
    });
    std::fs::write(&copy, "").unwrap();
    assert!(b.becomes(&id, "not-uploaded").await.starts_with("The file is empty"));
    assert_eq!(std::fs::read(&target).unwrap(), b"five\n");

    /* Stopping with changes needs the word, and then the copy goes to the Trash. */
    let stopped = b.h.ok("edit:stop", json!([id, false])).await;
    assert_eq!(stopped["removed"], false);
    assert!(copy.exists());
    assert_eq!(b.h.ok("edit:stop", json!([id, true])).await["removed"], true);
    assert!(!copy.exists() && b.h.host.home.join(".trash").join(&id).is_dir());
}

#[tokio::test(flavor = "multi_thread")]
async fn what_cannot_be_edited_and_what_is_left_over() {
    need_sshd!();
    let b = Bench::new("e2").await;
    b.harmless_editor();
    b.h.ok("edit:set-default", json!(["choose"])).await;
    std::fs::File::create(b.there.join("huge")).unwrap().set_len(101 << 20).unwrap();
    b.sshd.own(&b.there.join("huge"));
    let err = b.h.call("edit:open", json!([b.tab, b.remote(), "huge", "default"])).await.unwrap_err();
    assert!(err.contains("files over 100 MB cannot be edited"), "{err}");
    let err = b.h.call("edit:open", json!([b.tab, b.sshd.home.to_str().unwrap(), "there", "default"])).await.unwrap_err();
    assert_eq!(err, "Only regular files can be edited");
    b.write_remote("bin", b"\x00\x01\x02");
    b.h.answer(|kind, data| {
        assert_eq!(kind, "edit-open");
        assert_eq!(data["binary"], true);
        Some(json!(false))
    });
    assert_eq!(b.h.ok("edit:open", json!([b.tab, b.remote(), "bin", "default"])).await, Value::Null);

    /* Saved while the server is away: kept, said at quitting, and offered again next time. */
    b.write_remote("draft", b"one\n");
    let id = b.edit("draft").await;
    let copy = b.copy_of(&id).await;
    let before = b.h.statuses(&b.tab);
    run("pkill", &["-KILL", "-u", &b.sshd.user]);
    b.h.settled(&b.tab, before).await;
    std::fs::write(&copy, "offline\n").unwrap();
    assert!(b.becomes(&id, "not-uploaded").await.contains("Not connected"));
    let question = b.h.app.quit_question().await.unwrap();
    assert!(question.contains("1 edited file is not uploaded"), "{question}");
    b.h.app.shut_down().await;
    assert!(copy.exists(), "unuploaded changes stay");

    let again = Harness::new(b.h.data.clone());
    let list = again.ok("edit:list", json!([])).await;
    assert_eq!(list["recovered"], 1, "{list}");
    assert_eq!(list["edits"][0]["note"], "Left over from the last run");
    let server = again.ok("servers:list", json!([])).await["servers"][0]["id"].as_str().unwrap().to_string();
    let (_, status, _) = again.connect(&server).await;
    assert_eq!(status, "connected");
    again.ok("edit:retry", json!([list["edits"][0]["id"]])).await;
    let start = Instant::now();
    while std::fs::read(b.there.join("draft")).unwrap() != b"offline\n" {
        assert!(start.elapsed() < Duration::from_secs(30), "{:?}", again.ok("edit:list", json!([])).await);
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_closed_tab_removes_uploaded_copies_and_questions_and_drops() {
    need_sshd!();
    let b = Bench::new("e3").await;
    assert_eq!(b.h.app.quit_question().await.unwrap(), "Open sessions will be disconnected.");
    b.harmless_editor();
    b.h.ok("edit:set-default", json!(["choose"])).await;
    b.write_remote("clean", b"x\n");
    let id = b.edit("clean").await;
    let copy = b.copy_of(&id).await;

    /* Files the window program took from a drop: the page only says where they go. */
    std::fs::write(b.here.join("dropped"), "from outside").unwrap();
    b.h.app.dropped(json!({ "id": 7, "tabId": b.tab, "dir": b.remote() }), vec![b.here.join("dropped")]).await;
    b.finished(1).await;
    assert_eq!(std::fs::read(b.there.join("dropped")).unwrap(), b"from outside");
    b.h.app.dropped(json!({ "id": 8, "tabId": b.tab, "dir": b.remote() }), Vec::new()).await;
    let heard: Vec<Vec<Value>> = b.h.seen.lock().unwrap().events.iter().filter(|(c, _)| c == "drop:done").map(|(_, a)| a.clone()).collect();
    assert_eq!(heard[0], [json!(7), Value::Null]);
    assert_eq!(heard[1][1], "Only files and folders from this computer can be dropped here.");
    /* Not a channel of the page. */
    assert!(b.h.call("transfer:upload-paths", json!([b.tab, b.remote(), ["/etc/hostname"]])).await.is_err());

    b.h.ok("session:close", json!([b.tab])).await;
    assert!(!copy.exists(), "an uploaded copy goes with its tab");
    assert_eq!(b.h.app.quit_question().await, None);
}
