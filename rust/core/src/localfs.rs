// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! This computer as the page may see it, as `src/core/localfs.js`: list, new folder, rename,
//! Recycle Bin, properties and checksum. No file contents leave, and nothing is run.

use crate::disk::{self, away};
use crate::{paths, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

const DRIVE_TIMEOUT: Duration = Duration::from_millis(1500);
const CANNOT_OPEN: &str = "Only regular files can be edited";

/* Windows keeps "hidden" in an attribute; like the other program, these usual names count. */
pub fn is_hidden_name(name: &str, windows: bool, is_link: bool) -> bool {
    if name.starts_with('.') {
        return true;
    }
    if !windows {
        return false;
    }
    let n = name.to_lowercase();
    let usual = matches!(
        n.as_str(),
        "desktop.ini" | "thumbs.db" | "$recycle.bin" | "system volume information" | "pagefile.sys" | "hiberfil.sys" | "swapfile.sys"
    ) || n.starts_with("ntuser.");
    /* Links that Windows keeps in a user profile for old programs; they cannot be opened. */
    let legacy = matches!(
        n.as_str(),
        "application data"
            | "cookies"
            | "local settings"
            | "my documents"
            | "nethood"
            | "printhood"
            | "recent"
            | "sendto"
            | "start menu"
            | "templates"
    );
    usual || n == "appdata" || (is_link && legacy)
}

fn is_separator(c: char) -> bool {
    c == '/' || c == '\\'
}

/* `path.win32.normalize` for what has a drive or a share in front. */
fn win_normalize(value: &str) -> String {
    let value = value.replace('/', "\\");
    let (root, rest) = if let Some(after) = value.strip_prefix("\\\\") {
        let mut parts = after.split('\\').filter(|p| !p.is_empty());
        let host = parts.next().unwrap_or("");
        let share = parts.next().unwrap_or("");
        let rest: Vec<&str> = parts.collect();
        (format!("\\\\{host}\\{share}\\"), rest.join("\\"))
    } else {
        (format!("{}\\", &value[..2]), value[2..].to_string())
    };
    let mut kept: Vec<&str> = Vec::new();
    for part in rest.split('\\') {
        match part {
            "" | "." => {}
            ".." => {
                kept.pop();
            }
            other => kept.push(other),
        }
    }
    format!("{root}{}", kept.join("\\"))
}

/// An absolute, normalised local path. Device paths are always refused.
pub fn clean_path(input: &str, windows: bool) -> Result<String> {
    if input.is_empty() || crate::js::len(input) > 32000 {
        return Err("Invalid folder path".into());
    }
    if input.chars().any(|c| c < ' ') {
        return Err("The path contains control characters.".into());
    }
    if !windows {
        if !input.starts_with('/') {
            return Err("Enter a full path, starting with /.".into());
        }
        return Ok(paths::normalize(input));
    }
    let chars: Vec<char> = input.chars().take(4).collect();
    let device = chars.len() >= 3
        && is_separator(chars[0])
        && ((is_separator(chars[1]) && matches!(chars[2], '.' | '?') && chars.get(3).is_none_or(|&c| is_separator(c)))
            || (chars[1] == '?' && chars[2] == '?' && chars.get(3).is_some_and(|&c| is_separator(c))));
    if device {
        return Err("Device paths are not allowed.".into());
    }
    let mut value = input.to_string();
    let letter = |v: &str| v.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) && v.as_bytes().get(1) == Some(&b':');
    if value.len() == 2 && letter(&value) {
        value.push('\\');
    }
    let drive = letter(&value) && value[2..].starts_with(is_separator);
    let share = value.starts_with(is_separator)
        && value[1..].starts_with(is_separator)
        && value[2..].split(is_separator).filter(|p| !p.is_empty()).count() >= 2
        && !value[2..].starts_with(is_separator);
    if !drive && !share {
        return Err("Enter a full path, such as C:\\Folder.".into());
    }
    if if drive { value[2..].contains(':') } else { value.contains(':') } {
        return Err("The path is not valid.".into());
    }
    let mut out = win_normalize(&value);
    if out == "\\\\." || out.starts_with("\\\\.\\") || out == "\\\\?" || out.starts_with("\\\\?\\") {
        return Err("Device paths are not allowed.".into());
    }
    let root = win_root(&out).len();
    while out.len() > root && out.ends_with('\\') {
        out.pop();
    }
    Ok(out)
}

