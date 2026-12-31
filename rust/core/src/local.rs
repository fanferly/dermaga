// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! A terminal on this computer through a pseudo-terminal (ConPTY on Windows).

use crate::ptree::{self, Run};
use crate::shells::{environment, Shell};
use crate::Result;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;

const OSC_KEEP: usize = 4096;

/// What the window sends to a terminal.
pub enum Input {
    Data(Vec<u8>),
    Resize(u16, u16),
}

/* A started shell with its two streams. Dropping `resize` closes the pseudo-terminal. */
struct Terminal {
    reader: Box<dyn Read + Send>,
    writer: Box<dyn Write + Send>,
    resize: Box<dyn FnMut(u16, u16) + Send>,
    /// Waits for the shell to end and says how it did.
    wait: Box<dyn FnOnce() -> String + Send>,
    pid: u32,
}

#[cfg(unix)]
fn start(shell: &Shell, home: &Path, cols: u16, rows: u16) -> std::result::Result<Terminal, String> {
    use portable_pty::{native_pty_system, CommandBuilder, PtySize};
    let size = |cols, rows| PtySize { rows, cols, pixel_width: 0, pixel_height: 0 };
    let say = |e: &dyn std::fmt::Display| e.to_string();
    let pair = native_pty_system().openpty(size(cols, rows)).map_err(|e| say(&e))?;
    let mut command = CommandBuilder::new(&shell.file);
    command.args(&shell.args);
    command.cwd(home);
    command.env_clear();
    for (key, value) in environment(std::env::vars_os()) {
        command.env(key, value);
    }
    let mut child = pair.slave.spawn_command(command).map_err(|e| say(&e))?;
    drop(pair.slave);
    let reader = pair.master.try_clone_reader().map_err(|e| say(&e))?;
    let writer = pair.master.take_writer().map_err(|e| say(&e))?;
    let pid = child.process_id().unwrap_or(0);
    let master = pair.master;
    Ok(Terminal {
        reader,
        writer,
        resize: Box::new(move |cols, rows| {
            let _ = master.resize(size(cols, rows));
        }),
        wait: Box::new(move || match child.wait() {
            Ok(status) => match status.signal() {
                Some(signal) => format!("Process ended (signal {signal})"),
                None => format!("Process ended (exit {})", status.exit_code()),
            },
            Err(_) => "Process ended (exit unknown)".to_string(),
        }),
        pid,
    })
}

#[cfg(windows)]
fn start(shell: &Shell, home: &Path, cols: u16, rows: u16) -> std::result::Result<Terminal, String> {
    let env = environment(std::env::vars_os());
    let started = crate::conpty::spawn(&shell.file, &shell.args, home, &env, cols, rows, 0).map_err(|e| e.to_string())?;
    let crate::conpty::Spawned { input, output, console, process, pid } = started;
    Ok(Terminal {
        reader: Box::new(output),
        writer: Box::new(input),
        resize: Box::new(move |cols, rows| {
            let _ = console.resize(cols, rows);
        }),
        wait: Box::new(move || match process.wait() {
            Ok(code) => format!("Process ended (exit {code})"),
            Err(_) => "Process ended (exit unknown)".to_string(),
        }),
        pid,
    })
}

pub struct Started {
    pub run: Run,
    /// The folder a shell on Windows last reported.
    pub folder: Arc<Mutex<PathBuf>>,
}

/// The folder a shell reports on its own (OSC 9;9 or OSC 7). Output is not to be trusted, so
/// only a folder on a drive is taken: never a network path.
pub fn osc_folder(text: &str) -> Option<String> {
    static FOLDER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new("\x1b\\](?:9;9;\"?([^\x07\x1b\"]*)\"?|7;file://[^/\x07\x1b]*/([^\x07\x1b]*))(?:\x07|\x1b\\\\)")
            .expect("a pattern")
    });
    static DRIVE: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new("(?i)^[a-z]:\\\\[^\\x00-\\x1f\\x7f<>:\"|?*]*$").expect("a pattern"));
    FOLDER
        .captures_iter(text)
        .filter_map(|m| {
            let value = match (m.get(1), m.get(2)) {
                (Some(plain), _) => plain.as_str().to_string(),
                (None, Some(url)) => percent_decoded(url.as_str())?,
                _ => return None,
            };
            let value = value.replace('/', "\\");
            DRIVE.is_match(&value).then_some(value)
        })
        .last()
}

