// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! One file up or down, like the Electron version: up to 32 blocks of 32 KiB at a time into a
//! ".part" file, a size check, then a rename.

use crate::sftp::{explain, is_eof, Sftp};
use crate::Result;
use futures::stream::{FuturesUnordered, StreamExt};
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use std::collections::VecDeque;
use std::fs::{File, OpenOptions};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

pub const CHUNK: u64 = 32 * 1024;
pub const PARALLEL: usize = 32;
const UPDATE: Duration = Duration::from_millis(200);
const SPEED_WINDOW: Duration = Duration::from_secs(3);
pub const CANCELLED: &str = "Cancelled";

#[derive(Clone, Copy, serde::Serialize)]
pub struct Progress {
    pub done: u64,
    pub size: u64,
    /// Bytes per second over about the last three seconds.
    pub speed: f64,
}

struct Meter<'a> {
    report: &'a mut (dyn FnMut(Progress) + Send),
    samples: VecDeque<(Instant, u64)>,
    told: Instant,
    done: u64,
    size: u64,
}

impl<'a> Meter<'a> {
    fn new(size: u64, report: &'a mut (dyn FnMut(Progress) + Send)) -> Self {
        let now = Instant::now();
        let mut meter = Meter { report, samples: VecDeque::from([(now, 0)]), told: now, done: 0, size };
        meter.tell(now);
        meter
    }

    fn add(&mut self, bytes: u64) {
        self.done += bytes;
        let now = Instant::now();
        if now - self.told >= UPDATE {
            self.tell(now);
        }
    }

    fn tell(&mut self, now: Instant) {
        self.told = now;
        while self.samples.len() > 1 && now - self.samples[1].0 >= SPEED_WINDOW {
            self.samples.pop_front();
        }
        self.samples.push_back((now, self.done));
        let (since, had) = self.samples[0];
        let speed = (self.done - had) as f64 / (now - since).as_secs_f64().max(0.2);
        (self.report)(Progress { done: self.done, size: self.size, speed });
    }
}

/// Keeps up to `PARALLEL` blocks under way until the end. After a failure or a cancel no more
/// are asked for, and those under way are waited for.
async fn pipeline<F, Fut>(size: u64, stop: &AtomicBool, meter: &mut Meter<'_>, block: F) -> Result<()>
where
    F: Fn(u64, usize) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    let mut offset = 0;
    let mut under_way = FuturesUnordered::new();
    let mut failure: Option<String> = None;
    loop {
        if stop.load(Ordering::SeqCst) {
            failure.get_or_insert_with(|| CANCELLED.into());
        }
        while failure.is_none() && under_way.len() < PARALLEL && offset < size {
            let length = CHUNK.min(size - offset) as usize;
            let work = block(offset, length);
            under_way.push(async move { work.await.map(|_| length as u64) });
            offset += length as u64;
        }
        match under_way.next().await {
            Some(Ok(bytes)) => meter.add(bytes),
            Some(Err(e)) => {
                failure.get_or_insert(e);
            }
            None => break,
        }
    }
    meter.tell(Instant::now());
    failure.map_or(Ok(()), Err)
}

#[cfg(unix)]
fn read_at(file: &File, buffer: &mut [u8], offset: u64) -> std::io::Result<()> {
    std::os::unix::fs::FileExt::read_exact_at(file, buffer, offset)
}

#[cfg(unix)]
fn write_at(file: &File, data: &[u8], offset: u64) -> std::io::Result<()> {
    std::os::unix::fs::FileExt::write_all_at(file, data, offset)
}

#[cfg(windows)]
fn read_at(file: &File, mut buffer: &mut [u8], mut offset: u64) -> std::io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !buffer.is_empty() {
        let n = file.seek_read(buffer, offset)?;
        if n == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        let rest = buffer;
        buffer = &mut rest[n..];
        offset += n as u64;
    }
    Ok(())
}

#[cfg(windows)]
fn write_at(file: &File, mut data: &[u8], mut offset: u64) -> std::io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !data.is_empty() {
        let n = file.seek_write(data, offset)?;
        if n == 0 {
            return Err(std::io::ErrorKind::WriteZero.into());
        }
        data = &data[n..];
        offset += n as u64;
    }
    Ok(())
}

fn local(e: std::io::Error) -> String {
    match e.kind() {
        std::io::ErrorKind::PermissionDenied => "Permission denied".into(),
        std::io::ErrorKind::NotFound => "File or folder not found".into(),
        std::io::ErrorKind::StorageFull => "Disk full".into(),
        std::io::ErrorKind::UnexpectedEof => "The local file changed during the transfer".into(),
        _ => e.to_string(),
    }
}

fn part_name(path: &str, i: u32) -> String {
    if i == 0 {
        format!("{path}.part")
    } else {
        format!("{path}.part{i}")
    }
}

/// A new temporary file beside the target; never one that was already there.
fn new_part(target: &Path) -> Result<(PathBuf, File)> {
    for i in 0..100 {
        let mut name = target.as_os_str().to_os_string();
        name.push(part_name("", i));
        let path = PathBuf::from(name);
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(local(e)),
        }
    }
    Err("Could not create a temporary file".into())
}

