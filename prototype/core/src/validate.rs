// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Checks for what comes from the window, and cleaning of what comes from a server.

use crate::Result;

pub const MAX_PATH: usize = 4096;
pub const MAX_NAME: usize = 255;
pub const MAX_SECRET: usize = 1024;

fn has_control(text: &str) -> bool {
    text.chars().any(char::is_control)
}

pub fn host(text: &str) -> Result<String> {
    let t = text.trim();
    let ok = !t.is_empty()
        && t.len() <= 253
        && !t.starts_with('-')
        && t.chars().all(|c| c.is_alphanumeric() || ".-_:%[]".contains(c));
    if !ok {
        return Err("Enter a host name or address.".into());
    }
    Ok(t.trim_start_matches('[').trim_end_matches(']').to_string())
}

pub fn port(value: u32) -> Result<u16> {
    u16::try_from(value).ok().filter(|p| *p > 0).ok_or_else(|| "The port must be 1 to 65535.".into())
}

pub fn user(text: &str) -> Result<String> {
    if text.is_empty() || text.len() > 128 || has_control(text) {
        return Err("Enter a user name.".into());
    }
    Ok(text.to_string())
}

/// A folder or file on the server: absolute, without NUL.
pub fn remote_path(text: &str) -> Result<String> {
    if !text.starts_with('/') || text.len() > MAX_PATH || text.contains('\0') {
        return Err("Invalid path.".into());
    }
    Ok(text.to_string())
}

/// One entry of a folder: never a path.
pub fn entry_name(text: &str) -> Result<String> {
    if text.is_empty() || text == "." || text == ".." || text.len() > MAX_NAME || text.contains(['/', '\0']) {
        return Err("Invalid file name.".into());
    }
    Ok(text.to_string())
}

pub fn join(dir: &str, name: &str) -> String {
    format!("{}/{}", dir.trim_end_matches('/'), name)
}

/// A name to offer in a save dialog, safe on Windows too.
pub fn local_name(name: &str) -> String {
    let mut out: String = name
        .chars()
        .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) || is_bidi(c) { '_' } else { c })
        .take(200)
        .collect();
    while out.ends_with(['.', ' ']) {
        out.pop();
    }
    let stem = out.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    let device = ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
        || (stem.len() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) && stem.ends_with(|c: char| c.is_ascii_digit()));
    if out.is_empty() {
        "file".into()
    } else if device {
        format!("_{out}")
    } else {
        out
    }
}

/// A key file is opened from a full path; a path to another computer is refused.
pub fn key_path(text: &str) -> Result<std::path::PathBuf> {
    let path = std::path::PathBuf::from(text);
    let network = text.starts_with("\\\\") || text.starts_with("//");
    if text.len() > MAX_PATH || has_control(text) || network || !path.is_absolute() {
        return Err("Choose a key file on this computer.".into());
    }
    Ok(path)
}

fn is_bidi(c: char) -> bool {
    matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}' | '\u{2029}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// Text from a server for a dialog or a message: no controls, no reordering, cut short.
pub fn server_text(text: &str, max: usize) -> String {
    text.chars()
        .filter(|&c| c == '\n' || c == '\t' || !(c.is_control() || is_bidi(c)))
        .take(max)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_is_checked() {
        assert!(host("files.example.test").is_ok());
        assert!(host("::1").is_ok());
        for bad in ["", "-oProxyCommand=x", "a b", "a/b", "a\nb"] {
            assert!(host(bad).is_err(), "{bad:?}");
        }
        assert!(port(0).is_err() && port(65536).is_err() && port(22).is_ok());
        for bad in ["", ".", "..", "a/b", "a\0"] {
            assert!(entry_name(bad).is_err(), "{bad:?}");
        }
        assert!(remote_path("relative").is_err());
        assert!(key_path("\\\\server\\share\\key").is_err());
        assert!(key_path("//server/share/key").is_err());
        assert!(key_path("key").is_err());
    }

    #[test]
    fn text_is_cleaned() {
        assert_eq!(server_text("a\u{202e}b\x1b[2Jc\nd", 100), "ab[2Jc\nd");
        assert_eq!(server_text("abcdef", 3), "abc");
        assert_eq!(local_name("..\\x:y. "), ".._x_y");
        assert_eq!(local_name("con.txt"), "_con.txt");
        assert_eq!(local_name("..."), "file");
    }
}
