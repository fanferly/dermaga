// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The saved files: written whole or not at all, and never silently replaced when damaged.

use crate::js;
use crate::Result;
use serde_json::Value;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Where messages for the user go.
pub type Notify = Arc<dyn Fn(String) + Send + Sync>;

fn name(file: &Path) -> String {
    file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

fn with_suffix(file: &Path, suffix: &str) -> PathBuf {
    let mut out = file.as_os_str().to_owned();
    out.push(suffix);
    out.into()
}

/// `Ok(None)` when there is no file. A damaged one is copied aside and reported.
pub fn read_json(file: &Path, valid: impl Fn(&Value) -> bool, notify: &Notify) -> Result<Option<Value>> {
    let fail = |e: std::io::Error| format!("Cannot read {} ({})", name(file), e.kind());
    let data = match std::fs::read(file) {
        Ok(data) => data,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(fail(e)),
    };
    let text = String::from_utf8_lossy(&data);
    if let Ok(value) = serde_json::from_str::<Value>(text.strip_prefix('\u{feff}').unwrap_or(&text)) {
        if valid(&value) {
            return Ok(Some(value));
        }
    }
    let stamp = js::iso_time(std::time::SystemTime::now()).replace([':', '.'], "-");
    let backup = with_suffix(file, &format!(".broken-{stamp}"));
    std::fs::copy(file, &backup).map_err(fail)?;
    notify(format!(
        "{} was damaged and could not be read. A copy was saved as {} and the app started with an empty one.",
        name(file),
        name(&backup)
    ));
    Ok(None)
}

/// Writes beside the target and renames over it, readable by this user only.
pub fn write_atomic(file: &Path, data: &[u8]) -> Result<()> {
    let write = || -> std::io::Result<()> {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = with_suffix(file, ".tmp");
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut out = options.open(&tmp)?;
        out.write_all(data)?;
        out.sync_all()?;
        drop(out);
        std::fs::rename(&tmp, file)
    };
    write().map_err(|e| format!("Could not save {} ({})", name(file), e.kind()))
}

pub fn write_json(file: &Path, value: &Value) -> Result<()> {
    write_atomic(file, js::pretty(value).as_bytes())
}
