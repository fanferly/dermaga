// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Finding and starting external editors, as `src/core/editors.js`.

use crate::{paths, Result};
use std::path::Path;
use std::process::{Command, Stdio};

/// `(id, name shown, places on Linux)` in the order the menu has them.
const EDITORS: [(&str, &str, &[&str]); 7] = [
    ("gedit", "gedit", &["/usr/bin/gedit"]),
    ("gnome-text-editor", "Text Editor", &["/usr/bin/gnome-text-editor"]),
    ("kate", "Kate", &["/usr/bin/kate"]),
    ("mousepad", "Mousepad", &["/usr/bin/mousepad"]),
    ("code", "Visual Studio Code", &["/usr/bin/code", "/snap/bin/code"]),
    ("notepad++", "Notepad++", &[]),
    ("notepad", "Notepad", &[]),
];

/// The default value in the output of `reg query <key> /ve`; the value name is localised.
pub fn parse_reg_value(text: &str) -> Option<String> {
    static VALUE: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(?m)^\s+.*?\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$").expect("a pattern"));
    let value = VALUE.captures(text)?.get(1)?.as_str();
    let bare = value.strip_prefix('"').and_then(|v| v.strip_suffix('"'));
    Some(bare.unwrap_or(value).to_string())
}

fn is_exe(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() > 3
        && b[0].is_ascii_alphabetic()
        && &b[1..3] == b":\\"
        && p.to_ascii_lowercase().ends_with(".exe")
        && !p.chars().any(|c| c < ' ')
}

#[cfg(windows)]
fn windows_editors() -> Vec<(&'static str, String)> {
    use std::path::PathBuf;
    const APP_PATHS: &str = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\notepad++.exe";
    let mut out = Vec::new();
    let installed = ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"]
        .iter()
        .filter_map(std::env::var_os)
        .map(|root| PathBuf::from(root).join("Notepad++").join("notepad++.exe"))
        .find(|p| p.exists())
        .map(|p| p.to_string_lossy().into_owned());
    let registered = || {
        ["HKLM", "HKCU"].iter().find_map(|hive| {
            let text = crate::api::reg(&["query", &format!("{hive}\\{APP_PATHS}"), "/ve"]).ok()?;
            let value = parse_reg_value(&text)?;
            (is_exe(&value) && value.to_ascii_lowercase().ends_with("\\notepad++.exe") && Path::new(&value).exists()).then_some(value)
        })
    };
    if let Some(found) = installed.or_else(registered) {
        out.push(("notepad++", found));
    }
    let root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| "C:\\Windows".into());
    let notepad = root.join("System32").join("notepad.exe");
    if notepad.exists() {
        out.push(("notepad", notepad.to_string_lossy().into_owned()));
    }
    out
}

/// `(id, program)` of the editors that are here.
pub fn find() -> Vec<(&'static str, String)> {
    #[cfg(windows)]
    return windows_editors();
    #[cfg(not(windows))]
    EDITORS.iter().filter_map(|(id, _, places)| places.iter().find(|p| Path::new(p).exists()).map(|p| (*id, p.to_string()))).collect()
}

/// A program the user picked in the file dialog.
pub fn check_program(path: &str) -> Result<()> {
    let ok = if cfg!(windows) { is_exe(path) } else { path.starts_with('/') };
    if ok && Path::new(path).exists() {
        return Ok(());
    }
    Err(if cfg!(windows) { "Choose a program (.exe) on this computer." } else { "Choose a program on this computer." }.into())
}

/// The program for a menu choice, or `None` when the user still has to pick one.
/// `setting` and `own` are the saved choice and the saved program.
pub fn pick(choice: &str, found: &[(&str, String)], setting: &str, own: &str) -> Result<Option<String>> {
    let of = |id: &str| found.iter().find(|(f, _)| *f == id).map(|(_, p)| p.clone());
    if let Some((_, name, _)) = EDITORS.iter().find(|(id, _, _)| *id == choice) {
        return of(choice).map(Some).ok_or_else(|| format!("{name} was not found on this computer."));
    }
    if choice != "default" {
        return Err("Unknown editor".into());
    }
    if setting == "custom" && !own.is_empty() {
        return Ok(Some(own.into()));
    }
    Ok(of(setting).or_else(|| of("notepad++")).or_else(|| of("notepad")).or_else(|| found.first().map(|(_, p)| p.clone())))
}

/// The file is one argument of the program: no shell, so its name can never become a command.
pub fn launch(program: &str, file: &Path) -> Result<()> {
    let mut command = Command::new(program);
    command.arg(file).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.env_clear().envs(crate::shells::environment(std::env::vars_os())).process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        /* DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP */
        command.creation_flags(0x0000_0008 | 0x0000_0200);
    }
    match command.spawn() {
        Ok(mut child) => {
            std::thread::spawn(move || child.wait());
            Ok(())
        }
        Err(e) => {
            let name = paths::base_name(&program.replace('\\', "/")).to_string();
            Err(format!("Could not start {name} ({})", e.kind()))
        }
    }
}
