// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Blocks of local files, and their dates and mode bits.

use std::fs::{File, Metadata};
use std::io;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

fn read_at(file: &File, buffer: &mut [u8], offset: u64) -> io::Result<usize> {
    #[cfg(unix)]
    return std::os::unix::fs::FileExt::read_at(file, buffer, offset);
    #[cfg(windows)]
    return std::os::windows::fs::FileExt::seek_read(file, buffer, offset);
}

fn write_at(file: &File, data: &[u8], offset: u64) -> io::Result<usize> {
    #[cfg(unix)]
    return std::os::unix::fs::FileExt::write_at(file, data, offset);
    #[cfg(windows)]
    return std::os::windows::fs::FileExt::seek_write(file, data, offset);
}

/// Work that may wait on a slow or network disk, away from the threads that serve the window.
pub async fn away<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
    match tokio::task::spawn_blocking(work).await {
        Ok(value) => value,
        Err(e) => std::panic::resume_unwind(e.into_panic()),
    }
}

/// Up to `length` bytes from `offset`; fewer only at the end of the file.
pub async fn read_block(file: &Arc<File>, offset: u64, length: usize) -> io::Result<Vec<u8>> {
    let file = file.clone();
    away(move || {
        let mut out = vec![0; length];
        let mut got = 0;
        while got < length {
            match read_at(&file, &mut out[got..], offset + got as u64) {
                Ok(0) => break,
                Ok(n) => got += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
        out.truncate(got);
        Ok(out)
    })
    .await
}

pub async fn write_block(file: &Arc<File>, offset: u64, data: Vec<u8>) -> io::Result<()> {
    let file = file.clone();
    away(move || {
        let mut done = 0;
        while done < data.len() {
            match write_at(&file, &data[done..], offset + done as u64) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => done += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    })
    .await
}

/// Seconds since 1970, rounded down.
pub fn seconds(time: io::Result<SystemTime>) -> i64 {
    match time {
        Ok(t) => match t.duration_since(UNIX_EPOCH) {
            Ok(d) => d.as_secs() as i64,
            Err(e) => -(e.duration().as_secs_f64().ceil() as i64),
        },
        Err(_) => 0,
    }
}

pub fn modified(m: &Metadata) -> i64 {
    seconds(m.modified())
}

/// The permission bits of a file; Windows has none to give.
pub fn mode(m: &Metadata) -> Option<u32> {
    #[cfg(unix)]
    return Some(std::os::unix::fs::PermissionsExt::mode(&m.permissions()));
    #[cfg(windows)]
    {
        let _ = m;
        None
    }
}

/// Options for a new file that only this user can read, never executable.
pub fn private(options: &mut std::fs::OpenOptions) -> &mut std::fs::OpenOptions {
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(options, 0o600);
    options
}

pub fn private_folder(path: &std::path::Path) -> io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

/// The words for a failure of the local disk.
pub fn reason(e: &io::Error) -> String {
    match e.kind() {
        io::ErrorKind::StorageFull => "Disk full".into(),
        io::ErrorKind::PermissionDenied => "Permission denied".into(),
        io::ErrorKind::NotFound => "File or folder not found".into(),
        io::ErrorKind::IsADirectory => "A folder has this name".into(),
        _ => e.to_string(),
    }
}

/// `YYYYMMDD-HHMMSS` in the time of this computer.
#[cfg(unix)]
pub fn local_stamp(time: std::time::SystemTime) -> String {
    let secs = time.duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs() as libc::time_t;
    // SAFETY: both pointers are to live values of the right types.
    let mut t: libc::tm = unsafe { std::mem::zeroed() };
    unsafe { libc::localtime_r(&secs, &mut t) };
    format!("{:04}{:02}{:02}-{:02}{:02}{:02}", t.tm_year + 1900, t.tm_mon + 1, t.tm_mday, t.tm_hour, t.tm_min, t.tm_sec)
}

/// `YYYYMMDD-HHMMSS` in the time of this computer.
#[cfg(windows)]
pub fn local_stamp(_now: std::time::SystemTime) -> String {
    // SAFETY: GetLocalTime only fills the structure it is given.
    let mut t = unsafe { std::mem::zeroed() };
    unsafe { windows_sys::Win32::System::SystemInformation::GetLocalTime(&mut t) };
    format!("{:04}{:02}{:02}-{:02}{:02}{:02}", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond)
}
