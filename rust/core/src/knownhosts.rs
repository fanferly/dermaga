// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The prototype's own list of server keys, trusted on first use.

use crate::Result;
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, PartialEq)]
pub struct HostKey {
    pub r#type: String,
    pub fingerprint: String,
}

pub struct KnownHosts {
    file: PathBuf,
    entries: std::sync::Mutex<BTreeMap<String, HostKey>>,
}

fn id(host: &str, port: u16) -> String {
    format!("{}:{port}", host.to_lowercase())
}

/// Writes a whole file beside the target and renames it over, so that it is never half there.
pub fn write_atomic(file: &Path, data: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = file.with_extension(format!("tmp{}", std::process::id()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut out = options.open(&tmp)?;
    out.write_all(data)?;
    out.sync_all()?;
    drop(out);
    std::fs::rename(&tmp, file)
}

impl KnownHosts {
    /// A file that cannot be read or understood stops connections rather than forgetting keys.
    pub fn open(file: PathBuf) -> Result<Self> {
        let entries = match std::fs::read(&file) {
            Ok(data) => serde_json::from_slice(&data).map_err(|e| format!("The list of known hosts is damaged: {e}"))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => return Err(format!("The list of known hosts cannot be read: {e}")),
        };
        Ok(Self { file, entries: std::sync::Mutex::new(entries) })
    }

    pub fn get(&self, host: &str, port: u16) -> Option<HostKey> {
        self.entries.lock().unwrap().get(&id(host, port)).cloned()
    }

    pub fn set(&self, host: &str, port: u16, key: HostKey) -> Result<()> {
        let mut entries = self.entries.lock().unwrap();
        entries.insert(id(host, port), key);
        let data = serde_json::to_vec_pretty(&*entries).map_err(|e| e.to_string())?;
        write_atomic(&self.file, &data).map_err(|e| format!("The host key could not be saved: {e}"))
    }
}
