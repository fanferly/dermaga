// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The transfer queue of one server tab, as `src/core/transfers.js`. Beside uploads and
//! downloads it copies from the server of another tab into its own (`copy.rs`).

use crate::disk::{self, away};
use crate::pipeline::{pipeline, Ended, Gate};
use crate::sftp::{self, change, Code, Fail, Sftp};
use crate::ssh::Prompter;
use crate::{paths, Result};
use futures::future::BoxFuture;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};
use std::fs::Metadata;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;
use tokio::time::Instant;

const UPDATE: Duration = Duration::from_millis(200);
const SPEED_WINDOW: Duration = Duration::from_millis(3000);
const STOP_WAIT: Duration = Duration::from_secs(5);
const LOST: &str = "The connection was lost";
/* Folders inside folders beyond this are a loop, not a tree. */
const MAX_DEPTH: usize = 128;

/// Opens the file channel of the tab, or gives the one it has.
pub type Provider = Arc<dyn Fn() -> BoxFuture<'static, Result<Sftp>> + Send + Sync>;
/// The jobs that changed, and whether the queue still has work.
pub type Updates = Arc<dyn Fn(Vec<Value>, bool) + Send + Sync>;

pub struct Options {
    pub sftp: Provider,
    /// The tab of this queue, as a server of copies.
    pub here: Here,
    /// Another tab, as the source of a copy.
    pub source: Source,
    pub updates: Updates,
    /// Whether copies take the dates of their source.
    pub keep_dates: Arc<dyn Fn() -> bool + Send + Sync>,
    pub concurrency: usize,
}

/* Bytes per second over about the last three seconds. */
struct Meter {
    samples: VecDeque<(Instant, u64)>,
}

impl Meter {
    fn new(start: u64) -> Meter {
        Meter { samples: VecDeque::from([(Instant::now(), start)]) }
    }

    fn speed(&mut self, done: u64) -> f64 {
        let now = Instant::now();
        while self.samples.len() > 1 && now - self.samples[1].0 >= SPEED_WINDOW {
            self.samples.pop_front();
        }
        if self.samples.back().is_some_and(|s| now - s.0 >= Duration::from_millis(100)) {
            self.samples.push_back((now, done));
        }
        let (since, had) = self.samples[0];
        done.saturating_sub(had) as f64 / (now - since).as_secs_f64().max(0.2)
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Dir {
    Up,
    Down,
    Copy,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Queued,
    Active,
    Paused,
    Done,
    Failed,
    Cancelled,
    Incomplete,
    Skipped,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::Queued => "queued",
            Kind::Active => "active",
            Kind::Paused => "paused",
            Kind::Done => "done",
            Kind::Failed => "failed",
            Kind::Cancelled => "cancelled",
            Kind::Incomplete => "incomplete",
            Kind::Skipped => "skipped",
        }
    }

    fn waiting(self) -> bool {
        matches!(self, Kind::Queued | Kind::Active | Kind::Paused)
    }
}

/* What is to be moved. The local side is kept as a path, so that any name survives. */
#[derive(Clone)]
pub(crate) struct Item {
    pub dir: Dir,
    pub name: String,
    /* Uploading: src is local and dst remote; downloading: the other way round. A copy has
     * no file on this computer: it comes from `from` and goes to `remote`. */
    pub local: PathBuf,
    pub remote: String,
    pub size: u64,
    pub from: Option<Origin>,
}

/* Where a copy comes from: the tab, what its server is called and the path there. */
#[derive(Clone)]
pub(crate) struct Origin {
    pub tab: String,
    pub server: String,
    pub path: String,
}

struct Job {
    item: Item,
    done: u64,
    state: Kind,
    error: String,
    speed: f64,
    stop: bool,
    overwrite: bool,
    part_local: Option<PathBuf>,
    part_remote: Option<String>,
    paused: bool,
    /* It counts against the files at the same time. */
    slot: bool,
    /* Its run has not ended yet. */
    started: bool,
    lost: bool,
    touched: bool,
    wake: Arc<Notify>,
    meter: Meter,
}

#[derive(Default)]
struct State {
    jobs: BTreeMap<u64, Job>,
    next: u64,
    active: usize,
    running: usize,
    concurrency: usize,
    dirty: BTreeSet<u64>,
    ticking: bool,
}

pub struct Queue {
    options: Options,
    state: Mutex<State>,
    idle: Notify,
}

struct Planned {
    item: Item,
    /* Is something at the destination: the sizes and dates of both. */
    conflict: Option<Value>,
    /* A link to a file found inside a folder. */
    link: bool,
    skip: Option<String>,
    overwrite: bool,
}

struct Noted {
    item: Item,
    state: Kind,
    error: String,
}

#[derive(Default)]
struct Plan {
    files: Vec<Planned>,
    notes: Vec<Noted>,
}

