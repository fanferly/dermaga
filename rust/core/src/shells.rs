// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The shells of this computer, as `src/core/shells.js`: where they are, how they are
//! started, their environment and how a "change folder" line is written for them. Programs
//! come from fixed system folders or a bounded lookup, never from a search of PATH.

use crate::{paths, Result};
use std::ffi::OsString;
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct Shell {
    pub id: &'static str,
    pub kind: &'static str,
    pub name: String,
    pub file: PathBuf,
    pub args: Vec<&'static str>,
    /// How paths are quoted: "powershell", "cmd", "posix", "fish", "csh" or "".
    pub family: &'static str,
}

#[cfg(windows)]
pub fn find() -> Vec<Shell> {
    let var = |name: &str| std::env::var_os(name).map(PathBuf::from).filter(|p| p.is_absolute());
    /* The Store version of PowerShell 7 is a link that only the link itself shows. */
    let there = |p: &std::path::Path| p.symlink_metadata().is_ok();
    let system = var("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()).join("System32");
    let mut out = Vec::new();
    let installed =
        [var("ProgramW6432"), var("ProgramFiles")].into_iter().flatten().map(|p| p.join("PowerShell\\7\\pwsh.exe")).find(|p| there(p));
    let registered = || {
        const KEY: &str = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\pwsh.exe";
        ["HKLM", "HKCU"].iter().find_map(|hive| {
            let out = crate::api::reg(&["query", &format!("{hive}\\{KEY}"), "/ve"]).ok()?;
            let value = out.lines().find_map(|line| {
                let at = line.find(" REG_SZ ").map(|i| i + 8).or_else(|| line.find(" REG_EXPAND_SZ ").map(|i| i + 15))?;
                Some(line[at..].trim().trim_matches('"').to_string())
            })?;
            let file = PathBuf::from(value);
            (file.is_absolute() && file.file_name().is_some_and(|n| n.eq_ignore_ascii_case("pwsh.exe")) && there(&file)).then_some(file)
        })
    };
    let alias = || var("LOCALAPPDATA").map(|p| p.join("Microsoft\\WindowsApps\\pwsh.exe")).filter(|p| there(p));
    if let Some(file) = installed.or_else(registered).or_else(alias) {
        out.push(Shell { id: "pwsh", kind: "pwsh", name: "PowerShell 7".into(), file, args: vec![], family: "powershell" });
    }
    let powershell = system.join("WindowsPowerShell\\v1.0\\powershell.exe");
    if there(&powershell) {
        /* Text is exchanged as UTF-8; the user's profile is not touched. */
        let utf8 = "$OutputEncoding=[Console]::InputEncoding=[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding";
        out.push(Shell {
            id: "powershell",
            kind: "powershell",
            name: "Windows PowerShell".into(),
            file: powershell,
            args: vec!["-NoExit", "-Command", utf8],
            family: "powershell",
        });
    }
    let cmd = system.join("cmd.exe");
    if there(&cmd) {
        out.push(Shell {
            id: "cmd",
            kind: "cmd",
            name: "Command Prompt".into(),
            file: cmd,
            args: vec!["/K", "chcp 65001 >nul"],
            family: "cmd",
        });
    }
    out
}

#[cfg(not(windows))]
fn family(name: &str) -> &'static str {
    match name {
        "bash" | "sh" | "dash" | "zsh" | "ksh" | "ksh93" | "mksh" | "ash" | "rbash" => "posix",
        "fish" => "fish",
        "csh" | "tcsh" => "csh",
        _ => "",
    }
}

/// The login shell of the account, else $SHELL, else /bin/sh.
#[cfg(not(windows))]
pub fn find() -> Vec<Shell> {
    use std::os::unix::fs::MetadataExt;
    let uid = std::fs::metadata("/proc/self").map(|m| m.uid()).ok();
    let account = std::fs::read_to_string("/etc/passwd").ok().and_then(|text| {
        text.lines().find_map(|line| {
            let fields: Vec<&str> = line.split(':').collect();
            (fields.len() == 7 && fields[2].parse().ok() == uid).then(|| PathBuf::from(fields[6]))
        })
    });
    let usable = |p: &PathBuf| p.is_absolute() && p.exists() && !p.ends_with("nologin") && !p.ends_with("false");
    [account, std::env::var_os("SHELL").map(PathBuf::from), Some("/bin/sh".into())]
        .into_iter()
        .flatten()
        .find(usable)
        .map(|file| {
            let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "shell".into());
            Shell { id: "login", kind: "login", family: family(&name), name, file, args: vec!["-l"] }
        })
        .into_iter()
        .collect()
}

