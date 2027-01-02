// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Looking at the files of a server, as `src/core/files.js`: nothing here changes them.

use crate::ssh::{server_text, Connection, Files};
use crate::{paths, Result};
use russh_sftp::client::error::Error;
use russh_sftp::client::RawSftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use serde_json::{json, Map, Value};
use std::sync::{Arc, LazyLock};
use tokio::task::JoinSet;

/// More entries than this are not read.
pub const MAX_ENTRIES: usize = 100_000;
/// A folder with more than this is not worked through: an answer could go on for ever.
const MAX_WALK: usize = 1_000_000;
const REQUEST_SECONDS: u64 = 60;
const AT_ONCE: usize = 32;
const S_IFMT: u32 = 0o170000;

fn explain(e: Error) -> String {
    match e {
        Error::Status(s) => match s.status_code {
            StatusCode::NoSuchFile => "No such file or folder".into(),
            StatusCode::PermissionDenied => "Permission denied".into(),
            StatusCode::Failure => "The server reported a failure".into(),
            StatusCode::OpUnsupported => "The server does not support this operation".into(),
            _ => server_text(&s.error_message, 200),
        },
        other => server_text(&other.to_string(), 200),
    }
}

/// What a server said no with.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Code {
    NoFile,
    Denied,
    Failure,
    Unsupported,
    Other,
}

#[derive(Debug, Clone)]
pub struct Fail {
    pub code: Code,
    pub message: String,
}

impl From<Fail> for String {
    fn from(f: Fail) -> String {
        f.message
    }
}

impl From<Error> for Fail {
    fn from(e: Error) -> Fail {
        let code = match &e {
            Error::Status(s) => match s.status_code {
                StatusCode::NoSuchFile => Code::NoFile,
                StatusCode::PermissionDenied => Code::Denied,
                StatusCode::Failure => Code::Failure,
                StatusCode::OpUnsupported => Code::Unsupported,
                _ => Code::Other,
            },
            _ => Code::Other,
        };
        Fail { code, message: explain(e) }
    }
}

pub type Handle = russh_sftp::protocol::SftpHandle;
pub type Attrs = FileAttributes;

pub fn is_dir_mode(a: &Attrs) -> bool {
    is_dir(a)
}

pub fn is_link_mode(a: &Attrs) -> bool {
    is_link(a)
}

pub fn is_file_mode(a: &Attrs) -> bool {
    a.permissions.is_some_and(|m| m & S_IFMT == 0o100000)
}

/// Attributes that change only what is named.
pub fn change(mode: Option<u32>, times: Option<(u32, u32)>) -> Attrs {
    Attrs { permissions: mode, atime: times.map(|t| t.0), mtime: times.map(|t| t.1), ..Attrs::default() }
}

#[derive(Clone)]
pub struct Sftp {
    raw: Arc<RawSftpSession>,
    /* The server said it has "posix-rename@openssh.com". */
    replaces: bool,
}

fn is_dir(attrs: &FileAttributes) -> bool {
    attrs.permissions.is_some_and(|m| m & S_IFMT == 0o040000)
}

fn is_link(attrs: &FileAttributes) -> bool {
    attrs.permissions.is_some_and(|m| m & S_IFMT == 0o120000)
}

/// A plain entry name: nothing that could point elsewhere.
fn is_entry_name(name: &str) -> bool {
    !matches!(name, "" | "." | "..") && !name.contains(['/', '\0'])
}

fn join(dir: &str, name: &str) -> String {
    format!("{}{name}", if dir.ends_with('/') { dir.to_string() } else { format!("{dir}/") })
}

/// Owner and group names from the "ls -l" line sent with each entry. Its form is not fixed, so
/// it counts only when the size and the name in it are the ones of the entry.
fn owners(longname: &str, name: &str, size: u64) -> Option<(String, String)> {
    static LINE: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"(?s)^[-bcdlps][-rwxsStT]{9}[.+@]? +\d+ +(\S+) +(\S+) +(\d+) +(\S.*)$").expect("a pattern"));
    static OWNER: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"^[\p{L}\p{N}_][\p{L}\p{N}_.@$\\-]{0,63}$").expect("a pattern"));
    if crate::js::len(longname) > 1000 {
        return None;
    }
    let m = LINE.captures(longname)?;
    if m[3].parse::<u64>().ok()? != size || !m[4].ends_with(&format!(" {name}")) {
        return None;
    }
    (OWNER.is_match(&m[1]) && OWNER.is_match(&m[2])).then(|| (m[1].to_string(), m[2].to_string()))
}