impl Plan {
    fn note(&mut self, dir: Dir, local: &Path, remote: &str, name: String, state: Kind, error: impl Into<String>) {
        let item = Item { dir, name, local: local.into(), remote: remote.into(), size: 0, from: None };
        self.notes.push(Noted { item, state, error: error.into() });
    }
}

enum Failure {
    Stopped,
    Local(io::Error),
    Server(Fail),
    Other(String),
}

impl From<io::Error> for Failure {
    fn from(e: io::Error) -> Failure {
        Failure::Local(e)
    }
}

impl From<Fail> for Failure {
    fn from(e: Fail) -> Failure {
        Failure::Server(e)
    }
}

fn reason(failure: &Failure, dir: Dir) -> String {
    match failure {
        Failure::Stopped => "Cancelled".into(),
        Failure::Local(e) => disk::reason(e),
        Failure::Server(f) if f.code == Code::Failure && dir == Dir::Up => {
            "The server reported a failure (disk full or quota exceeded?)".into()
        }
        Failure::Server(f) => f.message.clone(),
        Failure::Other(m) => m.clone(),
    }
}

fn base(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/* The times of the source, for the copy; none that the protocol cannot carry. */
fn times_of(atime: Option<i64>, mtime: i64) -> Option<(u32, u32)> {
    let mtime = u32::try_from(mtime).ok()?;
    Some((atime.and_then(|a| u32::try_from(a).ok()).unwrap_or(mtime), mtime))
}

async fn local_stat(path: &Path) -> io::Result<Option<Metadata>> {
    let path = path.to_path_buf();
    away(move || match std::fs::symlink_metadata(path) {
        Ok(m) => Ok(Some(m)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    })
    .await
}

fn part_name(i: u32) -> String {
    format!(".part{}", if i == 0 { String::new() } else { i.to_string() })
}

async fn free_remote_part(sftp: &Sftp, path: &str) -> std::result::Result<String, Failure> {
    for i in 0..100 {
        let candidate = format!("{path}{}", part_name(i));
        if sftp.exists(&candidate).await?.is_none() {
            return Ok(candidate);
        }
    }
    Err(Failure::Other("Could not create a temporary file".into()))
}

async fn free_local_part(path: &Path) -> std::result::Result<PathBuf, Failure> {
    for i in 0..100 {
        let mut candidate = path.as_os_str().to_owned();
        candidate.push(part_name(i));
        let candidate = PathBuf::from(candidate);
        if local_stat(&candidate).await?.is_none() {
            return Ok(candidate);
        }
    }
    Err(Failure::Other("Could not create a temporary file".into()))
}

fn info(source: (u64, i64), target: (u64, i64)) -> Value {
    json!({ "source": { "size": source.0, "mtime": source.1 }, "target": { "size": target.0, "mtime": target.1 } })
}

/* Names given to downloads in one batch: two server names may be one name here. */
struct Names {
    root: PathBuf,
    used: HashSet<String>,
}

impl Names {
    fn unique(&mut self, folder: &Path, name: &str) -> String {
        let safe = paths::safe_local_name(name);
        let ext = paths::extension(&safe);
        let mut candidate = safe.clone();
        let mut i = 2;
        while self.used.contains(&folder.join(&candidate).to_string_lossy().to_lowercase()) {
            candidate = format!("{} ({i}){ext}", &safe[..safe.len() - ext.len()]);
            i += 1;
        }
        self.used.insert(folder.join(&candidate).to_string_lossy().to_lowercase());
        candidate
    }

    /* A safe name has no separator and is not "..", so it stays inside. */
    fn inside(&self, path: &Path) -> bool {
        path.strip_prefix(&self.root).is_ok_and(|rest| rest.components().all(|c| matches!(c, std::path::Component::Normal(_))))
    }
}

impl Queue {
    pub fn new(options: Options) -> Arc<Queue> {
        let state = State { next: 1, concurrency: options.concurrency, ..State::default() };
        Arc::new(Queue { options, state: Mutex::new(state), idle: Notify::new() })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn snapshot(id: u64, job: &Job) -> Value {
        let local = job.item.local.to_string_lossy();
        let (dir, src, dst) = match job.item.dir {
            Dir::Copy => ("copy", "", job.item.remote.as_str()),
            Dir::Up => ("up", local.as_ref(), job.item.remote.as_str()),
            Dir::Down => ("down", job.item.remote.as_str(), local.as_ref()),
        };
        let mut view = json!({
            "id": id, "dir": dir, "name": job.item.name, "size": job.item.size, "done": job.done,
            "state": job.state.name(), "error": job.error, "speed": job.speed, "src": src, "dst": dst,
        });
        if let Some(from) = &job.item.from {
            view["src"] = from.path.as_str().into();
            view["from"] = from.server.as_str().into();
            view["fromTab"] = from.tab.as_str().into();
        }
        view
    }

    pub fn busy(&self) -> bool {
        self.lock().jobs.values().any(|j| j.state.waiting())
    }

    pub fn list(&self) -> Vec<Value> {
        self.lock().jobs.iter().map(|(id, j)| Self::snapshot(*id, j)).collect()
    }

    /// The folder a download went to, for "show in folder".
    pub fn downloaded(&self, id: u64) -> Option<PathBuf> {
        let state = self.lock();
        let job = state.jobs.get(&id)?;
        (job.item.dir == Dir::Down && !job.item.local.as_os_str().is_empty()).then(|| job.item.local.clone())
    }

    fn touch(self: &Arc<Self>, state: &mut State, id: u64) {
        state.dirty.insert(id);
        if !state.ticking {
            state.ticking = true;
            let queue = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(UPDATE).await;
                queue.flush();
            });
        }
    }

    pub fn flush(&self) {
        let (changed, busy) = {
            let mut state = self.lock();
            state.ticking = false;
            let dirty = std::mem::take(&mut state.dirty);
            let changed: Vec<Value> = dirty.iter().filter_map(|id| state.jobs.get(id).map(|j| Self::snapshot(*id, j))).collect();
            (changed, state.jobs.values().any(|j| j.state.waiting()))
        };
        if !changed.is_empty() {
            (self.options.updates)(changed, busy);
        }
    }

    fn add(self: &Arc<Self>, state: &mut State, item: Item, kind: Kind, error: String, overwrite: bool) {
        let id = state.next;
        state.next += 1;
        let job = Job {
            item,
            done: 0,
            state: kind,
            error,
            speed: 0.0,
            stop: false,
            overwrite,
            part_local: None,
            part_remote: None,
            paused: false,
            slot: false,
            started: false,
            lost: false,
            touched: false,
            wake: Arc::new(Notify::new()),
            meter: Meter::new(0),
        };
        state.jobs.insert(id, job);
        self.touch(state, id);
    }

    /* Links to files found inside a folder are followed only when the user says so. */
    async fn resolve_links(&self, plan: &mut Plan, ask: &Prompter, direction: &str, targets: Vec<Value>) -> bool {
        let count = plan.files.iter().filter(|f| f.link).count();
        if count == 0 {
            return true;
        }
        let answer = ask("links", json!({ "dir": direction, "count": count, "examples": targets })).await;
        match answer.as_str() {
            Some("follow") => true,
            Some("skip") => {
                for file in plan.files.iter_mut().filter(|f| f.link) {
                    file.skip = Some("Link to a file was not followed".into());
                    file.conflict = None;
                }
                true
            }
            _ => false,
        }
    }

    async fn resolve_conflicts(&self, plan: &mut Plan, ask: &Prompter) -> bool {
        let mut always: Option<bool> = None;
        for file in &mut plan.files {
            let Some(info) = &file.conflict else { continue };
            let overwrite = match always {
                Some(overwrite) => overwrite,
                None => {
                    let path = match file.item.dir {
                        Dir::Up | Dir::Copy => file.item.remote.clone(),
                        Dir::Down => file.item.local.to_string_lossy().into_owned(),
                    };
                    let answer = ask("conflict", json!({ "name": file.item.name, "path": path, "info": info })).await;
                    if !answer.is_object() {
                        return false;
                    }
                    let overwrite = answer["action"] == "overwrite";
                    if answer["all"] == true {
                        always = Some(overwrite);
                    }
                    overwrite
                }
            };
            if overwrite {
                file.overwrite = true;
            } else {
                file.skip = Some(String::new());
            }
        }
        true
    }

    fn enqueue(self: &Arc<Self>, plan: Plan) {
        {
            let mut state = self.lock();
            for file in plan.files {
                match file.skip {
                    Some(error) => self.add(&mut state, file.item, Kind::Skipped, error, false),
                    None => self.add(&mut state, file.item, Kind::Queued, String::new(), file.overwrite),
                }
            }
            for note in plan.notes {
                self.add(&mut state, note.item, note.state, note.error, false);
            }
        }
        self.pump();
    }

    #[allow(clippy::too_many_arguments)]
    fn walk_up<'a>(
        &'a self,
        sftp: &'a Sftp,
        plan: &'a mut Plan,
        dirs: &'a mut Vec<String>,
        src: PathBuf,
        dst: String,
        there: Option<sftp::Attrs>,
        depth: usize,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let top = depth == 0;
            let name = base(&src);
            let looked = {
                let src = src.clone();
                away(move || {
                    let mut st = std::fs::symlink_metadata(&src)?;
                    let mut link = false;
                    if st.is_symlink() {
                        link = !top;
                        st = std::fs::metadata(&src)?;
                    }
                    Ok::<_, io::Error>((st, link))
                })
                .await
            };
            let (st, link) = match looked {
                Ok(looked) => looked,
                Err(e) => return plan.note(Dir::Up, &src, &dst, name, Kind::Failed, disk::reason(&e)),
            };
            if link && st.is_dir() {
                return plan.note(Dir::Up, &src, &dst, name, Kind::Skipped, "Link to a folder was not followed");
            }
            if st.is_dir() {
                if there.as_ref().is_some_and(|a| !sftp::is_dir_mode(a) && !sftp::is_link_mode(a)) {
                    return plan.note(Dir::Up, &src, &dst, name, Kind::Failed, "A file with this name already exists on the server");
                }
                if depth >= MAX_DEPTH {
                    return plan.note(Dir::Up, &src, &dst, name, Kind::Failed, "The folders are nested too deeply");
                }
                dirs.push(dst.clone());
                let folder = src.clone();
                let children = away(move || {
                    let mut names: Vec<_> = std::fs::read_dir(folder)?.map(|e| e.map(|e| e.file_name())).collect::<io::Result<_>>()?;
                    names.sort();
                    Ok::<_, io::Error>(names)
                })
                .await;
                let children = match children {
                    Ok(children) => children,
                    Err(e) => return plan.note(Dir::Up, &src, &dst, name, Kind::Failed, disk::reason(&e)),
                };
                let mut remote: BTreeMap<String, sftp::Attrs> = BTreeMap::new();
                if there.is_some() {
                    match sftp.read_dir(&dst).await {
                        Ok(entries) => remote = entries.into_iter().map(|(name, _, attrs)| (name, attrs)).collect(),
                        Err(e) => return plan.note(Dir::Up, &src, &dst, name, Kind::Failed, e.message),
                    }
                }
                for child in children {
                    let child_name = child.to_string_lossy().into_owned();
                    let Ok(target) = paths::join_remote(&dst, &child_name) else { continue };
                    let existing = remote.get(&child_name).cloned();
                    self.walk_up(sftp, plan, dirs, src.join(&child), target, existing, depth + 1).await;
                }
                return;
            }
            if !st.is_file() {
                return plan.note(Dir::Up, &src, &dst, name, Kind::Skipped, "Not a regular file");
            }
            if there.as_ref().is_some_and(sftp::is_dir_mode) {
                return plan.note(Dir::Up, &src, &dst, name, Kind::Failed, "A folder with this name already exists on the server");
            }
            let conflict = there.map(|a| info((st.len(), disk::modified(&st)), (a.size.unwrap_or(0), a.mtime.unwrap_or(0).into())));
            let item = Item { dir: Dir::Up, name: paths::base_name(&dst).to_string(), local: src, remote: dst, size: st.len(), from: None };
            plan.files.push(Planned { item, conflict, link, skip: None, overwrite: false });
        })
    }

    /// Local files and folders go into a folder of the server.
    pub async fn add_uploads(self: &Arc<Self>, local: Vec<PathBuf>, remote_dir: &str, ask: Prompter) -> Result<()> {
        let sftp = (self.options.sftp)().await?;
        let mut plan = Plan::default();
        let mut dirs = Vec::new();
        for src in local {
            let name = base(&src);
            let Ok(dst) = paths::join_remote(remote_dir, &name) else { continue };
            let there = sftp.exists(&dst).await?;
            self.walk_up(&sftp, &mut plan, &mut dirs, src, dst, there, 0).await;
        }
        let mut examples = Vec::new();
        for file in plan.files.iter().filter(|f| f.link).take(5) {
            let src = file.item.local.clone();
            let target = away({
                let src = src.clone();
                move || std::fs::read_link(src).map(|t| t.to_string_lossy().into_owned())
            })
            .await
            .unwrap_or_else(|_| "?".into());
            examples.push(json!({ "path": src.to_string_lossy(), "target": target }));
        }
        if !self.resolve_links(&mut plan, &ask, "up", examples).await || !self.resolve_conflicts(&mut plan, &ask).await {
            return Ok(());
        }
        for dir in dirs {
            if let Err(e) = sftp.mkdir(&dir).await {
                if !sftp.stat(&dir).await.is_ok_and(|a| sftp::is_dir_mode(&a)) {
                    let name = paths::base_name(&dir).to_string();
                    plan.note(Dir::Up, Path::new(""), &dir, name, Kind::Failed, format!("Could not create folder: {}", e.message));
                }
            }
        }
        self.enqueue(plan);
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn walk_down<'a>(
        &'a self,
        sftp: &'a Sftp,
        plan: &'a mut Plan,
        dirs: &'a mut Vec<PathBuf>,
        names: &'a mut Names,
        src: String,
        name: String,
        attrs: sftp::Attrs,
        folder: PathBuf,
        depth: usize,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let top = depth == 0;
            let none = Path::new("");
            let mut st = attrs;
            let link = !top && sftp::is_link_mode(&st);
            if sftp::is_link_mode(&st) {
                st = match sftp.stat(&src).await {
                    Ok(st) => st,
                    Err(_) => return plan.note(Dir::Down, none, &src, name, Kind::Skipped, "Broken link"),
                };
                if sftp::is_dir_mode(&st) && !top {
                    return plan.note(Dir::Down, none, &src, name, Kind::Skipped, "Link to a folder was not followed");
                }
            }
            let local_name = names.unique(&folder, &name);
            let dst = folder.join(&local_name);
            if !names.inside(&dst) {
                return plan.note(Dir::Down, none, &src, name, Kind::Failed, "Unsafe destination path");
            }
            let there = match local_stat(&dst).await {
                Ok(there) => there,
                Err(e) => return plan.note(Dir::Down, none, &src, name, Kind::Failed, disk::reason(&e)),
            };
            if sftp::is_dir_mode(&st) {
                if there.as_ref().is_some_and(|m| !m.is_dir()) {
                    return plan.note(Dir::Down, none, &src, name, Kind::Failed, "A file or link with this name is in the way");
                }
                if depth >= MAX_DEPTH {
                    return plan.note(Dir::Down, none, &src, name, Kind::Failed, "The folders are nested too deeply");
                }
                dirs.push(dst.clone());
                let children = match sftp.read_dir(&src).await {
                    Ok(children) => children,
                    Err(e) => return plan.note(Dir::Down, none, &src, name, Kind::Failed, e.message),
                };
                for (child, _, attrs) in children {
                    let Ok(path) = paths::join_remote(&src, &child) else { continue };
                    self.walk_down(sftp, plan, dirs, names, path, child, attrs, dst.clone(), depth + 1).await;
                }
                return;
            }
            if !sftp::is_file_mode(&st) {
                return plan.note(Dir::Down, none, &src, name, Kind::Skipped, "Not a regular file");
            }
            if there.as_ref().is_some_and(Metadata::is_dir) {
                return plan.note(Dir::Down, none, &src, name, Kind::Failed, "A folder with this name is in the way");
            }
            let size = st.size.unwrap_or(0);
            let conflict = there.map(|m| info((size, st.mtime.unwrap_or(0).into()), (m.len(), disk::modified(&m))));
            let item = Item { dir: Dir::Down, name: local_name, local: dst, remote: src, size, from: None };
            plan.files.push(Planned { item, conflict, link, skip: None, overwrite: false });
        })
    }

    /// Entries of a folder of the server come into a local folder. Names are made safe.
    pub async fn add_downloads(self: &Arc<Self>, remote_dir: &str, list: Vec<String>, local: &Path, ask: Prompter) -> Result<()> {
        let sftp = (self.options.sftp)().await?;
        let mut plan = Plan::default();
        let mut dirs = Vec::new();
        let mut names = Names { root: local.into(), used: HashSet::new() };
        for name in list {
            let src = paths::join_remote(remote_dir, &name)?;
            match sftp.lstat(&src).await {
                Ok(attrs) => {
                    self.walk_down(&sftp, &mut plan, &mut dirs, &mut names, src, name, attrs, local.into(), 0).await;
                }
                Err(e) => plan.note(Dir::Down, Path::new(""), &src, name, Kind::Failed, e.message),
            }
        }
        let mut examples = Vec::new();
        for file in plan.files.iter().filter(|f| f.link).take(5) {
            let target = sftp.readlink(&file.item.remote).await.unwrap_or_else(|_| "?".into());
            examples.push(json!({ "path": file.item.remote, "target": target }));
        }
        if !self.resolve_links(&mut plan, &ask, "down", examples).await || !self.resolve_conflicts(&mut plan, &ask).await {
            return Ok(());
        }
        for dir in dirs {
            let made = away({
                let dir = dir.clone();
                move || std::fs::create_dir_all(dir)
            })
            .await;
            if let Err(e) = made {
                plan.note(Dir::Down, &dir, "", base(&dir), Kind::Failed, disk::reason(&e));
            }
        }
        self.enqueue(plan);
        Ok(())
    }

    fn pump(self: &Arc<Self>) {
        let mut state = self.lock();
        let queued: Vec<u64> = state.jobs.iter().filter(|(_, j)| j.state == Kind::Queued).map(|(id, _)| *id).collect();
        for id in queued {
            if state.active >= state.concurrency {
                break;
            }
            state.active += 1;
            let Some(job) = state.jobs.get_mut(&id) else { continue };
            job.slot = true;
            job.state = Kind::Active;
            /* One that waited out a pause goes on where it was. */
            if job.started {
                job.meter = Meter::new(job.done);
                job.wake.notify_one();
            } else {
                job.started = true;
                state.running += 1;
                tokio::spawn(self.clone().run(id));
            }
            self.touch(&mut state, id);
        }
    }

    fn release(state: &mut State, id: u64) {
        if let Some(job) = state.jobs.get_mut(&id) {
            if job.slot {
                job.slot = false;
                state.active -= 1;
            }
        }
    }

    fn gate(&self, id: u64) -> Gate {
        match self.lock().jobs.get(&id) {
            None => Gate::Stop,
            Some(j) if j.stop => Gate::Stop,
            Some(j) if j.lost => Gate::Lost,
            Some(j) if j.paused || !j.slot => Gate::Hold,
            Some(_) => Gate::Go,
        }
    }

    /* A paused file has come to rest: it gives its place to the next. */
    fn parked(self: &Arc<Self>, id: u64) {
        let held = {
            let mut state = self.lock();
            let held = state.jobs.get(&id).is_some_and(|j| j.slot && j.paused);
            if held {
                Self::release(&mut state, id);
            }
            held
        };
        if held {
            self.pump();
        }
    }

    fn with<T>(&self, id: u64, work: impl FnOnce(&mut Job) -> T) -> Option<T> {
        self.lock().jobs.get_mut(&id).map(work)
    }

    fn progress(self: &Arc<Self>, id: u64, bytes: usize) {
        let mut state = self.lock();
        if let Some(job) = state.jobs.get_mut(&id) {
            job.done += bytes as u64;
            job.speed = if job.paused { 0.0 } else { job.meter.speed(job.done) };
        }
        self.touch(&mut state, id);
    }

    async fn run(self: Arc<Self>, id: u64) {
        let start = self.with(id, |job| {
            job.meter = Meter::new(0);
            job.done = 0;
            job.speed = 0.0;
            job.error.clear();
            job.touched = false;
            job.lost = false;
            job.item.clone()
        });
        if let Some(item) = start {
            let outcome = match (self.options.sftp)().await {
                Err(e) => Err(Failure::Other(e)),
                Ok(_) if self.gate(id) == Gate::Stop => Err(Failure::Stopped),
                Ok(sftp) => match item.dir {
                    Dir::Up => self.upload(&sftp, id, &item).await,
                    Dir::Down => self.download(&sftp, id, &item).await,
                    Dir::Copy => self.copy(&sftp, id, &item).await,
                },
            };
            let mut state = self.lock();
            if let Some(job) = state.jobs.get_mut(&id) {
                match outcome {
                    Ok(()) => {
                        job.state = Kind::Done;
                        job.part_local = None;
                        job.part_remote = None;
                    }
                    Err(failure) if job.overwrite && item.dir == Dir::Up && job.touched => {
                        job.state = Kind::Incomplete;
                        let why = match failure {
                            Failure::Stopped => String::new(),
                            other => format!(" ({})", reason(&other, item.dir)),
                        };
                        job.error = format!("Incomplete: the file on the server was partly overwritten{why}");
                    }
                    Err(Failure::Stopped) => job.state = Kind::Cancelled,
                    Err(failure) => {
                        job.state = Kind::Failed;
                        job.error = reason(&failure, item.dir);
                    }
                }
                job.paused = false;
                job.speed = 0.0;
            }
            self.touch(&mut state, id);
        }
        {
            let mut state = self.lock();
            if let Some(job) = state.jobs.get_mut(&id) {
                job.started = false;
            }
            Self::release(&mut state, id);
            state.running -= 1;
        }
        self.pump();
        if !self.busy() {
            self.flush();
        }
        self.idle.notify_waiters();
    }

    fn lost_now(&self, id: u64) -> bool {
        self.with(id, |j| j.lost).unwrap_or(true)
    }

    async fn upload(self: &Arc<Self>, sftp: &Sftp, id: u64, item: &Item) -> std::result::Result<(), Failure> {
        let src = item.local.clone();
        let (file, local) = away(move || {
            let file = std::fs::File::open(src)?;
            let local = file.metadata()?;
            Ok::<_, io::Error>((Arc::new(file), local))
        })
        .await?;
        let mut handle = None;
        let mut part: Option<String> = None;
        let outcome = self.upload_into(sftp, id, item, &file, &local, &mut handle, &mut part).await;
        if outcome.is_err() && !self.lost_now(id) {
            /* Nothing is asked of a connection that is gone: it might never answer. */
            if let Some(handle) = &handle {
                let _ = sftp.close(handle).await;
            }
            if let Some(part) = &part {
                if sftp.unlink(part).await.is_ok() {
                    self.with(id, |j| j.part_remote = None);
                }
            }
        }
        outcome
    }

    #[allow(clippy::too_many_arguments)]
    async fn upload_into(
        self: &Arc<Self>,
        sftp: &Sftp,
        id: u64,
        item: &Item,
        file: &Arc<std::fs::File>,
        local: &Metadata,
        handle: &mut Option<sftp::Handle>,
        part: &mut Option<String>,
    ) -> std::result::Result<(), Failure> {
        let size = local.len();
        let (old, overwrite) = self
            .with(id, |j| {
                j.item.size = size;
                (j.part_remote.take(), j.overwrite)
            })
            .ok_or(Failure::Stopped)?;
        if let Some(old) = old {
            let _ = sftp.unlink(&old).await;
        }
        let dst = item.remote.as_str();
        let mut target = dst.to_string();
        if !overwrite {
            if sftp.exists(dst).await?.is_some() {
                return Err(Failure::Other("A file with this name already exists on the server".into()));
            }
            target = free_remote_part(sftp, dst).await?;
        }
        if self.gate(id) == Gate::Stop {
            return Err(Failure::Stopped);
        }
        /* A new file takes the read, write and execute bits of the local one, never setuid,
         * setgid or sticky. An existing one keeps its owner and permissions. */
        let mode = if overwrite { None } else { disk::mode(local).map(|m| m & 0o777) };
        let opened = sftp.open_write(&target, !overwrite, mode).await?;
        *handle = Some(opened.clone());
        if !overwrite {
            *part = Some(target.clone());
        }
        let wake = self
            .with(id, |j| {
                j.touched = true;
                j.part_remote = part.clone();
                j.wake.clone()
            })
            .ok_or(Failure::Stopped)?;
        let (queue, opened_ref) = (self, &opened);
        pipeline(
            size,
            || queue.gate(id),
            &wake,
            || queue.parked(id),
            |position, length| async move {
                let data = disk::read_block(file, position, length).await?;
                if data.len() < length {
                    return Err(Failure::Other("The local file changed during the transfer".into()));
                }
                sftp.write(opened_ref, position, data).await?;
                queue.progress(id, length);
                Ok(())
            },
        )
        .await
        .map_err(ended)?;
        /* The server's umask applied when the file was made; say the bits again. */
        if let Some(mode) = mode {
            let _ = sftp.set_open_attrs(&opened, change(Some(mode), None)).await;
        }
        if (self.options.keep_dates)() {
            if let Some(times) = times_of(Some(disk::seconds(local.accessed())), disk::modified(local)) {
                let _ = sftp.set_open_attrs(&opened, change(None, Some(times))).await;
            }
        }
        sftp.close(&opened).await?;
        *handle = None;
        let written = sftp.stat(&target).await?.size.unwrap_or(0);
        let file_now = file.clone();
        let now = away(move || file_now.metadata()).await?.len();
        if written != size || now != size {
            return Err(Failure::Other("Size check failed: the copy does not match the source".into()));
        }
        if let Some(from) = part.as_deref() {
            sftp.rename(from, dst).await?;
            *part = None;
        }
        Ok(())
    }

    async fn download(self: &Arc<Self>, sftp: &Sftp, id: u64, item: &Item) -> std::result::Result<(), Failure> {
        let handle = sftp.open_read(&item.remote).await?;
        let mut part: Option<PathBuf> = None;
        let outcome = self.download_into(sftp, id, item, &handle, &mut part).await;
        if outcome.is_err() {
            if let Some(part) = part {
                if away(move || std::fs::remove_file(part)).await.is_ok() {
                    self.with(id, |j| j.part_local = None);
                }
            }
        }
        if !self.lost_now(id) {
            let _ = sftp.close(&handle).await;
        }
        outcome
    }

    async fn download_into(
        self: &Arc<Self>,
        sftp: &Sftp,
        id: u64,
        item: &Item,
        handle: &sftp::Handle,
        part: &mut Option<PathBuf>,
    ) -> std::result::Result<(), Failure> {
        let remote = sftp.fstat(handle).await?;
        let size = remote.size.unwrap_or(0);
        let (old, overwrite, wake) = self
            .with(id, |j| {
                j.item.size = size;
                (j.part_local.take(), j.overwrite, j.wake.clone())
            })
            .ok_or(Failure::Stopped)?;
        if let Some(old) = old {
            let _ = away(move || std::fs::remove_file(old)).await;
        }
        let dst = &item.local;
        if !overwrite && local_stat(dst).await?.is_some() {
            return Err(Failure::Other("A file with this name already exists".into()));
        }
        let free = free_local_part(dst).await?;
        let path = free.clone();
        /* Never an execute bit, whatever the file has on the server. */
        let file = Arc::new(away(move || std::fs::OpenOptions::new().write(true).create_new(true).open(path)).await?);
        *part = Some(free.clone());
        self.with(id, |j| j.part_local = Some(free.clone()));
        let (queue, file_ref) = (self, &file);
        pipeline(
            size,
            || queue.gate(id),
            &wake,
            || queue.parked(id),
            |position, length| async move {
                let data = sftp.read_exact(handle, position, length, "The file on the server changed during the transfer").await?;
                disk::write_block(file_ref, position, data).await?;
                queue.progress(id, length);
                Ok::<_, Failure>(())
            },
        )
        .await
        .map_err(ended)?;
        let after = sftp.fstat(handle).await?.size.unwrap_or(0);
        let keep = (self.options.keep_dates)();
        let written = away(move || {
            let written = file.metadata()?.len();
            if keep {
                let at = |s: u32| std::time::UNIX_EPOCH + Duration::from_secs(s.into());
                if let Some(mtime) = remote.mtime {
                    let times = std::fs::FileTimes::new().set_modified(at(mtime)).set_accessed(at(remote.atime.unwrap_or(mtime)));
                    let _ = file.set_times(times);
                }
            }
            Ok::<_, io::Error>(written)
        })
        .await?;
        if written != size || after != size {
            return Err(Failure::Other("Size check failed: the copy does not match the source".into()));
        }
        if !overwrite && local_stat(dst).await?.is_some() {
            return Err(Failure::Other("A file with this name appeared during the transfer".into()));
        }
        let to = dst.clone();
        away(move || std::fs::rename(free, to)).await?;
        *part = None;
        Ok(())
    }

    /// A paused file asks for no more blocks, keeps its files open and gives its place away.
    pub fn pause(self: &Arc<Self>, id: u64) {
        let mut state = self.lock();
        let Some(job) = state.jobs.get_mut(&id) else { return };
        if !matches!(job.state, Kind::Queued | Kind::Active) {
            return;
        }
        job.paused = true;
        job.state = Kind::Paused;
        job.speed = 0.0;
        job.wake.notify_one();
        self.touch(&mut state, id);
    }

    pub fn resume(self: &Arc<Self>, id: u64) {
        {
            let mut state = self.lock();
            let Some(job) = state.jobs.get_mut(&id) else { return };
            if job.state != Kind::Paused {
                return;
            }
            job.paused = false;
            /* Not yet come to rest: it still has its place. */
            if job.slot {
                job.state = Kind::Active;
                job.wake.notify_one();
            } else {
                job.state = Kind::Queued;
            }
            self.touch(&mut state, id);
        }
        self.pump();
    }

    fn ids(&self, wanted: impl Fn(Kind) -> bool) -> Vec<u64> {
        self.lock().jobs.iter().filter(|(_, j)| wanted(j.state)).map(|(id, _)| *id).collect()
    }

    pub fn pause_all(self: &Arc<Self>) {
        /* The waiting ones first, so that none of them takes a place that is given up. */
        for wanted in [Kind::Queued, Kind::Active] {
            for id in self.ids(|k| k == wanted) {
                self.pause(id);
            }
        }
    }

    pub fn resume_all(self: &Arc<Self>) {
        for id in self.ids(|_| true) {
            self.resume(id);
        }
    }

    /// The connection has ended: what is running or held in a pause fails like the rest.
    pub fn lost(&self) {
        for job in self.lock().jobs.values_mut().filter(|j| j.started) {
            job.lost = true;
            job.wake.notify_one();
        }
    }

    pub fn cancel(self: &Arc<Self>, id: u64) {
        let mut state = self.lock();
        let Some(job) = state.jobs.get_mut(&id) else { return };
        if !job.state.waiting() {
            return;
        }
        if job.started {
            /* One that is running or paused ends itself and cleans up. */
            job.stop = true;
            job.wake.notify_one();
        } else {
            job.state = Kind::Cancelled;
            job.paused = false;
            self.touch(&mut state, id);
        }
    }

    pub fn retry(self: &Arc<Self>, id: u64) {
        {
            let mut state = self.lock();
            let Some(job) = state.jobs.get_mut(&id) else { return };
            let from_somewhere = job.item.from.is_some() || !job.item.local.as_os_str().is_empty();
            let named = from_somewhere && !job.item.remote.is_empty();
            if !named || job.started || !matches!(job.state, Kind::Failed | Kind::Cancelled | Kind::Incomplete) {
                return;
            }
            job.state = Kind::Queued;
            job.stop = false;
            job.paused = false;
            job.lost = false;
            job.error.clear();
            job.done = 0;
            self.touch(&mut state, id);
        }
        self.pump();
    }

    pub fn clear_finished(&self) {
        self.lock().jobs.retain(|_, j| !matches!(j.state, Kind::Done | Kind::Skipped | Kind::Cancelled));
    }

    pub fn set_concurrency(self: &Arc<Self>, n: usize) {
        self.lock().concurrency = n;
        self.pump();
    }

    /// Cancels everything and waits for temporary files to be cleaned up.
    pub async fn stop_all(self: &Arc<Self>) {
        for id in self.ids(|_| true) {
            self.cancel(id);
        }
        let all = async {
            loop {
                let idle = self.idle.notified();
                tokio::pin!(idle);
                idle.as_mut().enable();
                if self.lock().running == 0 {
                    return;
                }
                idle.await;
            }
        };
        let _ = tokio::time::timeout(STOP_WAIT, all).await;
        self.flush();
    }
}

mod copy;
pub use copy::{Chosen, Here, Source};

fn ended(e: Ended<Failure>) -> Failure {
    match e {
        Ended::Stopped => Failure::Stopped,
        Ended::Lost => Failure::Other(LOST.into()),
        Ended::Failed(failure) => failure,
    }
}