/// `replace` is set when the save dialog has already asked about an existing file.
pub async fn download(
    sftp: &Sftp,
    remote: &str,
    target: &Path,
    replace: bool,
    stop: &AtomicBool,
    report: &mut (dyn FnMut(Progress) + Send),
) -> Result<()> {
    let attrs = sftp.raw.stat(remote).await.map_err(explain)?.attrs;
    if attrs.permissions.map(|p| p & 0o170000) != Some(0o100000) {
        return Err("Not a regular file".into());
    }
    let handle = sftp.raw.open(remote, OpenFlags::READ, FileAttributes::empty()).await.map_err(explain)?.handle;
    let result = download_open(sftp, &handle, target, replace, stop, report).await;
    let _ = sftp.raw.close(handle).await;
    result
}

async fn download_open(
    sftp: &Sftp,
    handle: &russh_sftp::protocol::SftpHandle,
    target: &Path,
    replace: bool,
    stop: &AtomicBool,
    report: &mut (dyn FnMut(Progress) + Send),
) -> Result<()> {
    let size_now = || async { Ok::<_, String>(sftp.raw.fstat(handle.clone()).await.map_err(explain)?.attrs.size.unwrap_or(0)) };
    let size = size_now().await?;
    if !replace && target.symlink_metadata().is_ok() {
        return Err("A file with this name already exists".into());
    }
    let (part, file) = new_part(target)?;
    let file = &file;
    let mut meter = Meter::new(size, report);
    let mut result = pipeline(size, stop, &mut meter, |offset, length| async move {
        let mut got = 0;
        while got < length {
            let data = match sftp.raw.read(handle.clone(), offset + got as u64, (length - got) as u32).await {
                Ok(d) if !d.data.is_empty() && d.data.len() <= length - got => d.data,
                Ok(_) => return Err("The server sent a wrong amount of data".to_string()),
                Err(e) if is_eof(&e) => return Err("The file on the server changed during the transfer".into()),
                Err(e) => return Err(explain(e)),
            };
            write_at(file, &data, offset + got as u64).map_err(local)?;
            got += data.len();
        }
        Ok(())
    })
    .await;
    if result.is_ok() {
        result = async {
            /* The copy takes the date of its source; a disk that refuses does not fail it. */
            if let Some(mtime) = sftp.raw.fstat(handle.clone()).await.map_err(explain)?.attrs.mtime {
                let _ = file.set_modified(std::time::UNIX_EPOCH + Duration::from_secs(mtime.into()));
            }
            let written = file.metadata().map_err(local)?.len();
            if written != size || size_now().await? != size {
                return Err("Size check failed: the copy does not match the source".into());
            }
            if !replace && target.symlink_metadata().is_ok() {
                return Err("A file with this name appeared during the transfer".into());
            }
            std::fs::rename(&part, target).map_err(local)
        }
        .await;
    }
    if result.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    result
}

/// Never replaces a file that is on the server.
pub async fn upload(sftp: &Sftp, source: &Path, remote: &str, stop: &AtomicBool, report: &mut (dyn FnMut(Progress) + Send)) -> Result<()> {
    let file = File::open(source).map_err(local)?;
    let meta = file.metadata().map_err(local)?;
    if !meta.is_file() {
        return Err("Not a regular file".into());
    }
    let size = meta.len();
    if sftp.size_of(remote).await?.is_some() {
        return Err("A file with this name already exists on the server".into());
    }
    /* A new file takes the read, write and execute bits of the local one, never more. */
    let mut attrs = FileAttributes::empty();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        attrs.permissions = Some(meta.permissions().mode() & 0o777);
    }
    #[cfg(not(unix))]
    let _ = &mut attrs;
    let mut opened = None;
    for i in 0..100 {
        let part = part_name(remote, i);
        if sftp.size_of(&part).await?.is_some() {
            continue;
        }
        let flags = OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE;
        let handle = sftp.raw.open(part.as_str(), flags, attrs.clone()).await.map_err(explain)?.handle;
        opened = Some((part, handle));
        break;
    }
    let (part, handle) = opened.ok_or("Could not create a temporary file")?;
    let (file, open) = (&file, &handle);
    let mut meter = Meter::new(size, report);
    let mut result = pipeline(size, stop, &mut meter, |offset, length| async move {
        let mut buffer = vec![0; length];
        read_at(file, &mut buffer, offset).map_err(local)?;
        sftp.raw.write(open.clone(), offset, buffer).await.map(drop).map_err(explain)
    })
    .await;
    if let Ok(Ok(age)) = meta.modified().map(|m| m.duration_since(std::time::UNIX_EPOCH)) {
        let mut times = FileAttributes::empty();
        times.mtime = u32::try_from(age.as_secs()).ok();
        times.atime = times.mtime;
        if result.is_ok() && times.mtime.is_some() {
            let _ = sftp.raw.fsetstat(handle.clone(), times).await;
        }
    }
    let closed = sftp.raw.close(handle).await.map(drop).map_err(explain);
    if result.is_ok() {
        result = async {
            closed?;
            if sftp.size_of(&part).await? != Some(size) || file.metadata().map_err(local)?.len() != size {
                return Err("Size check failed: the copy does not match the source".into());
            }
            /* Plain SFTP rename refuses an existing target. */
            sftp.raw.rename(part.as_str(), remote).await.map(drop).map_err(explain)
        }
        .await;
    }
    if result.is_err() {
        let _ = sftp.raw.remove(part.as_str()).await;
    }
    result
}
