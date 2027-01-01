// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Long work on the files of a server, as `src/core/bulk.js`: deleting, permissions, how big
//! a folder is and the checksum of a file. Links are never followed into folders, and
//! failures are collected for each item rather than ending the work.

use crate::pipeline::{pipeline, Gate, CHUNK};
use crate::server::Server;
use crate::sftp::{self, change, Attrs, Code, Fail, Sftp};
use crate::{paths, Result};
use futures::future::BoxFuture;
use futures::stream::{self, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

const PARALLEL: usize = 8;
const WINDOW: usize = 16;
const MAX_DEPTH: usize = 128;

/// How a piece of work went: what the page shows of a report.
#[derive(Default)]
pub struct Report {
    pub total: usize,
    pub done: usize,
    pub skipped: Option<usize>,
    pub failed: Vec<(String, String)>,
    pub warnings: Vec<String>,
    pub cancelled: bool,
    pub partial: String,
    pub still_running: bool,
}

impl Report {
    pub fn view(&self) -> Value {
        let failed: Vec<Value> = self.failed.iter().map(|(name, error)| json!({ "name": name, "error": error })).collect();
        let mut out = json!({
            "total": self.total, "done": self.done, "failed": failed, "warnings": self.warnings,
            "cancelled": self.cancelled, "partial": self.partial, "stillRunning": self.still_running,
        });
        if let Some(skipped) = self.skipped {
            out["skipped"] = skipped.into();
        }
        out
    }
}

struct Node {
    path: String,
    /* From the folder the work started in. */
    name: String,
    folder: bool,
    link: bool,
    parent: Option<usize>,
    failed: bool,
    blocked: bool,
}

#[derive(Default)]
struct Tree {
    nodes: Vec<Node>,
    report: Report,
}

impl Tree {
    fn add(&mut self, path: String, name: String, parent: Option<usize>) -> usize {
        self.nodes.push(Node { path, name, folder: false, link: false, parent, failed: false, blocked: false });
        self.nodes.len() - 1
    }

    /* A failure also marks the folders around the item: they cannot be finished. */
    fn fail(&mut self, at: usize, error: String) {
        self.report.failed.push((self.nodes[at].name.clone(), error));
        self.nodes[at].failed = true;
        let mut up = self.nodes[at].parent;
        while let Some(i) = up {
            self.nodes[i].blocked = true;
            up = self.nodes[i].parent;
        }
    }

    /* Folders go after what is inside them, the deepest first. */
    fn deepest_first(&self) -> Vec<usize> {
        let mut folders: Vec<usize> = (0..self.nodes.len()).filter(|&i| self.nodes[i].folder).collect();
        folders.sort_by_key(|&i| std::cmp::Reverse(self.nodes[i].path.split('/').count()));
        folders
    }
}

/* What the walk needs to know besides the tree. */
struct Walk<'a> {
    sftp: &'a Sftp,
    cancel: &'a CancellationToken,
    /* A folder that refuses to be read is given this mode first. */
    unlock: Option<u32>,
}

struct Cancelled;

impl<'a> Walk<'a> {
    fn check(&self) -> std::result::Result<(), Cancelled> {
        if self.cancel.is_cancelled() {
            return Err(Cancelled);
        }
        Ok(())
    }

    /* A folder is entered only after lstat says it is one, so that a link is never followed. */
    fn visit<'b>(&'b self, tree: &'b mut Tree, at: usize, attrs: Attrs, depth: usize) -> BoxFuture<'b, std::result::Result<(), Cancelled>> {
        Box::pin(async move {
            self.check()?;
            tree.nodes[at].link = sftp::is_link_mode(&attrs);
            if !sftp::is_dir_mode(&attrs) {
                return Ok(());
            }
            let path = tree.nodes[at].path.clone();
            let now = match self.sftp.lstat(&path).await {
                Ok(now) => now,
                Err(e) => {
                    tree.fail(at, e.message);
                    return Ok(());
                }
            };
            if !sftp::is_dir_mode(&now) {
                tree.nodes[at].link = sftp::is_link_mode(&now);
                return Ok(());
            }
            tree.nodes[at].folder = true;
            let mut entries = self.sftp.read_dir(&path).await;
            if let (Err(e), Some(mode)) = (&entries, self.unlock) {
                if e.code == Code::Denied && mode & 0o500 == 0o500 && self.sftp.set_attrs(&path, change(Some(mode), None)).await.is_ok() {
                    entries = self.sftp.read_dir(&path).await;
                }
            }
            let entries = match entries {
                Ok(entries) => entries,
                Err(e) => {
                    tree.fail(at, e.message);
                    return Ok(());
                }
            };
            for (name, _, attrs) in entries {
                let Ok(path) = paths::join_remote(&tree.nodes[at].path, &name) else { continue };
                let shown = format!("{}/{name}", tree.nodes[at].name);
                let child = tree.add(path, shown, Some(at));
                if depth >= MAX_DEPTH {
                    tree.fail(child, "The folders are nested too deeply".into());
                    continue;
                }
                self.visit(tree, child, attrs, depth + 1).await?;
            }
            Ok(())
        })
    }

