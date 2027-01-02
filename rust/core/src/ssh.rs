// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! SSH through russh: algorithms, the host key check, signing in and the channels. The
//! behaviour and the messages are those of `src/core/session.js`.

use crate::hostkeys::{HostKey, HostKeys};
use futures::future::BoxFuture;
use russh::client::{self, AuthResult, KeyboardInteractiveAuthResponse as Kbd};
use russh::keys::{Algorithm, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{MethodKind, MethodSet};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use zeroize::Zeroizing;

pub const MAX_PROMPTS: usize = 10;
pub const MAX_ROUNDS: usize = 10;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const KEEPALIVE: Duration = Duration::from_secs(20);
const CHANGED: &str = "Host key has CHANGED. Connection refused.";

/// Asks the window: the kind of question and what it is about. `Value::Null` means cancelled.
pub type Prompter = Arc<dyn Fn(&'static str, Value) -> BoxFuture<'static, Value> + Send + Sync>;

/// Why a sign-in did not happen. `cancelled`: the user's choice, not a failure.
#[derive(Debug, Clone)]
pub struct Failure {
    pub message: String,
    pub cancelled: bool,
    /// The server said no to the password or key.
    pub rejected: bool,
}

impl Failure {
    pub fn error(message: impl Into<String>) -> Self {
        Failure { message: message.into(), cancelled: false, rejected: false }
    }

    pub fn cancelled(message: impl Into<String>) -> Self {
        Failure { message: message.into(), cancelled: true, rejected: false }
    }
}

/* Control characters except tab and new line, and the ones that reorder text. */
fn unsafe_char(c: char) -> bool {
    matches!(c, '\0'..='\u{8}' | '\u{b}'..='\u{1f}' | '\u{7f}'..='\u{9f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// Text from a server, made safe to show.
pub fn server_text(value: &str, max: usize) -> String {
    value.chars().filter(|c| !unsafe_char(*c)).take(max).collect()
}

pub enum Credential {
    Password(Zeroizing<String>),
    Key(Arc<PrivateKey>),
}

pub struct Attempt<'a> {
    pub host: &'a str,
    pub port: u16,
    pub user: &'a str,
    /// Old algorithms are offered too, after the modern ones.
    pub legacy: bool,
    pub credential: &'a Credential,
    /// What every question says about the server.
    pub who: Value,
    pub hostkeys: Arc<HostKeys>,
    pub prompt: Prompter,
}

fn with(who: &Value, extra: Value) -> Value {
    let mut out = who.clone();
    if let (Some(out), Value::Object(extra)) = (out.as_object_mut(), extra) {
        out.extend(extra);
    }
    out
}

/// The default lists without anything that uses SHA-1 or CBC; with `legacy` those follow the
/// modern ones. A saved host key type goes first, so that the same key is offered again.
fn preferred(legacy: bool, known: Option<&HostKey>) -> russh::Preferred {
    use russh::{cipher, kex, mac};
    let default = russh::Preferred::DEFAULT;
    let mut kex_order: Vec<kex::Name> = default.kex.iter().copied().filter(|k| !k.as_ref().ends_with("sha1")).collect();
    let mut key: Vec<Algorithm> = default.key.iter().filter(|a| **a != Algorithm::Rsa { hash: None }).cloned().collect();
    let mut ciphers: Vec<cipher::Name> = default.cipher.iter().copied().filter(|c| !c.as_ref().ends_with("-cbc")).collect();
    let mut macs: Vec<mac::Name> =
        default.mac.iter().copied().filter(|m| !m.as_ref().starts_with("hmac-sha1") && m.as_ref() != "none").collect();
    if legacy {
        kex_order.extend([kex::DH_GEX_SHA1, kex::DH_G14_SHA1, kex::DH_G1_SHA1]);
        key.push(Algorithm::Rsa { hash: None });
        ciphers.extend([cipher::AES_128_CBC, cipher::AES_192_CBC, cipher::AES_256_CBC, cipher::TRIPLE_DES_CBC]);
        macs.push(mac::HMAC_SHA1);
    }
    if let Some(known) = known {
        key.sort_by_key(|a| {
            let name = a.as_str();
            !(name == known.r#type || (known.r#type == "ssh-rsa" && name.starts_with("rsa-sha2-")))
        });
    }
    russh::Preferred { kex: kex_order.into(), key: key.into(), cipher: ciphers.into(), mac: macs.into(), ..default }
}

fn io_text(e: &std::io::Error) -> String {
    use std::io::ErrorKind as K;
    match e.kind() {
        K::ConnectionRefused => "Connection refused".into(),
        K::HostUnreachable => "Host unreachable".into(),
        K::NetworkUnreachable => "Network unreachable".into(),
        K::TimedOut => "Connection timed out".into(),
        K::ConnectionReset => "Connection reset by the server".into(),
        K::UnexpectedEof | K::ConnectionAborted | K::BrokenPipe => "The server closed the connection".into(),
        _ => server_text(&e.to_string(), 200),
    }
}

fn error_text(e: &russh::Error, legacy: bool) -> String {
    match e {
        russh::Error::IO(io) => io_text(io),
        russh::Error::NoCommonAlgo { kind, .. } => {
            let what = match kind {
                russh::AlgorithmKind::Kex => "key exchange algorithm",
                russh::AlgorithmKind::Key => "host key format",
                russh::AlgorithmKind::Cipher => "cipher",
                russh::AlgorithmKind::Compression => "compression",
                russh::AlgorithmKind::Mac => "MAC",
            };
            let hint = if legacy { "" } else { ". This may be an old server: try \"Allow old, weaker encryption\" in its settings." };
            format!("Handshake failed: no matching {what}{hint}")
        }
        russh::Error::Disconnect | russh::Error::HUP => "The server closed the connection".into(),
        other => server_text(&other.to_string(), 300),
    }
}

pub struct Handler {
    host: String,
    port: u16,
    who: Value,
    hostkeys: Arc<HostKeys>,
    prompt: Prompter,
    /// Set while a dialog is open: that time does not count against the time limit.
    waiting: Arc<AtomicBool>,
    refusal: Arc<Mutex<Option<Failure>>>,
    ended: Arc<Mutex<Option<String>>>,
    banner: Arc<Mutex<String>>,
    legacy: bool,
}

impl Handler {
    fn refuse(&self, failure: Failure) -> std::result::Result<bool, russh::Error> {
        *self.refusal.lock().unwrap() = Some(failure);
        Ok(false)
    }
}

impl client::Handler for Handler {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> std::result::Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            return self.refuse(Failure::error("Host certificates are not supported."));
        };
        let seen = HostKey { r#type: key.algorithm().as_str().to_string(), fingerprint: key.fingerprint(HashAlg::Sha256).to_string() };
        if let Some(known) = self.hostkeys.get(&self.host, self.port) {
            if known.fingerprint == seen.fingerprint {
                return Ok(true);
            }
            /* Said, not asked: this connection is refused whatever the answer is. */
            let data = json!({ "type": seen.r#type, "fingerprint": seen.fingerprint, "oldType": known.r#type, "oldFingerprint": known.fingerprint });
            let asked = (self.prompt)("hostkey-changed", with(&self.who, data));
            let (hostkeys, host, port) = (self.hostkeys.clone(), self.host.clone(), self.port);
            tokio::spawn(async move {
                if asked.await["remove"] == true {
                    let _ = hostkeys.remove(&host, port);
                }
            });
            return self.refuse(Failure::error(CHANGED));
        }
        self.waiting.store(true, Ordering::SeqCst);
        let answer = (self.prompt)("hostkey", with(&self.who, json!({ "type": seen.r#type, "fingerprint": seen.fingerprint }))).await;
        self.waiting.store(false, Ordering::SeqCst);
        if answer != true {
            return self.refuse(Failure::cancelled("Host key was not trusted"));
        }
        if let Err(e) = self.hostkeys.set(&self.host, self.port, &seen) {
            return self.refuse(Failure::error(e));
        }
        Ok(true)
    }

    async fn kex_done(
        &mut self,
        _secret: Option<&[u8]>,
        _names: &russh::Names,
        session: &mut client::Session,
    ) -> std::result::Result<(), Self::Error> {
        *self.banner.lock().unwrap() = server_text(&String::from_utf8_lossy(session.remote_sshid()), 200);
        Ok(())
    }

    async fn disconnected(&mut self, reason: client::DisconnectReason<Self::Error>) -> std::result::Result<(), Self::Error> {
        let text = match &reason {
            client::DisconnectReason::ReceivedDisconnect(_) => "Connection lost".to_string(),
            /* A connection that is simply gone. */
            client::DisconnectReason::Error(russh::Error::Disconnect | russh::Error::HUP) => "Connection lost".to_string(),
            client::DisconnectReason::Error(russh::Error::IO(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                "Connection lost".to_string()
            }
            client::DisconnectReason::Error(e) => error_text(e, self.legacy),
        };
        self.ended.lock().unwrap().get_or_insert(text);
        match reason {
            client::DisconnectReason::ReceivedDisconnect(_) => Ok(()),
            client::DisconnectReason::Error(e) => Err(e),
        }
    }
}

/// Gives up after `CONNECT_TIMEOUT` of waiting for the server; dialogs do not count.
async fn limited<T>(work: impl std::future::Future<Output = T>, waiting: &AtomicBool) -> Option<T> {
    tokio::pin!(work);
    let step = Duration::from_millis(100);
    let mut spent = Duration::ZERO;
    loop {
        tokio::select! {
            out = &mut work => return Some(out),
            _ = tokio::time::sleep(step) => {
                if waiting.load(Ordering::SeqCst) {
                    spent = Duration::ZERO;
                } else {
                    spent += step;
                    if spent >= CONNECT_TIMEOUT {
                        return None;
                    }
                }
            }
        }
    }
}

/// A signed-in connection.
pub struct Connection {
    pub handle: client::Handle<Handler>,
    /// Why the connection ended, once it has.
    pub ended: Arc<Mutex<Option<String>>>,
    banner: Arc<Mutex<String>>,
    /// How far the first opening of file access is, so that the program's own questions come
    /// after it: a server with few channels to give is not asked for both at once.
    pub files: tokio::sync::watch::Sender<Files>,
}

/// See `Connection::files`.
#[derive(Clone, Copy, Debug, Default, PartialEq, PartialOrd)]
pub enum Files {
    #[default]
    NotAsked,
    Opening,
    /// Opened, or refused.
    Tried,
}

impl Connection {
    /// What the server calls itself while connecting, such as "SSH-2.0-OpenSSH_9.6".
    pub fn banner(&self) -> String {
        self.banner.lock().unwrap().clone()
    }

    pub async fn close(&self) {
        let _ = self.handle.disconnect(russh::Disconnect::ByApplication, "", "").await;
    }
}

/// One connection with one password or key.
pub async fn connect(attempt: Attempt<'_>) -> std::result::Result<Connection, Failure> {
    let waiting = Arc::new(AtomicBool::new(false));
    let refusal: Arc<Mutex<Option<Failure>>> = Default::default();
    let refused = refusal.clone();
    let work = sign_in(&attempt, waiting.clone(), refusal);
    let out = limited(work, &waiting).await.unwrap_or_else(|| Err(Failure::error("Connection timed out")));
    /* What this program refused says more than how the connection then broke. */
    out.map_err(|e| refused.lock().unwrap().take().unwrap_or(e))
}

async fn sign_in(
    attempt: &Attempt<'_>,
    waiting: Arc<AtomicBool>,
    refusal: Arc<Mutex<Option<Failure>>>,
) -> std::result::Result<Connection, Failure> {
    let legacy = attempt.legacy;
    let failed = |e: russh::Error| Failure::error(error_text(&e, legacy));
    let ended: Arc<Mutex<Option<String>>> = Default::default();
    let mut config = client::Config::default();
    config.preferred = preferred(legacy, attempt.hostkeys.get(attempt.host, attempt.port).as_ref());
    config.keepalive_interval = Some(KEEPALIVE);
    config.keepalive_max = 3;
    config.nodelay = true;
    if legacy {
        config.gex = client::GexParams::new(2048, 3072, 8192).map_err(failed)?;
    }
    let banner: Arc<Mutex<String>> = Default::default();
    let handler = Handler {
        host: attempt.host.into(),
        port: attempt.port,
        who: attempt.who.clone(),
        hostkeys: attempt.hostkeys.clone(),
        prompt: attempt.prompt.clone(),
        waiting: waiting.clone(),
        refusal,
        ended: ended.clone(),
        banner: banner.clone(),
        legacy,
    };
    let addresses: Vec<_> =
        tokio::net::lookup_host((attempt.host, attempt.port)).await.map_err(|_| Failure::error("Host not found"))?.collect();
    if addresses.is_empty() {
        return Err(Failure::error("Host not found"));
    }
    let socket = tokio::net::TcpStream::connect(addresses.as_slice()).await.map_err(|e| Failure::error(io_text(&e)))?;
    let _ = socket.set_nodelay(true);
    let mut handle = client::connect_stream(Arc::new(config), socket, handler).await.map_err(failed)?;
    authenticate(&mut handle, attempt, &waiting).await?;
    Ok(Connection { handle, ended, banner, files: Default::default() })
}

async fn authenticate(
    handle: &mut client::Handle<Handler>,
    attempt: &Attempt<'_>,
    waiting: &AtomicBool,
) -> std::result::Result<(), Failure> {
    let legacy = attempt.legacy;
    let failed = |e: russh::Error| Failure::error(error_text(&e, legacy));
    let user = attempt.user;
    let (password, key) = match attempt.credential {
        Credential::Password(p) => (Some(p), None),
        Credential::Key(k) => (None, Some(k)),
    };
    let rejected = || Failure {
        message: if key.is_some() { "The server rejected this key" } else { "Authentication failed" }.into(),
        cancelled: false,
        rejected: true,
    };
    let mut state: (MethodSet, bool) = match handle.authenticate_none(user).await.map_err(failed)? {
        AuthResult::Success => return Ok(()),
        AuthResult::Failure { remaining_methods, partial_success } => (remaining_methods, partial_success),
    };
    let (mut tried_key, mut tried_password, mut tried_keyboard) = (false, false, false);
    loop {
        let (methods, partial) = (&state.0, state.1);
        let result = match (key, password) {
            (Some(key), _) if !tried_key && methods.contains(&MethodKind::PublicKey) => {
                tried_key = true;
                let hash = if key.algorithm().is_rsa() {
                    match handle.best_supported_rsa_hash().await.map_err(failed)? {
                        Some(Some(hash)) => Some(hash),
                        /* SHA-1 signatures only for old servers that offer nothing better. */
                        _ if legacy => None,
                        _ => Some(HashAlg::Sha256),
                    }
                } else {
                    None
                };
                handle.authenticate_publickey(user, PrivateKeyWithHashAlg::new(key.clone(), hash)).await.map_err(failed)?
            }
            (_, Some(password)) if !tried_password && methods.contains(&MethodKind::Password) => {
                tried_password = true;
                handle.authenticate_password(user, password.as_str()).await.map_err(failed)?
            }
            /* One password attempt per connection, unless the server asks for a further step. */
            _ if !tried_keyboard
                && methods.contains(&MethodKind::KeyboardInteractive)
                && (partial || !tried_password)
                && (partial || key.is_none()) =>
            {
                tried_keyboard = true;
                match keyboard(handle, attempt, password, waiting).await? {
                    Some(result) => result,
                    None => return Ok(()),
                }
            }
            _ => return Err(rejected()),
        };
        state = match result {
            AuthResult::Success => return Ok(()),
            AuthResult::Failure { remaining_methods, partial_success } => (remaining_methods, partial_success),
        };
    }
}

fn is_password_question(prompt: &str) -> bool {
    let p = prompt.to_lowercase();
    p.contains("password") && !["one-time", "one time", "onetime", "otp", "code", "token", "new password"].iter().any(|w| p.contains(w))
}

/// Keyboard-interactive. `None`: signed in.
async fn keyboard(
    handle: &mut client::Handle<Handler>,
    attempt: &Attempt<'_>,
    password: Option<&Zeroizing<String>>,
    waiting: &AtomicBool,
) -> std::result::Result<Option<AuthResult>, Failure> {
    let legacy = attempt.legacy;
    let failed = |e: russh::Error| Failure::error(error_text(&e, legacy));
    let mut reply = handle.authenticate_keyboard_interactive_start(attempt.user, None::<String>).await.map_err(failed)?;
    let mut rounds = 0;
    let mut filled = false;
    loop {
        let (name, instructions, prompts) = match reply {
            Kbd::Success => return Ok(None),
            Kbd::Failure { remaining_methods, partial_success } => {
                return Ok(Some(AuthResult::Failure { remaining_methods, partial_success }))
            }
            Kbd::InfoRequest { name, instructions, prompts } => (name, instructions, prompts),
        };
        rounds += 1;
        if rounds > MAX_ROUNDS {
            return Err(Failure::error(format!(
                "The server asked for answers more than {MAX_ROUNDS} times, so the connection was stopped"
            )));
        }
        if prompts.len() > MAX_PROMPTS {
            return Err(Failure::error(format!(
                "The server asked {} questions at once (at most {MAX_PROMPTS} are accepted), so the connection was stopped",
                prompts.len()
            )));
        }
        let only_password = match (password, prompts.as_slice()) {
            (Some(p), [only]) if !filled && !only.echo && is_password_question(&only.prompt) => Some(p),
            _ => None,
        };
        let mut answers: Vec<String> = Vec::new();
        if let Some(p) = only_password {
            filled = true;
            answers.push(p.to_string());
        } else if !prompts.is_empty() {
            let data = json!({
                "title": server_text(&name, 200),
                "instructions": server_text(&instructions, 2000),
                "prompts": prompts.iter().map(|p| json!({ "prompt": server_text(&p.prompt, 300), "echo": p.echo })).collect::<Vec<_>>(),
            });
            waiting.store(true, Ordering::SeqCst);
            let given = (attempt.prompt)("keyboard", with(&attempt.who, data)).await;
            waiting.store(false, Ordering::SeqCst);
            let Value::Array(given) = given else { return Err(Failure::cancelled("Connection cancelled")) };
            answers.extend(given.iter().take(prompts.len()).map(|a| a.as_str().unwrap_or("").to_string()));
            answers.resize(prompts.len(), String::new());
        }
        reply = handle.authenticate_keyboard_interactive_respond(answers).await.map_err(failed)?;
    }
}