/* "C:\" or "\\host\share\". */
fn win_root(path: &str) -> &str {
    if let Some(after) = path.strip_prefix("\\\\") {
        let mut slashes = after.match_indices('\\').map(|(i, _)| i);
        let _ = slashes.next();
        return match slashes.next() {
            Some(end) => &path[..end + 3],
            None => path,
        };
    }
    path.get(..3).unwrap_or(path)
}

fn is_unc(path: &str) -> bool {
    let mut chars = path.chars();
    chars.next().is_some_and(is_separator) && chars.next().is_some_and(is_separator)
}

fn unc_share(path: &str) -> String {
    let parts: Vec<&str> = path.trim_start_matches('\\').split('\\').take(2).collect();
    parts.join("\\").to_lowercase()
}

/// A new name typed by the user.
pub fn clean_name(name: &str, windows: bool) -> Result<&str> {
    let length = crate::js::len(name);
    if !paths::is_entry_name(name) || length > 255 {
        return Err("This name is not allowed.".into());
    }
    if windows && paths::safe_local_name(name) != name {
        let long = length > 200 && !name.chars().any(|c| c < ' ' || "<>:\"/\\|?*".contains(c)) && !name.ends_with(['.', ' ']);
        if !long {
            return Err("Windows does not allow this name.".into());
        }
    }
    Ok(name)
}

/// An existing entry, taken from a listing: any name that cannot leave the folder.
pub fn entry_name(name: &str, windows: bool) -> Result<&str> {
    if !paths::is_entry_name(name) || (windows && name.contains(['\\', ':'])) {
        return Err("Invalid file name".into());
    }
    Ok(name)
}

fn explain(e: &io::Error, what: &str) -> String {
    let known = match e.kind() {
        io::ErrorKind::NotFound => "File or folder not found".to_string(),
        io::ErrorKind::PermissionDenied => "Permission denied".into(),
        io::ErrorKind::NotADirectory => "Not a folder".into(),
        io::ErrorKind::AlreadyExists | io::ErrorKind::DirectoryNotEmpty => "This name already exists".into(),
        io::ErrorKind::ResourceBusy => "The file is in use".into(),
        _ => e.to_string(),
    };
    format!("{what}: {known}")
}

