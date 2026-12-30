// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! SFTP on the same connection: listing and the calls the transfers need.

use crate::validate::{self, server_text};
use crate::Result;
use russh_sftp::client::error::Error;
use russh_sftp::client::RawSftpSession;
use russh_sftp::protocol::{FileAttributes, StatusCode};
use std::sync::Arc;

pub const MAX_ENTRIES: usize = 100_000;
const REQUEST_SECONDS: u64 = 60;

#[derive(serde::Serialize, Clone)]
pub struct Entry {
    pub name: String,
    /// "dir", "link", "file" or "other".
    pub kind: &'static str,
    pub size: u64,
    pub mtime: u32,
    /// The name is not UTF-8, so it cannot be opened or copied here.
    pub unreadable: bool,
}

#[derive(serde::Serialize)]
pub struct Listing {
    pub path: String,
    pub entries: Vec<Entry>,
    pub truncated: bool,
}

pub fn explain(e: Error) -> String {
    match e {
        Error::Status(s) => match s.status_code {
            StatusCode::NoSuchFile => "File or folder not found".into(),
            StatusCode::PermissionDenied => "Permission denied".into(),
            StatusCode::Failure => "The server reported a failure".into(),
            _ => server_text(&s.error_message, 200),
        },
        other => server_text(&other.to_string(), 200),
    }
}

pub fn is_eof(e: &Error) -> bool {
    matches!(e, Error::Status(s) if s.status_code == StatusCode::Eof)
}

fn kind(attrs: &FileAttributes) -> &'static str {
    match attrs.permissions.map(|p| p & 0o170000) {
        Some(0o040000) => "dir",
        Some(0o120000) => "link",
        Some(0o100000) => "file",
        _ => "other",
    }
}

#[derive(Clone)]
pub struct Sftp {
    pub raw: Arc<RawSftpSession>,
}

impl Sftp {
    pub async fn start<S>(stream: S) -> Result<Self>
    where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    {
        let raw = RawSftpSession::new(stream);
        raw.set_timeout(REQUEST_SECONDS);
        raw.init().await.map_err(explain)?;
        Ok(Self { raw: Arc::new(raw) })
    }

    pub async fn home(&self) -> Result<String> {
        let name = self.raw.realpath(".").await.map_err(explain)?;
        let first = name.files.first().ok_or("The server did not say where home is")?;
        validate::remote_path(&first.filename.to_string_lossy())
    }

    pub async fn list(&self, path: &str) -> Result<Listing> {
        let path = validate::remote_path(path)?;
        let handle = self.raw.opendir(path.as_str()).await.map_err(explain)?.handle;
        let mut entries = Vec::new();
        let mut truncated = false;
        let mut failure = None;
        loop {
            match self.raw.readdir(handle.clone()).await {
                Ok(batch) => {
                    /* An empty answer that is not "end of folder" would repeat for ever. */
                    if batch.files.is_empty() {
                        break;
                    }
                    for file in batch.files {
                        let unreadable = std::str::from_utf8(&file.filename).is_err();
                        let name = file.filename.to_string_lossy().into_owned();
                        if name == "." || name == ".." {
                            continue;
                        }
                        /* A name with a slash could point anywhere. */
                        if name.contains(['/', '\0']) || name.is_empty() {
                            continue;
                        }
                        entries.push(Entry {
                            kind: kind(&file.attrs),
                            size: file.attrs.size.unwrap_or(0),
                            mtime: file.attrs.mtime.unwrap_or(0),
                            name,
                            unreadable,
                        });
                    }
                    if entries.len() >= MAX_ENTRIES {
                        entries.truncate(MAX_ENTRIES);
                        truncated = true;
                        break;
                    }
                }
                Err(e) if is_eof(&e) => break,
                Err(e) => {
                    failure = Some(explain(e));
                    break;
                }
            }
        }
        let _ = self.raw.close(handle).await;
        match failure {
            Some(e) => Err(e),
            None => Ok(Listing { path, entries, truncated }),
        }
    }

    /// The size of what is there, or `None` when nothing is.
    pub async fn size_of(&self, path: &str) -> Result<Option<u64>> {
        match self.raw.lstat(path).await {
            Ok(a) => Ok(Some(a.attrs.size.unwrap_or(0))),
            Err(Error::Status(s)) if s.status_code == StatusCode::NoSuchFile => Ok(None),
            Err(e) => Err(explain(e)),
        }
    }
}
