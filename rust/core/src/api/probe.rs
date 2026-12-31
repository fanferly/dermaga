// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Connections for the server form (`src/core/probe.js`): a test, and looking for a start
//! folder. They save nothing but a host key that the user trusts.

use super::sessions::{Allowed, Status, Tab};
use super::{lock, object, text, App};
use crate::session::{NetworkKeys, Profile, Secret};
use crate::sftp::Sftp;
use crate::ssh::{Connection, Failure, Prompter};
use crate::store::{clean_server, Object};
use crate::{natural, paths, Result};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio::sync::Notify;
use zeroize::Zeroizing;

const MAX_FOLDERS: usize = 5000;

pub(super) struct Testing {
    key: String,
    stop: Arc<Notify>,
}

pub(super) struct Browsing {
    key: String,
    /// The connection of its own; `None` when a tab's connection is used.
    own: Option<Arc<Connection>>,
    sftp: Option<Sftp>,
}

/* Is the form still about the server that was saved, so that its secret may go there? */
fn same_account(a: &Object, b: &Object) -> bool {
    ["kind", "host", "port", "username", "distro"].iter().all(|k| a.get(*k) == b.get(*k))
}

/// What the form gave, or else what is saved for the very same account.
struct FromForm {
    app: Arc<App>,
    password: Option<Zeroizing<String>>,
    passphrase: Option<Zeroizing<String>>,
    stored: String,
    usable: (bool, bool),
}

impl Secret for FromForm {
    fn get(&self, kind: &str) -> Option<Zeroizing<String>> {
        let (given, usable) = match kind {
            "password" => (&self.password, self.usable.0),
            _ => (&self.passphrase, self.usable.1),
        };
        given.clone().filter(|g| !g.is_empty()).or_else(|| self.app.secrets.get(&self.stored, kind).filter(|_| usable))
    }
    fn set(&self, _: &str, _: &str) -> Result<bool> {
        Ok(false)
    }
    fn available(&self) -> bool {
        false
    }
}

/// Key files allowed only for this one attempt come on top of the saved ones.
struct ForNow {
    saved: Allowed,
    now: Mutex<HashSet<String>>,
}

impl NetworkKeys for ForNow {
    fn has(&self, file: &str) -> bool {
        self.saved.has(file) || lock(&self.now).contains(file)
    }
    fn add(&self, file: &str) {
        lock(&self.now).insert(file.into());
    }
}

fn sentence(text: &str) -> String {
    let done = text.ends_with(['.', '!', '?', '…']);
    format!("{text}{}", if done { "" } else { "." })
}

impl App {
    /// The connection the form describes. Only what `clean_server` lets through is used.
    /// Also counts the milliseconds the user spent on questions.
    fn form_profile(self: &Arc<Self>, key: &str, input: &Value, secret: &Value) -> Result<(Profile, Arc<AtomicU64>)> {
        object(input)?;
        let server = clean_server(input)?;
        let stored = match input.get("id") {
            id if crate::js::truthy(id) => lock(&self.store).server(text(id.unwrap_or(&Value::Null), 64)?),
            _ => None,
        };
        let kind = |s: &Object| s.get("kind").and_then(Value::as_str).unwrap_or("ssh").to_string();
        if stored.as_ref().is_some_and(|s| kind(s) != kind(&server)) {
            return Err("The connection type cannot be changed".into());
        }
        let empty = Object::new();
        let extra = if crate::js::truthy(Some(secret)) { object(secret)? } else { &empty };
        let given = |k: &str| extra.get(k).map(|v| text(v, 4096).map(|s| Zeroizing::new(s.to_string()))).transpose();
        let (password, passphrase) = (given("password")?, given("passphrase")?);
        let forgotten = |k: &str| extra.get(k) == Some(&Value::Bool(true));
        let auth = server.get("auth").and_then(Value::as_str).unwrap_or("");
        let usable = stored.as_ref().map_or((false, false), |stored| {
            (
                !forgotten("forgetPassword") && auth == "password" && same_account(&server, stored),
                !forgotten("forgetPassphrase") && auth == "key" && server.get("keyPath") == stored.get("keyPath"),
            )
        });
        let stored_id = stored.as_ref().and_then(|s| s.get("id")).and_then(Value::as_str).unwrap_or("").to_string();
        let secrets = Arc::new(FromForm { app: self.clone(), password, passphrase, stored: stored_id, usable });
        /* A password given here is tried once; the answer is what the test is for. */
        let ask_again = !(auth == "password" && secrets.get("password").is_some());

        let waited: Arc<AtomicU64> = Default::default();
        let ask = self.prompter(key);
        let counted = waited.clone();
        /* Time the user spends on a question is not time the server took. */
        let prompt: Prompter = Arc::new(move |kind, data| {
            let (answer, counted) = (ask(kind, data), counted.clone());
            Box::pin(async move {
                let from = Instant::now();
                let answer = answer.await;
                counted.fetch_add(from.elapsed().as_millis() as u64, Ordering::SeqCst);
                answer
            })
        });
        let profile = Profile {
            server,
            prompt,
            hostkeys: self.hostkeys.clone(),
            secrets,
            network_keys: Arc::new(ForNow { saved: Allowed(self.clone()), now: Default::default() }),
            ask_again,
            home: self.cfg.host.home_dir(),
        };
        Ok((profile, waited))
    }

