// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The commands of the page.

use crate::{Marks, ReportFile};
use dermaga_proto_core::flow::{pump, Flow};
use dermaga_proto_core::knownhosts::{write_atomic, KnownHosts};
use dermaga_proto_core::local;
use dermaga_proto_core::report::{self, Facts};
use dermaga_proto_core::sftp::{Listing, Sftp};
use dermaga_proto_core::ssh::{self, Asker, Auth, Connection, Input, Question};
use dermaga_proto_core::transfer::{self, Progress, CANCELLED};
use dermaga_proto_core::validate;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::{mpsc, oneshot};
use zeroize::Zeroizing;

const MAX_TABS: usize = 32;
const MAX_INPUT: usize = 1024 * 1024;

type Sink = Channel<InvokeResponseBody>;
type Answers = Option<Vec<Zeroizing<String>>>;

struct Tab {
    input: mpsc::UnboundedSender<Input>,
    flow: Arc<Flow>,
    sink: Sink,
    asks: HashMap<u32, oneshot::Sender<Answers>>,
    connection: Option<Arc<Connection>>,
    sftp: Option<Sftp>,
    local: Option<local::Local>,
    task: Option<tauri::async_runtime::JoinHandle<()>>,
}

impl Tab {
    fn close(mut self) {
        if let Some(local) = self.local.as_mut() {
            local.kill();
        }
        if let Some(connection) = self.connection.take() {
            tauri::async_runtime::spawn(async move { connection.close().await });
        }
        /* A sign-in that is under way, or waiting for an answer, stops here. */
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

/// The last thing typed into the form. Never a password or passphrase.
#[derive(Serialize, Deserialize, Default, Clone)]
pub struct Last {
    #[serde(default)]
    host: String,
    #[serde(default)]
    port: u32,
    #[serde(default)]
    user: String,
    #[serde(default, rename = "keyPath")]
    key_path: String,
}

pub struct State {
    data: PathBuf,
    tabs: Mutex<HashMap<u32, Tab>>,
    transfers: Mutex<HashMap<u32, (u32, Arc<AtomicBool>)>>,
    next: AtomicU32,
}

impl State {
    pub fn new(data: PathBuf) -> Self {
        State { data, tabs: Default::default(), transfers: Default::default(), next: AtomicU32::new(1) }
    }

    fn id(&self) -> u32 {
        self.next.fetch_add(1, Ordering::SeqCst)
    }

    fn with<T>(&self, tab: u32, work: impl FnOnce(&mut Tab) -> T) -> Result<T, String> {
        self.tabs.lock().unwrap().get_mut(&tab).map(work).ok_or_else(|| "This tab is closed.".into())
    }

    fn insert(&self, id: u32, tab: Tab) -> Result<(), String> {
        let mut tabs = self.tabs.lock().unwrap();
        if tabs.len() >= MAX_TABS {
            return Err("Too many tabs.".into());
        }
        tabs.insert(id, tab);
        Ok(())
    }

    fn remove(&self, tab: u32) {
        for (owner, stop) in self.transfers.lock().unwrap().values() {
            if *owner == tab {
                stop.store(true, Ordering::SeqCst);
            }
        }
        let removed = self.tabs.lock().unwrap().remove(&tab);
        if let Some(tab) = removed {
            tab.close();
        }
    }

    pub fn close_all(&self) {
        let ids: Vec<u32> = self.tabs.lock().unwrap().keys().copied().collect();
        for id in ids {
            self.remove(id);
        }
    }

    fn last_file(&self) -> PathBuf {
        self.data.join("last.json")
    }
}

fn event(sink: &Sink, value: serde_json::Value) {
    let _ = sink.send(InvokeResponseBody::Json(value.to_string()));
}

fn status(sink: &Sink, state: &str, message: &str) {
    event(sink, json!({ "t": "status", "state": state, "message": message }));
}

/// A tab's plumbing: output reaches the page through the flow control.
fn new_tab(sink: Sink) -> (Tab, mpsc::UnboundedReceiver<Input>, mpsc::Sender<Vec<u8>>, tauri::async_runtime::JoinHandle<()>) {
    let (input, input_rx) = mpsc::unbounded_channel();
    let (output, output_rx) = mpsc::channel(8);
    let flow = Arc::new(Flow::default());
    let (to_page, held) = (sink.clone(), flow.clone());
    let pumping = tauri::async_runtime::spawn(pump(output_rx, held, move |batch| {
        let _ = to_page.send(InvokeResponseBody::Raw(batch));
    }));
    let tab = Tab { input, flow, sink, asks: HashMap::new(), connection: None, sftp: None, local: None, task: None };
    (tab, input_rx, output, pumping)
}

#[tauri::command]
pub async fn init(state: tauri::State<'_, State>) -> Result<serde_json::Value, String> {
    let last: Last = std::fs::read(state.last_file()).ok().and_then(|d| serde_json::from_slice(&d).ok()).unwrap_or_default();
    let shells: Vec<_> = local::shells().iter().map(|s| json!({ "id": s.id, "name": s.name })).collect();
    Ok(json!({ "last": last, "shells": shells, "version": env!("CARGO_PKG_VERSION") }))
}

#[tauri::command]
pub async fn pick_key(app: AppHandle, window: WebviewWindow) -> Result<Option<String>, String> {
    let picked =
        tauri::async_runtime::spawn_blocking(move || app.dialog().file().set_parent(&window).set_title("Private key").blocking_pick_file())
            .await
            .map_err(|e| e.to_string())?;
    Ok(picked.and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned()))
}

#[derive(Deserialize)]
pub struct Form {
    host: String,
    port: u32,
    user: String,
    /// "password" or "key".
    auth: String,
    /// The password, or the passphrase of the key.
    secret: String,
    #[serde(rename = "keyPath")]
    key_path: String,
}

fn asker(app: AppHandle, id: u32, sink: Sink) -> Asker {
    Arc::new(move |question: Question| {
        let (app, sink) = (app.clone(), sink.clone());
        Box::pin(async move {
            let state = app.state::<State>();
            let ask = state.id();
            let (tx, rx) = oneshot::channel();
            state.with(id, |tab| tab.asks.insert(ask, tx)).ok()?;
            event(&sink, json!({ "t": "ask", "ask": ask, "question": question }));
            rx.await.ok().flatten()
        })
    })
}

#[tauri::command]
pub async fn ssh_open(app: AppHandle, state: tauri::State<'_, State>, form: Form, cols: u16, rows: u16, sink: Sink) -> Result<u32, String> {
    let secret = Zeroizing::new(form.secret);
    let auth = match form.auth.as_str() {
        "password" => Auth::Password(secret),
        "key" => Auth::Key { path: validate::key_path(&form.key_path)?, passphrase: secret },
        _ => return Err("Unknown sign-in method.".into()),
    };
    let target = ssh::target(&form.host, form.port, &form.user, auth)?;
    let known = Arc::new(KnownHosts::open(state.data.join("known_hosts.json"))?);
    let last = Last {
        host: target.host.clone(),
        port: target.port.into(),
        user: target.user.clone(),
        key_path: if form.auth == "key" { form.key_path.clone() } else { String::new() },
    };
    if let Ok(data) = serde_json::to_vec_pretty(&last) {
        let _ = write_atomic(&state.last_file(), &data);
    }

    let id = state.id();
    let (tab, input, output, pumping) = new_tab(sink.clone());
    state.insert(id, tab)?;
    status(&sink, "connecting", "Connecting…");
    let ask = asker(app.clone(), id, sink.clone());
    let (cols, rows) = (cols.clamp(2, 1000), rows.clamp(1, 1000));
    let handle = app.clone();
    let task = tauri::async_runtime::spawn(async move {
        let state = handle.state::<State>();
        let opened = async {
            let connection = Arc::new(ssh::connect(target, known, ask).await?);
            let shell = connection.shell(cols, rows, input, output).await?;
            Ok::<_, String>((connection, shell))
        }
        .await;
        match opened {
            Ok((connection, shell)) => {
                let kept = state.with(id, |tab| tab.connection = Some(connection.clone())).is_ok();
                if !kept {
                    connection.close().await;
                    return;
                }
                status(&sink, "connected", "");
                let note = shell.await;
                let _ = pumping.await;
                status(&sink, "closed", &note);
            }
            Err(e) => status(&sink, "error", &e),
        }
    });
    let _ = state.with(id, |tab| tab.task = Some(task));
    Ok(id)
}

#[tauri::command]
pub async fn local_open(
    app: AppHandle,
    state: tauri::State<'_, State>,
    shell: String,
    cols: u16,
    rows: u16,
    sink: Sink,
) -> Result<u32, String> {
    let shell = local::shells().into_iter().find(|s| s.id == shell).ok_or("Unknown shell.")?;
    let id = state.id();
    let (mut tab, input, output, pumping) = new_tab(sink.clone());
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    let said = sink.clone();
    let ended = move |note: String| {
        tauri::async_runtime::spawn(async move {
            /* The last output is shown before the note; a program left behind may hold it open. */
            let _ = tokio::time::timeout(std::time::Duration::from_secs(1), pumping).await;
            status(&said, "closed", &note);
        });
    };
    tab.local = Some(local::open(&shell, &home, cols.clamp(2, 1000), rows.clamp(1, 1000), input, output, ended)?);
    state.insert(id, tab)?;
    status(&sink, "connected", "");
    Ok(id)
}

/* These run in the order the page sends them. */
#[tauri::command]
pub fn term_write(state: tauri::State<'_, State>, tab: u32, data: String) -> Result<(), String> {
    if data.len() > MAX_INPUT {
        return Err("Too much text at once.".into());
    }
    state.with(tab, |t| {
        let _ = t.input.send(Input::Data(data.into_bytes()));
    })
}

#[tauri::command]
pub fn term_resize(state: tauri::State<'_, State>, tab: u32, cols: u16, rows: u16) -> Result<(), String> {
    if !(2..=1000).contains(&cols) || !(1..=1000).contains(&rows) {
        return Err("Invalid size.".into());
    }
    state.with(tab, |t| {
        let _ = t.input.send(Input::Resize(cols, rows));
    })
}

#[tauri::command]
pub fn term_ack(state: tauri::State<'_, State>, tab: u32, bytes: usize) -> Result<(), String> {
    state.with(tab, |t| t.flow.ack(bytes))
}

#[tauri::command]
pub fn term_close(state: tauri::State<'_, State>, tab: u32) {
    state.remove(tab);
}

#[tauri::command]
pub fn answer(state: tauri::State<'_, State>, tab: u32, ask: u32, values: Option<Vec<String>>) -> Result<(), String> {
    let values = values.map(|v| v.into_iter().map(Zeroizing::new).collect::<Vec<_>>());
    if values.as_ref().is_some_and(|v| v.len() > ssh::MAX_PROMPTS || v.iter().any(|a| a.len() > validate::MAX_SECRET)) {
        return Err("The answer is too long.".into());
    }
    if let Some(waiting) = state.with(tab, |t| t.asks.remove(&ask))? {
        let _ = waiting.send(values);
    }
    Ok(())
}

async fn sftp_of(state: &State, tab: u32) -> Result<(Sftp, Sink), String> {
    let (connection, sftp, sink) = state.with(tab, |t| (t.connection.clone(), t.sftp.clone(), t.sink.clone()))?;
    if let Some(sftp) = sftp {
        return Ok((sftp, sink));
    }
    let connection = connection.ok_or("Not connected.")?;
    let sftp = connection.sftp().await?;
    state.with(tab, |t| t.sftp.get_or_insert(sftp).clone()).map(|s| (s, sink))
}

/// `path` of `None` means the home folder.
#[tauri::command]
pub async fn fs_list(state: tauri::State<'_, State>, tab: u32, path: Option<String>) -> Result<Listing, String> {
    let (sftp, _) = sftp_of(&state, tab).await?;
    let path = match path {
        Some(p) => p,
        None => sftp.home().await?,
    };
    sftp.list(&path).await
}

struct Job {
    id: u32,
    name: String,
    up: bool,
    sink: Sink,
}

impl Job {
    fn tell(&self, state: &str, progress: Option<Progress>, error: &str) {
        event(
            &self.sink,
            json!({ "t": "transfer", "id": self.id, "name": self.name, "up": self.up, "state": state, "progress": progress, "error": error }),
        );
    }