/// The environment of a new terminal, without the variables of this program.
pub fn environment(source: impl Iterator<Item = (OsString, OsString)>) -> Vec<(OsString, OsString)> {
    let mut env: Vec<(OsString, OsString)> = source
        .filter(|(key, _)| {
            let key = key.to_string_lossy().to_uppercase();
            !["ELECTRON_", "NODE_", "NPM_", "DERMAGA_", "TAURI_"].iter().any(|p| key.starts_with(p))
        })
        .collect();
    let drop: &[&str] = if cfg!(windows) { &[] } else { &["TERMCAP", "LINES", "COLUMNS", "TMUX", "TMUX_PANE", "STY", "WINDOW"] };
    env.retain(|(key, _)| !drop.iter().any(|d| key == d) && key != "COLORTERM");
    env.push(("COLORTERM".into(), "truecolor".into()));
    if !cfg!(windows) {
        let value = |name: &str| env.iter().find(|(k, v)| k == name && !v.is_empty()).map(|(_, v)| v.to_string_lossy().into_owned());
        let locale = value("LC_ALL").or_else(|| value("LC_CTYPE")).or_else(|| value("LANG"));
        env.retain(|(k, _)| k != "TERM");
        env.push(("TERM".into(), "xterm-256color".into()));
        if matches!(locale.as_deref(), None | Some("C" | "POSIX")) {
            env.retain(|(k, _)| k != "LC_ALL" && k != "LC_CTYPE");
            env.push(("LC_CTYPE".into(), "C.UTF-8".into()));
        }
    }
    env
}

/// The "change folder" line to type into a shell, with its Enter. Whatever cannot be written
/// so that the shell takes it literally is refused.
pub fn quote_cd(family: &str, path: &str) -> Result<String> {
    if path.is_empty() {
        return Err("Invalid path".into());
    }
    if path.chars().any(|c| matches!(c, '\0'..='\u{1f}' | '\u{7f}'..='\u{9f}' | '\u{2028}' | '\u{2029}')) {
        return Err("The path contains control characters and cannot be typed into the terminal.".into());
    }
    match family {
        /* PowerShell treats the typographic quotes like the plain one. */
        "powershell" => {
            let mut quoted = String::new();
            for c in path.chars() {
                quoted.push(c);
                if matches!(c, '\'' | '\u{2018}' | '\u{2019}' | '\u{201a}' | '\u{201b}') {
                    quoted.push(c);
                }
            }
            Ok(format!("Set-Location -LiteralPath '{quoted}'\r"))
        }
        "cmd" if path.starts_with("\\\\") => Err("Command Prompt cannot open a network folder.".into()),
        "cmd" if path.contains(['%', '"']) => Err("The path contains % or \" and cannot be typed safely into Command Prompt.".into()),
        "cmd" => Ok(format!("cd /d \"{path}\"\r")),
        "posix" => paths::cd_command(path),
        "fish" => Ok(format!("cd '{}'\r", path.replace('\\', "\\\\").replace('\'', "\\'"))),
        /* csh expands "!" even between single quotes. */
        "csh" if !path.contains('!') => paths::cd_command(path),
        _ => Err("This path cannot be typed safely into this shell.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cd_is_quoted_or_refused() {
        assert_eq!(quote_cd("powershell", "C:\\it's\u{2019}here").unwrap(), "Set-Location -LiteralPath 'C:\\it''s\u{2019}\u{2019}here'\r");
        assert_eq!(quote_cd("cmd", "C:\\a b").unwrap(), "cd /d \"C:\\a b\"\r");
        for (family, path) in [("cmd", "C:\\%TEMP%"), ("cmd", "\\\\host\\share"), ("posix", "/a\nrm"), ("", "/a"), ("csh", "/a!")] {
            assert!(quote_cd(family, path).is_err(), "{family} {path}");
        }
    }

    #[test]
    fn terminals_do_not_get_the_variables_of_the_program() {
        let env = environment(
            [("ELECTRON_X", "1"), ("DERMAGA_Y", "2"), ("HOME", "/h"), ("LANG", "C")].map(|(k, v)| (k.into(), v.into())).into_iter(),
        );
        let keys: Vec<_> = env.iter().map(|(k, _)| k.to_string_lossy().into_owned()).collect();
        assert!(keys.contains(&"HOME".to_string()) && !keys.iter().any(|k| k.starts_with("ELECTRON_") || k.starts_with("DERMAGA_")));
    }
}
