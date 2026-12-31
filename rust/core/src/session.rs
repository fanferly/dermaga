// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Signing in to a saved server or to what the server form describes: the order of the
//! questions, key files, remembering, and trying again after a wrong password.

use crate::hostkeys::HostKeys;
use crate::ssh::{self, Attempt, Connection, Credential, Failure, Prompter};
use crate::store::Object;
use crate::{paths, Result};
use russh::keys::PrivateKey;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use zeroize::Zeroizing;

const MAX_KEY_FILE: u64 = 1024 * 1024;
const PPK_HINT: &str =
    "This PuTTY key format is not supported. Open it in PuTTYgen, then Conversions > Export OpenSSH key, and select the exported file.";

/// The saved secrets of the server in question.
pub trait Secret: Send + Sync {
    fn get(&self, kind: &str) -> Option<Zeroizing<String>>;
    fn set(&self, kind: &str, value: &str) -> Result<bool>;
    fn available(&self) -> bool;
}

/// Key files on other computers that the user allowed.
pub trait NetworkKeys: Send + Sync {
    fn has(&self, file: &str) -> bool;
    fn add(&self, file: &str);
}

pub struct Profile {
    pub server: Object,
    pub prompt: Prompter,
    pub hostkeys: Arc<HostKeys>,
    pub secrets: Arc<dyn Secret>,
    pub network_keys: Arc<dyn NetworkKeys>,
    /// Ask again after a wrong password. A test of the form says that it is wrong instead.
    pub ask_again: bool,
    /// What `~` in a key path stands for.
    pub home: PathBuf,
}

fn field<'a>(server: &'a Object, key: &str) -> &'a str {
    server.get(key).and_then(Value::as_str).unwrap_or("")
}

struct Given {
    credential: Credential,
    /// Saved once the server has accepted it.
    remember: Option<(&'static str, Zeroizing<String>)>,
}

/// The answer of a password or passphrase dialog.
fn answer(value: &Value) -> Option<(Zeroizing<String>, bool)> {
    if !value.is_object() {
        return None;
    }
    Some((Zeroizing::new(value["value"].as_str().unwrap_or("").to_string()), value["remember"] == true))
}

impl Profile {
    fn who(&self, username: &str, extra: Value) -> Value {
        let s = &self.server;
        let mut out = json!({ "name": s.get("name"), "host": s.get("host"), "port": s.get("port"), "username": username });
        if let (Some(out), Value::Object(extra)) = (out.as_object_mut(), extra) {
            out.extend(extra);
        }
        out
    }

    fn can_remember(&self) -> bool {
        field(&self.server, "auth") != "ask" && self.secrets.available()
    }

    async fn password(&self, username: &str, failed: bool) -> std::result::Result<Option<Given>, Failure> {
        let mut extra = json!({ "canRemember": self.can_remember() });
        if failed {
            extra["failed"] = true.into();
        }
        let reply = (self.prompt)("password", self.who(username, extra)).await;
        Ok(answer(&reply).map(|(value, remember)| Given {
            remember: remember.then(|| ("password", value.clone())),
            credential: Credential::Password(value),
        }))
    }

    async fn key(&self, username: &str) -> std::result::Result<Given, Failure> {
        let mut file = field(&self.server, "keyPath").to_string();
        if let Some(rest) = file.strip_prefix('~').filter(|r| r.is_empty() || r.starts_with(['/', '\\'])) {
            file = format!("{}{rest}", self.home.display());
        }
        /* Asked before the file system sees the path: looking at it already contacts that computer. */
        if paths::is_network_path(&file, cfg!(windows)) && !self.network_keys.has(&file) {
            let data = self.who(username, json!({ "computer": paths::network_host(&file), "path": file }));
            if (self.prompt)("network-key", data).await != true {
                return Err(Failure::cancelled("The key file on another computer was not opened"));
            }
            self.network_keys.add(&file);
        }
        let name = Path::new(&file).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let text = read_key(Path::new(&file)).map_err(|code| Failure::error(format!("Cannot read key file \"{name}\" ({code})")))?;

        let putty = text.starts_with("PuTTY-User-Key-File-");
        let decode = |passphrase: Option<&str>| russh::keys::decode_secret_key(&text, passphrase.filter(|p| !p.is_empty()));
        let locked = || match decode(None) {
            Ok(_) => false,
            Err(russh::keys::Error::KeyIsEncrypted) => true,
            Err(_) => text.contains("ENCRYPTED") || (putty && !text.contains("Encryption: none")),
        };
        let mut passphrase = self.secrets.get("passphrase");
        let mut parsed: std::result::Result<PrivateKey, _> = decode(passphrase.as_ref().map(|p| p.as_str()));
        let (mut remember, mut asked) = (false, false);
        let key = loop {
            match parsed {
                Ok(key) => break key,
                Err(e) => {
                    if !locked() {
                        return Err(Failure::error(if putty {
                            PPK_HINT.to_string()
                        } else {
                            format!("Cannot use this key file: {}", ssh::server_text(&e.to_string(), 200))
                        }));
                    }
                }
            }
            let data = self.who(username, json!({ "failed": asked, "keyName": name, "canRemember": self.secrets.available() }));
            let reply = (self.prompt)("passphrase", data).await;
            let Some((value, wanted)) = answer(&reply) else { return Err(Failure::cancelled("Connection cancelled")) };
            asked = true;
            remember = wanted;
            parsed = decode(Some(&value));
            passphrase = Some(value);
        };
        Ok(Given { credential: Credential::Key(Arc::new(key)), remember: passphrase.filter(|_| remember).map(|p| ("passphrase", p)) })
    }

