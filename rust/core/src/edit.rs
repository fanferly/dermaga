// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Editing server files in an external program, as `src/core/edit.js`.
//!
//! Each edit has its own folder:  `<root>/<random>/meta.json`
//!                                `<root>/<random>/file/<name>`     what the editor opens
//!                                `<root>/<random>/sent-<random>`   bytes of an upload in progress
//!
//! The rule that everything else follows: a folder is removed without asking only when the
//! local file is byte for byte what the server is known to have.

use crate::disk::{self, away};
use crate::pipeline::{pipeline, Gate};
use crate::sftp::{self, Code, Sftp};
use crate::{files, paths, Result};
use futures::future::BoxFuture;
use notify::Watcher;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};
use tokio::sync::Notify;
use tokio::task::AbortHandle;

pub const LARGE: u64 = 10 * 1024 * 1024;
const MAX_EDIT: u64 = 100 * 1024 * 1024;
const VERIFY_MAX: u64 = 32 * 1024 * 1024;
const POLL: Duration = Duration::from_millis(2000);
const STABLE: Duration = Duration::from_millis(500);
const RELEASE_WAIT: Duration = Duration::from_secs(3);

/// A channel to the server of an edit: the tab that opened it, or one on the same account.
pub type Connect = Arc<dyn Fn(Value, Option<String>) -> BoxFuture<'static, Result<Sftp>> + Send + Sync>;
/// A question about the edit of a tab; null when it was dismissed.
pub type Ask = Arc<dyn Fn(Option<String>, &'static str, Value) -> BoxFuture<'static, Value> + Send + Sync>;

/// Moves a folder to the Recycle Bin.
pub type Trash = Arc<dyn Fn(&Path) -> Result<()> + Send + Sync>;

pub struct Outside {
    pub connect: Connect,
    pub ask: Ask,
    pub trash: Trash,
    pub changed: Arc<dyn Fn(Vec<Value>) + Send + Sync>,
}

fn hash_of(data: &[u8]) -> String {
    crate::bulk::hex(&Sha256::digest(data))
}

fn random() -> String {
    crate::bulk::hex(&crate::js::random::<8>())
}

fn megabytes(bytes: u64) -> String {
    format!("{} MB", bytes.div_ceil(1024 * 1024))
}

pub fn looks_binary(head: &[u8]) -> bool {
    if head.starts_with(&[0xff, 0xfe]) || head.starts_with(&[0xfe, 0xff]) {
        return false;
    }
    head.contains(&0)
}

pub fn local_name(remote: &str) -> String {
    let safe = paths::safe_local_name(paths::base_name(remote));
    if crate::js::len(&safe) <= 120 {
        return safe;
    }
    let ext = crate::js::head(paths::extension(&safe), 20).to_string();
    format!("{}{ext}", crate::js::head(&safe, 120 - crate::js::len(&ext)))
}

pub fn same_target(a: &Value, b: &Value) -> bool {
    ["host", "port", "username"].iter().all(|k| a[k] == b[k])
}

#[derive(Clone, PartialEq)]
struct Signature {
    size: u64,
    modified: Option<SystemTime>,
    file: u64,
}

fn signature(path: &Path) -> Option<Signature> {
    let m = std::fs::metadata(path).ok()?;
    #[cfg(unix)]
    let file = std::os::unix::fs::MetadataExt::ino(&m);
    #[cfg(windows)]
    let file = 0;
    Some(Signature { size: m.len(), modified: m.modified().ok(), file })
}

#[derive(Default)]
struct Edit {
    dir: PathBuf,
    name: String,
    /* meta.json: target, serverName, remotePath, name, remote, baseHash, safeHash, sent, after. */
    meta: Value,
    tab: Option<String>,
    state: &'static str,
    note: String,
    uploaded_at: Option<u64>,
    declined: Option<String>,
    running: bool,
    again: bool,
    forced: bool,
    gone: bool,
    /* Counts events: only the last of a burst is acted on. */
    event: u64,
    seen: Option<Signature>,
    watcher: Option<notify::RecommendedWatcher>,
    poll: Option<AbortHandle>,
}

impl Edit {
    fn file(&self) -> PathBuf {
        self.dir.join("file").join(&self.name)
    }
    fn remote(&self) -> &str {
        self.meta["remotePath"].as_str().unwrap_or("")
    }
}

struct Local {
    data: Vec<u8>,
    hash: String,
}

pub struct Edits {
    root: PathBuf,
    outside: Outside,
    edits: Mutex<BTreeMap<String, Edit>>,
    /* One at a time for a file of a server, so that it never gets a second copy. */
    opening: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    finished: Notify,
}

pub struct Request {
    pub tab: String,
    pub target: Value,
    pub server_name: String,
    pub remote_path: String,
}

async fn read_remote(sftp: &Sftp, path: &str, size: u64) -> Result<Vec<u8>> {
    let handle = sftp.open_read(path).await?;
    let data = Mutex::new(vec![0u8; size as usize]);
    let wake = Notify::new();
    let (handle_ref, data_ref) = (&handle, &data);
    let outcome = pipeline(
        size,
        || Gate::Go,
        &wake,
        || {},
        |position, length| async move {
            let block = sftp.read_exact(handle_ref, position, length, "The file on the server changed while it was being read").await?;
            data_ref.lock().unwrap_or_else(|e| e.into_inner())[position as usize..position as usize + length].copy_from_slice(&block);
            Ok::<_, sftp::Fail>(())
        },
    )
    .await;
    let _ = sftp.close(&handle).await;
    match outcome {
        Ok(()) => Ok(data.into_inner().unwrap_or_else(|e| e.into_inner())),
        Err(crate::pipeline::Ended::Failed(e)) => Err(e.message),
        Err(_) => Err("Cancelled".into()),
    }
}

async fn write_remote(sftp: &Sftp, handle: &sftp::Handle, data: &[u8]) -> Result<()> {
    let wake = Notify::new();
    let outcome = pipeline(
        data.len() as u64,
        || Gate::Go,
        &wake,
        || {},
        |position, length| {
            let block = data[position as usize..position as usize + length].to_vec();
            async move { sftp.write(handle, position, block).await }
        },
    )
    .await;
    match outcome {
        Ok(()) => Ok(()),
        Err(crate::pipeline::Ended::Failed(e)) => Err(e.message),
        Err(_) => Err("Cancelled".into()),
    }
}

async fn stat_or_none(sftp: &Sftp, path: &str) -> Result<Option<sftp::Attrs>> {
    match sftp.stat(path).await {
        Ok(a) => Ok(Some(a)),
        Err(e) if e.code == Code::NoFile => Ok(None),
        Err(e) => Err(e.message),
    }
}

fn stamp(attrs: &sftp::Attrs) -> (u64, u64) {
    (attrs.size.unwrap_or(0), attrs.mtime.unwrap_or(0).into())
}

fn recorded(v: &Value) -> (u64, u64) {
    (v["size"].as_u64().unwrap_or(0), v["mtime"].as_u64().unwrap_or(0))
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(Value::as_str).map(String::from).collect()
}

impl Edits {
    pub fn new(root: PathBuf, outside: Outside) -> Arc<Edits> {
        Arc::new(Edits { root, outside, edits: Default::default(), opening: Default::default(), finished: Notify::new() })
    }

    fn lock(&self) -> MutexGuard<'_, BTreeMap<String, Edit>> {
        self.edits.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn with<T>(&self, id: &str, work: impl FnOnce(&mut Edit) -> T) -> Option<T> {
        self.lock().get_mut(id).map(work)
    }

    fn view(id: &str, e: &Edit) -> Value {
        json!({
            "id": id,
            "tabId": e.tab,
            "name": e.name,
            "server": e.meta["serverName"].as_str().unwrap_or(""),
            "serverId": e.meta["target"]["serverId"].as_str().unwrap_or(""),
            "remotePath": e.remote(),
            "state": e.state,
            "note": e.note,
            "uploadedAt": e.uploaded_at,
            "canRetry": !e.remote().is_empty() && (e.state == "not-uploaded" || e.state == "conflict"),
        })
    }

    pub fn list(&self) -> Vec<Value> {
        self.lock().iter().map(|(id, e)| Self::view(id, e)).collect()
    }

    fn changed(&self) {
        (self.outside.changed)(self.list());
    }

    fn set(&self, id: &str, state: &'static str, note: impl Into<String>) {
        let note = note.into();
        let shown = self.with(id, |e| {
            e.state = state;
            e.note = note;
            !e.gone
        });
        if shown == Some(true) {
            self.changed();
        }
    }

    /// The local copy of an edit.
    pub fn file(&self, id: &str) -> Result<PathBuf> {
        self.with(id, |e| e.file()).ok_or_else(|| "This file is no longer being edited".into())
    }

    /// Is this remote path, or something inside it, being edited on that server?
    pub fn editing(&self, target: &Value, path: &str) -> bool {
        self.lock().values().any(|e| {
            let p = e.remote();
            !p.is_empty() && same_target(&e.meta["target"], target) && (p == path || p.starts_with(&format!("{path}/")))
        })
    }

    fn find(&self, target: &Value, path: &str) -> Option<String> {
        self.lock().iter().find(|(_, e)| e.remote() == path && same_target(&e.meta["target"], target)).map(|(id, _)| id.clone())
    }

    /// `{id, reused}`, or null when the user declined. Opening twice reuses the copy.
    pub async fn open(self: &Arc<Self>, request: Request) -> Result<Value> {
        let key = format!("{} {} {} {}", request.target["host"], request.target["port"], request.target["username"], request.remote_path);
        let turn = self.opening.lock().unwrap_or_else(|e| e.into_inner()).entry(key).or_default().clone();
        let _mine = turn.lock().await;
        if let Some(id) = self.find(&request.target, &request.remote_path) {
            self.with(&id, |e| e.tab = Some(request.tab.clone()));
            self.changed();
            return Ok(json!({ "id": id, "reused": true }));
        }
        let sftp = (self.outside.connect)(request.target.clone(), Some(request.tab.clone())).await?;
        let path = request.remote_path.as_str();
        let before = sftp.stat(path).await?;
        if !sftp::is_file_mode(&before) {
            return Err("Only regular files can be edited".into());
        }
        let name = local_name(path);
        let size = before.size.unwrap_or(0);
        if size > MAX_EDIT {
            return Err(format!(
                "\"{name}\" is {}; files over {} cannot be edited. Use Download instead.",
                megabytes(size),
                megabytes(MAX_EDIT)
            ));
        }
        let mut head = Vec::new();
        if size > 0 {
            let handle = sftp.open_read(path).await?;
            let read = sftp.read_some(&handle, 0, size.min(8192) as u32).await;
            let _ = sftp.close(&handle).await;
            head = read?;
        }
        let (binary, large) = (looks_binary(&head), size > LARGE);
        if binary || large {
            let data = json!({ "name": name, "size": size, "binary": binary, "large": large });
            if (self.outside.ask)(Some(request.tab.clone()), "edit-open", data).await != Value::Bool(true) {
                return Ok(Value::Null);
            }
        }
        let id = random();
        let dir = self.root.join(&id);
        let made = self.download(&sftp, &request, &before, &dir, &name).await;
        let meta = match made {
            Ok(meta) => meta,
            Err(e) => {
                let _ = away(move || std::fs::remove_dir_all(dir)).await;
                return Err(e);
            }
        };
        let edit = Edit { dir, name, meta, tab: Some(request.tab), state: "editing", ..Edit::default() };
        self.lock().insert(id.clone(), edit);
        self.watch(&id);
        self.changed();
        Ok(json!({ "id": id, "reused": false }))
    }

    async fn download(&self, sftp: &Sftp, request: &Request, before: &sftp::Attrs, dir: &Path, name: &str) -> Result<Value> {
        let cannot = |e: std::io::Error| format!("Could not keep a copy to edit ({})", disk::reason(&e));
        let folder = dir.join("file");
        away(move || disk::private_folder(&folder)).await.map_err(cannot)?;
        let size = before.size.unwrap_or(0);
        let data = read_remote(sftp, &request.remote_path, size).await?;
        let after = sftp.stat(&request.remote_path).await?;
        if stamp(&after) != stamp(before) {
            return Err("The file changed on the server while it was downloaded. Try again.".into());
        }
        let hash = hash_of(&data);
        let meta = json!({
            "version": 1, "target": request.target, "serverName": request.server_name, "remotePath": request.remote_path, "name": name,
            "remote": { "size": size, "mtime": before.mtime.unwrap_or(0) },
            "baseHash": hash, "safeHash": hash, "sent": [], "after": null,
        });
        let (dir, name, record) = (dir.to_path_buf(), name.to_string(), meta.clone());
        away(move || {
            let download = dir.join("download.tmp");
            write_new(&download, &data).map_err(cannot)?;
            files::write_json(&dir.join("meta.json"), &record)?;
            std::fs::rename(download, dir.join("file").join(name)).map_err(cannot)
        })
        .await?;
        Ok(meta)
    }

    fn save(&self, id: &str) -> Result<()> {
        match self.with(id, |e| (e.dir.join("meta.json"), e.meta.clone())) {
            Some((file, meta)) => files::write_json(&file, &meta),
            None => Ok(()),
        }
    }

    /* The folder is watched, not the file, so "save to a temporary file and rename" is seen. */
    fn watch(self: &Arc<Self>, id: &str) {
        let Some((path, folder)) = self.with(id, |e| (e.file(), e.dir.join("file"))) else { return };
        let runtime = tokio::runtime::Handle::current();
        let (weak, mine, at) = (Arc::downgrade(self), id.to_string(), runtime.clone());
        let watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
            /* Opening and reading the file says nothing about its content. */
            if event.is_ok_and(|e| !e.kind.is_access()) {
                if let Some(edits) = weak.upgrade() {
                    let _inside = at.enter();
                    edits.schedule(&mine);
                }
            }
        })
        .and_then(|mut watcher| watcher.watch(&folder, notify::RecursiveMode::NonRecursive).map(|()| watcher))
        /* Without it the poll below is enough. */
        .ok();
        let (weak, mine, looked) = (Arc::downgrade(self), id.to_string(), path.clone());
        let poll = runtime.spawn(async move {
            loop {
                tokio::time::sleep(POLL).await;
                let path = looked.clone();
                let now = away(move || signature(&path)).await;
                let Some(edits) = weak.upgrade() else { return };
                let differs = edits.with(&mine, |e| {
                    let differs = now.is_some() && e.seen != now;
                    if differs {
                        e.seen = now.clone();
                    }
                    differs
                });
                match differs {
                    Some(true) => edits.schedule(&mine),
                    Some(false) => {}
                    None => return,
                }
            }
        });
        self.with(id, |e| {
            e.seen = signature(&path);
            e.watcher = watcher;
            e.poll = Some(poll.abort_handle());
        });
    }

    fn unwatch(e: &mut Edit) {
        e.event += 1;
        e.watcher = None;
        if let Some(poll) = e.poll.take() {
            poll.abort();
        }
    }

    /* Every event restarts the wait, so a save is read only after it has settled. */
    fn schedule(self: &Arc<Self>, id: &str) {
        let Some(Some(mine)) = self.with(id, |e| {
            (!e.gone && !e.remote().is_empty()).then(|| {
                e.event += 1;
                e.event
            })
        }) else {
            return;
        };
        let (edits, id) = (self.clone(), id.to_string());
        tokio::spawn(async move {
            tokio::time::sleep(STABLE).await;
            if edits.with(&id, |e| e.event) == Some(mine) {
                edits.run(&id, false);
            }
        });
    }

    /* One upload at a time per file; saves made meanwhile become a single follow-up. */
    fn run(self: &Arc<Self>, id: &str, forced: bool) {
        let start = self.with(id, |e| {
            if forced {
                e.forced = true;
                e.declined = None;
            }
            if e.running {
                e.again = true;
                return false;
            }
            e.running = true;
            true
        });
        if start != Some(true) {
            return;
        }
        let (edits, id) = (self.clone(), id.to_string());
        tokio::spawn(async move {
            while let Some(forced) = edits.with(&id, |e| {
                e.again = false;
                std::mem::take(&mut e.forced)
            }) {
                if let Err(e) = edits.sync(&id, forced).await {
                    edits.set(&id, "not-uploaded", e);
                }
                if edits.with(&id, |e| e.again && !e.gone) != Some(true) {
                    break;
                }
            }
            edits.with(&id, |e| e.running = false);
            edits.finished.notify_waiters();
        });
    }

    /* The local file, only if it did not change while being read. One over the limit is not read. */
    async fn read(&self, id: &str) -> Result<Option<Local>> {
        let Some(path) = self.with(id, |e| e.file()) else { return Ok(None) };
        let read = away(move || {
            let Some(before) = signature(&path) else { return Ok(None) };
            if before.size > MAX_EDIT {
                return Err(format!(
                    "The local copy is {}; files over {} are not uploaded from the editor. Use Upload instead.",
                    megabytes(before.size),
                    megabytes(MAX_EDIT)
                ));
            }
            let Ok(data) = std::fs::read(&path) else { return Ok(None) };
            let after = signature(&path);
            if after.as_ref() != Some(&before) || data.len() as u64 != before.size {
                return Ok(None);
            }
            Ok(Some((data, before)))
        })
        .await?;
        Ok(read.map(|(data, seen)| {
            self.with(id, |e| e.seen = Some(seen));
            let hash = hash_of(&data);
            Local { data, hash }
        }))
    }

    fn dirty(&self, id: &str, local: Option<&Local>) -> bool {
        self.with(id, |e| local.is_none_or(|l| e.meta["safeHash"].as_str() != Some(&l.hash) || !strings(&e.meta["sent"]).is_empty()))
            .unwrap_or(false)
    }

    /* Did the server file get this way through our own unfinished upload? */
    async fn our_partial(&self, dir: &Path, meta: &Value, sftp: &Sftp, st: &sftp::Attrs) -> Result<bool> {
        let names = strings(&meta["sent"]);
        if names.is_empty() {
            return Ok(false);
        }
        let (size, mtime) = stamp(st);
        let mut attempts = Vec::new();
        for name in names {
            let file = dir.join(name);
            if let Ok(sent) = away(move || std::fs::read(file)).await {
                if size <= sent.len() as u64 {
                    attempts.push(sent);
                }
            }
        }
        let after = &meta["after"];
        let noted = after.is_object() && recorded(after) == (size, mtime);
        if (attempts.is_empty() && !noted) || size > MAX_EDIT {
            return Ok(false);
        }
        let remote = read_remote(sftp, meta["remotePath"].as_str().unwrap_or(""), size).await?;
        if noted && after["hash"].as_str() == Some(&hash_of(&remote)) {
            return Ok(true);
        }
        /* Writes are sent in order, so a cut-off upload leaves the beginning of what was sent. */
        Ok(attempts.iter().any(|sent| sent[..remote.len()] == remote[..]))
    }

    /* How the server file differs from what we last knew; `None` when it does not. */
    async fn compare(&self, id: &str, sftp: &Sftp, st: Option<&sftp::Attrs>) -> Result<Option<&'static str>> {
        let Some((dir, meta)) = self.with(id, |e| (e.dir.clone(), e.meta.clone())) else { return Ok(None) };
        let Some(st) = st else { return Ok(Some("deleted")) };
        if self.our_partial(&dir, &meta, sftp, st).await? {
            return Ok(None);
        }
        if stamp(st) != recorded(&meta["remote"]) {
            return Ok(Some("changed"));
        }
        /* The time has a resolution of one second, so look at the content too. */
        let size = st.size.unwrap_or(0);
        let path = meta["remotePath"].as_str().unwrap_or("");
        if size <= VERIFY_MAX && meta["baseHash"].as_str() != Some(&hash_of(&read_remote(sftp, path, size).await?)) {
            return Ok(Some("changed"));
        }
        Ok(None)
    }

    async fn sync(self: &Arc<Self>, id: &str, forced: bool) -> Result<()> {
        if self.with(id, |e| e.gone) != Some(false) {
            return Ok(());
        }
        let Some(local) = self.read(id).await? else {
            /* Missing or still being written, for example in the middle of a rename. */
            if forced {
                return Err("The local copy cannot be read right now. Save it again in the editor, then retry.".into());
            }
            /* Locked or still growing: look again. A missing file is noticed when it comes back. */
            if self.with(id, |e| e.file().exists()) == Some(true) {
                self.schedule(id);
            }
            return Ok(());
        };
        if !self.dirty(id, Some(&local)) {
            if let Some(Some(uploaded)) = self.with(id, |e| matches!(e.state, "not-uploaded" | "conflict").then(|| e.uploaded_at.is_some()))
            {
                self.set(id, if uploaded { "uploaded" } else { "editing" }, "");
            }
            return Ok(());
        }
        if !forced && self.with(id, |e| e.declined.as_deref() == Some(local.hash.as_str())) == Some(true) {
            return Ok(());
        }
        let Some((meta, tab, name)) = self.with(id, |e| (e.meta.clone(), e.tab.clone(), e.name.clone())) else { return Ok(()) };
        let path = meta["remotePath"].as_str().unwrap_or("").to_string();
        self.set(id, "uploading", "");
        let sftp = (self.outside.connect)(meta["target"].clone(), tab.clone()).await?;
        let mut st = stat_or_none(&sftp, &path).await?;
        let mut difference = self.compare(id, &sftp, st.as_ref()).await?;
        let mut local = local;
        while let Some(how) = difference {
            self.set(
                id,
                "conflict",
                if how == "deleted" { "The file is no longer on the server" } else { "The file was changed on the server" },
            );
            let server = st.as_ref().map(|a| json!({ "size": a.size.unwrap_or(0), "mtime": a.mtime.unwrap_or(0) }));
            let data = json!({ "name": name, "path": path, "deleted": how == "deleted", "server": server });
            let answer = (self.outside.ask)(tab.clone(), "edit-conflict", data).await;
            if self.with(id, |e| e.gone) != Some(false) {
                return Ok(());
            }
            if let Some(now) = self.read(id).await? {
                local = now;
            }
            if answer == "copy" {
                return self.save_copy(id, &sftp, &local).await;
            }
            if answer != "overwrite" {
                let hash = local.hash.clone();
                self.with(id, |e| e.declined = Some(hash));
                let note =
                    if answer == "keep" { "Server version kept; your changes are only in the local copy" } else { "Not decided yet" };
                self.set(id, "not-uploaded", note);
                return Ok(());
            }
            /* Ask again if it changed once more while the question was open. */
            let now = stat_or_none(&sftp, &path).await?;
            if now.as_ref().map(stamp) == st.as_ref().map(stamp) {
                break;
            }
            st = now;
            difference = Some(if st.is_some() { "changed" } else { "deleted" });
        }
        let Some(local) = self.read(id).await? else {
            self.set(id, "not-uploaded", "The local copy changed while uploading");
            self.schedule(id);
            return Ok(());
        };
        let had = st.as_ref().map_or(0, |a| a.size.unwrap_or(0)).max(recorded(&meta["remote"]).0);
        if local.data.is_empty() && had > 0 {
            let yes = (self.outside.ask)(tab, "edit-empty", json!({ "name": name, "path": path })).await;
            let latest = self.read(id).await?;
            let grew = latest.as_ref().is_some_and(|l| !l.data.is_empty());
            if yes != Value::Bool(true) || latest.is_none() || grew {
                let hash = local.hash.clone();
                self.with(id, |e| {
                    e.declined = Some(hash);
                    if grew {
                        e.again = true;
                    }
                });
                self.set(id, "not-uploaded", "The file is empty; it was not uploaded");
                return Ok(());
            }
        }
        self.set(id, "uploading", "");
        self.write(id, &sftp, &local).await
    }

    /* Overwrites in place, so the inode, owner and permissions stay. */
    async fn write(&self, id: &str, sftp: &Sftp, local: &Local) -> Result<()> {
        let Some((dir, path)) = self.with(id, |e| (e.dir.clone(), e.remote().to_string())) else { return Ok(()) };
        /* Recorded before the server file is touched, so a crash leaves enough to retry. */
        let attempt = format!("sent-{}", random());
        let (file, data) = (dir.join(&attempt), local.data.clone());
        away(move || write_new(&file, &data)).await.map_err(|e| format!("Could not keep a copy ({})", disk::reason(&e)))?;
        self.with(id, |e| {
            let mut sent = strings(&e.meta["sent"]);
            sent.push(attempt.clone());
            e.meta["sent"] = sent.into();
        });
        self.save(id)?;
        let handle = match sftp.open_write(&path, false, None).await {
            Ok(handle) => handle,
            Err(e) => {
                self.with(id, |e| {
                    let mut sent = strings(&e.meta["sent"]);
                    sent.pop();
                    e.meta["sent"] = sent.into();
                });
                self.save(id)?;
                let _ = std::fs::remove_file(dir.join(&attempt));
                return Err(e.message);
            }
        };
        let mut open = true;
        let written = async {
            write_remote(sftp, &handle, &local.data).await?;
            sftp.close(&handle).await?;
            open = false;
            let st = sftp.stat(&path).await?;
            if st.size.unwrap_or(0) != local.data.len() as u64 {
                return Err("Size check failed after uploading".to_string());
            }
            Ok(st)
        }
        .await;
        let st = match written {
            Ok(st) => st,
            Err(err) => {
                if open {
                    let _ = sftp.close(&handle).await;
                }
                /* While still connected, remember what was left behind. */
                if let Ok(st) = sftp.stat(&path).await {
                    let (size, mtime) = stamp(&st);
                    if let Ok(left) = read_remote(sftp, &path, size.min(MAX_EDIT)).await {
                        self.with(id, |e| e.meta["after"] = json!({ "size": size, "mtime": mtime, "hash": hash_of(&left) }));
                        self.save(id)?;
                    }
                }
                return Err(format!("{err} (the server file may be incomplete; the local copy is safe)"));
            }
        };
        let sent = self
            .with(id, |e| {
                let sent = strings(&e.meta["sent"]);
                let (size, mtime) = stamp(&st);
                e.meta["remote"] = json!({ "size": size, "mtime": mtime });
                e.meta["baseHash"] = local.hash.clone().into();
                e.meta["safeHash"] = local.hash.clone().into();
                e.meta["sent"] = json!([]);
                e.meta["after"] = Value::Null;
                e.uploaded_at = Some(now_ms());
                e.declined = None;
                sent
            })
            .unwrap_or_default();
        self.save(id)?;
        for file in sent {
            let _ = std::fs::remove_file(dir.join(file));
        }
        self.set(id, "uploaded", "");
        Ok(())
    }

    async fn save_copy(&self, id: &str, sftp: &Sftp, local: &Local) -> Result<()> {
        let Some(path) = self.with(id, |e| e.remote().to_string()) else { return Ok(()) };
        let target = format!("{path}.local-{}", disk::local_stamp(SystemTime::now()));
        self.set(id, "uploading", "");
        let copy = async {
            let handle = sftp.open_write(&target, true, None).await?;
            let mut outcome = write_remote(sftp, &handle, &local.data).await;
            let closed = sftp.close(&handle).await;
            if outcome.is_ok() {
                outcome = closed.map_err(Into::into);
            }
            outcome?;
            if sftp.stat(&target).await?.size.unwrap_or(0) != local.data.len() as u64 {
                return Err("Size check failed".to_string());
            }
            Ok(())
        }
        .await;
        copy.map_err(|e| format!("Could not save the copy: {e}"))?;
        let hash = local.hash.clone();
        self.with(id, |e| {
            e.meta["safeHash"] = hash.clone().into();
            e.declined = Some(hash);
            e.uploaded_at = Some(now_ms());
        });
        self.save(id)?;
        self.set(id, "uploaded", format!("Saved as {}", paths::base_name(&target)));
        Ok(())
    }

    pub fn retry(self: &Arc<Self>, id: &str) -> Result<()> {
        if self.with(id, |e| !e.remote().is_empty()) != Some(true) {
            return Err("This file cannot be uploaded".into());
        }
        self.run(id, true);
        Ok(())
    }

    async fn is_dirty(&self, id: &str) -> bool {
        /* A copy that cannot be read, or is too large to, counts as changed. */
        let local = self.read(id).await.ok().flatten();
        self.dirty(id, local.as_ref())
    }

    fn matching(&self, filter: impl Fn(Option<&str>, &Value) -> bool) -> Vec<String> {
        self.lock().iter().filter(|(_, e)| filter(e.tab.as_deref(), &e.meta["target"])).map(|(id, _)| id.clone()).collect()
    }

    /// Edits with changes the server does not have (or an upload still going).
    pub async fn unsaved(&self, filter: impl Fn(Option<&str>, &Value) -> bool) -> usize {
        let mut count = 0;
        for id in self.matching(filter) {
            if self.with(&id, |e| e.running) == Some(true) || self.is_dirty(&id).await {
                count += 1;
            }
        }
        count
    }

    async fn remove(&self, id: &str) {
        let dir = {
            let mut edits = self.lock();
            let Some(mut e) = edits.remove(id) else { return };
            Self::unwatch(&mut e);
            e.dir
        };
        let _ = away(move || std::fs::remove_dir_all(dir)).await;
    }

    /// "Stop editing". With unuploaded changes it needs `discard`, and then the copy goes to
    /// the Recycle Bin, never straight to nothing.
    pub async fn stop(self: &Arc<Self>, id: &str, discard: bool) -> Result<Value> {
        let Some((running, dir)) = self.with(id, |e| (e.running, e.dir.clone())) else { return Ok(json!({ "removed": true })) };
        if running {
            return Err("This file is being uploaded. Wait for it to finish.".into());
        }
        if !self.is_dirty(id).await {
            self.remove(id).await;
            self.changed();
            return Ok(json!({ "removed": true }));
        }
        if !discard {
            return Ok(json!({ "removed": false, "path": self.file(id)?.to_string_lossy() }));
        }
        self.with(id, Self::unwatch);
        let trash = self.outside.trash.clone();
        if let Err(e) = away(move || trash(&dir)).await {
            self.watch(id);
            return Err(format!("Could not move the local copy to the Recycle Bin ({e}). It was kept."));
        }
        self.lock().remove(id);
        self.changed();
        Ok(json!({ "removed": true }))
    }

    /// A tab or the program is closing: uploaded copies are removed, others stay.
    pub async fn release(&self, filter: impl Fn(Option<&str>, &Value) -> bool) {
        for id in self.matching(filter) {
            let upload = async {
                loop {
                    let finished = self.finished.notified();
                    tokio::pin!(finished);
                    finished.as_mut().enable();
                    if self.with(&id, |e| e.running) != Some(true) {
                        return;
                    }
                    finished.await;
                }
            };
            let _ = tokio::time::timeout(RELEASE_WAIT, upload).await;
            if self.with(&id, |e| e.running) == Some(false) && !self.is_dirty(&id).await {
                self.remove(&id).await;
            } else {
                self.with(&id, |e| {
                    e.tab = None;
                    if e.state != "conflict" {
                        e.state = "not-uploaded";
                        if e.note.is_empty() {
                            e.note = "The tab was closed".into();
                        }
                    }
                });
            }
        }
        self.changed();
    }

    /// Folders left by a run that ended suddenly. Returns how many need the user's attention.
    pub async fn recover(self: &Arc<Self>) -> Result<usize> {
        let root = self.root.clone();
        let found = away(move || match std::fs::read_dir(&root) {
            Ok(list) => Ok(list.flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).map(|e| e.file_name()).collect()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(disk::reason(&e)),
        })
        .await?;
        let mut count = 0;
        for id in found {
            let Some(id) = id.to_str().map(String::from) else { continue };
            if self.lock().contains_key(&id) {
                continue;
            }
            let dir = self.root.join(&id);
            let first = std::fs::read_dir(dir.join("file"))
                .ok()
                .and_then(|mut l| l.next())
                .and_then(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned());
            let meta = std::fs::read(dir.join("meta.json")).ok().and_then(|d| serde_json::from_slice::<Value>(&d).ok()).filter(valid);
            let sent = meta.as_ref().map_or(0, |m| strings(&m["sent"]).len());
            /* Nothing was ever handed to an editor. */
            if first.is_none() && sent == 0 {
                let _ = std::fs::remove_dir_all(dir);
                continue;
            }
            let Some(meta) = meta else {
                let edit = Edit {
                    dir,
                    name: first.unwrap_or_default(),
                    meta: json!({ "serverName": "Unknown server", "sent": [] }),
                    state: "not-uploaded",
                    note: "Its record is damaged; open the local copy to recover it".into(),
                    ..Edit::default()
                };
                self.lock().insert(id, edit);
                count += 1;
                continue;
            };
            let name = meta["name"].as_str().unwrap_or("").to_string();
            let edit = Edit { dir, name, meta, state: "not-uploaded", note: "Left over from the last run".into(), ..Edit::default() };
            self.lock().insert(id.clone(), edit);
            if !self.is_dirty(&id).await {
                self.remove(&id).await;
                continue;
            }
            self.watch(&id);
            count += 1;
        }
        if count > 0 {
            self.changed();
        }
        Ok(count)
    }

    pub fn dispose(&self) {
        let mut edits = self.lock();
        for e in edits.values_mut() {
            e.gone = true;
            Self::unwatch(e);
        }
        edits.clear();
    }
}

fn valid(m: &Value) -> bool {
    let name = m["name"].as_str().unwrap_or("");
    m["target"].is_object()
        && m["remote"].is_object()
        && m["remotePath"].as_str().is_some_and(|p| p.starts_with('/'))
        && !name.is_empty()
        && name == paths::safe_local_name(name)
        && m["sent"].as_array().is_some_and(|s| {
            s.iter().all(|s| {
                s.as_str().and_then(|s| s.strip_prefix("sent-")).is_some_and(|h| !h.is_empty() && h.bytes().all(|b| b.is_ascii_hexdigit()))
            })
        })
}

fn write_new(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    let mut file = disk::private(&mut options).open(path)?;
    file.write_all(data)
}

fn now_ms() -> u64 {
    crate::report::now_ms()
}