    async fn collect(&self, tree: &mut Tree, dir: &str, names: &[String]) -> std::result::Result<(), Cancelled> {
        for name in names {
            let Ok(path) = paths::join_remote(dir, name) else { continue };
            let at = tree.add(path.clone(), name.clone(), None);
            match self.sftp.lstat(&path).await {
                Ok(attrs) => self.visit(tree, at, attrs, 0).await?,
                Err(e) => tree.fail(at, e.message),
            }
        }
        Ok(())
    }
}

pub type Progress<'a> = &'a (dyn Fn(usize, usize) + Send + Sync);

async fn remove_all(
    walk: &Walk<'_>,
    tree: &mut Tree,
    dir: &str,
    names: &[String],
    progress: Progress<'_>,
) -> std::result::Result<(), Cancelled> {
    walk.collect(tree, dir, names).await?;
    tree.report.total = tree.nodes.len();
    let files: Vec<(usize, String)> =
        tree.nodes.iter().enumerate().filter(|(_, n)| !n.folder && !n.failed && !n.blocked).map(|(i, n)| (i, n.path.clone())).collect();
    {
        let mut running = stream::iter(files)
            .map(|(at, path)| async move {
                if walk.cancel.is_cancelled() {
                    return None;
                }
                Some((at, walk.sftp.unlink(&path).await))
            })
            .buffer_unordered(PARALLEL);
        while let Some(done) = running.next().await {
            let Some((at, outcome)) = done else { continue };
            match outcome {
                Ok(()) => tree.report.done += 1,
                Err(e) => tree.fail(at, e.message),
            }
            progress(tree.report.done, tree.report.total);
        }
    }
    walk.check()?;
    for at in tree.deepest_first() {
        walk.check()?;
        /* What failed inside is already reported; the folder around it just stays. */
        if tree.nodes[at].failed || tree.nodes[at].blocked {
            continue;
        }
        match walk.sftp.rmdir(&tree.nodes[at].path).await {
            Ok(()) => tree.report.done += 1,
            Err(e) => tree.fail(at, e.message),
        }
        progress(tree.report.done, tree.report.total);
    }
    Ok(())
}

/// A link is removed, never its target.
pub async fn remove_many(sftp: &Sftp, dir: &str, names: &[String], cancel: &CancellationToken, progress: Progress<'_>) -> Report {
    let walk = Walk { sftp, cancel, unlock: None };
    let mut tree = Tree::default();
    if remove_all(&walk, &mut tree, dir, names, progress).await.is_err() {
        tree.report.cancelled = true;
    }
    tree.report
}

#[derive(Clone, Copy)]
pub struct Modes {
    pub mode: u32,
    pub recursive: bool,
    /// What files get when it goes all the way down.
    pub file_mode: u32,
}

async fn set_mode(walk: &Walk<'_>, tree: &mut Tree, at: usize, mode: u32, progress: Progress<'_>) -> std::result::Result<(), Cancelled> {
    walk.check()?;
    match walk.sftp.set_attrs(&tree.nodes[at].path, change(Some(mode), None)).await {
        Ok(()) => tree.report.done += 1,
        Err(e) => tree.fail(at, e.message),
    }
    progress(tree.report.done, tree.report.total);
    Ok(())
}

async fn chmod_all(
    walk: &Walk<'_>,
    tree: &mut Tree,
    dir: &str,
    names: &[String],
    modes: Modes,
    progress: Progress<'_>,
) -> std::result::Result<(), Cancelled> {
    if !modes.recursive {
        tree.report.total = names.len();
        for name in names {
            let Ok(path) = paths::join_remote(dir, name) else { continue };
            let at = tree.add(path, name.clone(), None);
            set_mode(walk, tree, at, modes.mode, progress).await?;
        }
        return Ok(());
    }
    walk.collect(tree, dir, names).await?;
    let links = tree.nodes.iter().filter(|n| n.link).count();
    if links > 0 {
        tree.report.warnings.push(format!("{links} link{} left unchanged.", if links == 1 { " was" } else { "s were" }));
    }
    tree.report.total = tree.nodes.len() - links;
    let files: Vec<usize> =
        (0..tree.nodes.len()).filter(|&i| !tree.nodes[i].folder && !tree.nodes[i].link && !tree.nodes[i].failed).collect();
    let wanted: Vec<(usize, String)> = files.iter().map(|&i| (i, tree.nodes[i].path.clone())).collect();
    {
        let mut running = stream::iter(wanted)
            .map(|(at, path)| async move {
                if walk.cancel.is_cancelled() {
                    return None;
                }
                /* Looked at again just before: chmod would follow a link put there meanwhile. */
                let outcome = match walk.sftp.lstat(&path).await {
                    Ok(now) if !sftp::is_link_mode(&now) && !sftp::is_dir_mode(&now) => {
                        walk.sftp.set_attrs(&path, change(Some(modes.file_mode), None)).await.map_err(|e| e.message)
                    }
                    Ok(_) => Err("It changed while the permissions were being set".to_string()),
                    Err(e) => Err(e.message),
                };
                Some((at, outcome))
            })
            .buffer_unordered(PARALLEL);
        while let Some(done) = running.next().await {
            let Some((at, outcome)) = done else { continue };
            match outcome {
                Ok(()) => tree.report.done += 1,
                Err(e) => tree.fail(at, e),
            }
            progress(tree.report.done, tree.report.total);
        }
    }
    walk.check()?;
    /* Last, so that taking a folder's permissions away does not lock what is inside. */
    for at in tree.deepest_first() {
        if !tree.nodes[at].failed {
            set_mode(walk, tree, at, modes.mode, progress).await?;
        }
    }
    Ok(())
}