impl Sftp {
    pub async fn open(connection: &Connection) -> Result<Sftp> {
        let fail = |e: String| format!("File access (SFTP) is not available: {e}");
        /* Said however this ends, also when nobody waits for it any more. */
        struct Tried<'a>(&'a Connection);
        impl Drop for Tried<'_> {
            fn drop(&mut self) {
                self.0.files.send_replace(Files::Tried);
            }
        }
        connection.files.send_if_modified(|state| {
            let first = *state == Files::NotAsked;
            if first {
                *state = Files::Opening;
            }
            first
        });
        let _tried = Tried(connection);
        let start = async {
            let channel = connection.handle.channel_open_session().await.map_err(|e| fail(server_text(&e.to_string(), 200)))?;
            channel.request_subsystem(true, "sftp").await.map_err(|e| fail(server_text(&e.to_string(), 200)))?;
            let raw = RawSftpSession::new(channel.into_stream());
            raw.set_timeout(REQUEST_SECONDS);
            let version = raw.init().await.map_err(|e| fail(explain(e)))?;
            let replaces = version.extensions.contains_key("posix-rename@openssh.com");
            Ok(Sftp { raw: Arc::new(raw), replaces })
        };
        tokio::time::timeout(std::time::Duration::from_secs(20), start)
            .await
            .map_err(|_| "The server did not answer the file transfer request".to_string())?
    }

    pub async fn lstat(&self, path: &str) -> std::result::Result<Attrs, Fail> {
        Ok(self.raw.lstat(path).await?.attrs)
    }

    pub async fn stat(&self, path: &str) -> std::result::Result<Attrs, Fail> {
        Ok(self.raw.stat(path).await?.attrs)
    }

    /// `lstat`, and nothing when there is nothing.
    pub async fn exists(&self, path: &str) -> std::result::Result<Option<Attrs>, Fail> {
        match self.lstat(path).await {
            Ok(a) => Ok(Some(a)),
            Err(e) if e.code == Code::NoFile => Ok(None),
            Err(e) => Err(e),
        }
    }

    pub async fn fstat(&self, handle: &Handle) -> std::result::Result<Attrs, Fail> {
        Ok(self.raw.fstat(handle.clone()).await?.attrs)
    }

    async fn open_with(&self, path: &str, flags: OpenFlags, mode: Option<u32>) -> std::result::Result<Handle, Fail> {
        Ok(self.raw.open(path, flags, change(mode, None)).await?.handle)
    }

    pub async fn open_read(&self, path: &str) -> std::result::Result<Handle, Fail> {
        self.open_with(path, OpenFlags::READ, None).await
    }

    /// `fresh` refuses an existing file; otherwise it is emptied and keeps owner and mode.
    pub async fn open_write(&self, path: &str, fresh: bool, mode: Option<u32>) -> std::result::Result<Handle, Fail> {
        let how = if fresh { OpenFlags::EXCLUDE } else { OpenFlags::TRUNCATE };
        self.open_with(path, OpenFlags::WRITE | OpenFlags::CREATE | how, mode).await
    }

    pub async fn close(&self, handle: &Handle) -> std::result::Result<(), Fail> {
        self.raw.close(handle.clone()).await?;
        Ok(())
    }

    /// Some bytes from `offset`, at most `len`; none at the end of the file.
    pub async fn read_some(&self, handle: &Handle, offset: u64, len: u32) -> std::result::Result<Vec<u8>, Fail> {
        match self.raw.read(handle.clone(), offset, len).await {
            Ok(data) => Ok(data.data.to_vec()),
            Err(Error::Status(s)) if s.status_code == StatusCode::Eof => Ok(Vec::new()),
            Err(e) => Err(e.into()),
        }
    }

    /// Exactly `len` bytes, or `changed` when the file has become shorter.
    pub async fn read_exact(&self, handle: &Handle, offset: u64, len: usize, changed: &str) -> std::result::Result<Vec<u8>, Fail> {
        let mut out = Vec::with_capacity(len);
        while out.len() < len {
            let more = self.read_some(handle, offset + out.len() as u64, (len - out.len()) as u32).await?;
            if more.is_empty() {
                return Err(Fail { code: Code::Other, message: changed.into() });
            }
            out.extend_from_slice(&more[..more.len().min(len - out.len())]);
        }
        Ok(out)
    }

    pub async fn write(&self, handle: &Handle, offset: u64, data: Vec<u8>) -> std::result::Result<(), Fail> {
        self.raw.write(handle.clone(), offset, data).await?;
        Ok(())
    }

    pub async fn set_attrs(&self, path: &str, attrs: Attrs) -> std::result::Result<(), Fail> {
        self.raw.setstat(path, attrs).await?;
        Ok(())
    }

    pub async fn set_open_attrs(&self, handle: &Handle, attrs: Attrs) -> std::result::Result<(), Fail> {
        self.raw.fsetstat(handle.clone(), attrs).await?;
        Ok(())
    }

    pub async fn mkdir(&self, path: &str) -> std::result::Result<(), Fail> {
        self.raw.mkdir(path, Attrs::default()).await?;
        Ok(())
    }

    pub async fn rmdir(&self, path: &str) -> std::result::Result<(), Fail> {
        self.raw.rmdir(path).await?;
        Ok(())
    }

    pub async fn unlink(&self, path: &str) -> std::result::Result<(), Fail> {
        self.raw.remove(path).await?;
        Ok(())
    }

    /// The plain rename, which does not replace.
    pub async fn rename(&self, from: &str, to: &str) -> std::result::Result<(), Fail> {
        self.raw.rename(from, to).await?;
        Ok(())
    }

    /// The rename that replaces; `Unsupported` where the server has none.
    pub async fn replace(&self, from: &str, to: &str) -> std::result::Result<(), Fail> {
        if !self.replaces {
            return Err(Fail { code: Code::Unsupported, message: "The server does not support this operation".into() });
        }
        self.raw.posix_rename(from, to).await?;
        Ok(())
    }

    pub async fn readlink(&self, path: &str) -> std::result::Result<String, Fail> {
        let name = self.raw.readlink(path).await?;
        Ok(name.files.first().map(|f| f.filename.to_string_lossy().into_owned()).unwrap_or_default())
    }

    pub async fn realpath(&self, path: &str) -> std::result::Result<String, Fail> {
        let name = self.raw.realpath(path).await?;
        match name.files.first() {
            Some(first) => Ok(first.filename.to_string_lossy().into_owned()),
            None => Err(Fail { code: Code::Other, message: "The server did not say where the folder is".into() }),
        }
    }

    /// The names in a folder with what came with them; only plain names.
    pub async fn read_dir(&self, dir: &str) -> std::result::Result<Vec<(String, String, Attrs)>, Fail> {
        let handle = self.raw.opendir(dir).await?.handle;
        let mut out = Vec::new();
        let failure = loop {
            match self.raw.readdir(handle.clone()).await {
                Ok(batch) if batch.files.is_empty() => break None,
                Ok(batch) => {
                    for file in batch.files {
                        let name = file.filename.to_string_lossy().into_owned();
                        if is_entry_name(&name) && out.len() < MAX_WALK {
                            out.push((name, file.longname, file.attrs));
                        }
                    }
                    if out.len() >= MAX_WALK {
                        break Some(Fail { code: Code::Other, message: "The folder has too many entries".into() });
                    }
                }
                Err(Error::Status(s)) if s.status_code == StatusCode::Eof => break None,
                Err(e) => break Some(e.into()),
            }
        };
        let _ = self.raw.close(handle).await;
        match failure {
            Some(e) => Err(e),
            None => Ok(out),
        }
    }

    /// Whether the channel still answers.
    pub async fn alive(&self) -> bool {
        self.raw.realpath(".").await.is_ok()
    }

    async fn real_path(&self, path: &str) -> Result<String> {
        let name = self.raw.realpath(path).await.map_err(explain)?;
        let first = name.files.first().ok_or("The server did not say where the folder is")?;
        Ok(first.filename.to_string_lossy().into_owned())
    }

    /// The folder `path` means: absolute paths are kept as written, so a linked folder keeps
    /// its own name; "~" is the home folder.
    pub async fn resolve_dir(&self, path: &str) -> Result<String> {
        let mut path = path.to_string();
        if path == "~" || path.starts_with("~/") {
            let home = self.real_path(".").await?;
            path = paths::normalize(&join(&home, path.get(2..).unwrap_or("")));
        }
        let mut real =
            if path.starts_with('/') { paths::normalize(&path) } else { self.real_path(if path.is_empty() { "." } else { &path }).await? };
        while real.len() > 1 && real.ends_with('/') {
            real.pop();
        }
        if !is_dir(&self.raw.stat(real.as_str()).await.map_err(explain)?.attrs) {
            return Err("Not a folder".into());
        }
        Ok(real)
    }

    /// The entries of a folder. `links`: also read where each link points.
    pub async fn list(&self, dir: &str, links: bool) -> Result<Vec<Value>> {
        let handle = self.raw.opendir(dir).await.map_err(explain)?.handle;
        let mut entries: Vec<Map<String, Value>> = Vec::new();
        let mut link_at = Vec::new();
        let failure = loop {
            match self.raw.readdir(handle.clone()).await {
                /* An answer without entries would be asked for again for ever. */
                Ok(batch) if batch.files.is_empty() => break None,
                Ok(batch) => {
                    for file in batch.files {
                        let name = file.filename.to_string_lossy().into_owned();
                        if !is_entry_name(&name) || entries.len() >= MAX_ENTRIES {
                            continue;
                        }
                        let a = &file.attrs;
                        let size = a.size.unwrap_or(0);
                        let kind = if is_dir(a) {
                            "dir"
                        } else if is_link(a) {
                            "link"
                        } else {
                            "file"
                        };
                        let Value::Object(mut entry) = json!({
                            "name": name, "size": size, "mtime": a.mtime.unwrap_or(0), "mode": a.permissions.unwrap_or(0),
                            "uid": a.uid, "gid": a.gid, "type": kind,
                        }) else {
                            continue;
                        };
                        if let Some((owner, group)) = owners(&file.longname, &name, size) {
                            entry.insert("owner".into(), owner.into());
                            entry.insert("group".into(), group.into());
                        }
                        if kind == "link" {
                            link_at.push((entries.len(), join(dir, &name)));
                        }
                        entries.push(entry);
                    }
                    if entries.len() >= MAX_ENTRIES {
                        break None;
                    }
                }
                Err(Error::Status(s)) if s.status_code == StatusCode::Eof => break None,
                Err(e) => break Some(explain(e)),
            }
        };
        let _ = self.raw.close(handle).await;
        if let Some(e) = failure {
            return Err(e);
        }

        let mut waiting = link_at.into_iter();
        let mut running = JoinSet::new();
        loop {
            while running.len() < AT_ONCE {
                let Some((at, path)) = waiting.next() else { break };
                let raw = self.raw.clone();
                running.spawn(async move {
                    let target = match links {
                        true => Some(
                            raw.readlink(path.as_str())
                                .await
                                .ok()
                                .and_then(|n| n.files.first().map(|f| f.filename.to_string_lossy().into_owned())),
                        ),
                        false => None,
                    };
                    (at, target, raw.stat(path.as_str()).await.ok().map(|a| a.attrs))
                });
            }
            let Some(done) = running.join_next().await else { break };
            let Ok((at, link, stat)) = done else { continue };
            let entry = &mut entries[at];
            if let Some(link) = link {
                entry.insert("link".into(), link.unwrap_or_default().into());
            }
            match stat {
                Some(target) => {
                    entry.insert("targetDir".into(), is_dir(&target).into());
                    if !is_dir(&target) {
                        entry.insert("size".into(), target.size.unwrap_or(0).into());
                    }
                }
                None => {
                    entry.insert("broken".into(), true.into());
                }
            }
        }
        Ok(entries.into_iter().map(Value::Object).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::owners;

    #[test]
    fn owner_names_count_only_when_the_line_fits() {
        let line = "-rw-r--r--    1 demo     staff          12 Jan  1 10:00 a b";
        assert_eq!(owners(line, "a b", 12), Some(("demo".into(), "staff".into())));
        assert_eq!(owners(line, "a b", 13), None);
        assert_eq!(owners(line, "other", 12), None);
        assert_eq!(owners("drwx", "a", 1), None);
    }
}
