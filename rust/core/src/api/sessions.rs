// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Terminal tabs (SSH and local), their questions to the user, and what goes over them.

use super::{arg, lock, text, App, INVALID};
use crate::flow::{pump, Flow};
use crate::local::{self, Input, Started};
use crate::session::{NetworkKeys, Profile, Secret};
use crate::shells::{self, Shell};
use crate::ssh::{Connection, Failure, Prompter};
use crate::store::Object;
use crate::{cwd, js, paths, ptree, system, Result};
use russh::ChannelMsg;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, Notify};
use tokio::task::AbortHandle;
use zeroize::Zeroizing;

const MAX_TABS: usize = 64;
const MAX_INPUT: usize = 8 * 1024 * 1024;
const MAX_BINARY: usize = 4096;
const CWD_TIMEOUT: Duration = Duration::from_secs(3);
const CWD_MAX_OUTPUT: usize = 16 * 1024;
/* The "cd" for the start folder waits until the shell has been quiet this long, but not for ever. */
const START_QUIET: Duration = Duration::from_millis(300);
const START_LATEST: Duration = Duration::from_secs(3);
/* Questions that are moot once the connection has ended. */
const SIGN_IN_QUESTIONS: [&str; 6] = ["username", "password", "passphrase", "keyboard", "hostkey", "network-key"];

/* What the terminal answers by itself, which is not the user typing. */
fn is_terminal_reply(data: &[u8]) -> bool {
    static REPLY: LazyLock<regex::bytes::Regex> = LazyLock::new(|| {
        regex::bytes::Regex::new(r"^(?:\x1b(?:\[[?>]?[0-9;]*[cRn]|\[[IO]|\][0-9]+;[^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\))+$")
            .expect("a pattern")
    });
    REPLY.is_match(data)
}

pub(super) struct Question {
    answer: oneshot::Sender<Value>,
    tab: String,
    kind: &'static str,
}

#[derive(Default, Clone, Copy, PartialEq)]
pub(super) enum Status {
    #[default]
    Closed,
    Connecting,
    Connected,
    Error,
}

impl Status {
    fn name(self) -> &'static str {
        match self {
            Status::Closed => "closed",
            Status::Connecting => "connecting",
            Status::Connected => "connected",
            Status::Error => "error",
        }
    }
}

#[derive(Default)]
pub(super) struct State {
    pub server: Object,
    pub status: Status,
    /// Counts connections; what belongs to an earlier one says nothing any more.
    generation: u64,
    cols: u16,
    rows: u16,
    pub username: String,
    input: Option<mpsc::UnboundedSender<Input>>,
    flow: Option<Arc<Flow>>,
    pub connection: Option<Arc<Connection>>,
    /* Opened on the first listing and kept while the connection lasts. */
    pub sftp: Option<Arc<tokio::sync::OnceCell<crate::sftp::Sftp>>>,
    /* Whether the server runs commands, asked once for each connection. */
    pub commands: Option<Arc<tokio::sync::OnceCell<bool>>>,
    /// Cancelled when the connection ends.
    pub cut: tokio_util::sync::CancellationToken,
    task: Option<AbortHandle>,
    typed: Arc<AtomicBool>,
    cwd_reason: Option<&'static str>,
    /* Every shell a local tab has started: a closed one may have left programs behind. */
    runs: Vec<ptree::Run>,
    folder: Option<Arc<Mutex<PathBuf>>>,
}

pub(super) struct Tab {
    pub id: String,
    pub server_id: Option<String>,
    pub shell: Option<Shell>,
    pub state: Mutex<State>,
    /* Made when the first transfer is. */
    pub queue: OnceLock<Arc<crate::transfers::Queue>>,
}

impl Tab {
    /// The account the tab is for, which edits are tied to. A local terminal has none.
    pub fn target(&self) -> Option<Value> {
        let server = &self.server_id;
        let state = lock(&self.state);
        server.as_ref().map(
            |id| json!({ "serverId": id, "host": state.server.get("host"), "port": state.server.get("port"), "username": state.username }),
        )
    }

