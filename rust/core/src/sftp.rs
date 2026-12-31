// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Looking at the files of a server, as `src/core/files.js`: nothing here changes them.

use crate::ssh::{server_text, Connection};
use crate::{paths, Result};
use russh_sftp::client::error::Error;
use russh_sftp::client::RawSftpSession;
use russh_sftp::protocol::{FileAttributes, StatusCode};
use serde_json::{json, Map, Value};
use std::sync::{Arc, LazyLock};
use tokio::task::JoinSet;

/// More entries than this are not read.
pub const MAX_ENTRIES: usize = 100_000;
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

#[derive(Clone)]
pub struct Sftp {
    raw: Arc<RawSftpSession>,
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
        let start = async {
            let channel = connection.handle.channel_open_session().await.map_err(|e| fail(server_text(&e.to_string(), 200)))?;
            channel.request_subsystem(true, "sftp").await.map_err(|e| fail(server_text(&e.to_string(), 200)))?;
            let raw = RawSftpSession::new(channel.into_stream());
            raw.set_timeout(REQUEST_SECONDS);
            raw.init().await.map_err(|e| fail(explain(e)))?;
            Ok(Sftp { raw: Arc::new(raw) })
        };
        tokio::time::timeout(std::time::Duration::from_secs(20), start)
            .await
            .map_err(|_| "The server did not answer the file transfer request".to_string())?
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