    pub(super) async fn test_server(self: &Arc<Self>, request: &Value, input: &Value, secret: &Value) -> Result<Value> {
        let key = format!("test:{}", text(request, 64)?);
        let stop = Arc::new(Notify::new());
        let (profile, waited) = {
            let mut testing = lock(&self.testing);
            if testing.is_some() {
                return Err("A connection test is already running".into());
            }
            let profile = self.form_profile(&key, input, secret)?;
            *testing = Some(Testing { key: key.clone(), stop: stop.clone() });
            profile
        };
        let result = tokio::select! {
            result = run_test(&profile, &waited) => result,
            _ = stop.notified() => json!({ "ok": false, "cancelled": true, "message": "Test stopped." }),
        };
        self.cancel_questions(&key, None);
        lock(&self.testing).take_if(|t| t.key == key);
        Ok(result)
    }

    pub(super) fn stop_test(&self, request: &Value) -> Result<Value> {
        let key = format!("test:{}", text(request, 64)?);
        let stop = lock(&self.testing).as_ref().filter(|t| t.key == key).map(|t| t.stop.clone());
        /* The test takes its open questions with it when it ends. */
        if let Some(stop) = stop {
            stop.notify_one();
        }
        Ok(Value::Null)
    }

    /// A tab that is already signed in to the account the form describes.
    fn tab_for(&self, input: &Value) -> Result<Option<Arc<Tab>>> {
        object(input)?;
        let server = clean_server(input)?;
        let id = input["id"].as_str().unwrap_or("");
        let tabs = lock(&self.tabs);
        Ok(tabs
            .values()
            .find(|t| {
                let state = lock(&t.state);
                t.server_id.as_deref() == Some(id)
                    && state.status == Status::Connected
                    && same_account(&server, &state.server)
                    && ["auth", "keyPath"].iter().all(|k| server.get(*k) == state.server.get(*k))
            })
            .cloned())
    }

    fn close_browse(&self, only: Option<&str>) {
        let gone = lock(&self.browsing).take_if(|b| only.is_none_or(|key| b.key == key));
        let Some(browsing) = gone else { return };
        self.cancel_questions(&browsing.key, None);
        if let Some(connection) = browsing.own {
            tokio::spawn(async move { connection.close().await });
        }
    }

    pub(super) async fn browse_open(self: &Arc<Self>, request: &Value, input: &Value, secret: &Value, dir: &Value) -> Result<Value> {
        let key = format!("browse:{}", text(request, 64)?);
        self.close_browse(None);
        let open = self.tab_for(input)?;
        let profile = match open {
            Some(_) => None,
            None => Some(self.form_profile(&key, input, secret)?.0),
        };
        *lock(&self.browsing) = Some(Browsing { key: key.clone(), own: None, sftp: None });
        let result = self.browse_start(&key, open, profile, text(dir, 4096)?).await;
        if result.is_err() {
            self.close_browse(Some(&key));
        }
        result
    }

