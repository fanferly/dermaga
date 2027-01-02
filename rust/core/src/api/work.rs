// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Transfers and work on files on the server (src/main.js).

use super::panel::{connected, forget_if_closed};
use super::sessions::Tab;
use super::{arg, lock, text, App, Dialog, Pick, INVALID};
use crate::alerts::{self, Watch};
use crate::bulk::{self, Modes};
use crate::remoteops::{self, Work};
use crate::server::Server;
use crate::transfers::{Chosen, Here, Options, Provider, Queue, Source};
use crate::{paths, Result};
use serde_json::{json, Value};
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/* Work that is usually over at once is not shown for this long. */
const QUIET: Duration = Duration::from_millis(250);
const COUNT_EVERY: Duration = Duration::from_millis(100);
const PROGRESS_EVERY: Duration = Duration::from_millis(150);

/// A piece of work on the server that the page shows and can stop.
pub(super) struct Operation {
    pub tab: String,
    pub cancel: CancellationToken,
}

struct Shown {
    detail: String,
    waiting: bool,
    finished: bool,
    sent: Option<Instant>,
}

pub(super) struct Op {
    app: Arc<App>,
    id: u64,
    label: &'static str,
    server: String,
    pub cancel: CancellationToken,
    shown: Mutex<Shown>,
}

impl Op {
    fn emit(&self, shown: &Shown, running: bool) {
        let view = json!({ "id": self.id, "label": self.label, "detail": shown.detail, "server": self.server,
            "running": running, "cancelling": self.cancel.is_cancelled() });
        self.app.emit("ops:update", vec![view]);
    }

    fn update(&self, shown: &Shown) {
        if !shown.waiting && !shown.finished {
            self.emit(shown, true);
        }
    }

    /* "12 of 340", a few times a second; the last one always. */
    fn count(&self, done: usize, total: usize) {
        let mut shown = lock(&self.shown);
        shown.detail = format!("{done} of {total}");
        if done != total && shown.sent.is_some_and(|at| at.elapsed() < COUNT_EVERY) {
            return;
        }
        shown.sent = Some(Instant::now());
        self.update(&shown);
    }

    fn step(&self, index: usize, total: usize, name: &str) {
        let mut shown = lock(&self.shown);
        shown.detail = if total > 1 { format!("{} of {total}: {name}", index + 1) } else { name.to_string() };
        self.update(&shown);
    }
}

/// A list of names of entries of one folder.
pub(super) fn names(v: &Value) -> Result<Vec<String>> {
    v.as_array()
        .filter(|l| !l.is_empty() && l.len() <= 20_000)
        .and_then(|l| l.iter().map(|n| n.as_str().filter(|n| paths::is_entry_name(n)).map(String::from)).collect())
        .ok_or_else(|| "Invalid file name".into())
}

pub(super) fn remote_dir(v: &Value) -> Result<&str> {
    let dir = text(v, 4096)?;
    if !dir.starts_with('/') {
        return Err("Invalid folder".into());
    }
    Ok(dir)
}

fn name_of(tab: &Tab) -> String {
    lock(&tab.state).server.get("name").and_then(Value::as_str).unwrap_or("").to_string()
}

/// The file channel of a tab, opened if needed.
pub(super) async fn server_of(tab: &Tab) -> Result<Server> {
    let (connection, kept) = connected(tab)?;
    if let Some(sftp) = kept.get() {
        if !sftp.alive().await {
            forget_if_closed(tab, &kept, sftp).await;
        }
    }
    let (_, kept) = connected(tab)?;
    let sftp = kept.get_or_try_init(|| crate::sftp::Sftp::open(&connection)).await?.clone();
    let commands = lock(&tab.state).commands.get_or_insert_default().clone();
    Ok(Server { sftp, connection, commands })
}

