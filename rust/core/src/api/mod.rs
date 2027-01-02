// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Everything the page can ask for, under the channel names of the Electron app, with the same
//! argument and answer shapes (src/main.js). The window is behind [`Host`] and the event sink,
//! so that all of it can be tested without one.

mod computer;
mod library;
mod panel;
mod probe;
mod sessions;
mod work;

use crate::files::Notify;
use crate::hostkeys::HostKeys;
use crate::oldimport::{Old, Unprotect};
use crate::secrets::{Cipher, Secrets};
use crate::store::{Object, Store, Undo};
use crate::Result;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

/// What the page hides, because this version cannot do it yet.
pub const MISSING: [&str; 2] = ["updates", "wsl"];
/* Files dragged in from a file manager are taken only where the system gives their paths. */
fn missing() -> Vec<&'static str> {
    let mut all = MISSING.to_vec();
    if !cfg!(windows) {
        all.push("drop");
    }
    all
}
/// What the page offers only where the program says it can.
const CAN: [&str; 2] = ["changelog", "system"];
/// The one page the program opens in the browser; the webpage cannot name another.
pub const CHANGELOG_URL: &str = "https://github.com/fanferly/dermaga/blob/rust/rust/CHANGELOG.md";
pub const UNAVAILABLE: &str = "Not available in this version yet";
const INVALID: &str = "Invalid argument";

pub struct Dialog {
    pub title: &'static str,
    /// A file name or path suggested to the user.
    pub default_path: Option<PathBuf>,
    pub filters: Vec<(&'static str, Vec<&'static str>)>,
}

/// What a file dialog is to give back.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Pick {
    Files,
    Folders,
    Folder,
}

