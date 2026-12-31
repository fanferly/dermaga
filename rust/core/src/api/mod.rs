// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Everything the page can ask for, under the channel names of the Electron app, with the same
//! argument and answer shapes (src/main.js). The window is behind [`Host`] and the event sink,
//! so that all of it can be tested without one.

mod library;

use crate::files::Notify;
use crate::hostkeys::HostKeys;
use crate::oldimport::{Old, Unprotect};
use crate::secrets::{Cipher, Secrets};
use crate::store::{Object, Store, Undo};
use crate::Result;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

/// What the page hides, because this version cannot do it yet.
pub const MISSING: [&str; 7] = ["transfers", "fileOps", "localPanel", "properties", "editing", "updates", "wsl"];
pub const UNAVAILABLE: &str = "Not available in this version yet";
const INVALID: &str = "Invalid argument";

pub struct Dialog {
    pub title: &'static str,
    /// A file name or path suggested to the user.
    pub default_path: Option<PathBuf>,
    pub filters: Vec<(&'static str, Vec<&'static str>)>,
}

/// What only the window program can do.
pub trait Host: Send + Sync {
    fn open_file(&self, dialog: Dialog) -> Option<PathBuf>;
    fn save_file(&self, dialog: Dialog) -> Option<PathBuf>;
    fn clipboard_read(&self) -> String;
    fn clipboard_write(&self, text: &str);
    fn home_dir(&self) -> PathBuf;
    fn documents_dir(&self) -> PathBuf;
    /// `{rows: [[label, value]], text}`.
    fn startup_info(&self) -> Value;
    /// The server list is on screen.
    fn usable(&self) {}
}

pub enum Event {
    Json { channel: &'static str, args: Vec<Value> },
    Data { tab: String, bytes: Vec<u8> },
}

pub type Sink = Arc<dyn Fn(Event) + Send + Sync>;

pub struct Config {
    pub data_dir: PathBuf,
    /// The data folder of the Electron version, read only.
    pub old_dir: Option<PathBuf>,
    pub name: String,
    pub version: String,
    pub cipher: Arc<dyn Cipher>,
    /// Opens the key of the Electron version; `None` where its passwords cannot be read.
    pub unprotect: Option<Unprotect>,
    pub host: Arc<dyn Host>,
}

struct Pending {
    token: String,
    items: Vec<Value>,
    source: Source,
}

enum Source {
    List,
    File(Box<crate::exchange::Parsed>),
    Old(Box<Old>),
}

pub struct App {
    pub(crate) cfg: Config,
    pub(crate) store: Mutex<Store>,
    pub(crate) secrets: Secrets,
    pub(crate) hostkeys: HostKeys,
    sink: Mutex<Option<Sink>>,
    notices: Arc<Mutex<Vec<String>>>,
    late: Arc<Mutex<Option<Sink>>>,
    pending: Mutex<Option<Pending>>,
    moves: Mutex<Vec<(String, Undo)>>,
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/* ---------- argument checks ---------- */
pub(crate) fn arg(args: &[Value], i: usize) -> &Value {
    args.get(i).unwrap_or(&Value::Null)
}

/// A string of at most `max` UTF-16 units without a null character.
pub(crate) fn text(v: &Value, max: usize) -> Result<&str> {
    v.as_str().filter(|s| crate::js::len(s) <= max && !s.contains('\0')).ok_or_else(|| INVALID.into())
}

pub(crate) fn object(v: &Value) -> Result<&Object> {
    v.as_object().ok_or_else(|| INVALID.into())
}

pub(crate) fn id_list(v: &Value) -> Result<Vec<String>> {
    let list = v.as_array().filter(|l| l.len() <= 20_000).ok_or(INVALID)?;
    list.iter().map(|x| text(x, 64).map(String::from)).collect()
}

impl App {
    /// Reads the saved files. A damaged one is kept aside and mentioned.
    pub fn new(cfg: Config) -> Result<Arc<App>> {
        std::fs::create_dir_all(&cfg.data_dir).map_err(|e| format!("Could not create the data folder: {}", e.kind()))?;
        let notices = Arc::new(Mutex::new(Vec::new()));
        let late: Arc<Mutex<Option<Sink>>> = Default::default();
        let notify: Notify = {
            let (notices, late) = (notices.clone(), late.clone());
            Arc::new(move |message: String| {
                lock(&notices).push(message.clone());
                let sink = lock(&late).clone();
                if let Some(sink) = sink {
                    sink(Event::Json { channel: "app:notice", args: vec![message.into()] });
                }
            })
        };
        let store = Store::open(&cfg.data_dir, &notify)?;
        let secrets = Secrets::open(cfg.data_dir.join("secrets.json"), cfg.cipher.clone(), &notify)?;
        let hostkeys = HostKeys::open(cfg.data_dir.join("known_hosts.json"), &notify)?;
        Ok(Arc::new(App {
            store: Mutex::new(store),
            secrets,
            hostkeys,
            sink: Default::default(),
            notices,
            late,
            pending: Default::default(),
            moves: Default::default(),
            cfg,
        }))
    }

    /// The page (again) listens. What an earlier page had open is closed.
    pub fn subscribe(self: &Arc<Self>, sink: Sink) {
        *lock(&self.sink) = Some(sink.clone());
        *lock(&self.late) = Some(sink);
    }

    pub(crate) fn emit(&self, channel: &'static str, args: Vec<Value>) {
        let sink = lock(&self.sink).clone();
        if let Some(sink) = sink {
            sink(Event::Json { channel, args });
        }
    }

    /// A question that gets an answer (`ipcMain.handle`).
    pub async fn invoke(self: &Arc<Self>, channel: String, args: Vec<Value>) -> Result<Value> {
        let app = self.clone();
        /* Files, dialogs and key derivation may take a while. */
        tokio::task::spawn_blocking(move || app.library(&channel, &args))
            .await
            .map_err(|_| "Something went wrong inside the program".to_string())?
    }

    /// A message without an answer (`ipcMain.on`). Called in the order the page sends.
    pub fn send(self: &Arc<Self>, channel: &str, args: &[Value]) {
        match channel {
            "startup:usable" => self.cfg.host.usable(),
            "clipboard:write" => {
                if let Some(s) = arg(args, 0).as_str().filter(|s| !s.is_empty()) {
                    self.cfg.host.clipboard_write(s);
                }
            }
            _ => {}
        }
    }

    pub(crate) fn info(&self) -> Value {
        let store = lock(&self.store);
        let old = self.cfg.old_dir.as_deref().is_some_and(crate::oldimport::present);
        json!({
            "name": self.cfg.name,
            "version": self.cfg.version,
            "wsl": false,
            "platform": if cfg!(windows) { "win32" } else { "linux" },
            "settings": store.settings(),
            "notices": *lock(&self.notices),
            "missing": MISSING,
            "oldDermaga": old,
            "oldDermagaOffer": old && store.server_count() == 0 && self.first_offer(),
        })
    }

    /// True once: the offer to import is not repeated at every start.
    fn first_offer(&self) -> bool {
        let marker = self.cfg.data_dir.join("old-import-offered");
        std::fs::OpenOptions::new().write(true).create_new(true).open(marker).is_ok()
    }
}
