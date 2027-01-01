// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Rules about paths, as in `src/core/paths.js`.

use crate::Result;

/// Would Windows go to another computer to open this path? `\\?\X:\` and `\\.\X:\` are
/// drives of this one, unless ".." leads out of them. `\??\` is another spelling of `\\?\`.
pub fn is_network_path(path: &str, windows: bool) -> bool {
    if !windows {
        return false;
    }
    let p = path.replace('/', "\\");
    if !p.starts_with("\\\\") && !p.starts_with("\\??\\") {
        return false;
    }
    let local = ["\\\\?\\", "\\\\.\\", "\\??\\"].iter().any(|prefix| {
        p.strip_prefix(prefix).is_some_and(|rest| {
            let mut chars = rest.chars();
            chars.next().is_some_and(|c| c.is_ascii_alphabetic()) && chars.next() == Some(':') && chars.next() == Some('\\')
        })
    });
    !local || p.split('\\').any(|part| part == "..")
}

/// The computer such a path points at, for the question about it.
pub fn network_host(path: &str) -> String {
    let p = path.replace('/', "\\");
    let device = ["\\\\?\\", "\\\\.\\", "\\??\\"].iter().find_map(|prefix| p.strip_prefix(prefix));
    let rest = match device {
        Some(rest) if rest.get(..4).is_some_and(|u| u.eq_ignore_ascii_case("UNC\\")) => &rest[4..],
        Some(rest) => rest,
        None => p.strip_prefix("\\\\").unwrap_or(&p),
    };
    rest.split('\\').next().unwrap_or("").to_string()
}

fn has_control(path: &str) -> bool {
    path.chars().any(char::is_control)
}

pub fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// The "cd" command for a POSIX shell. Control characters would act as key presses.
pub fn cd_command(path: &str) -> Result<String> {
    if path.is_empty() {
        return Err("Invalid path".into());
    }
    if has_control(path) {
        return Err("The path contains control characters and cannot be typed into the terminal.".into());
    }
    Ok(format!("cd {}\r", quote(path)))
}

/// The command that takes a new shell to a start folder. "~" stays outside the quotes.
pub fn start_cd_command(path: &str) -> Result<String> {
    if path == "~" {
        return Ok("cd ~\r".into());
    }
    if let Some(rest) = path.strip_prefix("~/") {
        let rest = rest.trim_start_matches('/');
        return if rest.is_empty() { Ok("cd ~\r".into()) } else { Ok(format!("cd ~/{}", &cd_command(rest)?[3..])) };
    }
    let command = cd_command(path)?;
    Ok(if path.starts_with('-') { format!("cd -- {}", &command[3..]) } else { command })
}

/// `posix.normalize` without a trailing slash, for an absolute path.
pub fn normalize(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    format!("/{}", parts.join("/"))
}

/// `path.extname`: the ".ext" of a name, not of one that starts with its only dot.
pub fn extension(name: &str) -> &str {
    match name.rfind('.') {
        Some(at) if name[..at].chars().any(|c| c != '.') => &name[at..],
        _ => "",
    }
}

/* The names Windows keeps for devices, with or without an extension. */
fn is_reserved(stem: &str) -> bool {
    let s = stem.to_ascii_lowercase();
    if matches!(s.as_str(), "con" | "prn" | "aux" | "nul" | "clock$" | "conin$" | "conout$") {
        return true;
    }
    let mut digit = match s.strip_prefix("com").or_else(|| s.strip_prefix("lpt")) {
        Some(rest) => rest.chars(),
        None => return false,
    };
    matches!((digit.next(), digit.next()), (Some('0'..='9' | '\u{b9}' | '\u{b2}' | '\u{b3}'), None))
}

/// The first `max` UTF-16 units of `s`, as whole characters.
fn units(s: &str, max: usize) -> &str {
    crate::js::head(s, max)
}

/// A name of a server's file turned into one that is safe to create on Windows.
pub fn safe_local_name(name: &str) -> String {
    let cleaned: String = name.chars().map(|c| if c < ' ' || c == '\u{7f}' || "<>:\"/\\|?*".contains(c) { '_' } else { c }).collect();
    let mut s = cleaned.trim_end_matches(['.', ' ']).to_string();
    if s.is_empty() || s == "." || s == ".." {
        s = "_".into();
    }
    if is_reserved(s.split('.').next().unwrap_or("").trim_end_matches(' ')) {
        s.insert(0, '_');
    }
    if crate::js::len(&s) > 200 {
        let ext = units(extension(&s), 20).to_string();
        s = format!("{}{ext}", units(&s, 200 - crate::js::len(&ext)));
    }
    s
}

/// A single entry name as sent by a server or typed by the user.
pub fn is_entry_name(name: &str) -> bool {
    !matches!(name, "" | "." | "..") && !name.contains(['/', '\0'])
}

pub fn join_remote(dir: &str, name: &str) -> Result<String> {
    if !is_entry_name(name) {
        return Err("Invalid file name".into());
    }
    Ok(if dir.ends_with('/') { format!("{dir}{name}") } else { format!("{dir}/{name}") })
}

/// A remote path that may be put into a command: absolute, without control characters.
pub fn command_path(path: &str) -> Result<&str> {
    if !path.starts_with('/') {
        return Err("The path must be absolute (start with /).".into());
    }
    if has_control(path) {
        return Err("The path contains control characters and cannot be used.".into());
    }
    Ok(path)
}

/// `posix.dirname` of an absolute path.
pub fn parent(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rfind('/') {
        Some(0) | None => "/",
        Some(at) => &trimmed[..at],
    }
}

/// `posix.basename`.
pub fn base_name(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    trimmed.rsplit('/').next().unwrap_or("")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_are_quoted() {
        assert_eq!(cd_command("/a 'b'").unwrap(), "cd '/a '\\''b'\\'''\r");
        assert_eq!(start_cd_command("~//x").unwrap(), "cd ~/'x'\r");
        assert_eq!(start_cd_command("-x").unwrap(), "cd -- '-x'\r");
        assert!(start_cd_command("a\nrm").is_err());
        assert_eq!(normalize("/a/./b/../c//"), "/a/c");
        assert_eq!(normalize("/.."), "/");
        assert_eq!(network_host("\\\\?\\UNC\\nas.example.test\\x"), "nas.example.test");
        assert_eq!(network_host("//nas/x"), "nas");
    }
}
