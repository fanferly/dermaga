// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! From the server of one tab to the server of another, through memory only: a block is read
//! and written before its place is free for the next, so that never more than `PARALLEL`
//! blocks of a file are held. Nothing is kept on this computer and neither server is told
//! anything about the other.

use super::*;
use tokio_util::sync::CancellationToken;

/// The server a queue copies to: its name, and what is cancelled when its connection ends.
pub struct Here {
    pub name: String,
    pub cut: Arc<dyn Fn() -> CancellationToken + Send + Sync>,
}

/// The file channel of another tab with what is cancelled when its connection ends.
pub type Source = Arc<dyn Fn(String) -> BoxFuture<'static, Result<(Sftp, CancellationToken)>> + Send + Sync>;

/* How long the notice of a connection that ended is given after an error. */
const NOTICE: std::time::Duration = std::time::Duration::from_millis(500);
const CHANGED: &str = "The file on the server changed during the transfer";
const EXISTS: &str = "A file with this name already exists on the server";

/* A source tab with the names chosen in one of its folders. */
struct Walk<'a> {
    source: &'a Sftp,
    dest: &'a Sftp,
    tab: &'a str,
    server: &'a str,
    plan: Plan,
    dirs: Vec<String>,
}

impl Walk<'_> {
    fn from(&self, path: &str) -> Origin {
        Origin { tab: self.tab.into(), server: self.server.into(), path: path.into() }
    }

    fn note(&mut self, src: &str, dst: &str, name: &str, state: Kind, error: impl Into<String>) {
        let from = Some(self.from(src));
        let item = Item { dir: Dir::Copy, name: name.into(), local: PathBuf::new(), remote: dst.into(), size: 0, from };
        self.plan.notes.push(Noted { item, state, error: error.into() });
    }

    /* `attrs` are those of the entry itself at the source, `there` of what has its name at the destination. */
    fn entry<'a>(
        &'a mut self,
        src: String,
        dst: String,
        attrs: sftp::Attrs,
        there: Option<sftp::Attrs>,
        depth: usize,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let top = depth == 0;
            let name = paths::base_name(&dst).to_string();
            let mut st = attrs;
            let link = !top && sftp::is_link_mode(&st);
            if sftp::is_link_mode(&st) {
                st = match self.source.stat(&src).await {
                    Ok(st) => st,
                    Err(_) => return self.note(&src, &dst, &name, Kind::Skipped, "Broken link"),
                };
                if sftp::is_dir_mode(&st) && !top {
                    return self.note(&src, &dst, &name, Kind::Skipped, "Link to a folder was not followed");
                }
            }
            if sftp::is_dir_mode(&st) {
                if there.as_ref().is_some_and(|a| !sftp::is_dir_mode(a) && !sftp::is_link_mode(a)) {
                    return self.note(&src, &dst, &name, Kind::Failed, EXISTS);
                }
                if depth >= MAX_DEPTH {
                    return self.note(&src, &dst, &name, Kind::Failed, "The folders are nested too deeply");
                }
                self.dirs.push(dst.clone());
                let children = match self.source.read_dir(&src).await {
                    Ok(children) => children,
                    Err(e) => return self.note(&src, &dst, &name, Kind::Failed, e.message),
                };
                let mut taken: BTreeMap<String, sftp::Attrs> = BTreeMap::new();
                if there.is_some() {
                    match self.dest.read_dir(&dst).await {
                        Ok(entries) => taken = entries.into_iter().map(|(name, _, attrs)| (name, attrs)).collect(),
                        Err(e) => return self.note(&src, &dst, &name, Kind::Failed, e.message),
                    }
                }
                for (child, _, attrs) in children {
                    let (Ok(from), Ok(to)) = (paths::join_remote(&src, &child), paths::join_remote(&dst, &child)) else { continue };
                    let existing = taken.get(&child).cloned();
                    self.entry(from, to, attrs, existing, depth + 1).await;
                }
                return;
            }
            if !sftp::is_file_mode(&st) {
                return self.note(&src, &dst, &name, Kind::Skipped, "Not a regular file");
            }
            if there.as_ref().is_some_and(sftp::is_dir_mode) {
                return self.note(&src, &dst, &name, Kind::Failed, "A folder with this name already exists on the server");
            }
            let size = st.size.unwrap_or(0);
            let conflict = there.map(|a| info((size, st.mtime.unwrap_or(0).into()), (a.size.unwrap_or(0), a.mtime.unwrap_or(0).into())));
            let from = Some(self.from(&src));
            let item = Item { dir: Dir::Copy, name, local: PathBuf::new(), remote: dst, size, from };
            self.plan.files.push(Planned { item, conflict, link, skip: None, overwrite: false });
        })
    }
}