    pub fn connected_to(&self, target: &Value) -> bool {
        lock(&self.state).status == Status::Connected && self.target().is_some_and(|t| crate::edit::same_target(&t, target))
    }
}

/// The saved secrets of one server.
struct Saved {
    app: Arc<App>,
    id: String,
}

impl Secret for Saved {
    fn get(&self, kind: &str) -> Option<Zeroizing<String>> {
        self.app.secrets.get(&self.id, kind)
    }
    fn set(&self, kind: &str, value: &str) -> Result<bool> {
        self.app.secrets.set(&self.id, kind, value)
    }
    fn available(&self) -> bool {
        self.app.secrets.available()
    }
}

/// The list of allowed key files in the settings.
pub(super) struct Allowed(pub Arc<App>);

impl NetworkKeys for Allowed {
    fn has(&self, file: &str) -> bool {
        lock(&self.0.store).network_keys().iter().any(|p| p == file)
    }
    fn add(&self, file: &str) {
        let mut store = lock(&self.0.store);
        let mut all = store.network_keys();
        all.retain(|p| p != file);
        all.push(file.to_string());
        if let Value::Object(patch) = json!({ "networkKeys": all }) {
            let _ = store.set_settings(&patch);
        }
    }
}

impl App {
    /* ---------- questions ---------- */
    /// Questions of one tab (or of the server form, whose key is no tab).
    pub(super) fn prompter(self: &Arc<Self>, key: &str) -> Prompter {
        let (app, key) = (self.clone(), key.to_string());
        Arc::new(move |kind, data| {
            let (app, key) = (app.clone(), key.clone());
            Box::pin(async move { app.ask(&key, kind, data).await })
        })
    }

    pub(super) async fn ask(self: &Arc<Self>, key: &str, kind: &'static str, data: Value) -> Value {
        let (answer, answered) = oneshot::channel();
        let id = self.next_question.fetch_add(1, Ordering::SeqCst);
        lock(&self.questions).insert(id, Question { answer, tab: key.into(), kind });
        /* A question for the server form belongs to no tab. */
        let tab = lock(&self.tabs).contains_key(key).then_some(key);
        self.emit("prompt:show", vec![json!({ "id": id, "tabId": tab, "kind": kind, "data": data })]);
        answered.await.unwrap_or(Value::Null)
    }

    pub(super) fn cancel_questions(&self, key: &str, kinds: Option<&[&str]>) {
        let gone: Vec<u64> = {
            let mut questions = lock(&self.questions);
            let gone: Vec<u64> =
                questions.iter().filter(|(_, q)| q.tab == key && kinds.is_none_or(|k| k.contains(&q.kind))).map(|(id, _)| *id).collect();
            for id in &gone {
                questions.remove(id);
            }
            gone
        };
        for id in gone {
            self.emit("prompt:cancel", vec![id.into()]);
        }
    }

    pub(super) fn reply(&self, id: &Value, answer: &Value) {
        let question = id.as_u64().and_then(|id| lock(&self.questions).remove(&id));
        if let Some(question) = question {
            let _ = question.answer.send(answer.clone());
        }
    }

    /* ---------- tabs ---------- */
    pub(super) fn tab(&self, id: &Value) -> Result<Arc<Tab>> {
        id.as_str().and_then(|id| lock(&self.tabs).get(id).cloned()).ok_or_else(|| "This tab is closed".into())
    }

    fn add_tab(&self, server_id: Option<String>, shell: Option<Shell>, server: Object) -> Result<String> {
        let mut tabs = lock(&self.tabs);
        if tabs.len() >= MAX_TABS {
            return Err("Too many tabs are open.".into());
        }
        let id = js::new_id();
        let state = State { server, cols: 80, rows: 24, ..State::default() };
        tabs.insert(id.clone(), Arc::new(Tab { id: id.clone(), server_id, shell, state: Mutex::new(state), queue: Default::default() }));
        Ok(id)
    }

