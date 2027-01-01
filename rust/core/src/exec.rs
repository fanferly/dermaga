// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! One command on the server, as `exec` of `src/core/session.js`.

use crate::ssh::{server_text, Connection};
use crate::Result;
use russh::{ChannelMsg, Sig};
use std::time::Duration;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

const MAX_OUTPUT: usize = 16 * 1024;
/* How long a command that was told to stop is waited for. */
const CANCEL_WAIT: Duration = Duration::from_millis(3000);
const EXIT_WAIT: Duration = Duration::from_millis(500);
const PROBE_WAIT: Duration = Duration::from_secs(20);

#[derive(Default)]
pub struct Output {
    pub code: Option<u32>,
    pub signal: Option<String>,
    pub stdout: String,
    pub stderr: String,
    pub cancelled: bool,
    /* Told to stop, it did not say that it has. */
    pub still_running: bool,
}

pub enum ExecError {
    /// The server does not run commands for this account.
    Refused(String),
    Other(String),
}

impl From<ExecError> for String {
    fn from(e: ExecError) -> String {
        match e {
            ExecError::Refused(m) | ExecError::Other(m) => m,
        }
    }
}

fn keep(out: &mut Vec<u8>, data: &[u8]) {
    if out.len() < MAX_OUTPUT {
        out.extend_from_slice(data);
    }
}

pub async fn exec(
    connection: &Connection,
    command: &str,
    cancel: &CancellationToken,
    close_input: bool,
) -> std::result::Result<Output, ExecError> {
    if cancel.is_cancelled() {
        return Ok(Output { cancelled: true, ..Output::default() });
    }
    let refused = |message: String| {
        ExecError::Refused(format!(
            "The server refused to run the command{}",
            if message.is_empty() { message } else { format!(": {message}") }
        ))
    };
    let lost = || ExecError::Other("Connection lost while the server was working".into());
    let mut channel = connection.handle.channel_open_session().await.map_err(|e| refused(server_text(&e.to_string(), 200)))?;
    channel.exec(true, command).await.map_err(|_| lost())?;

    let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
    let mut out = Output::default();
    let mut exited = false;
    let mut deadline: Option<Instant> = None;
    let mut stopping = false;
    if close_input {
        let _ = channel.eof().await;
    }
    loop {
        let waiting = async {
            match deadline {
                Some(at) => tokio::time::sleep_until(at).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = cancel.cancelled(), if !stopping => {
                stopping = true;
                let _ = channel.signal(Sig::TERM).await;
                deadline = Some(Instant::now() + CANCEL_WAIT);
            }
            _ = waiting => {
                if stopping {
                    let _ = channel.close().await;
                    return Ok(Output { cancelled: true, still_running: true, ..Output::default() });
                }
                break;
            }
            message = channel.wait() => match message {
                Some(ChannelMsg::Data { data }) => keep(&mut stdout, &data),
                Some(ChannelMsg::ExtendedData { data, .. }) => keep(&mut stderr, &data),
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    exited = true;
                    out.code = Some(exit_status);
                }
                Some(ChannelMsg::ExitSignal { signal_name, .. }) => {
                    exited = true;
                    out.signal = Some(match signal_name {
                        Sig::Custom(name) => server_text(&name, 20),
                        known => format!("SIG{known:?}"),
                    });
                }
                Some(ChannelMsg::Failure) => return Err(refused(String::new())),
                Some(ChannelMsg::Close) | None => break,
                _ => {}
            }
        }
    }
    if stopping {
        return Ok(Output { cancelled: true, ..Output::default() });
    }
    if !exited {
        /* No exit status: give a lost connection a moment to show itself. */
        tokio::time::sleep(EXIT_WAIT).await;
        if connection.ended.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
            return Err(lost());
        }
    }
    out.stdout = String::from_utf8_lossy(&stdout).into_owned();
    out.stderr = String::from_utf8_lossy(&stderr).into_owned();
    Ok(out)
}

/// Whether commands really run: a forced command may accept the request and do nothing.
pub async fn probe(connection: &Connection) -> Result<bool> {
    let cancel = CancellationToken::new();
    match tokio::time::timeout(PROBE_WAIT, exec(connection, "printf DERMAGA-OK", &cancel, true)).await {
        Ok(Ok(result)) => Ok(result.stdout.ends_with("DERMAGA-OK")),
        Ok(Err(ExecError::Refused(_))) | Err(_) => Ok(false),
        Ok(Err(ExecError::Other(e))) => Err(e),
    }
}