pub async fn chmod_many(
    sftp: &Sftp,
    dir: &str,
    names: &[String],
    modes: Modes,
    cancel: &CancellationToken,
    progress: Progress<'_>,
) -> Report {
    let walk = Walk { sftp, cancel, unlock: modes.recursive.then_some(modes.mode) };
    let mut tree = Tree::default();
    if chmod_all(&walk, &mut tree, dir, names, modes, progress).await.is_err() {
        tree.report.cancelled = true;
    }
    tree.report
}

/// What is inside a folder, not counting what a link points at; `None` when stopped.
pub async fn folder_size(
    sftp: &Sftp,
    path: &str,
    cancel: &CancellationToken,
    progress: impl Fn(&Value),
) -> std::result::Result<Option<Value>, Fail> {
    let (mut bytes, mut files, mut folders, mut unread) = (0u64, 0u64, 0u64, 0u64);
    let mut waiting = vec![path.to_string()];
    let mut seen = 0;
    while let Some(dir) = waiting.pop() {
        if cancel.is_cancelled() {
            return Ok(None);
        }
        let entries = match sftp.read_dir(&dir).await {
            Ok(entries) => entries,
            Err(e) if dir == path => return Err(e),
            Err(_) => {
                unread += 1;
                continue;
            }
        };
        for (name, _, attrs) in entries {
            if sftp::is_dir_mode(&attrs) {
                folders += 1;
                if let Ok(child) = paths::join_remote(&dir, &name) {
                    waiting.push(child);
                }
            } else {
                files += 1;
                bytes = bytes.saturating_add(attrs.size.unwrap_or(0));
            }
        }
        seen += 1;
        /* A server that shows folders inside folders for ever ends here. */
        if seen > 1_000_000 {
            break;
        }
        progress(&json!({ "bytes": bytes, "files": files, "folders": folders, "unread": unread }));
    }
    if cancel.is_cancelled() {
        return Ok(None);
    }
    Ok(Some(json!({ "bytes": bytes, "files": files, "folders": folders, "unread": unread })))
}

/* Reads the file here and hashes it: a few blocks at a time, hashed in their order. */
async fn sftp_hash(sftp: &Sftp, path: &str, size: u64, cancel: &CancellationToken, progress: impl Fn(u64, u64)) -> Result<Option<String>> {
    let handle = sftp.open_read(path).await?;
    let work = async {
        let mut hash = Sha256::new();
        let mut done = 0;
        while done < size {
            if cancel.is_cancelled() {
                return Ok(None);
            }
            let wanted: Vec<_> = (0..WINDOW as u64)
                .map(|i| done + i * CHUNK as u64)
                .take_while(|&at| at < size)
                .map(|at| sftp.read_exact(&handle, at, (size - at).min(CHUNK as u64) as usize, "The file changed while it was being read"))
                .collect();
            for block in futures::future::join_all(wanted).await {
                let block = block?;
                hash.update(&block);
                done += block.len() as u64;
            }
            progress(done, size);
        }
        Ok::<_, Fail>((!cancel.is_cancelled()).then(|| hex(&hash.finalize())))
    }
    .await;
    let _ = sftp.close(&handle).await;
    Ok(work?)
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/* "<64 hex digits>  name", with a backslash in front when the name needed escaping. */
fn digest_line(out: &str) -> Option<&str> {
    let line = out.strip_prefix('\\').unwrap_or(out);
    let digest = line.get(..64)?;
    let rest = line.get(64..)?;
    (digest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) && (rest.starts_with(" *") || rest.starts_with("  ")))
        .then_some(digest)
}