fn percent_decoded(text: &str) -> Option<String> {
    let mut out = Vec::new();
    let mut bytes = text.bytes();
    while let Some(b) = bytes.next() {
        if b == b'%' {
            let hex = [bytes.next()?, bytes.next()?];
            out.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
        } else {
            out.push(b);
        }
    }
    String::from_utf8(out).ok()
}

/// The folder of the shell in front on Linux: a shell started from the first one counts.
#[cfg(unix)]
pub fn linux_folder(pid: u32) -> Option<String> {
    let link = |p: u32| {
        let path = std::fs::read_link(format!("/proc/{p}/cwd")).ok()?.to_str()?.to_string();
        Some(path.strip_suffix(" (deleted)").map(String::from).unwrap_or(path))
    };
    let mut found = link(pid);
    let mut at = ptree::stat_of(pid).and_then(|s| u32::try_from(s.tpgid).ok()).unwrap_or(0);
    for _ in 0..20 {
        if at <= 1 || at == pid {
            break;
        }
        let Some(stat) = ptree::stat_of(at) else { break };
        let is_shell = ["bash", "sh", "dash", "zsh", "ksh", "ksh93", "mksh", "ash", "fish", "csh", "tcsh"].contains(&stat.comm.as_str());
        if let Some(path) = link(at).filter(|_| is_shell) {
            found = Some(path);
            break;
        }
        at = stat.ppid;
    }
    found.filter(|p| !p.chars().any(|c| c < ' ' || c == '\u{7f}'))
}

/// Starts a shell. Output goes to `output`; `ended` is called once with how it finished.
/// The pseudo-terminal is closed when `input` is dropped or the shell has ended.
pub fn open(
    shell: &Shell,
    home: &Path,
    cols: u16,
    rows: u16,
    mut input: mpsc::UnboundedReceiver<Input>,
    output: mpsc::Sender<Vec<u8>>,
    ended: impl FnOnce(String) + Send + 'static,
) -> Result<Started> {
    let fail = |e: &dyn std::fmt::Display| format!("Could not start {}: {e}", shell.name);
    if !shell.file.is_absolute() {
        return Err(fail(&"not a full path"));
    }
    let Terminal { mut reader, mut writer, mut resize, wait, pid } = start(shell, home, cols, rows).map_err(|e| fail(&e))?;
    let started = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let run = Run { pid, started, stamp: ptree::stamp_of(pid) };

    let folder = Arc::new(Mutex::new(home.to_path_buf()));
    let watched = (cfg!(windows) && matches!(shell.family, "powershell" | "cmd")).then(|| folder.clone());
    std::thread::spawn(move || {
        let mut buffer = vec![0; 16 * 1024];
        let mut tail: Vec<u8> = Vec::new();
        while let Ok(n) = reader.read(&mut buffer) {
            if n == 0 {
                break;
            }
            if let Some(folder) = &watched {
                tail.extend_from_slice(&buffer[..n]);
                tail.drain(..tail.len().saturating_sub(OSC_KEEP));
                if let Some(found) = osc_folder(&String::from_utf8_lossy(&tail)) {
                    *folder.lock().unwrap() = found.into();
                }
            }
            if output.blocking_send(buffer[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    /* Writing can block while the shell is busy, so it has its own thread. */
    let (exited_tx, mut exited) = tokio::sync::oneshot::channel::<()>();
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
                        Some(Input::Resize(cols, rows)) => resize(cols, rows),
                        None => break,
                    },
                    _ = &mut exited => break,
                }
            }
        });
        /* ConPTY gives the last output a moment before it is closed. */
        std::thread::sleep(std::time::Duration::from_millis(100));
        drop(writer);
        drop(resize);
    });
    std::thread::spawn(move || {
        let note = wait();
        let _ = exited_tx.send(());
        ended(note);
    });
    Ok(Started { run, folder })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_folder_on_a_drive_is_taken_from_the_output() {
        assert_eq!(osc_folder("a\x1b]9;9;\"C:\\Users\\demo\"\x07b").as_deref(), Some("C:\\Users\\demo"));
        assert_eq!(osc_folder("\x1b]7;file://pc/C:/a%20b\x1b\\").as_deref(), Some("C:\\a b"));
        for bad in ["\x1b]9;9;\\\\host\\share\x07", "\x1b]9;9;C:\\a|b\x07", "\x1b]9;9;relative\x07", "plain"] {
            assert_eq!(osc_folder(bad), None, "{bad:?}");
        }
    }
}