    fn end(&self, result: Result<(), String>) {
        match result {
            Ok(()) => self.tell("done", None, ""),
            Err(e) if e == CANCELLED => self.tell("cancelled", None, ""),
            Err(e) => self.tell("failed", None, &e),
        }
    }
}

fn register(state: &State, tab: u32, id: u32) -> Arc<AtomicBool> {
    let stop = Arc::new(AtomicBool::new(false));
    state.transfers.lock().unwrap().insert(id, (tab, stop.clone()));
    stop
}

#[tauri::command]
pub async fn download(
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, State>,
    tab: u32,
    dir: String,
    name: String,
) -> Result<(), String> {
    let remote = validate::join(&validate::remote_path(&dir)?, &validate::entry_name(&name)?);
    let (sftp, sink) = sftp_of(&state, tab).await?;
    let suggested = validate::local_name(&name);
    let dialog = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        dialog.dialog().file().set_parent(&window).set_title("Download").set_file_name(suggested).blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    let Some(target) = picked.and_then(|p| p.into_path().ok()) else { return Ok(()) };
    /* The save dialog has already asked about replacing a file that is there. */
    let replace = target.symlink_metadata().is_ok_and(|m| m.is_file());
    let job = Job { id: state.id(), name, up: false, sink };
    let stop = register(&state, tab, job.id);
    tauri::async_runtime::spawn(async move {
        let result = transfer::download(&sftp, &remote, &target, replace, &stop, &mut |p| job.tell("active", Some(p), "")).await;
        job.end(result);
        app.state::<State>().transfers.lock().unwrap().remove(&job.id);
    });
    Ok(())
}

#[tauri::command]
pub async fn upload(app: AppHandle, window: WebviewWindow, state: tauri::State<'_, State>, tab: u32, dir: String) -> Result<(), String> {
    let dir = validate::remote_path(&dir)?;
    let (sftp, sink) = sftp_of(&state, tab).await?;
    let dialog = app.clone();
    let picked =
        tauri::async_runtime::spawn_blocking(move || dialog.dialog().file().set_parent(&window).set_title("Upload").blocking_pick_file())
            .await
            .map_err(|e| e.to_string())?;
    let Some(source) = picked.and_then(|p| p.into_path().ok()) else { return Ok(()) };
    let name = validate::entry_name(source.file_name().and_then(|n| n.to_str()).unwrap_or(""))?;
    let remote = validate::join(&dir, &name);
    let job = Job { id: state.id(), name, up: true, sink };
    let stop = register(&state, tab, job.id);
    tauri::async_runtime::spawn(async move {
        let result = transfer::upload(&sftp, &source, &remote, &stop, &mut |p| job.tell("active", Some(p), "")).await;
        job.end(result);
        app.state::<State>().transfers.lock().unwrap().remove(&job.id);
    });
    Ok(())
}

#[tauri::command]
pub fn transfer_cancel(state: tauri::State<'_, State>, transfer: u32) {
    if let Some((_, stop)) = state.transfers.lock().unwrap().get(&transfer) {
        stop.store(true, Ordering::SeqCst);
    }
}

async fn make_report(app: AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let marks = app.state::<Marks>().all();
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let webview = tauri::webview_version().map(|v| format!("{} {v}", if cfg!(windows) { "WebView2" } else { "WebKitGTK" }));
        let downloads = app.path().download_dir().ok();
        Ok(report::report(&Facts {
            app: "Dermaga Prototype",
            version: env!("CARGO_PKG_VERSION"),
            webview: webview.unwrap_or_else(|_| "unknown".into()),
            marks: &marks,
            exe: &exe,
            temp: &std::env::temp_dir(),
            downloads: downloads.as_deref(),
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The page says that the form can be used.
#[tauri::command]
pub fn usable(app: AppHandle) {
    app.state::<Marks>().set("usable");
    let wanted = app.state::<ReportFile>().0.lock().unwrap().take();
    if let Some(file) = wanted {
        tauri::async_runtime::spawn(async move {
            if let Ok(text) = make_report(app).await {
                use std::io::Write;
                /* Never over an existing file. */
                if let Ok(mut out) = std::fs::OpenOptions::new().write(true).create_new(true).open(file) {
                    let _ = out.write_all(text.as_bytes());
                }
            }
        });
    }
}

#[tauri::command]
pub async fn report(app: AppHandle) -> Result<String, String> {
    make_report(app).await
}