impl App {
    /* ---------- the queue of a tab ---------- */
    pub(super) fn queue(self: &Arc<Self>, tab: &Arc<Tab>) -> Result<Arc<Queue>> {
        if tab.shell.is_some() {
            return Err("A local terminal has no server files.".into());
        }
        Ok(tab.queue.get_or_init(|| self.new_queue(tab)).clone())
    }

    fn new_queue(self: &Arc<Self>, tab: &Arc<Tab>) -> Arc<Queue> {
        /* Weak: the tab owns the queue. */
        let weak = Arc::downgrade(tab);
        let sftp: Provider = Arc::new(move || {
            let weak = weak.clone();
            Box::pin(async move {
                let tab = weak.upgrade().ok_or("This tab is closed")?;
                Ok(server_of(&tab).await?.sftp)
            })
        });
        let weak = Arc::downgrade(self);
        let (id, name) = (tab.id.clone(), name_of(tab));
        let cut = Arc::downgrade(tab);
        let here =
            Here { name: name.clone(), cut: Arc::new(move || cut.upgrade().map_or_else(Default::default, |t| lock(&t.state).cut.clone())) };
        let others = Arc::downgrade(self);
        let source: Source = Arc::new(move |from: String| {
            let others = others.clone();
            Box::pin(async move {
                let tab =
                    others.upgrade().and_then(|app| lock(&app.tabs).get(&from).cloned()).ok_or("The tab the files come from is closed")?;
                let cut = lock(&tab.state).cut.clone();
                let server = server_of(&tab).await.map_err(|e| format!("{}: {e}", name_of(&tab)))?;
                Ok((server.sftp, cut))
            })
        });
        let watch = Mutex::new(Watch::default());
        let updates = Arc::new(move |jobs: Vec<Value>, busy: bool| {
            let Some(app) = weak.upgrade() else { return };
            let batch = lock(&watch).update(&jobs, busy);
            app.emit("transfer:update", vec![id.clone().into(), jobs.into()]);
            if let Some((done, failed)) = batch {
                app.announce(&done, &failed, &name);
            }
        });
        let weak = Arc::downgrade(self);
        let keep_dates =
            Arc::new(move || weak.upgrade().is_none_or(|app| lock(&app.store).settings().get("keepDates") != Some(&Value::Bool(false))));
        let concurrency = lock(&self.store).settings().get("concurrency").and_then(Value::as_f64).unwrap_or(2.0) as usize;
        Queue::new(Options { sftp, here, source, updates, keep_dates, concurrency })
    }

    /// Tells what has ended with a notification of the system, when the window is not in front.
    pub(super) fn announce(self: &Arc<Self>, done: &[String], failed: &[String], server: &str) {
        let wanted = lock(&self.store).settings().get("notifyTransfers") != Some(&Value::Bool(false));
        if !wanted || self.cfg.host.focused() {
            return;
        }
        let Some(wait) = lock(&self.pace).add(done, failed, server) else { return };
        let app = self.clone();
        let tell = move || {
            let (done, failed, server) = lock(&app.pace).take();
            if !app.cfg.host.focused() {
                let (title, body) = alerts::text(&done, &failed, &server, cfg!(target_os = "linux"));
                app.cfg.host.notify(&title, &body);
            }
        };
        if wait.is_zero() {
            tell();
        } else {
            /* A thread of its own: edits report from outside the runtime. */
            std::thread::spawn(move || {
                std::thread::sleep(wait);
                tell();
            });
        }
    }

    /// Makes the open queues follow the setting.
    pub(super) fn apply_concurrency(&self) {
        let n = lock(&self.store).settings().get("concurrency").and_then(Value::as_f64).unwrap_or(2.0) as usize;
        for tab in lock(&self.tabs).values() {
            if let Some(queue) = tab.queue.get() {
                queue.set_concurrency(n);
            }
        }
    }