fn shown(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn link_target(path: &Path) -> String {
    std::fs::read_link(path).map(|t| shown(&t)).unwrap_or_default()
}

/// The rules of this computer, and the network shares the user has typed.
#[derive(Default)]
pub struct Local {
    typed: Mutex<HashSet<String>>,
}

pub const WINDOWS: bool = cfg!(windows);

impl Local {
    /// A network path is used only after the user has typed it (or a folder of the same share).
    pub fn check(&self, input: &str, typed: bool) -> Result<String> {
        let out = clean_path(input, WINDOWS)?;
        if WINDOWS && is_unc(&out) {
            let mut shares = self.typed.lock().unwrap_or_else(|e| e.into_inner());
            if typed {
                shares.insert(unc_share(&out));
            } else if !shares.contains(&unc_share(&out)) {
                return Err("Type a network path in the path box to open it.".into());
            }
        }
        Ok(out)
    }

    pub fn paths(&self, dir: &str, names: &[String]) -> Result<Vec<PathBuf>> {
        let base = PathBuf::from(self.check(dir, false)?);
        names.iter().map(|n| Ok(base.join(entry_name(n, WINDOWS)?))).collect()
    }

    fn path(&self, dir: &str, name: &str) -> Result<PathBuf> {
        Ok(self.paths(dir, &[name.to_string()])?.remove(0))
    }

    pub async fn list(&self, input: &str, typed: bool) -> Result<Value> {
        let dir = self.check(input, typed)?;
        away(move || {
            let cannot = |e: &io::Error| explain(e, &format!("Cannot open {dir}"));
            let folder = std::fs::metadata(&dir).map_err(|e| cannot(&e))?;
            if !folder.is_dir() {
                return Err(cannot(&io::ErrorKind::NotADirectory.into()));
            }
            let mut entries = Vec::new();
            for found in std::fs::read_dir(&dir).map_err(|e| cannot(&e))? {
                let found = found.map_err(|e| cannot(&e))?;
                let name = found.file_name().to_string_lossy().into_owned();
                let mut entry =
                    json!({ "name": name, "size": 0, "mtime": 0, "type": "file", "hidden": is_hidden_name(&name, WINDOWS, false) });
                /* A locked system file is still listed. Junctions are reported as links too. */
                if let Ok(st) = std::fs::symlink_metadata(found.path()) {
                    entry["mtime"] = disk::modified(&st).into();
                    entry["size"] = st.len().into();
                    if st.is_symlink() {
                        entry["type"] = "link".into();
                        entry["hidden"] = is_hidden_name(&name, WINDOWS, true).into();
                        /* A link to another computer is not followed just to show it. */
                        match (!paths::is_network_path(&link_target(&found.path()), WINDOWS)).then(|| std::fs::metadata(found.path())) {
                            Some(Ok(target)) => {
                                entry["targetDir"] = target.is_dir().into();
                                entry["size"] = target.len().into();
                            }
                            Some(Err(_)) => entry["broken"] = true.into(),
                            None => {}
                        }
                    } else if st.is_dir() {
                        entry["type"] = "dir".into();
                    }
                }
                entries.push(entry);
            }
            let parent = Path::new(&dir).parent().map(shown).filter(|p| !p.is_empty());
            Ok(json!({ "path": dir, "parent": parent, "entries": entries }))
        })
        .await
    }

    pub async fn drives(&self) -> Vec<String> {
        if !WINDOWS {
            return vec!["/".into()];
        }
        let probes = ('A'..='Z').map(|letter| async move {
            let root = format!("{letter}:\\");
            let asked = root.clone();
            let look = tokio::task::spawn_blocking(move || std::fs::metadata(asked));
            /* A disconnected network drive can take very long to answer. */
            match tokio::time::timeout(DRIVE_TIMEOUT, look).await {
                Err(_) => Some(root),
                Ok(Ok(Err(e))) if e.kind() == io::ErrorKind::NotFound => None,
                Ok(_) => Some(root),
            }
        });
        futures::future::join_all(probes).await.into_iter().flatten().collect()
    }

    pub async fn mkdir(&self, dir: &str, name: &str) -> Result<()> {
        let target = PathBuf::from(self.check(dir, false)?).join(clean_name(name, WINDOWS)?);
        away(move || std::fs::create_dir(target).map_err(|e| explain(&e, "Could not create the folder"))).await
    }

    pub async fn rename(&self, dir: &str, from: &str, to: &str) -> Result<()> {
        let source = self.path(dir, from)?;
        let target = PathBuf::from(self.check(dir, false)?).join(clean_name(to, WINDOWS)?);
        let case_only = from.to_lowercase() == to.to_lowercase();
        let to = to.to_string();
        away(move || {
            let fail = |e: io::Error| explain(&e, "Could not rename");
            /* The system replaces files silently. A change of letter case only is the same file. */
            match std::fs::symlink_metadata(&target) {
                Ok(_) if !(case_only && same_file::is_same_file(&source, &target).unwrap_or(false)) => {
                    return Err(format!("\"{to}\" already exists"));
                }
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(fail(e)),
                _ => {}
            }
            std::fs::rename(source, target).map_err(fail)
        })
        .await
    }

    /// Recycle Bin only. There is no permanent delete.
    pub async fn trash(&self, dir: &str, names: &[String], trash: impl Fn(&Path) -> Result<()> + Send + 'static) -> Result<()> {
        let targets = self.paths(dir, names)?;
        away(move || {
            let mut failed = Vec::new();
            for target in targets {
                let done = if WINDOWS && is_unc(&shown(&target)) {
                    Err("network folders have no Recycle Bin".to_string())
                } else {
                    trash(&target)
                };
                if let Err(e) = done {
                    failed.push(format!("{} ({e})", target.file_name().map(|n| n.to_string_lossy()).unwrap_or_default()));
                }
            }
            if failed.is_empty() {
                Ok(())
            } else {
                Err(format!("Not moved to the Recycle Bin: {}", failed.join("; ")))
            }
        })
        .await
    }

    /// What is to be shown in the file manager: a listed entry, or the folder itself.
    pub fn shown(&self, dir: &str, name: Option<&str>) -> Result<PathBuf> {
        match name {
            Some(name) if !name.is_empty() => self.path(dir, name),
            _ => Ok(PathBuf::from(self.check(dir, false)?)),
        }
    }

    /// A listed entry that is a regular file, or a link to one: its path and size.
    pub async fn file(&self, dir: &str, name: &str) -> Result<(PathBuf, u64)> {
        let path = self.path(dir, name)?;
        let what = format!("Cannot open {name}");
        away(move || {
            if std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_symlink()) && paths::is_network_path(&link_target(&path), WINDOWS) {
                return Err(format!("{what}: it links to another computer"));
            }
            let st = std::fs::metadata(&path).map_err(|e| explain(&e, &what))?;
            if !st.is_file() {
                return Err(format!("{what}: {CANNOT_OPEN}"));
            }
            Ok((path, st.len()))
        })
        .await
    }

    pub async fn info(&self, dir: &str, name: &str) -> Result<Value> {
        let path = self.path(dir, name)?;
        let what = format!("Cannot read {name}");
        away(move || {
            let st = std::fs::symlink_metadata(&path).map_err(|e| explain(&e, &what))?;
            let kind = if st.is_symlink() {
                "link"
            } else if st.is_dir() {
                "dir"
            } else {
                "file"
            };
            let mut out = json!({ "size": st.len(), "mtime": disk::modified(&st), "atime": disk::seconds(st.accessed()), "type": kind });
            if kind == "link" {
                let link = link_target(&path);
                out["link"] = link.clone().into();
                /* A link to another computer is not followed just to describe it. */
                let target = (!paths::is_network_path(&link, WINDOWS)).then(|| std::fs::metadata(&path).ok()).flatten();
                match target {
                    Some(target) => out["targetDir"] = target.is_dir().into(),
                    None => out["broken"] = true.into(),
                }
            }
            Ok(out)
        })
        .await
    }

    /// What a folder holds; links are counted as files and never entered. `None` when stopped.
    pub async fn measure(
        &self,
        dir: &str,
        name: &str,
        cancel: CancellationToken,
        progress: impl Fn(&Value) + Send + 'static,
    ) -> Result<Option<Value>> {
        let root = self.path(dir, name)?;
        let what = format!("Cannot read {name}");
        away(move || {
            let (mut bytes, mut files, mut folders, mut unread) = (0u64, 0u64, 0u64, 0u64);
            let mut waiting = vec![root.clone()];
            while let Some(folder) = waiting.pop() {
                if cancel.is_cancelled() {
                    return Ok(None);
                }
                let entries = match std::fs::read_dir(&folder) {
                    Ok(entries) => entries,
                    Err(e) if folder == root => return Err(explain(&e, &what)),
                    Err(_) => {
                        unread += 1;
                        continue;
                    }
                };
                for entry in entries.flatten() {
                    match entry.file_type() {
                        Ok(kind) if kind.is_dir() => {
                            folders += 1;
                            waiting.push(entry.path());
                        }
                        _ => {
                            files += 1;
                            bytes += std::fs::symlink_metadata(entry.path()).map_or(0, |m| m.len());
                        }
                    }
                }
                progress(&json!({ "bytes": bytes, "files": files, "folders": folders, "unread": unread }));
            }
            Ok((!cancel.is_cancelled()).then(|| json!({ "bytes": bytes, "files": files, "folders": folders, "unread": unread })))
        })
        .await
    }

    pub async fn hash(
        &self,
        dir: &str,
        name: &str,
        cancel: CancellationToken,
        progress: impl Fn(u64, u64) + Send + 'static,
    ) -> Result<Option<Value>> {
        let path = self.path(dir, name)?;
        let what = format!("Cannot read {name}");
        away(move || {
            /* Looked at before it is opened: a pipe would never come to an end. */
            if std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_symlink()) && paths::is_network_path(&link_target(&path), WINDOWS) {
                return Err(format!("{what}: it links to another computer"));
            }
            let st = std::fs::metadata(&path).map_err(|e| explain(&e, &what))?;
            if !st.is_file() {
                return Err("Only regular files have a checksum".into());
            }
            let mut file = std::fs::File::open(&path).map_err(|e| explain(&e, &what))?;
            let mut sum = Sha256::new();
            let mut buffer = vec![0; 1 << 20];
            let mut done = 0;
            loop {
                if cancel.is_cancelled() {
                    return Ok(None);
                }
                let n = file.read(&mut buffer).map_err(|e| explain(&e, &what))?;
                if n == 0 {
                    break;
                }
                sum.update(&buffer[..n]);
                done += n as u64;
                progress(done, st.len());
            }
            Ok(Some(json!({ "hash": crate::bulk::hex(&sum.finalize()) })))
        })
        .await
    }
}
