// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Which system a server runs, for the picture on its tab. A fixed command on a channel of its
//! own; anything that goes wrong means no answer, and nothing is said about it.

use crate::ssh::{Connection, Files};
use russh::ChannelMsg;
use std::time::Duration;

const COMMAND: &str = "uname -s; cat /etc/os-release 2>/dev/null; sw_vers 2>/dev/null";
const WAIT: Duration = Duration::from_secs(5);
const UNASKED: Duration = Duration::from_secs(2);
const MAX_OUTPUT: usize = 4 * 1024;
const MAX_NAME: usize = 40;
/* Devices that give a connection one channel only, which is the terminal's. */
const ONE_CHANNEL: [&str; 4] = ["Cisco", "ROSSSH", "HUAWEI", "Comware"];

/// `("linux" | "macos" | "windows" | "server", name)`.
pub type System = (&'static str, String);

/// File access goes first: waits until its first opening has ended, or until nobody has
/// asked for it in `UNASKED`. File access itself never waits for this.
pub async fn after_files(connection: &Connection) {
    let mut files = connection.files.subscribe();
    let asked = tokio::time::timeout(UNASKED, files.wait_for(|f| *f > Files::NotAsked)).await.is_ok();
    if asked {
        let _ = files.wait_for(|f| *f == Files::Tried).await;
    }
}

pub async fn detect(connection: &Connection) -> Option<System> {
    let banner = connection.banner();
    if banner.contains("OpenSSH_for_Windows") {
        return Some(("windows", "Windows".into()));
    }
    if ONE_CHANNEL.iter().any(|device| banner.contains(device)) {
        return None;
    }
    let until = tokio::time::Instant::now() + WAIT;
    let mut channel = tokio::time::timeout_at(until, connection.handle.channel_open_session()).await.ok()?.ok()?;
    let mut out = Vec::new();
    let read = async {
        channel.exec(true, COMMAND).await.ok()?;
        while let Some(message) = channel.wait().await {
            match message {
                ChannelMsg::Data { data } => {
                    out.extend_from_slice(&data[..data.len().min(MAX_OUTPUT - out.len())]);
                    if out.len() >= MAX_OUTPUT {
                        break;
                    }
                }
                ChannelMsg::Failure => return None,
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        Some(())
    };
    let answered = tokio::time::timeout_at(until, read).await;
    let _ = channel.close().await;
    answered.ok()??;
    parse(&String::from_utf8_lossy(&out))
}

/// The server is not trusted: only a few known fields are taken, without anything unusual.
fn clean(text: &str) -> String {
    let kept: String =
        text.trim().trim_matches(['"', '\'']).chars().filter(|c| c.is_alphanumeric() || " .-_()/+".contains(*c)).take(MAX_NAME).collect();
    kept.trim().to_string()
}

fn parse(out: &str) -> Option<System> {
    let mut lines = out.lines();
    let kernel = lines.next()?.trim();
    /* A device that answers with a sentence has no `uname`. */
    if kernel.is_empty() || kernel.len() > MAX_NAME || !kernel.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)) {
        return None;
    }
    let lines: Vec<&str> = lines.collect();
    let field = |key: &str| lines.iter().find_map(|l| l.strip_prefix(key)).map(clean).filter(|v| !v.is_empty());
    let named = |name: String, version: Option<String>| match version {
        Some(version) => clean(&format!("{name} {version}")),
        None => name,
    };
    Some(match kernel {
        "Linux" => {
            let name = field("NAME=").or_else(|| field("ID=")).unwrap_or_else(|| "Linux".into());
            ("linux", named(name, field("VERSION_ID=")))
        }
        "Darwin" => {
            let major = field("ProductVersion:").and_then(|v| v.split('.').next().map(str::to_string));
            ("macos", named("macOS".into(), major))
        }
        k if ["MINGW", "MSYS", "CYGWIN", "Windows"].iter().any(|w| k.starts_with(w)) => ("windows", "Windows".into()),
        other => ("server", other.to_string()),
    })
}

#[cfg(test)]
mod tests {
    use super::parse;

    #[test]
    fn what_a_server_says_about_itself() {
        let linux =
            "Linux\nPRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\nNAME=\"Ubuntu\"\nVERSION_ID=\"24.04\"\nVERSION=\"24.04 (Noble)\"\nID=ubuntu\n";
        assert_eq!(parse(linux), Some(("linux", "Ubuntu 24.04".into())));
        assert_eq!(parse("Linux\nID=arch\n"), Some(("linux", "arch".into())));
        assert_eq!(parse("Linux\n"), Some(("linux", "Linux".into())));
        assert_eq!(parse("Darwin\nProductName:\t\tmacOS\nProductVersion:\t\t15.1\n"), Some(("macos", "macOS 15".into())));
        assert_eq!(parse("MINGW64_NT-10.0\n"), Some(("windows", "Windows".into())));
        assert_eq!(parse("FreeBSD\n"), Some(("server", "FreeBSD".into())));
        assert_eq!(parse(""), None);
        assert_eq!(parse("% Unknown command.\n"), None);
        /* Markup, control characters and length are not taken over. */
        let odd = format!("Linux\nNAME=\"<img src=x>\u{1b}[31m{}\"\n", "a".repeat(200));
        let (_, name) = parse(&odd).unwrap();
        assert!(name.chars().count() <= 40 && !name.contains(['<', '>', '=', '\u{1b}', '[']), "{name}");
    }
}