    /// Connects and signs in, asking what is needed. Also gives the user name that was used.
    pub async fn sign_in(&self) -> std::result::Result<(Connection, String), Failure> {
        let server = &self.server;
        if field(server, "kind") == "wsl" {
            return Err(Failure::error("WSL connections come in a later version"));
        }
        let cancelled = || Failure::cancelled("Connection cancelled");
        let mut username = field(server, "username").to_string();
        if username.is_empty() {
            let reply = (self.prompt)("username", self.who("", json!({}))).await;
            username = reply["value"].as_str().filter(|v| !v.is_empty()).ok_or_else(cancelled)?.to_string();
        }
        let auth = field(server, "auth");
        let mut given = if auth == "key" {
            self.key(&username).await?
        } else {
            match self.secrets.get("password").filter(|_| auth == "password") {
                Some(saved) => Given { credential: Credential::Password(saved), remember: None },
                None => self.password(&username, false).await?.ok_or_else(cancelled)?,
            }
        };
        let port = server.get("port").and_then(Value::as_u64).and_then(|p| u16::try_from(p).ok()).unwrap_or(22);
        let connection = loop {
            let attempt = Attempt {
                host: field(server, "host"),
                port,
                user: &username,
                legacy: server.get("legacyAlgorithms") == Some(&Value::Bool(true)),
                credential: &given.credential,
                who: self.who(&username, json!({})),
                hostkeys: self.hostkeys.clone(),
                prompt: self.prompt.clone(),
            };
            match ssh::connect(attempt).await {
                Ok(connection) => break connection,
                Err(e) if e.rejected && matches!(given.credential, Credential::Password(_)) && self.ask_again => {
                    given = self.password(&username, true).await?.ok_or_else(|| Failure::cancelled("Authentication failed"))?;
                }
                Err(e) => return Err(e),
            }
        };
        if let Some((kind, value)) = given.remember {
            /* The connection is there; not being able to remember is no reason to drop it. */
            let _ = self.secrets.set(kind, &value);
        }
        Ok((connection, username))
    }
}

/// The text of a key file, or a short code of why it cannot be read.
fn read_key(file: &Path) -> std::result::Result<Zeroizing<String>, String> {
    use std::io::Read;
    let code = |e: std::io::Error| match e.kind() {
        std::io::ErrorKind::NotFound => "ENOENT".to_string(),
        std::io::ErrorKind::PermissionDenied => "EACCES".to_string(),
        kind => kind.to_string(),
    };
    if !std::fs::metadata(file).map_err(code)?.is_file() {
        return Err("not a key file".into());
    }
    let mut text = Zeroizing::new(String::new());
    std::fs::File::open(file).map_err(code)?.take(MAX_KEY_FILE + 1).read_to_string(&mut text).map_err(code)?;
    if text.len() as u64 > MAX_KEY_FILE {
        return Err("not a key file".into());
    }
    Ok(text)
}

/* Network paths exist on Windows only, so this runs there. */
#[cfg(windows)]
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct Nothing;
    impl Secret for Nothing {
        fn get(&self, _: &str) -> Option<Zeroizing<String>> {
            None
        }
        fn set(&self, _: &str, _: &str) -> crate::Result<bool> {
            Ok(false)
        }
        fn available(&self) -> bool {
            false
        }
    }

    #[derive(Default)]
    struct Kept(Mutex<Vec<String>>);
    impl NetworkKeys for Kept {
        fn has(&self, file: &str) -> bool {
            self.0.lock().unwrap().iter().any(|f| f == file)
        }
        fn add(&self, file: &str) {
            self.0.lock().unwrap().push(file.into());
        }
    }

    #[tokio::test]
    async fn a_key_file_on_another_computer_is_opened_only_when_allowed() {
        let dir = std::env::temp_dir().join(format!("netkey-{}", crate::js::new_id()));
        let asked = Arc::new(Mutex::new(Vec::new()));
        let kept = Arc::new(Kept::default());
        let file = "\\\\nas.example.test\\keys\\id";
        let profile = |allow: bool| {
            let asked = asked.clone();
            Profile {
                server: json!({ "name": "n", "host": "h.example.test", "port": 22, "keyPath": file }).as_object().unwrap().clone(),
                prompt: Arc::new(move |kind, data| {
                    asked.lock().unwrap().push((kind.to_string(), data["computer"].clone()));
                    Box::pin(async move { Value::Bool(allow) })
                }),
                hostkeys: Arc::new(HostKeys::open(dir.join("known_hosts.json"), &(Arc::new(|_| {}) as crate::files::Notify)).unwrap()),
                secrets: Arc::new(Nothing),
                network_keys: kept.clone(),
                ask_again: true,
                home: dir.clone(),
            }
        };
        let refused = profile(false).key("sam").await.err().unwrap();
        assert!(refused.cancelled && kept.0.lock().unwrap().is_empty(), "{}", refused.message);
        assert_eq!(asked.lock().unwrap()[0], ("network-key".to_string(), json!("nas.example.test")));
        /* Allowed: remembered, and only then is the file looked for. */
        let failed = profile(true).key("sam").await.err().unwrap();
        assert!(failed.message.starts_with("Cannot read key file"), "{}", failed.message);
        assert_eq!(*kept.0.lock().unwrap(), [file]);
    }
}