    /// Files of this computer go to a folder of the server. Never a channel of the page:
    /// the paths come from a dialog, the panel of this computer or a drop of the system.
    pub async fn upload_paths(self: &Arc<Self>, id: &Value, dir: &Value, paths: Vec<PathBuf>) -> Result<()> {
        let tab = self.tab(id)?;
        let dir = remote_dir(dir)?;
        if !paths.iter().all(|p| p.is_absolute()) {
            return Err(INVALID.into());
        }
        if paths.is_empty() {
            return Ok(());
        }
        self.queue(&tab)?.add_uploads(paths, dir, self.prompter(&tab.id)).await
    }

    async fn pick_paths(self: &Arc<Self>, dialog: Dialog, what: Pick) -> Result<Vec<PathBuf>> {
        let host = self.cfg.host.clone();
        tokio::task::spawn_blocking(move || host.pick(dialog, what)).await.map_err(|_| "Could not show the dialog".to_string())
    }

    pub(super) async fn transfer(self: &Arc<Self>, channel: &str, args: &[Value]) -> Result<Value> {
        let a = |i| arg(args, i);
        match channel {
            "transfer:upload-dialog" => {
                let tab = self.tab(a(0))?;
                remote_dir(a(1))?;
                self.queue(&tab)?;
                let (title, what) = if a(2) == "folder" { ("Upload folders", Pick::Folders) } else { ("Upload files", Pick::Files) };
                let paths = self.pick_paths(Dialog { title, default_path: None, filters: vec![] }, what).await?;
                self.upload_paths(a(0), a(1), paths).await?;
            }
            "transfer:download" => {
                let tab = self.tab(a(0))?;
                let dir = remote_dir(a(1))?;
                let list = names(a(2))?;
                let queue = self.queue(&tab)?;
                let last = lock(&self.store).setting_str("lastDownloadDir").to_string();
                let start = if last.is_empty() { self.cfg.host.downloads_dir() } else { PathBuf::from(last) };
                let dialog = Dialog { title: "Download to folder", default_path: Some(start), filters: vec![] };
                let Some(folder) = self.pick_paths(dialog, Pick::Folder).await?.into_iter().next() else { return Ok(Value::Null) };
                if let Value::Object(patch) = json!({ "lastDownloadDir": folder.to_string_lossy() }) {
                    lock(&self.store).set_settings(&patch)?;
                }
                queue.add_downloads(dir, list, &folder, self.prompter(&tab.id)).await?;
            }
            /* Between the two panels: the page names entries of folders, never contents. */
            "transfer:upload-local" => {
                remote_dir(a(1))?;
                let paths = self.local.paths(text(a(2), 4096)?, &names(a(3))?)?;
                self.upload_paths(a(0), a(1), paths).await?;
            }
            "transfer:download-local" => {
                let tab = self.tab(a(0))?;
                let target = self.local.check(text(a(3), 4096)?, false)?;
                let there = tokio::fs::metadata(&target).await.is_ok_and(|m| m.is_dir());
                if !there {
                    return Err("The local folder is no longer there.".into());
                }
                let (dir, list) = (remote_dir(a(1))?, names(a(2))?);
                self.queue(&tab)?.add_downloads(dir, list, std::path::Path::new(&target), self.prompter(&tab.id)).await?;
            }
            /* From one server tab to another: a folder and names of entries on each side. */
            "transfer:copy" => {
                let (tab, from) = (self.tab(a(0))?, self.tab(a(2))?);
                let (to, dir, names) = (remote_dir(a(1))?, remote_dir(a(3))?.to_string(), names(a(4))?);
                let queue = self.queue(&tab)?;
                if from.shell.is_some() {
                    return Err(INVALID.into());
                }
                /* Both must be connected now: nothing is queued for one that is not. */
                connected(&tab)?;
                connected(&from)?;
                let same_server = from.target().is_some_and(|t| tab.connected_to(&t));
                let chosen = Chosen { tab: from.id.clone(), server: name_of(&from), dir, names, same_server };
                queue.add_copies(chosen, to, self.prompter(&tab.id)).await?;
            }
            /* The folder a download went to. The page names a transfer, never a path. */
            "transfer:reveal" => {
                let tab = self.tab(a(0))?;
                let done = a(1).as_u64().and_then(|id| tab.queue.get().and_then(|q| q.downloaded(id))).ok_or(INVALID)?;
                let there = [Some(done.as_path()), done.parent()].into_iter().flatten().find(|p| p.symlink_metadata().is_ok());
                let there = there.ok_or("The folder is no longer there.")?.to_path_buf();
                self.reveal(there).await?;
            }
            _ => return Err(super::UNAVAILABLE.into()),
        }
        Ok(Value::Null)
    }