    pub(super) fn open_tab(&self, server_id: &Value) -> Result<Value> {
        let server_id = text(server_id, 64)?;
        let server = lock(&self.store).server(server_id).ok_or("Server not found")?;
        let id = self.add_tab(Some(server_id.into()), None, server.clone())?;
        Ok(json!({ "tabId": id, "server": server }))
    }

    /* The one chosen in Settings, or else the one used last. */
    fn default_shell<'a>(&self, list: &'a [Shell]) -> Option<&'a Shell> {
        let store = lock(&self.store);
        let by = |key: &str| list.iter().find(|s| s.id == store.setting_str(key));
        by("defaultShell").or_else(|| by("lastShell")).or_else(|| list.first())
    }

    pub(super) fn local_shells(&self) -> Value {
        let list = shells::find();
        let default = self.default_shell(&list).map(|s| s.id);
        json!({ "shells": list.iter().map(shell_view).collect::<Vec<_>>(), "default": default })
    }

    /* The window sends the id of a shell this program found, never a program. */
    pub(super) fn open_local_tab(&self, shell_id: &Value) -> Result<Value> {
        let list = shells::find();
        let shell = match shell_id {
            Value::Null => self.default_shell(&list),
            id => {
                let id = text(id, 120)?;
                list.iter().find(|s| s.id == id)
            }
        };
        let shell = shell.ok_or("This shell is no longer there.")?.clone();
        if let Value::Object(patch) = json!({ "lastShell": shell.id }) {
            lock(&self.store).set_settings(&patch)?;
        }
        let server = match json!({ "kind": "local", "name": shell.name }) {
            Value::Object(server) => server,
            _ => Object::new(),
        };
        let view = shell_view(&shell);
        let id = self.add_tab(None, Some(shell), server.clone())?;
        Ok(json!({ "tabId": id, "server": server, "shell": view }))
    }

    fn is_open(&self, tab: &Tab) -> bool {
        lock(&self.tabs).contains_key(&tab.id)
    }

    /// Says how the tab is doing, unless that is news from an earlier connection.
    fn set_status(&self, tab: &Tab, generation: u64, status: Status, message: &str) -> bool {
        {
            let mut state = lock(&tab.state);
            if state.generation != generation || !self.is_open(tab) {
                return false;
            }
            state.status = status;
        }
        if matches!(status, Status::Closed | Status::Error) {
            self.cancel_questions(&tab.id, Some(&SIGN_IN_QUESTIONS));
        }
        self.emit("session:status", vec![tab.id.clone().into(), status.name().into(), message.into()]);
        true
    }

    pub(super) fn connect_tab(self: &Arc<Self>, id: &Value, cols: &Value, rows: &Value) -> Result<Value> {
        let tab = self.tab(id)?;
        /* The server as it is saved now. */
        let server = tab.server_id.as_deref().and_then(|id| lock(&self.store).server(id));
        if let Some(server) = server {
            lock(&tab.state).server = server;
        }
        if let (Some(cols), Some(rows)) = (cols.as_u64(), rows.as_u64()) {
            resize(&tab, cols, rows);
        }
        let generation = {
            let mut state = lock(&tab.state);
            if matches!(state.status, Status::Connecting | Status::Connected) {
                return Ok(Value::Null);
            }
            state.generation += 1;
            state.status = Status::Connecting;
            state.typed = Default::default();
            state.cwd_reason = None;
            state.generation
        };
        self.set_status(&tab, generation, Status::Connecting, "");
        if tab.shell.is_some() {
            self.start_local(&tab, generation);
        } else {
            let task = tokio::spawn(self.clone().run_ssh(tab.clone(), generation));
            lock(&tab.state).task = Some(task.abort_handle());
        }
        Ok(Value::Null)
    }

    /// Output of a tab reaches the window through the flow control.
    fn pump_output(self: &Arc<Self>, tab: &Tab, source: mpsc::Receiver<Vec<u8>>) -> tokio::task::JoinHandle<()> {
        let flow = Arc::new(Flow::default());
        lock(&tab.state).flow = Some(flow.clone());
        let (app, id) = (self.clone(), tab.id.clone());
        tokio::spawn(pump(source, flow, move |bytes| app.emit_data(&id, bytes)))
    }

    /// Text of this program in the terminal.
    fn say(&self, tab: &Tab, message: &str) {
        self.emit_data(&tab.id, message.replace('\n', "\r\n").into_bytes());
    }

    async fn run_ssh(self: Arc<Self>, tab: Arc<Tab>, generation: u64) {
        let server = lock(&tab.state).server.clone();
        let profile = Profile {
            server,
            prompt: self.prompter(&tab.id),
            hostkeys: self.hostkeys.clone(),
            secrets: Arc::new(Saved { app: self.clone(), id: tab.server_id.clone().unwrap_or_default() }),
            network_keys: Arc::new(Allowed(self.clone())),
            ask_again: true,
            home: self.cfg.host.home_dir(),
        };
        let failed = |e: Failure| {
            let status = if e.cancelled { Status::Closed } else { Status::Error };
            self.set_status(&tab, generation, status, &e.message);
        };
        let (connection, username) = match profile.sign_in().await {
            Ok(signed_in) => signed_in,
            Err(e) => return failed(e),
        };
        let connection = Arc::new(connection);
        let (cols, rows) = {
            let state = lock(&tab.state);
            (state.cols, state.rows)
        };
        let shell = async {
            let channel = connection.handle.channel_open_session().await?;
            channel.request_pty(false, "xterm-256color", cols.into(), rows.into(), 0, 0, &[]).await?;
            channel.request_shell(false).await?;
            Ok::<_, russh::Error>(channel.split())
        };
        let (mut read, write) = match shell.await {
            Ok(shell) => shell,
            Err(e) => {
                connection.close().await;
                return failed(Failure::error(format!("Could not open a shell: {}", crate::ssh::server_text(&e.to_string(), 200))));
            }
        };

        let (input, mut queued) = mpsc::unbounded_channel();
        let typed = {
            let mut state = lock(&tab.state);
            if state.generation != generation {
                return;
            }
            state.username = username;
            state.input = Some(input.clone());
            state.connection = Some(connection.clone());
            /* The window may have changed size while signing in. */
            if (state.cols, state.rows) != (cols, rows) {
                let _ = input.send(Input::Resize(state.cols, state.rows));
            }
            state.typed.clone()
        };
        let writer = tokio::spawn(async move {
            while let Some(message) = queued.recv().await {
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
        if !self.set_status(&tab, generation, Status::Connected, "") {
            return;
        }
        self.tell_system(&tab, connection.clone());
        let (output, held) = mpsc::channel(8);
        let pumping = self.pump_output(&tab, held);
        let heard = Arc::new(Notify::new());
        let start = self.start_folder(&tab, generation, input, typed, heard.clone());

        let mut note = None;
        'read: while let Some(message) = read.wait().await {
            match message {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                    heard.notify_one();
                    /* russh joins waiting packets; in pieces the flow control stays exact. */
                    for piece in data.chunks(crate::flow::PIECE) {
                        if output.send(piece.to_vec()).await.is_err() {
                            break 'read;
                        }
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => note = Some(format!("Session ended (exit {exit_status})")),
                ChannelMsg::ExitSignal { signal_name, .. } => {
                    let name = match signal_name {
                        russh::Sig::Custom(name) => crate::ssh::server_text(&name, 20),
                        known => format!("{known:?}"),
                    };
                    note = Some(format!("Session ended (SIG{name})"));
                }
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        writer.abort();
        if let Some(start) = start {
            start.abort();
        }
        drop(output);
        /* The last output is shown before the note. */
        let _ = pumping.await;
        /* The connection says why a moment after its channels close. */
        if note.is_none() {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let note = note.or_else(|| lock(&connection.ended).clone()).unwrap_or_else(|| "Connection lost".into());
        if self.set_status(&tab, generation, Status::Closed, &note) {
            drop_connection(&tab);
        }
    }

    /// Says which system the server runs, when it can be found out.
    fn tell_system(self: &Arc<Self>, tab: &Arc<Tab>, connection: Arc<Connection>) {
        let (app, tab) = (self.clone(), tab.clone());
        tokio::spawn(async move {
            system::after_files(&connection).await;
            let found = system::detect(&connection).await;
            if let Some((kind, name)) = found.filter(|_| app.is_open(&tab)) {
                app.emit("session:system", vec![json!({ "tabId": tab.id, "serverId": tab.server_id, "kind": kind, "name": name })]);
            }
        });
    }

    /// Types the "cd" for the start folder into a new shell, unless the user got there first.
    fn start_folder(
        self: &Arc<Self>,
        tab: &Arc<Tab>,
        generation: u64,
        input: mpsc::UnboundedSender<Input>,
        typed: Arc<AtomicBool>,
        heard: Arc<Notify>,
    ) -> Option<tokio::task::JoinHandle<()>> {
        let command = {
            let state = lock(&tab.state);
            let wanted = state.server.get("startInTerminal") == Some(&Value::Bool(true));
            let folder = state.server.get("startDir").and_then(Value::as_str).filter(|d| wanted && !d.is_empty())?;
            paths::start_cd_command(folder)
        };
        let command = match command {
            Ok(command) => command,
            Err(e) => {
                self.say(tab, &format!("The terminal did not go to the start folder: {e}\n"));
                return None;
            }
        };
        let tab = tab.clone();
        Some(tokio::spawn(async move {
            let latest = tokio::time::sleep(START_LATEST);
            tokio::pin!(latest);
            let mut quiet = None;
            loop {
                let waiting = async {
                    match quiet {
                        Some(at) => tokio::time::sleep_until(at).await,
                        None => std::future::pending().await,
                    }
                };
                tokio::select! {
                    _ = &mut latest => break,
                    _ = waiting => break,
                    _ = heard.notified() => quiet = Some(tokio::time::Instant::now() + START_QUIET),
                }
            }
            if lock(&tab.state).generation == generation && !typed.load(Ordering::SeqCst) {
                let _ = input.send(Input::Data(command.into_bytes()));
            }
        }))
    }

    fn start_local(self: &Arc<Self>, tab: &Arc<Tab>, generation: u64) {
        let Some(shell) = tab.shell.clone() else { return };
        let (cols, rows) = {
            let state = lock(&tab.state);
            (state.cols, state.rows)
        };
        let (input, input_rx) = mpsc::unbounded_channel();
        let (output, held) = mpsc::channel(8);
        let (ended_tx, ended) = oneshot::channel();
        let started = local::open(&shell, &self.cfg.host.home_dir(), cols, rows, input_rx, output, move |note| {
            let _ = ended_tx.send(note);
        });
        let Started { run, folder } = match started {
            Ok(started) => started,
            Err(e) => {
                self.set_status(tab, generation, Status::Error, &e);
                return;
            }
        };
        {
            let mut state = lock(&tab.state);
            /* The window may have changed size while the shell was starting. */
            if (state.cols, state.rows) != (cols, rows) {
                let _ = input.send(Input::Resize(state.cols, state.rows));
            }
            state.input = Some(input);
            state.runs.push(run);
            state.folder = Some(folder);
        }
        self.set_status(tab, generation, Status::Connected, "");
        let pumping = self.pump_output(tab, held);
        let (app, tab) = (self.clone(), tab.clone());
        tokio::spawn(async move {
            let Ok(note) = ended.await else { return };
            /* The last output is shown before the note; a program left behind may hold it open. */
            let _ = tokio::time::timeout(Duration::from_secs(1), pumping).await;
            if app.set_status(&tab, generation, Status::Closed, &note) {
                let mut state = lock(&tab.state);
                if state.generation == generation {
                    state.input = None;
                    state.flow = None;
                    state.folder = None;
                }
            }
        });
    }

    pub(super) fn write(&self, id: &Value, data: Vec<u8>) {
        let Ok(tab) = self.tab(id) else { return };
        let state = lock(&tab.state);
        if state.status != Status::Connected {
            return;
        }
        if let Some(input) = &state.input {
            if !is_terminal_reply(&data) {
                state.typed.store(true, Ordering::SeqCst);
            }
            let _ = input.send(Input::Data(data));
        }
    }

    /// A message of the window about a terminal (`session:*` without an answer).
    pub(super) fn terminal_message(&self, channel: &str, args: &[Value]) {
        let id = arg(args, 0);
        match channel {
            "session:input" => {
                if let Some(data) = arg(args, 1).as_str().filter(|d| js::len(d) <= MAX_INPUT) {
                    self.write(id, data.as_bytes().to_vec());
                }
            }
            /* One byte per character, as the terminal reports the mouse. */
            "session:binary" => {
                if let Some(data) = arg(args, 1).as_str().filter(|d| js::len(d) <= MAX_BINARY) {
                    self.write(id, data.encode_utf16().map(|u| u as u8).collect());
                }
            }
            "session:resize" => {
                if let (Ok(tab), Some(cols @ 1..=2000), Some(rows @ 1..=2000)) =
                    (self.tab(id), arg(args, 1).as_u64(), arg(args, 2).as_u64())
                {
                    resize(&tab, cols, rows);
                }
            }
            "session:ack" => {
                if let (Ok(tab), Some(bytes)) = (self.tab(id), arg(args, 1).as_u64()) {
                    if let Some(flow) = &lock(&tab.state).flow {
                        flow.ack(usize::try_from(bytes).unwrap_or(usize::MAX));
                    }
                }
            }
            _ => {}
        }
    }

    pub(super) fn change_folder(&self, id: &Value, dir: &Value) -> Result<Value> {
        let tab = self.tab(id)?;
        let command = match &tab.shell {
            None => paths::cd_command(text(dir, 4096)?)?,
            /* A folder of this computer, written the way the shell of this tab takes it. */
            Some(shell) => {
                let dir = text(dir, 32000)?;
                if !std::path::Path::new(dir).is_absolute() {
                    return Err(INVALID.into());
                }
                shells::quote_cd(shell.family, dir)?
            }
        };
        self.write(id, command.into_bytes());
        Ok(Value::Null)
    }

    /// The folder of the terminal's shell: `{supported, path}` or `{supported: false, reason}`.
    pub(super) async fn terminal_folder(&self, id: &Value) -> Result<Value> {
        let tab = self.tab(id)?;
        let (connection, connected, reason, run, folder) = {
            let state = lock(&tab.state);
            (
                state.connection.clone(),
                state.status == Status::Connected,
                state.cwd_reason,
                state.runs.last().cloned().filter(|_| state.input.is_some()),
                state.folder.clone(),
            )
        };
        if tab.shell.is_some() {
            let path = run.and_then(|run| local_folder(&run, folder));
            return Ok(json!({ "supported": true, "path": path }));
        }
        let Some(connection) = connection.filter(|_| connected) else { return Ok(cwd::unknown()) };
        if let Some(reason) = reason {
            return Ok(cwd::unsupported(reason));
        }
        let query = async {
            let mut channel = connection.handle.channel_open_session().await.ok()?;
            channel.exec(true, cwd::command()).await.ok()?;
            let mut out = Vec::new();
            while let Some(message) = channel.wait().await {
                match message {
                    ChannelMsg::Data { data } => {
                        out.extend_from_slice(&data);
                        if out.len() > CWD_MAX_OUTPUT {
                            let _ = channel.close().await;
                            return Some(cwd::unsupported("the server did not answer the folder query"));
                        }
                    }
                    ChannelMsg::Failure => return None,
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
            Some(cwd::parse(&out))
        };
        let result = match tokio::time::timeout(CWD_TIMEOUT, query).await {
            Ok(Some(result)) => result,
            Ok(None) => cwd::unsupported("the server refused to run the folder query"),
            Err(_) => return Ok(cwd::unknown()),
        };
        /* An answer from a connection that has ended says nothing about the server. */
        if lock(&connection.ended).is_some() {
            return Ok(cwd::unknown());
        }
        if result["supported"] == false {
            let reasons = [
                "the server has no /proc (not Linux)",
                "the terminal process could not be found",
                "the server did not answer the folder query",
                "the server refused to run the folder query",
            ];
            lock(&tab.state).cwd_reason = reasons.into_iter().find(|r| result["reason"] == *r);
        }
        Ok(result)
    }

    /// Whether closing a local terminal would cut a program off.
    pub(super) async fn busy(&self, id: &Value) -> Result<Value> {
        let tab = self.tab(id)?;
        if tab.shell.is_none() {
            return Ok(false.into());
        }
        let runs = lock(&tab.state).runs.clone();
        Ok(programs_running(runs).await.into())
    }

    pub(super) async fn close_tab(self: &Arc<Self>, id: &Value) -> Result<Value> {
        let Some(tab) = id.as_str().and_then(|id| lock(&self.tabs).get(id).cloned()) else { return Ok(Value::Null) };
        self.stop_work(Some(&tab.id));
        self.cancel_questions(&tab.id, None);
        /* Uploads of edited files need the connection, so they are settled first. */
        if let Some(edits) = self.edits.get() {
            edits.release(self.owned_by(&tab)).await;
        }
        if lock(&self.tabs).remove(&tab.id).is_none() {
            return Ok(Value::Null);
        }
        if let Some(queue) = tab.queue.get() {
            queue.stop_all().await;
        }
        let runs = {
            let mut state = lock(&tab.state);
            state.generation += 1;
            if let Some(task) = state.task.take() {
                task.abort();
            }
            std::mem::take(&mut state.runs)
        };
        drop_connection(&tab);
        if !runs.is_empty() {
            let ending = tokio::task::spawn_blocking(move || runs.iter().for_each(ptree::end));
            let _ = ending.await;
        }
        Ok(Value::Null)
    }

    /// The page starts again: what it had open is gone.
    pub(super) fn drop_all_tabs(self: &Arc<Self>) {
        let ids: Vec<String> = lock(&self.tabs).keys().cloned().collect();
        self.stop_work(None);
        self.end_all();
        for id in ids {
            self.cancel_questions(&id, None);
        }
    }

    /// Ends every session and everything started in a local terminal, without waiting.
    pub fn end_all(&self) {
        let tabs: Vec<Arc<Tab>> = lock(&self.tabs).drain().map(|(_, t)| t).collect();
        for tab in tabs {
            let runs = {
                let mut state = lock(&tab.state);
                state.generation += 1;
                if let Some(task) = state.task.take() {
                    task.abort();
                }
                state.input = None;
                std::mem::take(&mut state.cut).cancel();
                std::mem::take(&mut state.runs)
            };
            if let Some(queue) = tab.queue.get() {
                queue.lost();
            }
            runs.iter().for_each(ptree::end_now);
        }
    }

    /// Before the program ends: tabs are closed and uploaded copies of edited files removed.
    pub async fn shut_down(self: &Arc<Self>) {
        let ids: Vec<String> = lock(&self.tabs).keys().cloned().collect();
        futures::future::join_all(ids.into_iter().map(|id| async move { self.close_tab(&id.into()).await })).await;
        if let Some(edits) = self.edits.get() {
            edits.release(|_, _| true).await;
            edits.dispose();
        }
    }

    /// What quitting would cut off, in words; `None` when there is nothing to ask about.
    pub async fn quit_question(&self) -> Option<String> {
        let unsaved = match self.edits.get() {
            Some(edits) => edits.unsaved(|_, _| true).await,
            None => 0,
        };
        let tabs: Vec<Arc<Tab>> = lock(&self.tabs).values().cloned().collect();
        /* A reopened tab that has not been asked to connect yet is no session. */
        let server = |t: &Arc<Tab>| t.shell.is_none() && lock(&t.state).generation > 0;
        let connected = tabs.iter().any(|t| server(t) && matches!(lock(&t.state).status, Status::Connecting | Status::Connected));
        let runs = tabs.iter().filter(|t| t.shell.is_some()).flat_map(|t| lock(&t.state).runs.clone()).collect();
        let programs = programs_running(runs).await;
        let transferring = tabs.iter().any(|t| t.queue.get().is_some_and(|q| q.busy()));
        let working = !lock(&self.operations).is_empty();
        let mut lines = Vec::new();
        if unsaved > 0 {
            let (are, copies) = if unsaved == 1 { (" is", "copy is") } else { ("s are", "copies are") };
            lines.push(format!("{unsaved} edited file{are} not uploaded. The local {copies} kept and offered again next time."));
        }
        if transferring {
            lines.push("File transfers are still running and will be cancelled. All sessions will be disconnected.".into());
        } else if working {
            lines.push("Work on files on the server is still running. All sessions will be disconnected.".into());
        } else if connected || (unsaved > 0 || programs) && tabs.iter().any(server) {
            lines.push("Open sessions will be disconnected.".into());
        }
        if programs {
            lines.push("Programs are still running in local terminals. They will be ended.".into());
        }
        (!lines.is_empty()).then(|| lines.join("\n\n"))
    }
}

fn shell_view(shell: &Shell) -> Value {
    json!({ "id": shell.id, "kind": shell.kind, "name": shell.name })
}

fn resize(tab: &Tab, cols: u64, rows: u64) {
    let (Ok(cols), Ok(rows)) = (u16::try_from(cols.clamp(1, 2000)), u16::try_from(rows.clamp(1, 2000))) else { return };
    let mut state = lock(&tab.state);
    state.cols = cols;
    state.rows = rows;
    if let Some(input) = &state.input {
        let _ = input.send(Input::Resize(cols, rows));
    }
}

fn drop_connection(tab: &Tab) {
    let connection = {
        let mut state = lock(&tab.state);
        state.input = None;
        state.flow = None;
        /* Whoever reads from or writes to this connection from another tab stops. */
        std::mem::take(&mut state.cut).cancel();
        state.sftp = None;
        state.commands = None;
        state.folder = None;
        state.connection.take()
    };
    if let Some(queue) = tab.queue.get() {
        queue.lost();
    }
    if let Some(connection) = connection {
        tokio::spawn(async move { connection.close().await });
    }
}

#[cfg(unix)]
fn local_folder(run: &ptree::Run, _reported: Option<Arc<Mutex<PathBuf>>>) -> Option<String> {
    local::linux_folder(run.pid)
}

#[cfg(windows)]
fn local_folder(_run: &ptree::Run, reported: Option<Arc<Mutex<PathBuf>>>) -> Option<String> {
    reported.map(|f| lock(&f).to_string_lossy().into_owned())
}

/// Are there programs beside the shells themselves?
async fn programs_running(runs: Vec<ptree::Run>) -> bool {
    if runs.is_empty() {
        return false;
    }
    let found = |runs: Vec<ptree::Run>| async move {
        tokio::task::spawn_blocking(move || runs.iter().flat_map(ptree::members).collect::<Vec<u32>>()).await
    };
    let Ok(first) = found(runs.clone()).await else { return true };
    if first.is_empty() || cfg!(windows) {
        return !first.is_empty();
    }
    /* A login shell runs short helpers while it starts: only what stays counts. */
    tokio::time::sleep(Duration::from_millis(300)).await;
    found(runs).await.map_or(true, |later| later.iter().any(|p| first.contains(p)))
}