/// The SHA-256 of a file, worked out by the server when it allows that, so that the file
/// stays there; otherwise by reading it over SFTP. `None` when stopped.
pub async fn remote_hash(server: &Server, path: &str, cancel: &CancellationToken, progress: impl Fn(u64, u64)) -> Result<Option<Value>> {
    let st = server.sftp.stat(path).await?;
    /* A pipe or a device would never come to an end. */
    if !sftp::is_file_mode(&st) {
        return Err("Only regular files have a checksum".into());
    }
    if cancel.is_cancelled() {
        return Ok(None);
    }
    /* A control character: not for a command. */
    if let Ok(path) = paths::command_path(path) {
        if server.can_exec().await? {
            progress(0, 0);
            let command = format!("exec sha256sum -- {}", paths::quote(path));
            match server.run(&command, cancel).await {
                Ok(result) if result.cancelled => return Ok(None),
                Ok(result) => {
                    if let Some(digest) = digest_line(&result.stdout).filter(|_| result.code == Some(0)) {
                        return Ok(Some(json!({ "hash": digest, "via": "sha256sum" })));
                    }
                }
                Err(crate::exec::ExecError::Refused(_)) => {}
                Err(e) => return Err(e.into()),
            }
        }
    }
    if cancel.is_cancelled() {
        return Ok(None);
    }
    let found = sftp_hash(&server.sftp, path, st.size.unwrap_or(0), cancel, progress).await?;
    Ok(found.map(|hash| json!({ "hash": hash, "via": "SFTP" })))
}

/// What Properties shows that the listing does not have.
pub async fn info(sftp: &Sftp, path: &str) -> Result<Value> {
    let st = sftp.lstat(path).await?;
    let kind = if sftp::is_dir_mode(&st) {
        "dir"
    } else if sftp::is_link_mode(&st) {
        "link"
    } else {
        "file"
    };
    let mut out = json!({ "size": st.size.unwrap_or(0), "mtime": st.mtime.unwrap_or(0), "atime": st.atime.unwrap_or(0),
        "mode": st.permissions.unwrap_or(0), "uid": st.uid, "gid": st.gid, "type": kind });
    if kind == "link" {
        out["link"] = sftp.readlink(path).await.unwrap_or_default().into();
        match sftp.stat(path).await {
            Ok(target) => out["targetDir"] = sftp::is_dir_mode(&target).into(),
            Err(_) => out["broken"] = true.into(),
        }
    }
    Ok(out)
}

/// Removes a file, or a folder with everything in it; links as links.
pub async fn remove_tree(sftp: &Sftp, path: &str) -> std::result::Result<(), Fail> {
    remove_below(sftp, path.to_string(), 0).await
}

fn remove_below(sftp: &Sftp, path: String, depth: usize) -> BoxFuture<'_, std::result::Result<(), Fail>> {
    Box::pin(async move {
        let st = sftp.lstat(&path).await?;
        if !sftp::is_dir_mode(&st) {
            return sftp.unlink(&path).await;
        }
        if depth >= MAX_DEPTH {
            return Err(Fail { code: Code::Other, message: "The folders are nested too deeply".into() });
        }
        for (name, _, _) in sftp.read_dir(&path).await? {
            if let Ok(child) = paths::join_remote(&path, &name) {
                remove_below(sftp, child, depth + 1).await?;
            }
        }
        sftp.rmdir(&path).await
    })
}

/// A copy over SFTP, for a server that runs no commands. Only single files.
pub async fn sftp_copy(sftp: &Sftp, source: &str, target: &str, st: &Attrs, cancel: &CancellationToken) -> Result<bool> {
    let from = sftp.open_read(source).await?;
    let to = match sftp.open_write(target, true, None).await {
        Ok(to) => to,
        Err(e) => {
            let _ = sftp.close(&from).await;
            return Err(e.message);
        }
    };
    let wake = Notify::new();
    let gate = || if cancel.is_cancelled() { Gate::Stop } else { Gate::Go };
    let (from_ref, to_ref) = (&from, &to);
    let moved = pipeline(
        st.size.unwrap_or(0),
        gate,
        &wake,
        || {},
        |position, length| async move {
            let data = sftp.read_exact(from_ref, position, length, "The file changed while it was being copied").await?;
            sftp.write(to_ref, position, data).await
        },
    )
    .await;
    let outcome = match moved {
        Ok(()) => {
            let mut attrs = change(st.permissions.map(|m| m & 0o7777), None);
            attrs.atime = st.atime;
            attrs.mtime = st.mtime;
            sftp.set_open_attrs(&to, attrs).await.map(|()| true).map_err(|e| e.message)
        }
        Err(crate::pipeline::Ended::Failed(e)) => Err(e.message),
        Err(_) => Ok(false),
    };
    let _ = sftp.close(&to).await;
    let _ = sftp.close(&from).await;
    outcome
}
