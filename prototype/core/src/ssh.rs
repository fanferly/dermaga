// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! SSH connections through russh: host key check, sign-in, shell and SFTP channels.

use crate::knownhosts::{HostKey, KnownHosts};
use crate::validate::{self, server_text};
use crate::Result;
use futures::future::BoxFuture;
use russh::client::{self, AuthResult, KeyboardInteractiveAuthResponse as Kbd};
use russh::keys::{Algorithm, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{ChannelMsg, MethodKind};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;
use zeroize::Zeroizing;

pub const MAX_PROMPTS: usize = 10;
pub const MAX_ROUNDS: usize = 10;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const KEEPALIVE: Duration = Duration::from_secs(20);
const MAX_KEY_FILE: u64 = 1024 * 1024;
const REFUSED_CHANGED: &str = "Host key has CHANGED. Connection refused.";

/// A question to the user.
#[derive(Clone, serde::Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Question {
    HostKey { host: String, port: u16, r#type: String, fingerprint: String },
    Keyboard { title: String, instructions: String, prompts: Vec<Line> },
}

#[derive(Clone, serde::Serialize)]
pub struct Line {
    pub prompt: String,
    pub echo: bool,
}

/// Asks the user; `None` means cancelled. A trusted host key is any answer at all.
pub type Asker = Arc<dyn Fn(Question) -> BoxFuture<'static, Option<Vec<Zeroizing<String>>>> + Send + Sync>;

pub enum Auth {
    Password(Zeroizing<String>),
    Key { path: std::path::PathBuf, passphrase: Zeroizing<String> },
}

pub struct Target {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: Auth,
}

struct Handler {
    host: String,
    port: u16,
    known: Arc<KnownHosts>,
    ask: Asker,
    /// Set while a dialog is open: that time does not count against the time limit.
    waiting: Arc<AtomicBool>,
    refusal: Arc<Mutex<Option<String>>>,
    ended: Arc<Mutex<Option<String>>>,
}

impl client::Handler for Handler {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> std::result::Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            *self.refusal.lock().unwrap() = Some("Host certificates are not supported.".into());
            return Ok(false);
        };
        let seen = HostKey { r#type: key.algorithm().as_str().to_string(), fingerprint: key.fingerprint(HashAlg::Sha256).to_string() };
        if let Some(known) = self.known.get(&self.host, self.port) {
            if known.fingerprint == seen.fingerprint {
                return Ok(true);
            }
            *self.refusal.lock().unwrap() = Some(format!(
                "{REFUSED_CHANGED} Saved: {} {}. Offered: {} {}.",
                known.r#type, known.fingerprint, seen.r#type, seen.fingerprint
            ));
            return Ok(false);
        }
        self.waiting.store(true, Ordering::SeqCst);
        let answer = (self.ask)(Question::HostKey {
            host: self.host.clone(),
            port: self.port,
            r#type: seen.r#type.clone(),
            fingerprint: seen.fingerprint.clone(),
        })
        .await;
        self.waiting.store(false, Ordering::SeqCst);
        if answer.is_none() {
            *self.refusal.lock().unwrap() = Some("Host key was not trusted".into());
            return Ok(false);
        }
        if let Err(e) = self.known.set(&self.host, self.port, seen) {
            *self.refusal.lock().unwrap() = Some(e);
            return Ok(false);
        }
        Ok(true)
    }

    async fn disconnected(&mut self, reason: client::DisconnectReason<Self::Error>) -> std::result::Result<(), Self::Error> {
        let text = match &reason {
            client::DisconnectReason::ReceivedDisconnect(_) => "The server closed the connection".to_string(),
            client::DisconnectReason::Error(e) => format!("Connection lost ({})", server_text(&e.to_string(), 200)),
        };
        self.ended.lock().unwrap().get_or_insert(text);
        match reason {
            client::DisconnectReason::ReceivedDisconnect(_) => Ok(()),
            client::DisconnectReason::Error(e) => Err(e),
        }
    }
}