    pub(super) async fn reveal(&self, path: PathBuf) -> Result<()> {
        let host = self.cfg.host.clone();
        tokio::task::spawn_blocking(move || host.reveal(&path)).await.map_err(|_| "Could not show the folder".to_string())?
    }

    /// `transfer:cancel` and the like, which have no answer.
    pub(super) fn transfer_message(&self, channel: &str, args: &[Value]) {
        let Ok(tab) = self.tab(arg(args, 0)) else { return };
        let Some(queue) = tab.queue.get() else { return };
        match (channel, arg(args, 1).as_u64()) {
            ("transfer:cancel", Some(job)) => queue.cancel(job),
            ("transfer:retry", Some(job)) => queue.retry(job),
            ("transfer:pause", Some(job)) => queue.pause(job),
            ("transfer:resume", Some(job)) => queue.resume(job),
            ("transfer:clear", _) => queue.clear_finished(),
            ("transfer:pause-all", _) => queue.pause_all(),
            ("transfer:resume-all", _) => queue.resume_all(),
            _ => {}
        }
    }

    /* ---------- work on the server ---------- */
    async fn operation<F, Fut>(self: &Arc<Self>, tab: &Arc<Tab>, label: &'static str, quiet: Duration, work: F) -> Result<Value>
    where
        F: FnOnce(Server, Arc<Op>) -> Fut,
        Fut: Future<Output = Result<Value>>,
    {
        let id = self.next_operation.fetch_add(1, Ordering::SeqCst);
        let cancel = CancellationToken::new();
        lock(&self.operations).insert(id, Operation { tab: tab.id.clone(), cancel: cancel.clone() });
        let op = Arc::new(Op {
            app: self.clone(),
            id,
            label,
            server: lock(&tab.state).server.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
            cancel,
            shown: Mutex::new(Shown { detail: String::new(), waiting: !quiet.is_zero(), finished: false, sent: None }),
        });
        if quiet.is_zero() {
            op.update(&lock(&op.shown));
        }
        let show = (!quiet.is_zero()).then(|| {
            let op = op.clone();
            tokio::spawn(async move {
                tokio::time::sleep(quiet).await;
                let mut shown = lock(&op.shown);
                shown.waiting = false;
                op.update(&shown);
            })
        });
        let result = match server_of(tab).await {
            Ok(server) => work(server, op.clone()).await,
            Err(e) => Err(e),
        };
        if let Some(show) = show {
            show.abort();
        }
        lock(&self.operations).remove(&id);
        let mut shown = lock(&op.shown);
        shown.finished = true;
        op.emit(&shown, false);
        result
    }

    pub(super) async fn files(self: &Arc<Self>, channel: &str, args: &[Value]) -> Result<Value> {
        let a = |i| arg(args, i);
        let tab = self.tab(a(0))?;
        match channel {
            "files:mkdir" => {
                let target = paths::join_remote(remote_dir(a(1))?, text(a(2), 255)?)?;
                server_of(&tab).await?.sftp.mkdir(&target).await?;
                Ok(Value::Null)
            }
            "files:rename" => {
                let dir = remote_dir(a(1))?;
                let (from, to) = (text(a(2), 4096)?, text(a(3), 255)?);
                let (source, target) = (paths::join_remote(dir, from)?, paths::join_remote(dir, to)?);
                let sftp = server_of(&tab).await?.sftp;
                if sftp.exists(&target).await?.is_some() {
                    return Err(format!("\"{to}\" already exists"));
                }
                sftp.rename(&source, &target).await?;
                Ok(Value::Null)
            }
            "files:delete" => {
                let (dir, list) = (remote_dir(a(1))?.to_string(), names(a(2))?);
                self.operation(&tab, "Deleting", QUIET, |server, op| async move {
                    let report = bulk::remove_many(&server.sftp, &dir, &list, &op.cancel, &|done, total| op.count(done, total)).await;
                    Ok(report.view())
                })
                .await
            }
            "files:chmod" => {
                let (dir, list) = (remote_dir(a(1))?.to_string(), names(a(2))?);
                let none = serde_json::Map::new();
                let options = match args.get(4) {
                    None | Some(Value::Null) => &none,
                    Some(v) => super::object(v)?,
                };
                let mode = |v: &Value| v.as_u64().filter(|m| *m <= 0o7777).map(|m| m as u32).ok_or("Invalid permissions");
                let modes = Modes {
                    mode: mode(a(3))?,
                    recursive: options.get("recursive") == Some(&Value::Bool(true)),
                    file_mode: mode(options.get("fileMode").unwrap_or(a(3)))?,
                };
                self.operation(&tab, "Setting permissions", QUIET, |server, op| async move {
                    let report = bulk::chmod_many(&server.sftp, &dir, &list, modes, &op.cancel, &|done, total| op.count(done, total)).await;
                    Ok(report.view())
                })
                .await
            }
            "ops:duplicate" | "ops:move" => {
                let moving = channel == "ops:move";
                let (dir, list) = (remote_dir(a(1))?.to_string(), names(a(2))?);
                let dest = text(a(3), 4096)?.to_string();
                let ask = self.prompter(&tab.id);
                let label = if moving { "Moving" } else { "Duplicating" };
                let (app, edited) = (self.clone(), tab.clone());
                self.operation(&tab, label, Duration::ZERO, |server, op| async move {
                    let blocked = move |source: &str| app.refuse_edited(&edited, source);
                    let progress = |index: usize, total: usize, name: &str| op.step(index, total, name);
                    let work = Work { server: &server, ask, cancel: &op.cancel, progress: &progress, blocked: &blocked };
                    let report = if moving {
                        remoteops::move_to(work, &dir, &list, &dest).await?
                    } else {
                        remoteops::duplicate(work, &dir, &list, &dest).await?
                    };
                    Ok(report.view())
                })
                .await
            }
            _ => Err(super::UNAVAILABLE.into()),
        }
    }

    pub(super) fn stop_operation(&self, id: &Value) {
        let found = id.as_u64().and_then(|id| lock(&self.operations).get(&id).map(|o| (o.tab.clone(), o.cancel.clone())));
        if let Some((tab, cancel)) = found {
            cancel.cancel();
            self.cancel_questions(&tab, Some(&["conflict"]));
        }
    }

    /* ---------- size and checksum on request ---------- */
    /* Work that can be stopped by the page or by closing its tab. */
    async fn job<F, Fut>(self: &Arc<Self>, request: &Value, tab: Option<String>, work: F) -> Result<Value>
    where
        F: FnOnce(CancellationToken, Box<dyn Fn(Vec<Value>) + Send + Sync>) -> Fut,
        Fut: Future<Output = Result<Option<Value>>>,
    {
        let id = text(request, 64)?.to_string();
        let cancel = CancellationToken::new();
        {
            let mut jobs = lock(&self.jobs);
            if jobs.contains_key(&id) {
                return Err(INVALID.into());
            }
            jobs.insert(id.clone(), (tab, cancel.clone()));
        }
        let (app, job) = (self.clone(), id.clone());
        let sent: Mutex<Option<Instant>> = Default::default();
        let progress = Box::new(move |data: Vec<Value>| {
            let mut sent = lock(&sent);
            if sent.is_some_and(|at| at.elapsed() < PROGRESS_EVERY) {
                return;
            }
            *sent = Some(Instant::now());
            let mut args = vec![Value::from(job.clone())];
            args.extend(data);
            app.emit("props:progress", args);
        });
        let result = work(cancel.clone(), progress).await;
        lock(&self.jobs).remove(&id);
        match result {
            Ok(Some(value)) => Ok(value),
            Err(e) if !cancel.is_cancelled() => Err(e),
            _ => Ok(json!({ "cancelled": true })),
        }
    }

    pub(super) async fn properties(self: &Arc<Self>, channel: &str, args: &[Value]) -> Result<Value> {
        let a = |i| arg(args, i);
        let remote = |dir: &Value, name: &Value| paths::join_remote(remote_dir(dir)?, text(name, 4096)?);
        match channel {
            "props:info" => {
                let tab = self.tab(a(0))?;
                let path = remote(a(1), a(2))?;
                bulk::info(&server_of(&tab).await?.sftp, &path).await
            }
            "props:size" => {
                let tab = self.tab(a(1))?;
                let path = remote(a(2), a(3))?;
                self.job(a(0), Some(tab.id.clone()), |cancel, progress| async move {
                    let server = server_of(&tab).await?;
                    Ok(bulk::folder_size(&server.sftp, &path, &cancel, |total| progress(vec![total.clone()])).await?)
                })
                .await
            }
            "props:hash" => {
                let tab = self.tab(a(1))?;
                let path = remote(a(2), a(3))?;
                self.job(a(0), Some(tab.id.clone()), |cancel, progress| async move {
                    let server = server_of(&tab).await?;
                    let shown = |done: u64, total: u64| progress(vec![json!({ "done": done, "total": total })]);
                    bulk::remote_hash(&server, &path, &cancel, shown).await
                })
                .await
            }
            "local:info" => self.local.info(text(a(0), 32_000)?, text(a(1), 4096)?).await,
            "local:size" => {
                let (dir, name) = (text(a(1), 32_000)?, text(a(2), 4096)?);
                self.job(a(0), None, |cancel, progress| self.local.measure(dir, name, cancel, move |total| progress(vec![total.clone()])))
                    .await
            }
            "local:hash" => {
                let (dir, name) = (text(a(1), 32_000)?, text(a(2), 4096)?);
                self.job(a(0), None, |cancel, progress| {
                    self.local.hash(dir, name, cancel, move |done, total| progress(vec![json!({ "done": done, "total": total })]))
                })
                .await
            }
            _ => Err(super::UNAVAILABLE.into()),
        }
    }

    pub(super) fn stop_job(&self, id: &Value) {
        if let Some((_, cancel)) = id.as_str().and_then(|id| lock(&self.jobs).get(id).cloned()) {
            cancel.cancel();
        }
    }

    /// Stops what runs for a tab, or for all of them.
    pub(super) fn stop_work(&self, tab: Option<&str>) {
        for op in lock(&self.operations).values().filter(|o| tab.is_none_or(|t| o.tab == t)) {
            op.cancel.cancel();
        }
        for (owner, cancel) in lock(&self.jobs).values() {
            if tab.is_none_or(|t| owner.as_deref() == Some(t)) {
                cancel.cancel();
            }
        }
    }
}

impl App {
    /// Files dropped from outside onto the panel of a server tab. The window program takes the
    /// paths from the system itself; `request` is what the page said about them: `{id, tabId,
    /// dir}`. The page hears the outcome as `drop:done`.
    pub async fn dropped(self: &Arc<Self>, request: Value, paths: Vec<PathBuf>) {
        let outcome = if paths.is_empty() {
            Err("Only files and folders from this computer can be dropped here.".to_string())
        } else {
            self.upload_paths(&request["tabId"], &request["dir"], paths).await
        };
        self.emit("drop:done", vec![request["id"].clone(), outcome.err().into()]);
    }
}