/// What is copied: entries of a folder of the server of tab `tab`.
pub struct Chosen {
    pub tab: String,
    pub server: String,
    pub dir: String,
    pub names: Vec<String>,
    /// Both tabs are on the same account of the same server.
    pub same_server: bool,
}

/* The folder itself or one inside it. */
fn within(folder: &str, of: &str) -> bool {
    folder.strip_prefix(of.trim_end_matches('/')).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

impl Queue {
    /// Puts copies into `to` of this queue's server. Everything is looked at before anything
    /// is written.
    pub async fn add_copies(self: &Arc<Self>, chosen: Chosen, to: &str, ask: Prompter) -> Result<()> {
        let dest = (self.options.sftp)().await?;
        let (source, _) = (self.options.source)(chosen.tab.clone()).await?;
        if chosen.same_server {
            let folder = dest.realpath(to).await?;
            let origin = source.realpath(&chosen.dir).await?;
            if folder == origin {
                return Err("The files are already in this folder.".into());
            }
            for name in &chosen.names {
                let path = paths::join_remote(&origin, name)?;
                if source.stat(&path).await.is_ok_and(|a| sftp::is_dir_mode(&a)) && within(&folder, &source.realpath(&path).await?) {
                    return Err("A folder cannot be copied into itself.".into());
                }
            }
        }
        let mut walk =
            Walk { source: &source, dest: &dest, tab: &chosen.tab, server: &chosen.server, plan: Plan::default(), dirs: Vec::new() };
        for name in &chosen.names {
            let (src, dst) = (paths::join_remote(&chosen.dir, name)?, paths::join_remote(to, name)?);
            match source.lstat(&src).await {
                Ok(attrs) => {
                    let there = dest.exists(&dst).await?;
                    walk.entry(src, dst, attrs, there, 0).await;
                }
                Err(e) => walk.note(&src, &dst, name, Kind::Failed, e.message),
            }
        }
        let Walk { mut plan, dirs, .. } = walk;
        let mut examples = Vec::new();
        for file in plan.files.iter().filter(|f| f.link).take(5) {
            let path = file.item.from.as_ref().map_or("", |f| f.path.as_str());
            let target = source.readlink(path).await.unwrap_or_else(|_| "?".into());
            examples.push(json!({ "path": path, "target": target }));
        }
        if !self.resolve_links(&mut plan, &ask, "copy", examples).await || !self.resolve_conflicts(&mut plan, &ask).await {
            return Ok(());
        }
        for dir in dirs {
            if let Err(e) = dest.mkdir(&dir).await {
                if !dest.stat(&dir).await.is_ok_and(|a| sftp::is_dir_mode(&a)) {
                    let name = paths::base_name(&dir).to_string();
                    plan.note(Dir::Copy, Path::new(""), &dir, name, Kind::Failed, format!("Could not create folder: {}", e.message));
                }
            }
        }
        self.enqueue(plan);
        Ok(())
    }

    pub(super) async fn copy(self: &Arc<Self>, dest: &Sftp, id: u64, item: &Item) -> std::result::Result<(), Failure> {
        let from = item.from.as_ref().ok_or(Failure::Stopped)?;
        /* Taken before the channels are asked for: an end in between is not missed. */
        let here = (self.options.here.cut)();
        let (source, there) = (self.options.source)(from.tab.clone()).await.map_err(Failure::Other)?;
        let lost = |server: &str| Failure::Other(format!("The connection to {server} was lost"));
        let mut read = None;
        let mut written = None;
        let mut part = None;
        /* A side that is gone might never answer, so nothing waits for what was asked of it. */
        let outcome = tokio::select! {
            biased;
            _ = there.cancelled() => Err(lost(&from.server)),
            _ = here.cancelled() => Err(lost(&self.options.here.name)),
            outcome = self.copy_into(&source, dest, id, item, from, &mut read, &mut written, &mut part) => outcome,
        };
        /* The end of a connection can be told by an error before the notice of it arrives. */
        if matches!(outcome, Err(Failure::Other(_))) {
            tokio::select! {
                _ = there.cancelled() => {}
                _ = here.cancelled() => {}
                _ = tokio::time::sleep(NOTICE) => {}
            }
        }
        let gone = |cut: &CancellationToken| cut.is_cancelled();
        let outcome = match outcome {
            Err(Failure::Stopped) => Err(Failure::Stopped),
            Err(_) if gone(&there) => Err(lost(&from.server)),
            Err(_) if gone(&here) || self.lost_now(id) => Err(lost(&self.options.here.name)),
            other => other,
        };
        /* Not waited for: a source that has stopped answering holds nothing up. */
        if let Some(handle) = read.filter(|_| !gone(&there)) {
            tokio::spawn(async move {
                let _ = source.close(&handle).await;
            });
        }
        if outcome.is_err() && !gone(&here) && !self.lost_now(id) {
            let tidy = async {
                if let Some(handle) = &written {
                    let _ = dest.close(handle).await;
                }
                if let Some(part) = &part {
                    if dest.unlink(part).await.is_ok() {
                        self.with(id, |j| j.part_remote = None);
                    }
                }
            };
            let _ = tokio::time::timeout(STOP_WAIT, tidy).await;
        }
        outcome
    }

    #[allow(clippy::too_many_arguments)]
    async fn copy_into(
        self: &Arc<Self>,
        source: &Sftp,
        dest: &Sftp,
        id: u64,
        item: &Item,
        from: &Origin,
        read: &mut Option<sftp::Handle>,
        written: &mut Option<sftp::Handle>,
        part: &mut Option<String>,
    ) -> std::result::Result<(), Failure> {
        let reading = |f: Fail| {
            let message = if f.message == CHANGED { f.message } else { format!("Reading from {} failed: {}", from.server, f.message) };
            Failure::Other(message)
        };
        let writing = |f: Fail| {
            let why = reason(&Failure::Server(f), Dir::Up);
            Failure::Other(format!("Writing to {} failed: {why}", self.options.here.name))
        };
        let origin = source.open_read(&from.path).await.map_err(reading)?;
        *read = Some(origin.clone());
        let attrs = source.fstat(&origin).await.map_err(reading)?;
        let size = attrs.size.unwrap_or(0);
        let (old, overwrite) = self
            .with(id, |j| {
                j.item.size = size;
                (j.part_remote.take(), j.overwrite)
            })
            .ok_or(Failure::Stopped)?;
        if let Some(old) = old {
            let _ = dest.unlink(&old).await;
        }
        /*
         * Never written into the file that is there, not even to replace it: the destination
         * could be the source under another name or address, and emptying it would lose it.
         */
        let mut target = item.remote.clone();
        let mut mode = attrs.permissions.map(|m| m & 0o777);
        match dest.exists(&target).await.map_err(writing)? {
            Some(_) if !overwrite => return Err(Failure::Other(EXISTS.into())),
            Some(existing) => {
                /* A link keeps pointing where it did: what it points to is replaced. */
                if sftp::is_link_mode(&existing) {
                    target = dest.realpath(&target).await.map_err(writing)?;
                }
                mode = dest.stat(&target).await.map_err(writing)?.permissions.map(|m| m & 0o777);
            }
            None => {}
        }
        let temporary = free_remote_part(dest, &target).await?;
        if self.gate(id) == Gate::Stop {
            return Err(Failure::Stopped);
        }
        let opened = dest.open_write(&temporary, true, mode).await.map_err(writing)?;
        *written = Some(opened.clone());
        *part = Some(temporary.clone());
        let wake = self
            .with(id, |j| {
                j.part_remote = part.clone();
                j.wake.clone()
            })
            .ok_or(Failure::Stopped)?;
        let (queue, origin_ref, opened_ref) = (self, &origin, &opened);
        pipeline(
            size,
            || queue.gate(id),
            &wake,
            || queue.parked(id),
            |position, length| async move {
                let data = source.read_exact(origin_ref, position, length, CHANGED).await.map_err(reading)?;
                dest.write(opened_ref, position, data).await.map_err(writing)?;
                queue.progress(id, length);
                Ok::<_, Failure>(())
            },
        )
        .await
        .map_err(ended)?;
        if let Some(mode) = mode {
            let _ = dest.set_open_attrs(&opened, change(Some(mode), None)).await;
        }
        if (self.options.keep_dates)() {
            if let Some(mtime) = attrs.mtime {
                let _ = dest.set_open_attrs(&opened, change(None, Some((attrs.atime.unwrap_or(mtime), mtime)))).await;
            }
        }
        dest.close(&opened).await.map_err(writing)?;
        *written = None;
        let arrived = dest.stat(&temporary).await.map_err(writing)?.size.unwrap_or(0);
        let after = source.fstat(&origin).await.map_err(reading)?.size.unwrap_or(0);
        if arrived != size || after != size {
            return Err(Failure::Other("Size check failed: the copy does not match the source".into()));
        }
        if !overwrite {
            /* The plain rename does not replace what has appeared meanwhile. */
            dest.rename(&temporary, &target).await.map_err(writing)?;
        } else if let Err(e) = dest.replace(&temporary, &target).await {
            if e.code != Code::Unsupported {
                return Err(writing(e));
            }
            /* The copy is complete: a server without that operation loses the old file first. */
            let _ = dest.unlink(&target).await;
            dest.rename(&temporary, &target).await.map_err(writing)?;
        }
        *part = None;
        Ok(())
    }
}