/// Gives up after `CONNECT_TIMEOUT` of waiting for the server; dialogs do not count.
async fn limited<T>(work: impl std::future::Future<Output = T>, waiting: &AtomicBool) -> Result<T> {
    tokio::pin!(work);
    let step = Duration::from_millis(100);
    let mut spent = Duration::ZERO;
    loop {
        tokio::select! {
            out = &mut work => return Ok(out),
            _ = tokio::time::sleep(step) => {
                if !waiting.load(Ordering::SeqCst) {
                    spent += step;
                    if spent >= CONNECT_TIMEOUT {
                        return Err("Connection timed out".into());
                    }
                }
            }
        }
    }
}

/// The saved key type goes first, so that a server with several keys offers the same one.
fn preferred(known: Option<&HostKey>) -> russh::Preferred {
    let mut preferred = russh::Preferred::DEFAULT;
    let mut order: Vec<Algorithm> = preferred.key.to_vec();
    /* russh offers SHA-1 host signatures by default; the prototype does not. */
    order.retain(|a| *a != Algorithm::Rsa { hash: None });
    if let Some(known) = known {
        order.sort_by_key(|a| {
            let name = a.as_str();
            let same = name == known.r#type || (known.r#type == "ssh-rsa" && name.starts_with("rsa-sha2-"));
            !same
        });
    }
    preferred.key = order.into();
    preferred
}

fn error_text(e: &russh::Error) -> String {
    match e {
        russh::Error::IO(io) => match io.kind() {
            std::io::ErrorKind::ConnectionRefused => "Connection refused".into(),
            std::io::ErrorKind::ConnectionReset => "Connection reset by the server".into(),
            _ => server_text(&io.to_string(), 200),
        },
        russh::Error::NoCommonAlgo { kind, .. } => {
            format!("The server only offers old or unknown algorithms ({kind:?}). This prototype does not connect to it.")
        }
        other => server_text(&other.to_string(), 300),
    }
}

pub fn load_key(path: &std::path::Path, passphrase: &str) -> Result<PrivateKey> {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let fail = |why: String| format!("Cannot use key file \"{}\": {why}", server_text(&name, 100));
    let meta = std::fs::metadata(path).map_err(|e| fail(e.kind().to_string()))?;
    if !meta.is_file() || meta.len() > MAX_KEY_FILE {
        return Err(fail("not a key file".into()));
    }
    let text = Zeroizing::new(std::fs::read_to_string(path).map_err(|e| fail(e.kind().to_string()))?);
    if text.starts_with("PuTTY-User-Key-File-") {
        return Err(fail("PuTTY keys are not supported; export an OpenSSH key".into()));
    }
    let password = (!passphrase.is_empty()).then_some(passphrase);
    russh::keys::decode_secret_key(&text, password).map_err(|e| {
        let locked = text.contains("ENCRYPTED") || matches!(e, russh::keys::Error::KeyIsEncrypted);
        if passphrase.is_empty() && locked {
            fail("enter its passphrase".into())
        } else if password.is_some() {
            fail(format!("wrong passphrase, or a format that is not supported ({e})"))
        } else {
            fail(e.to_string())
        }
    })
}

pub struct Connection {
    handle: client::Handle<Handler>,
    ended: Arc<Mutex<Option<String>>>,
}

pub async fn connect(target: Target, known: Arc<KnownHosts>, ask: Asker) -> Result<Connection> {
    let waiting = Arc::new(AtomicBool::new(false));
    let refusal = Arc::new(Mutex::new(None));
    let ended = Arc::new(Mutex::new(None));
    let key = match &target.auth {
        Auth::Key { path, passphrase } => Some(load_key(path, passphrase)?),
        Auth::Password(_) => None,
    };
    let mut config = client::Config::default();
    config.preferred = preferred(known.get(&target.host, target.port).as_ref());
    config.keepalive_interval = Some(KEEPALIVE);
    config.keepalive_max = 3;
    config.nodelay = true;
    let handler = Handler {
        host: target.host.clone(),
        port: target.port,
        known,
        ask: ask.clone(),
        waiting: waiting.clone(),
        refusal: refusal.clone(),
        ended: ended.clone(),
    };
    let refused = |e: russh::Error| refusal.lock().unwrap().take().unwrap_or_else(|| error_text(&e));
    let socket = tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::TcpStream::connect((target.host.as_str(), target.port)))
        .await
        .map_err(|_| "Connection timed out".to_string())?
        .map_err(|e| refused(e.into()))?;
    let _ = socket.set_nodelay(true);
    let mut handle = limited(client::connect_stream(Arc::new(config), socket, handler), &waiting).await?.map_err(refused)?;
    sign_in(&mut handle, &target, key, &ask, &waiting).await?;
    Ok(Connection { handle, ended })
}

