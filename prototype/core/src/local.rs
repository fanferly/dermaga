// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! A terminal on this computer through a pseudo-terminal (ConPTY on Windows). Shells are
//! started from full paths, never looked up in PATH.

use crate::ssh::Input;
use crate::Result;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, PtySize};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use tokio::sync::mpsc;

#[derive(Clone)]
pub struct Shell {
    pub id: &'static str,
    pub name: String,
    pub file: PathBuf,
    pub args: Vec<&'static str>,
}

#[cfg(windows)]
pub fn shells() -> Vec<Shell> {
    let var = |name: &str| std::env::var_os(name).map(PathBuf::from).filter(|p| p.is_absolute());
    /* The Store version of PowerShell 7 is a link that only the link itself shows. */
    let there = |p: &Path| p.symlink_metadata().is_ok();
    let system = var("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()).join("System32");
    let mut out = Vec::new();
    let pwsh = [var("ProgramW6432"), var("ProgramFiles")]
        .into_iter()
        .flatten()
        .map(|p| p.join("PowerShell\\7\\pwsh.exe"))
        .chain(var("LOCALAPPDATA").map(|p| p.join("Microsoft\\WindowsApps\\pwsh.exe")))
        .find(|p| there(p));
    if let Some(file) = pwsh {
        out.push(Shell { id: "pwsh", name: "PowerShell 7".into(), file, args: vec![] });
    }
    /* Text is exchanged as UTF-8; the user's profile is not touched. */
    let utf8 = "$OutputEncoding=[Console]::InputEncoding=[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding";
    let powershell = system.join("WindowsPowerShell\\v1.0\\powershell.exe");
    if there(&powershell) {
        out.push(Shell { id: "powershell", name: "Windows PowerShell".into(), file: powershell, args: vec!["-NoExit", "-Command", utf8] });
    }
    let cmd = system.join("cmd.exe");
    if there(&cmd) {
        out.push(Shell { id: "cmd", name: "Command Prompt".into(), file: cmd, args: vec!["/K", "chcp 65001 >nul"] });
    }
    out
}

/// The shell of the account, else $SHELL, else /bin/sh.
#[cfg(not(windows))]
pub fn shells() -> Vec<Shell> {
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
        .map(|file| Shell {
            id: "login",
            name: file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "shell".into()),
            file,
            args: vec!["-l"],
        })
        .into_iter()
        .collect()
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }
}

pub struct Local {
    killer: Box<dyn ChildKiller + Send + Sync>,
}

impl Local {
    /// Ends the shell.
    pub fn kill(&mut self) {
        let _ = self.killer.kill();
    }
}

/// Starts a shell. Output goes to `output`; `ended` is called once with how it finished.
pub fn open(
    shell: &Shell,
    home: &Path,
    cols: u16,
    rows: u16,
    mut input: mpsc::UnboundedReceiver<Input>,
    output: mpsc::Sender<Vec<u8>>,
    ended: impl FnOnce(String) + Send + 'static,
) -> Result<Local> {
    let fail = |e: &dyn std::fmt::Display| format!("Could not start {}: {e}", shell.name);
    if !shell.file.is_absolute() {
        return Err(fail(&"not a full path"));
    }
    let pair = native_pty_system().openpty(size(cols, rows)).map_err(|e| fail(&e))?;
    let mut command = CommandBuilder::new(&shell.file);
    command.args(&shell.args);
    command.cwd(home);
    command.env("COLORTERM", "truecolor");
    if cfg!(not(windows)) {
        command.env("TERM", "xterm-256color");
        let locale = ["LC_ALL", "LC_CTYPE", "LANG"].iter().find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()));
        if matches!(locale.as_deref(), None | Some("C" | "POSIX")) {
            command.env_remove("LC_ALL");
            command.env("LC_CTYPE", "C.UTF-8");
        }
    }
    let mut child = pair.slave.spawn_command(command).map_err(|e| fail(&e))?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| fail(&e))?;
    let mut writer = pair.master.take_writer().map_err(|e| fail(&e))?;
    let killer = child.clone_killer();

    std::thread::spawn(move || {
        let mut buffer = vec![0; 16 * 1024];
        while let Ok(n) = reader.read(&mut buffer) {
            if n == 0 || output.blocking_send(buffer[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    /* Writing can block while the shell is busy, so it has its own thread. The pseudo-terminal
     * is closed when the tab is, or when the shell has ended. */
    let (exited_tx, mut exited) = tokio::sync::oneshot::channel::<()>();
    let master = pair.master;
    let runtime = tokio::runtime::Handle::current();
    std::thread::spawn(move || {
        runtime.block_on(async {
            loop {
                tokio::select! {
                    message = input.recv() => match message {
                        Some(Input::Data(data)) => {
                            if writer.write_all(&data).is_err() {
                                break;
                            }
                        }
                        Some(Input::Resize(cols, rows)) => {
                            let _ = master.resize(size(cols, rows));
                        }
                        None => break,
                    },
                    _ = &mut exited => break,
                }
            }
        });
        /* ConPTY gives the last output a moment before it is closed. */
        std::thread::sleep(std::time::Duration::from_millis(100));
        drop(writer);
        drop(master);
    });
    std::thread::spawn(move || {
        let note = match child.wait() {
            Ok(status) => format!("Process ended (exit {})", status.exit_code()),
            Err(_) => "Process ended".to_string(),
        };
        let _ = exited_tx.send(());
        ended(note);
    });
    Ok(Local { killer })
}