/// What only the window program can do.
pub trait Host: Send + Sync {
    fn open_file(&self, dialog: Dialog) -> Option<PathBuf>;
    fn save_file(&self, dialog: Dialog) -> Option<PathBuf>;
    fn clipboard_read(&self) -> String;
    fn clipboard_write(&self, text: &str);
    fn home_dir(&self) -> PathBuf;
    fn documents_dir(&self) -> PathBuf;
    fn desktop_dir(&self) -> PathBuf;
    fn downloads_dir(&self) -> PathBuf;
    /// A dialog for several files, several folders or one folder; empty when cancelled.
    fn pick(&self, dialog: Dialog, what: Pick) -> Vec<PathBuf>;
    /// To the Recycle Bin or Trash, never removed for good.
    fn trash(&self, path: &Path) -> Result<()>;
    /// Shows a file in the file manager; nothing is opened or run.
    fn reveal(&self, path: &Path) -> Result<()>;
    fn focused(&self) -> bool {
        true
    }
    fn notify(&self, _title: &str, _body: &str) {}
    /// Opens a web page in the browser.
    fn open_url(&self, _url: &str) -> Result<()> {
        Err(UNAVAILABLE.to_string())
    }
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

#[cfg(windows)]
pub(crate) use library::reg;

pub struct App {
    pub(crate) cfg: Config,
    pub(crate) store: Mutex<Store>,
    pub(crate) secrets: Secrets,
    pub(crate) hostkeys: Arc<HostKeys>,
    tabs: Mutex<HashMap<String, Arc<sessions::Tab>>>,
    questions: Mutex<HashMap<u64, sessions::Question>>,
    next_question: AtomicU64,
    testing: Mutex<Option<probe::Testing>>,
    browsing: Mutex<Option<probe::Browsing>>,
    sink: Mutex<Option<Sink>>,
    notices: Arc<Mutex<Vec<String>>>,
    late: Arc<Mutex<Option<Sink>>>,
    pending: Mutex<Option<Pending>>,
    moves: Mutex<Vec<(String, Undo)>>,
    local: crate::localfs::Local,
    operations: Mutex<BTreeMap<u64, work::Operation>>,
    next_operation: AtomicU64,
    /* Size and checksum requests, with the tab they belong to. */
    jobs: Mutex<HashMap<String, (Option<String>, CancellationToken)>>,
    edits: OnceLock<Arc<crate::edit::Edits>>,
    recovery: tokio::sync::OnceCell<usize>,
    notify_after: Mutex<Duration>,
}

/// The build of Windows, whose ConPTY the local terminals use. Nothing elsewhere.
fn windows_build() -> Option<u32> {
    cfg!(windows).then(sysinfo::System::kernel_version).and_then(|v| v.ok()).and_then(|v| v.parse().ok())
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
            hostkeys: Arc::new(hostkeys),
            tabs: Default::default(),
            questions: Default::default(),
            next_question: AtomicU64::new(1),
            testing: Default::default(),
            browsing: Default::default(),
            sink: Default::default(),
            notices,
            late,
            pending: Default::default(),
            moves: Default::default(),
            local: Default::default(),
            operations: Default::default(),
            next_operation: AtomicU64::new(1),
            jobs: Default::default(),
            edits: Default::default(),
            recovery: Default::default(),
            notify_after: Mutex::new(crate::alerts::LONG),
            cfg,
        }))
    }

    /// The page (again) listens. What an earlier page had open is closed.
    pub fn subscribe(self: &Arc<Self>, sink: Sink) {
        if lock(&self.sink).is_some() {
            self.drop_probes();
            self.drop_all_tabs();
        }
        *lock(&self.sink) = Some(sink.clone());
        *lock(&self.late) = Some(sink);
    }

    pub(crate) fn emit(&self, channel: &'static str, args: Vec<Value>) {
        let sink = lock(&self.sink).clone();
        if let Some(sink) = sink {
            sink(Event::Json { channel, args });
        }
    }

    pub(crate) fn emit_data(&self, tab: &str, bytes: Vec<u8>) {
        let sink = lock(&self.sink).clone();
        if let Some(sink) = sink {
            sink(Event::Data { tab: tab.to_string(), bytes });
        }
    }

    /// A question that gets an answer (`ipcMain.handle`).
    pub async fn invoke(self: &Arc<Self>, channel: String, args: Vec<Value>) -> Result<Value> {
        let a = |i| arg(&args, i);
        match channel.as_str() {
            "about:changelog" => self.cfg.host.open_url(CHANGELOG_URL).map(|()| Value::Null),
            "files:list" => self.list_files(a(0), a(1), a(2)).await,
            "session:open" => self.open_tab(a(0)),
            "session:open-local" => self.open_local_tab(a(0)),
            "local:shells" => Ok(self.local_shells()),
            "session:connect" => self.connect_tab(a(0), a(1), a(2)),
            "session:busy" => self.busy(a(0)).await,
            "session:close" => self.close_tab(a(0)).await,
            "session:cd" => self.change_folder(a(0), a(1)),
            "session:cwd" => self.terminal_folder(a(0)).await,
            "server:test" => self.test_server(a(0), a(1), a(2)).await,
            "server:test-cancel" => self.stop_test(a(0)),
            "browse:open" => self.browse_open(a(0), a(1), a(2), a(3)).await,
            "browse:list" => self.browse_list(a(0), a(1)).await,
            "browse:close" => self.browse_close(a(0)),
            c if c.starts_with("transfer:") => self.transfer(c, &args).await,
            "files:mkdir" | "files:rename" | "files:delete" | "files:chmod" | "ops:duplicate" | "ops:move" => {
                self.files(&channel, &args).await
            }
            c if c.starts_with("props:") || matches!(c, "local:info" | "local:size" | "local:hash") => self.properties(c, &args).await,
            c if c.starts_with("local:") && c != "local:shells" => self.computer(c, &args).await,
            c if c.starts_with("edit:") => self.editing(c, &args).await,
            _ => {
                let app = self.clone();
                /* Files, dialogs and key derivation may take a while. */
                tokio::task::spawn_blocking(move || app.library(&channel, &args))
                    .await
                    .map_err(|_| "Something went wrong inside the program".to_string())?
            }
        }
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
            "prompt:reply" => self.reply(arg(args, 0), arg(args, 1)),
            "ops:cancel" => self.stop_operation(arg(args, 0)),
            "props:cancel" => self.stop_job(arg(args, 0)),
            c if c.starts_with("transfer:") => self.transfer_message(c, args),
            _ => self.terminal_message(channel, args),
        }
    }

    /// For tests: how long a batch of transfers takes before its end is announced.
    pub fn set_notify_after(&self, after: Duration) {
        *lock(&self.notify_after) = after;
    }

    pub(crate) fn info(&self) -> Value {
        let store = lock(&self.store);
        let old = self.cfg.old_dir.as_deref().is_some_and(crate::oldimport::present);
        json!({
            "name": self.cfg.name,
            "version": self.cfg.version,
            "wsl": false,
            "platform": if cfg!(windows) { "win32" } else { "linux" },
            "windowsBuild": windows_build(),
            /* Local terminals use the pseudo console of Windows itself, not one shipped along. */
            "conpty": if cfg!(windows) { "system" } else { "" },
            "settings": store.settings(),
            "notices": *lock(&self.notices),
            "missing": missing(),
            "can": CAN,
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