/// A step of the sign-in under the time limit.
async fn step<T, E: std::fmt::Display>(
    work: impl std::future::Future<Output = std::result::Result<T, E>>,
    waiting: &AtomicBool,
) -> Result<T> {
    limited(work, waiting).await?.map_err(|e| server_text(&e.to_string(), 300))
}

async fn sign_in(
    handle: &mut client::Handle<Handler>,
    target: &Target,
    key: Option<PrivateKey>,
    ask: &Asker,
    waiting: &AtomicBool,
) -> Result<()> {
    let user = target.user.as_str();
    let (mut methods, mut partial) = match step(handle.authenticate_none(user), waiting).await? {
        AuthResult::Success => return Ok(()),
        AuthResult::Failure { remaining_methods, partial_success } => (remaining_methods, partial_success),
    };
    let failed = if key.is_some() { "The server rejected this key" } else { "Authentication failed" };
    let password = match &target.auth {
        Auth::Password(p) => Some(p),
        Auth::Key { .. } => None,
    };
    let mut tried_password = false;
    let result = if let Some(key) = key {
        if !methods.contains(&MethodKind::PublicKey) {
            return Err("The server does not take keys.".into());
        }
        /* RSA is only ever signed with SHA-2. */
        let hash = if key.algorithm().is_rsa() {
            step(handle.best_supported_rsa_hash(), waiting).await?.flatten().or(Some(HashAlg::Sha256))
        } else {
            None
        };
        Some(step(handle.authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::new(key), hash)), waiting).await?)
    } else if let (Some(password), true) = (password, methods.contains(&MethodKind::Password)) {
        tried_password = true;
        Some(step(handle.authenticate_password(user, password.as_str()), waiting).await?)
    } else {
        None
    };
    match result {
        Some(AuthResult::Success) => return Ok(()),
        Some(AuthResult::Failure { remaining_methods, partial_success }) => {
            methods = remaining_methods;
            partial = partial_success;
        }
        None => {}
    }
    /* One password attempt per connection, unless the server asks for a further step. */
    if !methods.contains(&MethodKind::KeyboardInteractive) || (!partial && (tried_password || password.is_none())) {
        return Err(failed.into());
    }
    let mut reply = step(handle.authenticate_keyboard_interactive_start(user, None::<String>), waiting).await?;
    let mut rounds = 0;
    let mut filled = false;
    loop {
        let (name, instructions, prompts) = match reply {
            Kbd::Success => return Ok(()),
            Kbd::Failure { .. } => return Err("Authentication failed".into()),
            Kbd::InfoRequest { name, instructions, prompts } => (name, instructions, prompts),
        };
        rounds += 1;
        if rounds > MAX_ROUNDS {
            return Err(format!("The server asked for answers more than {MAX_ROUNDS} times, so the connection was stopped"));
        }
        if prompts.len() > MAX_PROMPTS {
            return Err(format!(
                "The server asked {} questions at once (at most {MAX_PROMPTS} are accepted), so the connection was stopped",
                prompts.len()
            ));
        }
        let mut answers: Vec<String> = Vec::new();
        let only_password = match (password, prompts.as_slice()) {
            (Some(p), [only]) if !filled && !only.echo && is_password_question(&only.prompt) => Some(p),
            _ => None,
        };
        if let Some(p) = only_password {
            filled = true;
            answers.push(p.to_string());
        } else if !prompts.is_empty() {
            let question = Question::Keyboard {
                title: server_text(&name, 200),
                instructions: server_text(&instructions, 2000),
                prompts: prompts.iter().map(|p| Line { prompt: server_text(&p.prompt, 300), echo: p.echo }).collect(),
            };
            waiting.store(true, Ordering::SeqCst);
            let given = ask(question).await;
            waiting.store(false, Ordering::SeqCst);
            let given = given.ok_or("Connection cancelled")?;
            answers.extend(given.iter().take(prompts.len()).map(|a| a.to_string()));
            answers.resize(prompts.len(), String::new());
        }
        reply = step(handle.authenticate_keyboard_interactive_respond(answers), waiting).await?;
    }
}