    async fn browse_start(&self, key: &str, open: Option<Arc<Tab>>, profile: Option<Profile>, wanted: &str) -> Result<Value> {
        const CLOSED: &str = "This folder list has been closed";
        let (connection, own) = match (open, profile) {
            (Some(tab), _) => (lock(&tab.state).connection.clone().ok_or("Not connected")?, false),
            (None, Some(profile)) => (Arc::new(profile.sign_in().await.map_err(|e: Failure| e.message)?.0), true),
            (None, None) => return Err(CLOSED.into()),
        };
        let sftp = Sftp::open(&connection).await?;
        {
            let mut browsing = lock(&self.browsing);
            let mine = browsing.as_mut().filter(|b| b.key == key).ok_or(CLOSED)?;
            mine.own = own.then_some(connection);
            mine.sftp = Some(sftp.clone());
        }
        match list_folders(&sftp, wanted).await {
            Ok(list) => Ok(list),
            Err(e) if wanted.is_empty() => Err(e),
            Err(_) => {
                let mut list = list_folders(&sftp, "").await?;
                list["missing"] = true.into();
                Ok(list)
            }
        }
    }

    pub(super) async fn browse_list(&self, request: &Value, dir: &Value) -> Result<Value> {
        let key = format!("browse:{}", text(request, 64)?);
        let sftp = lock(&self.browsing).as_ref().filter(|b| b.key == key).and_then(|b| b.sftp.clone());
        let sftp = sftp.ok_or("This folder list has been closed")?;
        let dir = text(dir, 4096)?;
        if !dir.starts_with('/') {
            return Err("Invalid folder".into());
        }
        list_folders(&sftp, dir).await
    }

    pub(super) fn browse_close(&self, request: &Value) -> Result<Value> {
        self.close_browse(Some(&format!("browse:{}", text(request, 64)?)));
        Ok(Value::Null)
    }

    pub(super) fn drop_probes(&self) {
        if let Some(testing) = lock(&self.testing).take() {
            self.cancel_questions(&testing.key, None);
            testing.stop.notify_one();
        }
        self.close_browse(None);
    }
}

/// The folders inside a folder, for choosing one. `dir`: absolute, "~", "~/x" or empty.
async fn list_folders(sftp: &Sftp, dir: &str) -> Result<Value> {
    let home = sftp.resolve_dir(".").await?;
    let path = if dir.is_empty() { home.clone() } else { sftp.resolve_dir(dir).await? };
    let mut folders: Vec<String> = sftp
        .list(&path, false)
        .await?
        .iter()
        .filter(|e| e["type"] == "dir" || e["targetDir"] == true)
        .filter_map(|e| e["name"].as_str().map(String::from))
        .collect();
    folders.sort_by(|a, b| natural::compare(a, b));
    let more = folders.len().saturating_sub(MAX_FOLDERS);
    folders.truncate(MAX_FOLDERS);
    Ok(json!({ "path": path, "home": home, "folders": folders, "more": more }))
}

async fn run_test(profile: &Profile, waited: &AtomicU64) -> Value {
    let started = Instant::now();
    let failed = |message: String| json!({ "ok": false, "message": message });
    let good = |message: String| json!({ "ok": true, "message": message });
    let connection = match profile.sign_in().await {
        Ok((connection, _)) => connection,
        Err(e) if e.cancelled => return json!({ "ok": false, "cancelled": true, "message": sentence(&e.message) }),
        Err(e) => {
            return failed(match e.message.as_str() {
                "Authentication failed" => "The server rejected the password.".into(),
                "The server rejected this key" => "The server rejected this key.".into(),
                other => sentence(other),
            })
        }
    };
    let spent = (started.elapsed().as_millis() as u64).saturating_sub(waited.load(Ordering::SeqCst));
    let signed_in = format!("Connected in {:.1} s. Sign-in works", spent as f64 / 1000.0);
    let folder = profile.server.get("startDir").and_then(Value::as_str).unwrap_or("");
    let result = async {
        if folder.is_empty() {
            return good(format!("{signed_in}."));
        }
        let Ok(sftp) = Sftp::open(&connection).await else {
            return good(format!("{signed_in}. File access (SFTP) is not available, so the start folder was not checked."));
        };
        if let Err(e) = sftp.resolve_dir(folder).await {
            return failed(format!("Sign-in works, but the start folder cannot be opened: {}", sentence(&e)));
        }
        if profile.server.get("startInTerminal") == Some(&Value::Bool(true)) {
            if let Err(e) = paths::start_cd_command(folder) {
                return failed(format!("Sign-in works, but the terminal cannot go to the start folder: {}", sentence(&e)));
            }
        }
        good(format!("{signed_in} and the start folder exists."))
    }
    .await;
    connection.close().await;
    result
}