fn is_password_question(prompt: &str) -> bool {
    let p = prompt.to_lowercase();
    p.contains("password") && !["one-time", "one time", "onetime", "otp", "code", "token", "new password"].iter().any(|w| p.contains(w))
}

/// What the window sends to a terminal.
pub enum Input {
    Data(Vec<u8>),
    Resize(u16, u16),
}

impl Connection {
    /// Why the connection ended, when it has.
    pub fn ended(&self) -> Option<String> {
        self.ended.lock().unwrap().clone()
    }

    /// Opens a shell. Output goes to `output` until the shell ends; the result says how.
    pub async fn shell(
        &self,
        cols: u16,
        rows: u16,
        mut input: mpsc::UnboundedReceiver<Input>,
        output: mpsc::Sender<Vec<u8>>,
    ) -> Result<impl std::future::Future<Output = String> + Send + 'static> {
        let fail = |e: russh::Error| format!("Could not open a shell: {}", error_text(&e));
        let channel = self.handle.channel_open_session().await.map_err(fail)?;
        channel.request_pty(false, "xterm-256color", cols.into(), rows.into(), 0, 0, &[]).await.map_err(fail)?;
        channel.request_shell(false).await.map_err(fail)?;
        let (mut read, write) = channel.split();
        let writer = tokio::spawn(async move {
            while let Some(message) = input.recv().await {
                let sent = match message {
                    Input::Data(data) => write.data_bytes(data).await,
                    Input::Resize(cols, rows) => write.window_change(cols.into(), rows.into(), 0, 0).await,
                };
                if sent.is_err() {
                    break;
                }
            }
            let _ = write.close().await;
        });
        let ended = self.ended.clone();
        Ok(async move {
            let mut note = None;
            'read: while let Some(message) = read.wait().await {
                match message {
                    ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                        /* russh joins waiting packets; in pieces the flow control stays exact. */
                        for piece in data.chunks(crate::flow::PIECE) {
                            if output.send(piece.to_vec()).await.is_err() {
                                break 'read;
                            }
                        }
                    }
                    ChannelMsg::ExitStatus { exit_status } => note = Some(format!("Session ended (exit {exit_status})")),
                    ChannelMsg::ExitSignal { signal_name, .. } => note = Some(format!("Session ended ({signal_name:?})")),
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
            writer.abort();
            /* The handler is told why a moment after the channels close. */
            if note.is_none() {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            note.or_else(|| ended.lock().unwrap().clone()).unwrap_or_else(|| "Connection lost".into())
        })
    }

    pub async fn sftp(&self) -> Result<crate::sftp::Sftp> {
        let fail = |e: russh::Error| format!("Could not open SFTP: {}", error_text(&e));
        let channel = self.handle.channel_open_session().await.map_err(fail)?;
        channel.request_subsystem(true, "sftp").await.map_err(fail)?;
        crate::sftp::Sftp::start(channel.into_stream()).await
    }

    pub async fn close(&self) {
        let _ = self.handle.disconnect(russh::Disconnect::ByApplication, "", "").await;
    }
}

/// The form's fields after checks.
pub fn target(host: &str, port: u32, user: &str, auth: Auth) -> Result<Target> {
    let (Auth::Password(secret) | Auth::Key { passphrase: secret, .. }) = &auth;
    if secret.len() > validate::MAX_SECRET {
        return Err("The password or passphrase is too long.".into());
    }
    Ok(Target { host: validate::host(host)?, port: validate::port(port)?, user: validate::user(user)?, auth })
}
